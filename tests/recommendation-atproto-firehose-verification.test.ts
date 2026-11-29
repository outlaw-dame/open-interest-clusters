import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { RepoCid, encodeDagCbor, sha256Cid, CODEC_DAG_CBOR, type DagCborValue } from "../src/recommendation/atproto-dag-cbor.js";
import {
  DEFAULT_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS,
  HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS,
  RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES,
  inspectRecommendationAtprotoFirehoseFrame,
  verifyRecommendationAtprotoFirehoseFrame,
  type RecommendationAtprotoFirehoseInput,
  type RecommendationAtprotoFirehoseResult
} from "../src/recommendation/atproto-firehose-verification.js";
import { createRecommendationProofAttestation } from "../src/recommendation/proof-attestation.js";
import { verifiedProofMaterialDigest } from "../src/recommendation/proof-registry.js";
import * as publicApi from "../src/index.js";
import {
  COLLECTION,
  DID,
  blk,
  buildMst,
  buildTree,
  car,
  commit,
  signer,
  tid,
  withKey,
  type Blk,
  type Signer
} from "./helpers/atproto-synthetic-repo.js";

// Inputs:
// - atproto-firehose-frames.json holds four real #commit frames captured from the public relay at
//   wss://bsky.network on 2026-11-29 (a create, a delete, an update and a delete plus a create), with
//   the DID documents from plc.directory. The operations listed under `expectedOps` come from
//   @atproto/common's CBOR decoder, and @atproto/repo's MST (installed in a scratch directory outside
//   this repo, never a dependency) inverted the operations of 399 captured frames to the same prevData
//   that this verifier reached. See tests/fixtures/README.md.
// - atproto-interop-firehose-commit-proofs.json is covered in the MST inversion test file.
// - Everything marked "synthetic" is built here with node:crypto and the codec under test, following the
//   spec. It shows how bad input is handled, not that the codec agrees with the official one. The real
//   frames do that part.
interface RealFrame {
  name: string;
  did: string;
  seq: number;
  rev: string;
  revTime: string;
  expectedOps: Array<{ action: string; path: string; cid: string | null; prev: string | null }>;
  expectedCommit: string;
  expectedPrevData: string;
  expectedSince: string;
  didDocument: unknown;
  frameBase64: string;
}
const REAL = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-firehose-frames.json", import.meta.url), "utf8")) as { capturedAt: string; frames: RealFrame[] };
const realBytes = (f: RealFrame) => new Uint8Array(Buffer.from(f.frameBase64, "base64"));
const realFrame = (name: string) => REAL.frames.find((f) => f.name === name) as RealFrame;

const NOW = "2026-11-28T20:00:00.000Z";
const minutes = (n: number) => tid(Date.parse("2026-11-28T19:00:00.000Z") + n * 60_000);
const S = signer();

// Every refusal is recorded, and the last test checks that each failure code was seen at least once.
const observed = new Set<string>();
function note<T extends RecommendationAtprotoFirehoseResult>(result: T): T {
  if (result.outcome === "refused") observed.add(result.reason);
  return result;
}
function reasonOf(result: RecommendationAtprotoFirehoseResult): string {
  return result.outcome === "refused" ? result.reason : `${result.outcome}:${result.verified}`;
}

function frameOf(body: Record<string, DagCborValue>, t = "#commit", header: Record<string, DagCborValue> = {}): Uint8Array {
  return concat(encodeDagCbor({ op: 1, t, ...header }), encodeDagCbor(body));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function run(frame: Uint8Array, extra: Partial<RecommendationAtprotoFirehoseInput> | Record<string, unknown> = {}, who: Signer = S): RecommendationAtprotoFirehoseResult {
  return note(verifyRecommendationAtprotoFirehoseFrame({ frame, did: DID, didDocument: who.didDocument, now: NOW, ...extra } as RecommendationAtprotoFirehoseInput));
}
const runReal = (f: RealFrame, extra: Record<string, unknown> = {}) =>
  note(verifyRecommendationAtprotoFirehoseFrame({ frame: realBytes(f), did: f.did, didDocument: f.didDocument, now: REAL.capturedAt, ...extra } as RecommendationAtprotoFirehoseInput));

// --- Synthetic commits ------------------------------------------------------------------------------

const path = (n: number) => `${COLLECTION}/r${String(n).padStart(4, "0")}`;
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => path(from + i));
const record = (p: string, v: number) => blk({ $type: COLLECTION, path: p, v });

interface Plan {
  keep: string[];
  create?: string[];
  update?: string[];
  remove?: string[];
  rev?: string;
  since?: string | null;
  seq?: number;
  who?: Signer;
  /** Leave these node blocks out of the slice. */
  dropNodes?: (node: Blk) => boolean;
}
interface Built {
  body: Record<string, DagCborValue>;
  blocks: Blk[];
  signed: Blk;
  before: ReturnType<typeof buildMst>;
  after: ReturnType<typeof buildMst>;
  frame: () => Uint8Array;
  ops: Array<Record<string, DagCborValue>>;
}

function plan(p: Plan): Built {
  const create = p.create ?? [];
  const update = p.update ?? [];
  const remove = p.remove ?? [];
  const touched = new Set([...create, ...update, ...remove]);
  const keep = p.keep.filter((x) => !touched.has(x));
  const before = buildMst([...keep, ...update, ...remove], (x) => record(x, 1));
  const after = buildMst([...keep, ...create, ...update], (x) => record(x, update.includes(x) ? 2 : 1));
  const who = p.who ?? S;
  const rev = p.rev ?? minutes(10);
  const signed = commit(who, after.rootCid, { rev });
  const nodes = after.nodes.filter((n) => !(p.dropNodes?.(n) ?? false));
  const blocks = [signed, ...nodes, ...create.map((x) => after.records.get(x) as Blk), ...update.map((x) => after.records.get(x) as Blk)];
  const ops: Array<Record<string, DagCborValue>> = [
    ...create.map((x) => ({ action: "create", path: x, cid: (after.records.get(x) as Blk).cid })),
    ...update.map((x) => ({ action: "update", path: x, cid: (after.records.get(x) as Blk).cid, prev: (before.records.get(x) as Blk).cid })),
    ...remove.map((x) => ({ action: "delete", path: x, cid: null, prev: (before.records.get(x) as Blk).cid }))
  ];
  const body: Record<string, DagCborValue> = {
    seq: p.seq ?? 100,
    repo: DID,
    rev,
    since: p.since === undefined ? minutes(5) : p.since,
    commit: signed.cid,
    tooBig: false,
    blocks: car(signed.cid, blocks),
    ops,
    blobs: [],
    prevData: before.rootCid,
    time: "2026-11-28T19:10:00.000Z"
  };
  return { body, blocks, signed, before, after, frame: () => frameOf(body), ops };
}

const KEEP = range(0, 40);
const mixed = () => plan({ keep: KEEP, create: [path(100), path(101)], update: [path(5)], remove: [path(7)] });

// --- Real frames ------------------------------------------------------------------------------------

test("real relay frames verify, with the same operations an independent decoder reads", () => {
  for (const f of REAL.frames) {
    const inspected = inspectRecommendationAtprotoFirehoseFrame(realBytes(f));
    assert.deepEqual(inspected, { ok: true, kind: "commit", did: f.did, seq: f.seq });
    const result = runReal(f);
    assert.ok(result.verified && result.event === "commit", `${f.name}: ${reasonOf(result)}`);
    if (!result.verified || result.event !== "commit") continue;
    assert.equal(result.outcome, "verified");
    assert.equal(result.did, f.did);
    assert.equal(result.seq, f.seq);
    assert.equal(result.rev, f.rev);
    assert.equal(result.revTime, f.revTime);
    assert.equal(result.since, f.expectedSince);
    assert.equal(result.commitCid, f.expectedCommit);
    assert.equal(result.prevDataCid, f.expectedPrevData);
    assert.equal(result.continuity, "unchained");
    assert.deepEqual(
      result.operations.map((o) => ({ action: o.action, path: o.path, cid: o.cid, prev: o.prev })),
      f.expectedOps,
      f.name
    );
    for (const op of result.operations) assert.equal(op.record !== undefined, op.action !== "delete");
    assert.deepEqual(result.nextRepo, { rev: f.rev, dataCid: result.dataCid });
    assert.deepEqual(result.nextStream, { lastSeq: f.seq });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.operations) && Object.isFrozen(result.nextRepo) && Object.isFrozen(result.nextStream));
    assert.equal(result.verifiedAt, REAL.capturedAt);
  }
});

test("real frames chain: the stored state is checked against since, prevData and rev", () => {
  const f = realFrame("update");
  const first = runReal(f);
  assert.ok(first.verified && first.event === "commit");
  if (!first.verified || first.event !== "commit") return;
  const good = { rev: first.since as string, dataCid: first.prevDataCid };
  const chained = runReal(f, { repo: good, stream: { lastSeq: f.seq - 1 } });
  assert.ok(chained.verified && chained.event === "commit" && chained.continuity === "chained");
  assert.equal(reasonOf(runReal(f, { repo: { ...good, rev: realFrame("create").rev } })), "since_mismatch");
  assert.equal(reasonOf(runReal(f, { repo: { ...good, dataCid: first.dataCid } })), "prev_data_state_mismatch");
  assert.equal(reasonOf(runReal(f, { repo: { ...good, rev: f.rev } })), "stale_rev");
  assert.equal(reasonOf(runReal(f, { repo: { ...good, rev: "3zzzzzzzzzzzz" } })), "stale_rev");
});

test("every single byte flip of a real frame is refused or changes nothing that was verified", () => {
  const f = realFrame("create");
  const original = realBytes(f);
  const clean = runReal(f);
  assert.ok(clean.verified && clean.event === "commit");
  if (!clean.verified || clean.event !== "commit") return;
  let flippedVerified = 0;
  for (let i = 0; i < original.length; i += 1) {
    const copy = new Uint8Array(original);
    copy[i] = (copy[i] as number) ^ 0x01;
    const result = note(verifyRecommendationAtprotoFirehoseFrame({ frame: copy, did: f.did, didDocument: f.didDocument, now: REAL.capturedAt }));
    if (result.verified) {
      flippedVerified += 1;
      // What can change without breaking anything is what nothing signed or derived depends on: the
      // `time` string, `seq` and, with no stored state to compare it to, `since`.
      assert.ok(result.event === "commit", `byte ${i}`);
      if (result.event !== "commit") continue;
      assert.deepEqual(
        { did: result.did, rev: result.rev, commitCid: result.commitCid, dataCid: result.dataCid, prevDataCid: result.prevDataCid, operations: result.operations },
        { did: clean.did, rev: clean.rev, commitCid: clean.commitCid, dataCid: clean.dataCid, prevDataCid: clean.prevDataCid, operations: clean.operations },
        `byte ${i}`
      );
    }
  }
  assert.ok(flippedVerified > 0 && flippedVerified <= 60, `${flippedVerified} flips still verified`);
});

test("every truncation of a real frame is refused", () => {
  const f = realFrame("delete");
  const original = realBytes(f);
  for (let n = 0; n < original.length; n += 1) {
    const result = note(verifyRecommendationAtprotoFirehoseFrame({ frame: original.subarray(0, n), did: f.did, didDocument: f.didDocument, now: REAL.capturedAt }));
    assert.equal(result.verified, false, `length ${n}`);
  }
});

test("the real frame fails for the wrong DID, wrong key and wrong document", () => {
  const f = realFrame("create");
  assert.equal(reasonOf(runReal(f, { did: "did:plc:someoneelse0000000000000" })), "event_did_mismatch");
  const foreign = (S.didDocument as { verificationMethod: Array<{ publicKeyMultibase: string }> }).verificationMethod[0]?.publicKeyMultibase as string;
  assert.equal(reasonOf(runReal(f, { didDocument: withKey(f.did, foreign) })), "signature_mismatch");
  assert.equal(reasonOf(runReal(f, { didDocument: withKey("did:plc:someoneelse0000000000000", foreign) })), "did_mismatch");
});

// --- Synthetic: valid commits -----------------------------------------------------------------------

test("synthetic commit with create, update and delete verifies, on both curves", () => {
  for (const curve of ["secp256k1", "p256"] as const) {
    const who = signer(curve);
    const p = plan({ keep: KEEP, create: [path(100), path(101)], update: [path(5)], remove: [path(7)], who });
    const result = run(p.frame(), {}, who);
    assert.ok(result.verified && result.event === "commit", reasonOf(result));
    if (!result.verified || result.event !== "commit") continue;
    assert.equal(result.keyType, curve);
    assert.deepEqual(
      result.operations.map((o) => [o.action, o.path, o.prev === null ? "none" : "prev"]),
      [["create", path(100), "none"], ["create", path(101), "none"], ["update", path(5), "prev"], ["delete", path(7), "prev"]]
    );
    assert.deepEqual((result.operations[0] as { record: unknown }).record, { $type: COLLECTION, path: path(100), v: 1 });
    assert.deepEqual((result.operations[2] as { record: unknown }).record, { $type: COLLECTION, path: path(5), v: 2 });
    assert.equal((result.operations[3] as { record?: unknown }).record, undefined);
    assert.equal(result.prevDataCid, p.before.rootCid.toString());
    assert.equal(result.dataCid, p.after.rootCid.toString());
    assert.ok(Object.isFrozen((result.operations[0] as { record: object }).record));
  }
});

test("empty commits, a first record and a last record invert correctly", () => {
  assert.ok(run(plan({ keep: KEEP }).frame()).verified, "no operations, only the rev changed");
  assert.ok(run(plan({ keep: [], create: [path(1)] }).frame()).verified, "first record into an empty repo");
  assert.ok(run(plan({ keep: [], remove: [path(1)] }).frame()).verified, "last record removed");
  assert.ok(run(plan({ keep: [], create: range(0, 200) }).frame()).verified, "200 operations at once");
  assert.ok(run(plan({ keep: range(0, 300), remove: range(10, 150), create: range(500, 520) }).frame()).verified, "many deletes with merges");
});

test("a slice with unneeded nodes missing still verifies, and needed ones missing do not", () => {
  const keep = range(0, 120);
  const full = plan({ keep, create: [path(200)] });
  assert.ok(run(full.frame()).verified);
  let missing = 0;
  let verified = 0;
  for (const dropped of full.after.nodes.slice(1)) {
    const result = run(plan({ keep, create: [path(200)], dropNodes: (n) => n.cid.toString() === dropped.cid.toString() }).frame());
    if (result.verified) verified += 1;
    else {
      assert.equal(reasonOf(result), "missing_mst_node");
      missing += 1;
    }
  }
  assert.ok(missing >= 1 && verified >= 1, `missing ${missing}, verified ${verified}`);
});

test("fields the spec says to ignore are ignored and never kept", () => {
  const p = mixed();
  const plain = run(p.frame());
  const noisy = run(frameOf({ ...p.body, rebase: false, extra: { deep: [1, 2, 3] }, ops: p.ops.map((o) => ({ ...o, unknown: "x" })), blobs: [sha256Cid(new Uint8Array([9]), CODEC_DAG_CBOR)] }, "#commit", { extra: "ignored" }));
  assert.ok(plain.verified && noisy.verified);
  if (!plain.verified || !noisy.verified || plain.event !== "commit" || noisy.event !== "commit") return;
  assert.deepEqual(noisy.operations, plain.operations);
  assert.equal(JSON.stringify(noisy).includes("ignored"), false);
  assert.equal(JSON.stringify(noisy).includes("unknown"), false);
});

// --- Synthetic: refusals ----------------------------------------------------------------------------

test("a tampered block, a wrong commit link and a broken CAR are refused", () => {
  const p = mixed();
  const bytes = new Uint8Array(p.body.blocks as Uint8Array);
  const flip = new Uint8Array(bytes);
  flip[flip.length - 3] = (flip[flip.length - 3] as number) ^ 0xff;
  assert.equal(reasonOf(run(frameOf({ ...p.body, blocks: flip }))), "block_hash_mismatch");
  const other = sha256Cid(new Uint8Array([7, 7]), CODEC_DAG_CBOR);
  assert.equal(reasonOf(run(frameOf({ ...p.body, commit: other }))), "commit_cid_mismatch");
  assert.equal(reasonOf(run(frameOf({ ...p.body, blocks: new Uint8Array([1, 2, 3]) }))), "malformed_car");
  assert.equal(reasonOf(run(frameOf({ ...p.body, blocks: new Uint8Array() }))), "malformed_car");
  const rootless = car(p.signed.cid, p.blocks.slice(1));
  assert.equal(reasonOf(run(frameOf({ ...p.body, blocks: rootless }))), "commit_missing");
  const manyRoots = car(p.signed.cid, p.blocks, [p.signed.cid, p.signed.cid]);
  assert.equal(reasonOf(run(frameOf({ ...p.body, blocks: manyRoots }))), "malformed_car");
});

test("commits that are not valid are refused with their own reasons", () => {
  const p = mixed();
  const withCommit = (signed: Blk, body: Record<string, DagCborValue> = {}) =>
    run(frameOf({ ...p.body, ...body, commit: signed.cid, blocks: car(signed.cid, [signed, ...p.blocks.slice(1)]) }));
  const data = p.after.rootCid;
  assert.equal(reasonOf(withCommit(commit(S, data, { rev: p.body.rev as string, extra: 1 }))), "malformed_commit");
  assert.equal(reasonOf(withCommit(commit(S, data, { rev: p.body.rev as string, version: 2 }))), "unsupported_commit_version");
  assert.equal(reasonOf(withCommit(commit(S, data, { rev: p.body.rev as string, did: "did:plc:someoneelse0000000000000" }))), "commit_did_mismatch");
  assert.equal(reasonOf(withCommit(commit(S, data, { rev: minutes(11) }))), "rev_mismatch");
  assert.equal(reasonOf(withCommit(commit(S, data, { rev: p.body.rev as string }, { sigBytes: new Uint8Array(10) }))), "malformed_signature");
  assert.equal(reasonOf(withCommit(commit(S, data, { rev: p.body.rev as string }, { high: true }))), "high_s_signature");
  assert.equal(reasonOf(withCommit(commit(signer(), data, { rev: p.body.rev as string }))), "signature_mismatch");
  const rawRoot = blk(new Uint8Array([1, 2, 3]) as unknown as DagCborValue);
  const raw = { cid: sha256Cid(rawRoot.data, 0x55), data: rawRoot.data };
  assert.equal(reasonOf(run(frameOf({ ...p.body, commit: raw.cid, blocks: car(raw.cid, [raw]) }))), "malformed_commit");
  // The signature covers the data CID: a commit moved to another tree no longer verifies.
  const moved = commit(S, plan({ keep: KEEP, create: [path(300)] }).after.rootCid, { rev: p.body.rev as string });
  assert.equal(reasonOf(withCommit(moved)), "missing_mst_node");
});

test("key and document problems are refused", () => {
  const p = mixed();
  const frame = p.frame();
  const doc = S.didDocument as { id: string; verificationMethod: Array<Record<string, unknown>> };
  const method = doc.verificationMethod[0] as Record<string, unknown>;
  const withDoc = (didDocument: unknown) => reasonOf(run(frame, { didDocument }));
  assert.equal(withDoc({ ...doc, id: "did:plc:someoneelse0000000000000" }), "did_mismatch");
  assert.equal(withDoc(null), "did_mismatch");
  assert.equal(withDoc({ ...doc, verificationMethod: [{ ...method, id: `${DID}#other` }] }), "key_not_found");
  assert.equal(withDoc({ ...doc, verificationMethod: [method, method] }), "ambiguous_key");
  assert.equal(withDoc({ ...doc, verificationMethod: [{ ...method, type: "JsonWebKey2020" }] }), "unsupported_key_type");
  assert.equal(withDoc({ ...doc, verificationMethod: [{ ...method, controller: "did:plc:somebodyelse000000000000" }] }), "malformed_key");
  assert.equal(reasonOf(run(frame, { did: "did:plc:someoneelse0000000000000" })), "event_did_mismatch");
  // The signing key of the commit must be the document's, not any key.
  assert.equal(reasonOf(run(frame, {}, signer())), "signature_mismatch");
});

test("operations that do not match the slice are refused", () => {
  const p = mixed();
  const op = (i: number) => p.ops[i] as Record<string, DagCborValue>;
  const bodyWith = (ops: Array<Record<string, DagCborValue>>, extra: Record<string, DagCborValue> = {}) => run(frameOf({ ...p.body, ops, ...extra }));
  // An operation the tree does not show.
  assert.equal(reasonOf(bodyWith([...p.ops, { action: "create", path: path(555), cid: (p.after.records.get(path(100)) as Blk).cid }])), "op_mismatch");
  assert.equal(reasonOf(bodyWith([...p.ops, { action: "delete", path: path(10), cid: null, prev: (p.before.records.get(path(5)) as Blk).cid }])), "op_mismatch");
  // An operation left out: the inverted tree no longer reaches prevData.
  assert.equal(reasonOf(bodyWith(p.ops.slice(1))), "prev_data_mismatch");
  assert.equal(reasonOf(bodyWith(p.ops.filter((_, i) => i !== 3))), "prev_data_mismatch");
  // A record that is not the one the tree holds.
  assert.equal(reasonOf(bodyWith([{ ...op(0), cid: (p.after.records.get(path(101)) as Blk).cid }, ...p.ops.slice(1)])), "op_mismatch");
  // The previous value is wrong: the inverted tree is not the previous one.
  assert.equal(reasonOf(bodyWith([...p.ops.slice(0, 2), { ...op(2), prev: (p.after.records.get(path(100)) as Blk).cid }, op(3)])), "prev_data_mismatch");
  assert.equal(reasonOf(bodyWith([...p.ops.slice(0, 3), { ...op(3), prev: (p.after.records.get(path(100)) as Blk).cid }])), "prev_data_mismatch");
  // A create for a record the tree already holds from before (not new) is an update in disguise.
  assert.equal(reasonOf(bodyWith([{ action: "create", path: path(5), cid: (p.after.records.get(path(5)) as Blk).cid }])), "prev_data_mismatch");
  // A delete of something still there.
  assert.equal(reasonOf(bodyWith([{ action: "delete", path: path(5), cid: null, prev: (p.before.records.get(path(5)) as Blk).cid }])), "op_mismatch");
});

test("a same-bytes update is accepted, flagged as unchanged, and cannot be attested", () => {
  // The PDS applyWrites path reports an update for every write it is given, even when the record
  // is identical, so this can show up in real traffic and must not be refused.
  const p = mixed();
  const same = p.after.records.get(path(9)) as Blk;
  const withNoop = { ...p.body, blocks: car(p.signed.cid, [...p.blocks, same]), ops: [...p.ops, { action: "update", path: path(9), cid: same.cid, prev: same.cid }] };
  const frame = frameOf(withNoop);
  const attest = (proof: RecommendationAtprotoFirehoseResult, at: string) => createRecommendationProofAttestation({ proof, select: { path: at }, subjectId: "subject", sourceIds: ["source"], kind: "starter_pack_provenance", claim: "record is in the signed repo", verifierId: "repo-check" } as never);
  for (const extra of [{}, { repo: { rev: minutes(5), dataCid: p.before.rootCid.toString() } }]) {
    const result = run(frame, extra);
    assert.ok(result.verified && result.event === "commit", reasonOf(result));
    if (!result.verified || result.event !== "commit") continue;
    const noop = result.operations.find((o) => o.path === path(9));
    assert.equal(noop?.unchanged, true);
    assert.equal(noop?.action, "update");
    // Real changes carry no flag, including a real update.
    assert.deepEqual(result.operations.filter((o) => o.unchanged === true).map((o) => o.path), [path(9)]);
    assert.deepEqual(attest(result, path(9)), { issued: false, reason: "record_absent" });
    assert.equal(attest(result, path(5)).issued, true);
  }
  // A lie is still a lie: a same-bytes update for a record the tree does not hold, or holds as something else.
  const other = p.after.records.get(path(10)) as Blk;
  assert.equal(reasonOf(run(frameOf({ ...withNoop, blocks: car(p.signed.cid, [...p.blocks, other]), ops: [...p.ops, { action: "update", path: path(9), cid: other.cid, prev: other.cid }] }))), "op_mismatch");
});

test("prevData is required, and has to be what the operations lead back to", () => {
  const p = mixed();
  assert.equal(reasonOf(run(frameOf({ ...p.body, prevData: sha256Cid(new Uint8Array([4]), CODEC_DAG_CBOR) }))), "prev_data_mismatch");
  assert.equal(reasonOf(run(frameOf({ ...p.body, prevData: p.after.rootCid }))), "prev_data_mismatch");
  assert.equal(reasonOf(run(frameOf({ ...p.body, prevData: null }))), "prev_data_missing");
  const { prevData: _gone, ...without } = p.body;
  assert.equal(reasonOf(run(frameOf(without))), "prev_data_missing");
});

test("operation lists are checked as lists", () => {
  const p = mixed();
  const cid = (p.after.records.get(path(100)) as Blk).cid;
  const prev = (p.before.records.get(path(5)) as Blk).cid;
  const ops = (list: unknown[]) => reasonOf(run(frameOf({ ...p.body, ops: list as never })));
  assert.equal(ops([{ action: "create", path: path(100), cid }, { action: "create", path: path(100), cid }]), "duplicate_op_path");
  assert.equal(ops([{ action: "update", path: path(5), cid }]), "op_prev_missing");
  assert.equal(ops([{ action: "delete", path: path(5), cid: null }]), "op_prev_missing");
  assert.equal(ops([{ action: "create", path: path(100), cid: null }]), "malformed_op");
  assert.equal(ops([{ action: "create", path: path(100), cid, prev }]), "malformed_op");
  assert.equal(ops([{ action: "delete", path: path(5), cid, prev }]), "malformed_op");
  assert.equal(ops([{ action: "rename", path: path(5), cid }]), "malformed_op");
  assert.equal(ops([{ action: "create", path: 5, cid }]), "malformed_op");
  assert.equal(ops([{ action: "create", path: path(100), cid: "bafy" }]), "malformed_op");
  assert.equal(ops([{ action: "create", path: path(100), cid: new RepoCid(sha256Cid(new Uint8Array([1]), 0x55).bytes) }]), "malformed_op");
  assert.equal(ops(["x"]), "malformed_op");
  assert.equal(ops([null]), "malformed_op");
  assert.equal(ops([{ action: "create", path: "no-slash", cid }]), "invalid_record_path");
  assert.equal(ops([{ action: "create", path: `Bad Collection/rkey`, cid }]), "invalid_record_path");
  assert.equal(ops([{ action: "create", path: `${COLLECTION}/..`, cid }]), "invalid_record_path");
  assert.equal(ops([{ action: "create", path: `${COLLECTION}/a/b`, cid }]), "invalid_record_path");
  assert.equal(reasonOf(run(frameOf({ ...p.body, ops: "none" as never }))), "malformed_event");
  const many = Array.from({ length: 201 }, (_, i) => ({ action: "create", path: path(1_000 + i), cid }));
  assert.equal(ops(many), "too_many_ops");
});

test("a created record that is missing or not a map is refused, a deleted record's block is not needed", () => {
  const p = mixed();
  const without = car(p.signed.cid, p.blocks.filter((b) => b.cid.toString() !== (p.after.records.get(path(100)) as Blk).cid.toString()));
  assert.equal(reasonOf(run(frameOf({ ...p.body, blocks: without }))), "record_missing");
  const notMap = blk([1, 2, 3]);
  const hijacked = plan({ keep: KEEP, create: [path(100)] });
  const tree = buildMst([...KEEP, path(100)], (x) => (x === path(100) ? notMap : record(x, 1)));
  const signed = commit(S, tree.rootCid, { rev: p.body.rev as string });
  const body = {
    ...hijacked.body,
    commit: signed.cid,
    prevData: hijacked.before.rootCid,
    blocks: car(signed.cid, [signed, ...tree.nodes, notMap]),
    ops: [{ action: "create", path: path(100), cid: notMap.cid }]
  };
  assert.equal(reasonOf(run(frameOf(body))), "malformed_record");
  // A deleted record's block is not needed, and one that is there anyway is harmless.
  const del = plan({ keep: KEEP, remove: [path(7)] });
  const extra = car(del.signed.cid, [...del.blocks, del.before.records.get(path(7)) as Blk]);
  assert.ok(run(frameOf({ ...del.body, blocks: extra })).verified);
});

test("slices with a broken tree are refused", () => {
  const p = mixed();
  const asTree = (nodes: Blk[], root: Blk, ops: Array<Record<string, DagCborValue>> = [], prev?: RepoCid) => {
    const signed = commit(S, root.cid, { rev: p.body.rev as string });
    return run(frameOf({ ...p.body, commit: signed.cid, blocks: car(signed.cid, [signed, ...nodes]), ops, prevData: prev ?? root.cid }));
  };
  // A key that is not a repo path, in a node that is loaded.
  const badKey = buildMst(["nopath", ...range(0, 5)]);
  assert.equal(reasonOf(asTree(badKey.nodes, badKey.nodes[0] as Blk)), "invalid_record_path");
  const t = buildTree();
  const full = (rkey: string) => new TextEncoder().encode(`${COLLECTION}/${rkey}`);
  const rec = (rkey: string) => (t.records.get(rkey) as Blk).cid;
  // One child linked twice.
  const shared = blk({ l: t.leafLeft.cid, e: [{ k: full(t.keys.mid), p: 0, t: t.leafLeft.cid, v: rec(t.keys.mid) }] });
  assert.equal(reasonOf(asTree([shared, t.leafLeft, ...t.records.values()], shared)), "shared_node");
  // Keys out of order across nodes: the right child holds smaller keys than the left one.
  const swapped = blk({ l: t.leafRight.cid, e: [{ k: full(t.keys.mid), p: 0, t: t.leafLeft.cid, v: rec(t.keys.mid) }] });
  assert.equal(reasonOf(asTree([swapped, t.leafLeft, t.leafRight, ...t.records.values()], swapped)), "key_order");
  // Keys of two layers in one node.
  const mixedLayers = blk({ l: null, e: [{ k: full(t.keys.low), p: 0, t: null, v: rec(t.keys.low) }, { k: full(t.keys.mid).subarray(0), p: 0, t: null, v: rec(t.keys.mid) }] });
  assert.equal(reasonOf(asTree([mixedLayers, ...t.records.values()], mixedLayers)), "depth_mismatch");
  // A node with a field it should not have.
  const extraField = blk({ l: null, e: [], extra: 1 });
  assert.equal(reasonOf(asTree([extraField], extraField)), "malformed_tree");
  // An empty node below the top.
  const emptyChild = blk({ l: null, e: [] });
  const withEmpty = blk({ l: emptyChild.cid, e: [{ k: full(t.keys.mid), p: 0, t: null, v: rec(t.keys.mid) }] });
  assert.equal(reasonOf(asTree([withEmpty, emptyChild], withEmpty)), "malformed_tree");
  // A child linked with the raw codec, even though its bytes are the right node.
  const rawChild = { cid: sha256Cid(t.leafLeft.data, 0x55), data: t.leafLeft.data };
  const withRaw = blk({ l: rawChild.cid, e: [{ k: full(t.keys.mid), p: 0, t: null, v: rec(t.keys.mid) }] });
  assert.equal(reasonOf(asTree([withRaw, rawChild as Blk, ...t.records.values()], withRaw)), "malformed_tree");
  // A node on the lowest layer cannot have a child, even one whose block is not in the slice.
  const absent = sha256Cid(new Uint8Array([8, 8]), CODEC_DAG_CBOR);
  const belowZero = blk({ l: absent, e: [{ k: full(t.keys.low), p: 0, t: null, v: rec(t.keys.low) }] });
  assert.equal(reasonOf(asTree([belowZero, ...t.records.values()], belowZero)), "depth_mismatch");
  // A top node with no keys that only links down should have been trimmed.
  const hollow = blk({ l: t.leafLeft.cid, e: [] });
  assert.equal(reasonOf(asTree([hollow, t.leafLeft, ...t.records.values()], hollow)), "malformed_tree");
  // A node that is not a node at all.
  const junk = blk([1, 2]);
  assert.equal(reasonOf(asTree([junk], junk)), "malformed_tree");
  const rawNode = { cid: sha256Cid(new Uint8Array([5]), 0x55), data: new Uint8Array([5]) };
  assert.equal(reasonOf(asTree([rawNode], rawNode as Blk)), "malformed_commit");
});

test("limits: size, depth, fan-out, block count and hard ceilings", () => {
  const big = plan({ keep: range(0, 120), create: [path(500)] });
  const frame = big.frame();
  assert.ok(run(frame).verified);
  assert.equal(reasonOf(run(frame, { limits: { maxFrameBytes: frame.length - 1 } })), "frame_too_large");
  assert.ok(run(frame, { limits: { maxFrameBytes: frame.length } }).verified);
  assert.equal(reasonOf(run(frame, { limits: { maxBlocksBytes: (big.body.blocks as Uint8Array).length - 1 } })), "blocks_too_large");
  assert.equal(reasonOf(run(frame, { limits: { maxBlocks: 3 } })), "too_many_blocks");
  assert.equal(reasonOf(run(frame, { limits: { maxMstDepth: 1 } })), "mst_too_deep");
  assert.equal(reasonOf(run(frame, { limits: { maxEntriesPerNode: 1 } })), "node_too_large");
  assert.equal(reasonOf(run(frame, { limits: { maxBlockBytes: 40 } })), "malformed_car");
  assert.ok(run(frame, { limits: { maxOps: 1 } }).verified);
  const two = mixed();
  assert.equal(reasonOf(run(two.frame(), { limits: { maxOps: 1 } })), "too_many_ops");
  for (const key of Object.keys(HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS) as Array<keyof typeof HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS>) {
    assert.equal(reasonOf(run(frame, { limits: { [key]: HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS[key] + 1 } })), "invalid_input", key);
    assert.equal(reasonOf(run(frame, { limits: { [key]: 0 } })), "invalid_input", key);
    assert.equal(reasonOf(run(frame, { limits: { [key]: 1.5 } })), "invalid_input", key);
  }
  assert.equal(reasonOf(run(frame, { limits: null })), "invalid_input");
  assert.ok(Object.isFrozen(DEFAULT_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS) && Object.isFrozen(HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS));
  // The spec's own hard limits are the ceilings.
  assert.equal(HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS.maxOps, 200);
  assert.equal(HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS.maxBlocksBytes, 2_000_000);
  assert.equal(HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS.maxBlockBytes, 1_000_000);
});

// --- Framing ----------------------------------------------------------------------------------------

test("framing: trailing bytes, missing payload, wrong shapes and non-canonical CBOR are refused", () => {
  const p = mixed();
  const frame = p.frame();
  assert.equal(reasonOf(run(concat(frame, new Uint8Array([0])))), "trailing_bytes");
  assert.equal(reasonOf(run(concat(frame, frame))), "trailing_bytes");
  assert.equal(reasonOf(run(encodeDagCbor({ op: 1, t: "#commit" }))), "malformed_frame");
  assert.equal(reasonOf(run(new Uint8Array())), "malformed_frame");
  assert.equal(reasonOf(run(frame.subarray(0, frame.length - 1))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor([1, 2]), encodeDagCbor(p.body)))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: 1, t: "#commit" }), encodeDagCbor([1])))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: "1", t: "#commit" }), encodeDagCbor(p.body)))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: 1 }), encodeDagCbor(p.body)))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: 1, t: 5 }), encodeDagCbor(p.body)))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: 1, t: "" }), encodeDagCbor(p.body)))), "malformed_frame");
  // A header with keys in the wrong order, then an indefinite length map, then a float.
  assert.equal(reasonOf(run(concat(Uint8Array.of(0xa2, 0x62, 0x6f, 0x70, 0x01, 0x61, 0x74, 0x67, 0x23, 0x63, 0x6f, 0x6d, 0x6d, 0x69, 0x74), encodeDagCbor(p.body)))), "malformed_frame");
  assert.equal(reasonOf(run(concat(Uint8Array.of(0xbf, 0x62, 0x6f, 0x70, 0x01, 0xff), encodeDagCbor(p.body)))), "malformed_frame");
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: 1, t: "#commit" }), Uint8Array.of(0xa1, 0x63, 0x73, 0x65, 0x71, 0xf9, 0x3c, 0x00)))), "malformed_frame");
  // Nesting beyond the decoder's depth limit.
  let deep: DagCborValue = 1;
  for (let i = 0; i < 100; i += 1) deep = [deep];
  assert.equal(reasonOf(run(frameOf({ ...p.body, extra: deep }))), "malformed_frame");
  assert.equal(reasonOf(run(frame, { frame: new Uint8Array(HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS.maxFrameBytes + 1) })), "frame_too_large");
});

test("event bodies must have the right shape", () => {
  const p = mixed();
  const body = (extra: Record<string, DagCborValue | undefined>) => {
    const out: Record<string, DagCborValue> = { ...p.body };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return reasonOf(run(frameOf(out)));
  };
  for (const key of ["seq", "repo", "rev", "commit", "tooBig", "blocks", "ops", "blobs", "time"]) assert.equal(body({ [key]: undefined }), "malformed_event", key);
  assert.equal(body({ seq: 0 }), "malformed_event");
  assert.equal(body({ seq: -4 }), "malformed_event");
  assert.equal(body({ seq: "5" }), "malformed_event");
  assert.equal(body({ repo: "did:nope" }), "malformed_event");
  assert.equal(body({ repo: 5 }), "malformed_event");
  assert.equal(body({ rev: "short" }), "malformed_event");
  assert.equal(body({ since: "short" }), "malformed_event");
  assert.equal(body({ since: 5 }), "malformed_event");
  assert.equal(body({ commit: "bafy" }), "malformed_event");
  assert.equal(body({ prevData: "bafy" }), "malformed_event");
  assert.equal(body({ tooBig: "no" }), "malformed_event");
  assert.equal(body({ tooBig: 0 }), "malformed_event");
  assert.equal(body({ blocks: "bytes" }), "malformed_event");
  assert.equal(body({ blobs: "none" }), "malformed_event");
  assert.equal(body({ time: "yesterday" }), "malformed_event");
  assert.equal(body({ time: 5 }), "malformed_event");
  assert.equal(body({ since: minutes(10) }), "since_not_before_rev");
  assert.equal(body({ since: minutes(20) }), "since_not_before_rev");
  assert.equal(body({ since: null }) !== "malformed_event", true);
  assert.equal(body({ since: undefined }) !== "malformed_event", true);
  assert.equal(body({ rev: minutes(60 * 24 * 365) }), "rev_mismatch");
  const future = plan({ keep: KEEP, rev: tid(Date.parse(NOW) + 10 * 60_000) });
  assert.equal(reasonOf(run(future.frame())), "future_commit");
  const nearFuture = plan({ keep: KEEP, rev: tid(Date.parse(NOW) + 2 * 60_000) });
  assert.ok(run(nearFuture.frame()).verified, "within the clock drift window");
});

test("sequence numbers: replays and going backwards are refused, gaps are fine, and state is not modified", () => {
  const p = plan({ keep: KEEP, create: [path(100)], seq: 100 });
  const frame = p.frame();
  const stream = Object.freeze({ lastSeq: 99 });
  const first = run(frame, { stream });
  assert.ok(first.verified && first.event === "commit");
  if (!first.verified || first.event !== "commit") return;
  assert.deepEqual(first.nextStream, { lastSeq: 100 });
  assert.notEqual(first.nextStream, stream);
  assert.deepEqual(stream, { lastSeq: 99 });
  assert.equal(reasonOf(run(frame, { stream: first.nextStream })), "seq_replayed");
  assert.equal(reasonOf(run(frame, { stream: { lastSeq: 101 } })), "seq_out_of_order");
  assert.equal(reasonOf(run(frame, { stream: { lastSeq: 9_007_199_254_740_990 } })), "seq_out_of_order");
  assert.ok(run(frame, { stream: { lastSeq: 1 } }).verified, "a gap is allowed");
  assert.ok(run(frame, { stream: {} }).verified && run(frame, { stream: undefined }).verified);
  for (const bad of [{ lastSeq: 0 }, { lastSeq: -1 }, { lastSeq: 1.5 }, { lastSeq: "1" }, null, 5]) assert.equal(reasonOf(run(frame, { stream: bad })), "invalid_input");
  // Order is checked on every event type, before any signature work.
  const identity = frameOf({ seq: 50, did: DID, time: "2026-11-28T19:10:00.000Z" }, "#identity");
  assert.equal(reasonOf(run(identity, { stream: { lastSeq: 50 } })), "seq_replayed");
  assert.equal(reasonOf(run(identity, { stream: { lastSeq: 60 } })), "seq_out_of_order");
});

test("stored account state: the rev has to rise and since and prevData have to match", () => {
  const p = plan({ keep: KEEP, create: [path(100)], rev: minutes(10), since: minutes(5) });
  const frame = p.frame();
  const good = Object.freeze({ rev: minutes(5), dataCid: p.before.rootCid.toString() });
  const chained = run(frame, { repo: good });
  assert.ok(chained.verified && chained.event === "commit" && chained.continuity === "chained");
  if (!chained.verified || chained.event !== "commit") return;
  assert.deepEqual(chained.nextRepo, { rev: minutes(10), dataCid: p.after.rootCid.toString() });
  assert.deepEqual(good, { rev: minutes(5), dataCid: p.before.rootCid.toString() });
  assert.equal(reasonOf(run(frame, { repo: chained.nextRepo })), "stale_rev");
  assert.equal(reasonOf(run(frame, { repo: { ...good, rev: minutes(4) } })), "since_mismatch");
  assert.equal(reasonOf(run(frame, { repo: { ...good, rev: minutes(11) } })), "stale_rev");
  assert.equal(reasonOf(run(frame, { repo: { ...good, dataCid: p.after.rootCid.toString() } })), "prev_data_state_mismatch");
  assert.equal(reasonOf(run(plan({ keep: KEEP, create: [path(100)], since: null }).frame(), { repo: good })), "since_mismatch");
  for (const bad of [{ rev: "x", dataCid: good.dataCid }, { rev: good.rev, dataCid: "x" }, { rev: good.rev }, null, "state"]) assert.equal(reasonOf(run(frame, { repo: bad })), "invalid_input");
  // The first commit of an account seen for the first time has no state to check, and says so.
  const unchained = run(frame);
  assert.ok(unchained.verified && unchained.event === "commit" && unchained.continuity === "unchained");
});

// --- tooBig, blobs, other event types ---------------------------------------------------------------

test("tooBig is never reported as verified", () => {
  const p = mixed();
  const result = run(frameOf({ ...p.body, tooBig: true }));
  assert.equal(result.verified, false);
  assert.equal(result.outcome, "unverifiable");
  if (result.outcome !== "unverifiable") return;
  assert.equal(result.reason, "too_big");
  assert.equal(result.did, DID);
  assert.deepEqual(result.nextStream, { lastSeq: 100 });
  assert.equal("proofType" in result, false);
  assert.equal(verifiedProofMaterialDigest(result), undefined);
  // Still a frame like any other: a bad shape is still refused, and so is a replay.
  assert.equal(reasonOf(run(frameOf({ ...p.body, tooBig: true, ops: "x" as never }))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ ...p.body, tooBig: true }), { stream: { lastSeq: 100 } })), "seq_replayed");
});

test("blobs are not part of the verified result", () => {
  const p = mixed();
  const blob = sha256Cid(new Uint8Array([1, 2, 3]), 0x55);
  const a = run(frameOf({ ...p.body, blobs: [blob, blob] }));
  const b = run(p.frame());
  assert.ok(a.verified && b.verified);
  if (!a.verified || !b.verified) return;
  assert.equal(JSON.stringify(a).includes(blob.toString()), false);
  assert.equal(verifiedProofMaterialDigest(a), verifiedProofMaterialDigest(b));
});

test("#identity and #account are checked for shape only and say so", () => {
  const time = "2026-11-28T19:10:00.000Z";
  const identity = run(frameOf({ seq: 7, did: DID, time, handle: "alice.example.com", extra: 1 }, "#identity"));
  assert.equal(identity.outcome, "shape_only");
  assert.equal(identity.verified, false);
  if (identity.outcome !== "shape_only") return;
  assert.deepEqual({ event: identity.event, handle: identity.handle, requiresRevalidation: identity.requiresRevalidation, seq: identity.seq }, { event: "identity", handle: "alice.example.com", requiresRevalidation: true, seq: 7 });
  assert.deepEqual(identity.nextStream, { lastSeq: 7 });
  const bare = run(frameOf({ seq: 8, did: DID, time }, "#identity"));
  assert.ok(bare.outcome === "shape_only" && bare.handle === undefined);
  const account = run(frameOf({ seq: 9, did: DID, time, active: false, status: "takendown" }, "#account"));
  assert.ok(account.outcome === "shape_only" && account.event === "account" && account.active === false && account.status === "takendown" && account.requiresRevalidation);
  assert.equal(account.verified, false);
  assert.equal("proofType" in account, false);
  assert.equal(verifiedProofMaterialDigest(account), undefined);
  // Shape problems and a different account are still refused.
  assert.equal(reasonOf(run(frameOf({ seq: 9, did: DID, time }, "#account"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 9, did: DID, time, active: "yes" }, "#account"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 9, did: DID, time, active: true, status: 5 as never }, "#account"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 9, did: DID, time, active: true, status: "a\u0000b" }, "#account"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 7, did: DID, time, handle: "a\nb" }, "#identity"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 7, did: DID, time, handle: "a".repeat(300) }, "#identity"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 7, did: "did:plc:someoneelse0000000000000", time }, "#identity"))), "event_did_mismatch");
  assert.equal(reasonOf(run(frameOf({ seq: 7, did: "nope", time }, "#identity"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf({ seq: 7, did: DID }, "#identity"))), "malformed_event");
  assert.deepEqual(inspectRecommendationAtprotoFirehoseFrame(frameOf({ seq: 7, did: DID, time }, "#identity")), { ok: true, kind: "identity", did: DID, seq: 7 });
});

test("#sync verifies the commit signature and nothing more", () => {
  const p = plan({ keep: KEEP });
  const only = car(p.signed.cid, [p.signed]);
  const body = { seq: 12, did: DID, time: "2026-11-28T19:10:00.000Z", rev: p.body.rev as string, blocks: only };
  const result = run(frameOf(body, "#sync"));
  assert.ok(result.verified && result.event === "sync", reasonOf(result));
  if (!result.verified || result.event !== "sync") return;
  assert.equal(result.dataCid, p.after.rootCid.toString());
  assert.equal(result.commitCid, p.signed.cid.toString());
  assert.deepEqual(result.nextRepo, { rev: p.body.rev, dataCid: p.after.rootCid.toString() });
  assert.equal("operations" in result, false);
  assert.equal("proofType" in result, false);
  assert.equal(reasonOf(run(frameOf({ ...body, rev: minutes(11) }, "#sync"))), "rev_mismatch");
  assert.equal(reasonOf(run(frameOf(body, "#sync"), { repo: { rev: p.body.rev as string, dataCid: p.after.rootCid.toString() } })), "stale_rev");
  assert.ok(run(frameOf(body, "#sync"), { repo: { rev: minutes(1), dataCid: p.before.rootCid.toString() } }).verified);
  assert.equal(reasonOf(run(frameOf(body, "#sync"), {}, signer())), "signature_mismatch");
  assert.equal(reasonOf(run(frameOf({ ...body, blocks: "x" as never }, "#sync"))), "malformed_event");
  const { rev: _rev, ...noRev } = body;
  assert.equal(reasonOf(run(frameOf(noRev, "#sync"))), "malformed_event");
  assert.equal(reasonOf(run(frameOf(body, "#sync"), { did: "did:plc:someoneelse0000000000000" })), "event_did_mismatch");
  const wrongDid = commit(S, p.after.rootCid, { rev: p.body.rev as string, did: "did:plc:someoneelse0000000000000" });
  assert.equal(reasonOf(run(frameOf({ ...body, blocks: car(wrongDid.cid, [wrongDid]) }, "#sync"))), "commit_did_mismatch");
  assert.equal(reasonOf(run(frameOf(body, "#sync"), { stream: { lastSeq: 12 } })), "seq_replayed");
});

test("unknown types and operations are unsupported, error frames are reported, nothing else is trusted", () => {
  const p = mixed();
  for (const t of ["#info", "#handle", "#migrate", "#tombstone", "#future", "commit", "#__proto__", "#constructor"]) {
    const result = run(frameOf({ seq: 1, anything: true }, t));
    assert.deepEqual({ verified: result.verified, outcome: result.outcome, reason: (result as { reason?: string }).reason }, { verified: false, outcome: "unsupported", reason: "unknown_type" }, t);
    assert.deepEqual(inspectRecommendationAtprotoFirehoseFrame(frameOf({ seq: 1 }, t)), { ok: true, kind: "unsupported" });
  }
  for (const op of [0, 2, -2, 99]) {
    const result = run(concat(encodeDagCbor({ op, t: "#commit" }), encodeDagCbor(p.body)));
    assert.deepEqual({ outcome: result.outcome, reason: (result as { reason?: string }).reason }, { outcome: "unsupported", reason: "unknown_operation" }, String(op));
  }
  // Unknown ones still have to be framed correctly.
  assert.equal(reasonOf(run(concat(encodeDagCbor({ op: 9, t: "#x" }), encodeDagCbor({}), new Uint8Array([0])))), "trailing_bytes");
  const err = run(concat(encodeDagCbor({ op: -1 }), encodeDagCbor({ error: "FutureCursor", message: "Cursor in the future." })));
  assert.deepEqual({ ...err }, { verified: false, outcome: "stream_error", error: "FutureCursor", message: "Cursor in the future.", closeConnection: true });
  assert.deepEqual({ ...run(concat(encodeDagCbor({ op: -1 }), encodeDagCbor({ error: "ConsumerTooSlow" }))) }, { verified: false, outcome: "stream_error", error: "ConsumerTooSlow", closeConnection: true });
  assert.deepEqual(inspectRecommendationAtprotoFirehoseFrame(concat(encodeDagCbor({ op: -1 }), encodeDagCbor({ error: "X" }))), { ok: true, kind: "error" });
  for (const payload of [{}, { error: "" }, { error: 5 }, { error: "a".repeat(129) }, { error: "a\u0000" }, { error: "A", message: 5 }, { error: "A", message: "x\u001b[31m" }]) {
    assert.equal(reasonOf(run(concat(encodeDagCbor({ op: -1 }), encodeDagCbor(payload as never)))), "malformed_event", JSON.stringify(payload));
  }
});

test("inspect never throws and refuses what verify refuses at the framing level", () => {
  const p = mixed();
  assert.deepEqual(inspectRecommendationAtprotoFirehoseFrame(p.frame()), { ok: true, kind: "commit", did: DID, seq: 100 });
  for (const junk of [null, undefined, 5, "x", [], new Uint8Array(), new Uint8Array(10), concat(p.frame(), new Uint8Array(1))]) {
    const result = inspectRecommendationAtprotoFirehoseFrame(junk as never);
    assert.equal(result.ok, false);
    observed.add((result as { reason: string }).reason === "invalid_input" ? "invalid_input" : (result as { reason: string }).reason);
  }
  assert.equal((inspectRecommendationAtprotoFirehoseFrame(p.frame(), { maxFrameBytes: 10 }) as { reason: string }).reason, "frame_too_large");
  assert.equal((inspectRecommendationAtprotoFirehoseFrame(p.frame(), { maxFrameBytes: 0 }) as { reason: string }).reason, "invalid_input");
  assert.equal((inspectRecommendationAtprotoFirehoseFrame(frameOf({ ...p.body, seq: 0 })) as { reason: string }).reason, "malformed_event");
});

// --- Caller-owned input -----------------------------------------------------------------------------

test("input fields are read once, and the frame is copied, so a getter cannot change what was checked", () => {
  const p = mixed();
  const frame = p.frame();
  const good: Record<string, unknown> = {
    frame,
    did: DID,
    didDocument: S.didDocument,
    now: NOW,
    stream: { lastSeq: 99 },
    repo: { rev: minutes(5), dataCid: p.before.rootCid.toString() },
    limits: { maxOps: 50 }
  };
  const bad: Record<string, unknown> = { frame: new Uint8Array(3), did: "did:plc:evil", didDocument: {}, now: "garbage", stream: { lastSeq: 10_000 }, repo: { rev: "x", dataCid: "y" }, limits: { maxOps: 1 } };
  const reads: Record<string, number> = {};
  const evil: Record<string, unknown> = {};
  for (const key of Object.keys(good)) {
    Object.defineProperty(evil, key, {
      enumerable: true,
      configurable: true,
      get() {
        reads[key] = (reads[key] ?? 0) + 1;
        if (key === "frame" && reads[key] === 1) {
          // The caller changes the bytes later, but the verifier has its own copy by then.
          queueMicrotask(() => frame.fill(0));
        }
        return reads[key] === 1 ? good[key] : bad[key];
      }
    });
  }
  const nested: Record<string, number> = {};
  const wrap = (name: string, value: Record<string, unknown>, other: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      Object.defineProperty(out, k, {
        enumerable: true,
        get() {
          nested[`${name}.${k}`] = (nested[`${name}.${k}`] ?? 0) + 1;
          return nested[`${name}.${k}`] === 1 ? value[k] : other[k];
        }
      });
    }
    return out;
  };
  Object.defineProperty(evil, "stream", { enumerable: true, configurable: true, get() { reads.stream = (reads.stream ?? 0) + 1; return wrap("stream", good.stream as Record<string, unknown>, bad.stream as Record<string, unknown>); } });
  Object.defineProperty(evil, "repo", { enumerable: true, configurable: true, get() { reads.repo = (reads.repo ?? 0) + 1; return wrap("repo", good.repo as Record<string, unknown>, bad.repo as Record<string, unknown>); } });
  Object.defineProperty(evil, "limits", { enumerable: true, configurable: true, get() { reads.limits = (reads.limits ?? 0) + 1; return wrap("limits", good.limits as Record<string, unknown>, bad.limits as Record<string, unknown>); } });
  const result = note(verifyRecommendationAtprotoFirehoseFrame(evil as never));
  assert.ok(result.verified && result.event === "commit", reasonOf(result));
  assert.deepEqual(reads, { frame: 1, did: 1, didDocument: 1, now: 1, stream: 1, repo: 1, limits: 1 });
  assert.deepEqual(nested, { "stream.lastSeq": 1, "repo.rev": 1, "repo.dataCid": 1, "limits.maxOps": 1 });
  if (result.verified && result.event === "commit") {
    assert.equal(result.verifiedAt, NOW);
    assert.equal(result.continuity, "chained");
  }
});

test("a Uint8Array that lies about its length is sized by its real bytes", () => {
  class Liar extends Uint8Array {
    override get length(): number {
      return 1;
    }
    override get byteLength(): number {
      return 1;
    }
  }
  const frame = mixed().frame();
  const liar = new Liar(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
  assert.equal(liar.length, 1);
  assert.equal(reasonOf(run(liar as Uint8Array, { limits: { maxFrameBytes: 100 } })), "frame_too_large");
  assert.ok(run(liar as Uint8Array).verified);
  assert.equal((inspectRecommendationAtprotoFirehoseFrame(liar as Uint8Array, { maxFrameBytes: 100 }) as { reason: string }).reason, "frame_too_large");
});

test("a Uint8Array subclass cannot change what is read by overriding its methods", () => {
  const frame = mixed().frame();
  const garbage = new Uint8Array(frame.length);
  class Sneaky extends Uint8Array {
    override subarray(): Uint8Array<ArrayBuffer> {
      return garbage as Uint8Array<ArrayBuffer>;
    }
    override slice(): Uint8Array<ArrayBuffer> {
      return garbage as Uint8Array<ArrayBuffer>;
    }
  }
  const sneaky = new Sneaky(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
  assert.ok(run(sneaky as Uint8Array).verified);
  assert.equal(inspectRecommendationAtprotoFirehoseFrame(sneaky as Uint8Array).ok, true);
});

test("bad parameters and garbage are refused without throwing", () => {
  const frame = mixed().frame();
  const base = { frame, did: DID, didDocument: S.didDocument, now: NOW };
  const go = (extra: Record<string, unknown>) => reasonOf(note(verifyRecommendationAtprotoFirehoseFrame({ ...base, ...extra } as never)));
  assert.equal(go({ frame: "bytes" }), "invalid_input");
  assert.equal(go({ frame: Array.from(frame) }), "invalid_input");
  assert.equal(go({ frame: undefined }), "invalid_input");
  assert.equal(go({ did: "nope" }), "invalid_input");
  assert.equal(go({ did: 5 }), "invalid_input");
  assert.equal(go({ did: `did:plc:${"a".repeat(2_100)}` }), "invalid_input");
  assert.equal(go({ now: "yesterday" }), "invalid_input");
  assert.equal(go({ now: undefined }), "invalid_input");
  for (const junk of [null, undefined, 5, "x", []]) assert.equal(verifyRecommendationAtprotoFirehoseFrame(junk as never).verified, false);
  assert.equal(reasonOf(note(verifyRecommendationAtprotoFirehoseFrame(null as never))), "invalid_input");
  const throwing = new Proxy({}, { get() { throw new Error("boom"); } });
  assert.equal(reasonOf(note(verifyRecommendationAtprotoFirehoseFrame(throwing as never))), "invalid_input");
  assert.ok(Object.isFrozen(verifyRecommendationAtprotoFirehoseFrame(null as never)));
});

// --- Registry and package surface -------------------------------------------------------------------

test("a verified commit is registered with a snapshot of what was verified, and lookalikes are not", () => {
  const a = run(plan({ keep: KEEP, create: [path(100)] }).frame());
  const b = run(plan({ keep: KEEP, create: [path(101)] }).frame());
  assert.ok(a.verified && b.verified);
  if (!a.verified || !b.verified || a.event !== "commit") return;
  const da = verifiedProofMaterialDigest(a);
  const db = verifiedProofMaterialDigest(b);
  assert.ok(da !== undefined && db !== undefined && da !== db);
  const again = plan({ keep: KEEP, create: [path(100)] }).frame();
  assert.equal(verifiedProofMaterialDigest(run(again)), verifiedProofMaterialDigest(run(again)), "the same commit digests the same");
  assert.equal(verifiedProofMaterialDigest({ ...a }), undefined);
  assert.equal(verifiedProofMaterialDigest(JSON.parse(JSON.stringify(a))), undefined);
  assert.equal(a.proofType, "atproto_firehose_commit");
  // A different sequence number is a different statement about the stream.
  const c = run(plan({ keep: KEEP, create: [path(100)], seq: 101 }).frame());
  assert.ok(c.verified);
  assert.notEqual(verifiedProofMaterialDigest(c), da);
  // #sync results have nothing to vouch for.
  const p = plan({ keep: KEEP });
  const sync = run(frameOf({ seq: 12, did: DID, time: "2026-11-28T19:10:00.000Z", rev: p.body.rev as string, blocks: car(p.signed.cid, [p.signed]) }, "#sync"));
  assert.ok(sync.verified);
  assert.equal(verifiedProofMaterialDigest(sync), undefined);
  // A commit alone is not attested, an operation has to be selected (see the proof attestation tests).
  const attested = createRecommendationProofAttestation({ proof: a, subjectId: "subject", sourceIds: ["source"], kind: "label", claim: "x", verifierId: "v" } as never);
  assert.deepEqual(attested, { issued: false, reason: "selection_required" });
});

test("the public entrypoint exports the firehose verifier", () => {
  assert.equal(publicApi.verifyRecommendationAtprotoFirehoseFrame, verifyRecommendationAtprotoFirehoseFrame);
  assert.equal(publicApi.inspectRecommendationAtprotoFirehoseFrame, inspectRecommendationAtprotoFirehoseFrame);
  assert.equal(publicApi.RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES, RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES);
  assert.equal(publicApi.DEFAULT_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS, DEFAULT_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS);
  assert.equal(publicApi.HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS, HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS);
});

test("every failure code in the list was produced by some test", () => {
  const never = RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES.filter((code) => !observed.has(code));
  assert.deepEqual(never, []);
  assert.equal(new Set(RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES).size, RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES.length);
});

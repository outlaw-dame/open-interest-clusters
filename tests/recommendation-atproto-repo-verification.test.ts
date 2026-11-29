import test from "node:test";
import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { CODEC_RAW, RepoCid, decodeDagCbor, sha256Cid, type DagCborValue } from "../src/recommendation/atproto-dag-cbor.js";
import { atprotoMstKeyHeight } from "../src/recommendation/atproto-repo-proof.js";
import {
  DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS,
  HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS,
  RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES,
  verifyRecommendationAtprotoRepo,
  type RecommendationAtprotoRepoVerificationInput,
  type RecommendationAtprotoRepoVerificationResult
} from "../src/recommendation/atproto-repo-verification.js";
import { createRecommendationProofAttestation } from "../src/recommendation/proof-attestation.js";
import { verifiedProofMaterialDigest } from "../src/recommendation/proof-registry.js";
import * as publicApi from "../src/index.js";
import {
  COLLECTION,
  DID,
  blk,
  buildRepoCar,
  buildMst,
  buildTree,
  car,
  commit,
  keyWithHeight,
  multikeyOf,
  rawBlk,
  signer,
  tid,
  varint,
  withKey,
  type Blk,
  type Signer
} from "./helpers/atproto-synthetic-repo.js";

// Inputs:
// - atproto-repo-full-vector.json is a real getRepo CAR (2380 bytes, 7 records) with its DID document,
//   fetched from the live network. @atproto/repo's verifyRepo listed the same records with the same
//   CIDs, in a scratch install that is not a dependency of this package. See tests/fixtures/README.md.
// - Everything marked "synthetic" is built here with node:crypto and the codec under test, following
//   the repository spec. It shows how bad structure is handled, not that the codec agrees with the
//   official one. The real vector does that part.
const REAL = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-repo-full-vector.json", import.meta.url), "utf8")) as {
  did: string;
  didDocument: unknown;
  commitCid: string;
  rev: string;
  carBase64: string;
  records: Array<{ path: string; cid: string }>;
};

const NOW = "2026-11-28T20:00:00.000Z";
const realBytes = () => new Uint8Array(Buffer.from(REAL.carBase64, "base64"));

// Every refusal is recorded here, and the last test checks that each failure code was seen at least once.
const observed = new Set<string>();
function note(result: RecommendationAtprotoRepoVerificationResult): RecommendationAtprotoRepoVerificationResult {
  observed.add(result.verified ? "verified" : result.reason);
  return result;
}
const reasonOf = (r: RecommendationAtprotoRepoVerificationResult) => (r.verified ? undefined : r.reason);

function realInput(overrides: Partial<RecommendationAtprotoRepoVerificationInput> = {}): RecommendationAtprotoRepoVerificationInput {
  return { car: realBytes(), did: REAL.did, didDocument: REAL.didDocument, now: NOW, ...overrides };
}
const verifyReal = (overrides: Partial<RecommendationAtprotoRepoVerificationInput> = {}) => note(verifyRecommendationAtprotoRepo(realInput(overrides)));

const S = signer();
function verifySynthetic(bytes: Uint8Array, overrides: Partial<RecommendationAtprotoRepoVerificationInput> = {}, s: Signer = S) {
  return note(verifyRecommendationAtprotoRepo({ car: bytes, did: DID, didDocument: s.didDocument, now: NOW, ...overrides }));
}
const manyPaths = (n: number, prefix = "k") => Array.from({ length: n }, (_, i) => `${COLLECTION}/${prefix}${i.toString().padStart(5, "0")}`);
const enumerate = (r: RecommendationAtprotoRepoVerificationResult) => (r.verified ? [...r.records()] : []);

// --- The real repo ----------------------------------------------------------------------------------

test("a real getRepo CAR verifies and lists the records the official library listed", () => {
  const result = verifyReal();
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal(result.proofType, "atproto_repo");
  assert.equal(result.did, REAL.did);
  assert.equal(result.keyType, "secp256k1");
  assert.equal(result.commitCid, REAL.commitCid);
  assert.equal(result.rev, REAL.rev);
  assert.equal(result.recordCount, 7);
  assert.equal(result.nodeCount, 3);
  assert.equal(result.unreferencedBlocks, 0);
  assert.equal(result.verifiedAt, NOW);
  assert.ok(Object.isFrozen(result));
  const listed = enumerate(result);
  assert.deepEqual(listed.map((r) => ({ path: r.path, cid: r.cid })), REAL.records);
  const profile = listed.find((r) => r.path === "app.bsky.actor.profile/self");
  assert.equal((profile?.record as { $type: string }).$type, "app.bsky.actor.profile");
  assert.equal(profile?.collection, "app.bsky.actor.profile");
  assert.equal(profile?.rkey, "self");
  assert.ok(listed.every((r) => Object.isFrozen(r) && Object.isFrozen(r.record)));
});

test("the enumeration can be run again and reads from a private copy of the CAR", () => {
  const bytes = realBytes();
  const result = verifyRecommendationAtprotoRepo(realInput({ car: bytes }));
  assert.ok(result.verified);
  const first = enumerate(result);
  bytes.fill(0);
  const second = enumerate(result);
  assert.deepEqual(second, first);
  assert.equal(second.length, 7);
  const iterator = (result as { records(): Iterator<unknown> }).records();
  iterator.next();
  assert.equal([...enumerate(result)].length, 7, "a half-read iterator does not disturb a new one");
});

test("every single byte of the real CAR matters: no one-byte corruption verifies", () => {
  const original = realBytes();
  let verified = 0;
  for (let i = 0; i < original.length; i += 1) {
    const copy = original.slice();
    copy[i] = (copy[i] as number) ^ 0x01;
    if (verifyReal({ car: copy }).verified) verified += 1;
  }
  assert.equal(verified, 0);
});

test("a CAR cut short at any point does not verify", () => {
  const original = realBytes();
  for (let cut = 0; cut < original.length; cut += 1) assert.equal(verifyReal({ car: original.slice(0, cut) }).verified, false);
  assert.equal(reasonOf(verifyReal({ car: original.slice(0, original.length - 5) })), "malformed_car");
});

test("the wrong DID, wrong key and wrong DID document are refused", () => {
  const other = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  assert.equal(reasonOf(verifyReal({ did: other, didDocument: { ...(REAL.didDocument as object), id: other } })), "commit_did_mismatch");
  assert.equal(reasonOf(verifyReal({ didDocument: { ...(REAL.didDocument as object), id: other } })), "did_mismatch");
  const wrong = signer();
  assert.equal(reasonOf(verifyReal({ didDocument: withKey(REAL.did, multikeyOf(createPublicKey(wrong.privateKey), "secp256k1")) })), "signature_mismatch");
});

test("DID document key problems are refused with their own reasons", () => {
  const doc = REAL.didDocument as { id: string; verificationMethod: Array<Record<string, unknown>> };
  const method = doc.verificationMethod[0] as Record<string, unknown>;
  assert.equal(reasonOf(verifyReal({ didDocument: { ...doc, verificationMethod: [{ ...method, id: `${REAL.did}#other` }] } })), "key_not_found");
  assert.equal(reasonOf(verifyReal({ didDocument: { ...doc, verificationMethod: [method, method] } })), "ambiguous_key");
  assert.equal(reasonOf(verifyReal({ didDocument: { ...doc, verificationMethod: [{ ...method, type: "JsonWebKey2020" }] } })), "unsupported_key_type");
  assert.equal(reasonOf(verifyReal({ didDocument: { ...doc, verificationMethod: [{ ...method, controller: "did:plc:somebodyelse000000000000" }] } })), "malformed_key");
});

// --- Synthetic repos that are fine ------------------------------------------------------------------

test("synthetic repo: 300 records across several layers verify on both curves, in key order", () => {
  for (const curve of ["secp256k1", "p256"] as const) {
    const s = signer(curve);
    const paths = manyPaths(300);
    const { bytes, repo } = buildRepoCar(s, paths);
    assert.ok(repo.nodes.length > 4, "the tree has more than one node per layer");
    assert.ok(Math.max(...paths.map(atprotoMstKeyHeight)) >= 2, "and at least three layers");
    const result = verifySynthetic(bytes, {}, s);
    assert.ok(result.verified);
    if (!result.verified) return;
    assert.equal(result.keyType, curve);
    assert.equal(result.recordCount, 300);
    assert.equal(result.nodeCount, repo.nodes.length);
    assert.deepEqual(enumerate(result).map((r) => r.path), [...paths].sort());
    assert.deepEqual(enumerate(result).map((r) => r.cid), [...paths].sort().map((p) => (repo.records.get(p) as Blk).cid.toString()));
  }
});

test("synthetic repo: empty repo verifies with no records", () => {
  const { bytes } = buildRepoCar(S, []);
  const result = verifySynthetic(bytes);
  assert.ok(result.verified);
  if (!result.verified) return;
  assert.equal(result.recordCount, 0);
  assert.equal(result.nodeCount, 1);
  assert.deepEqual(enumerate(result), []);
});

test("synthetic repo: 3000 records verify under the default limits", () => {
  const { bytes } = buildRepoCar(S, manyPaths(3000));
  const result = verifySynthetic(bytes);
  assert.ok(result.verified);
  if (result.verified) assert.equal(result.recordCount, 3000);
});

test("synthetic repo: two paths with the same record content share one block and both list", () => {
  const record = blk({ $type: COLLECTION, same: true });
  const a = keyWithHeight(0, "k00000", "kzzzzz");
  const b = keyWithHeight(0, a, "kzzzzz");
  const key = (rkey: string) => new TextEncoder().encode(`${COLLECTION}/${rkey}`);
  const node = blk({ l: null, e: [{ k: key(a), p: 0, t: null, v: record.cid }, { k: key(b), p: 0, t: null, v: record.cid }] });
  const signed = commit(S, node.cid);
  const result = verifySynthetic(car(signed.cid, [signed, node, record]));
  assert.ok(result.verified);
  if (!result.verified) return;
  assert.equal(result.recordCount, 2);
  assert.equal(result.unreferencedBlocks, 0);
  assert.deepEqual(enumerate(result).map((r) => r.cid), [record.cid.toString(), record.cid.toString()]);
});

test("synthetic repo: blocks the tree does not use are skipped and counted, or refused on request", () => {
  const { bytes, repo, commit: signed } = buildRepoCar(S, manyPaths(20));
  const stray = blk({ $type: COLLECTION, stray: true });
  const withStray = car(signed.cid, [signed, ...repo.nodes, ...repo.records.values(), stray]);
  const result = verifySynthetic(withStray);
  assert.ok(result.verified);
  if (!result.verified) return;
  assert.equal(result.unreferencedBlocks, 1);
  assert.equal(result.recordCount, 20);
  assert.ok(!enumerate(result).some((r) => r.cid === stray.cid.toString()));
  assert.equal(reasonOf(verifySynthetic(withStray, { rejectUnreferencedBlocks: true })), "unreferenced_blocks");
  assert.ok(verifySynthetic(bytes, { rejectUnreferencedBlocks: true }).verified);
});

test("synthetic repo: repeated blocks are tolerated, and still count against the block limit", () => {
  const { repo, commit: signed } = buildRepoCar(S, manyPaths(10));
  const blocks = [signed, ...repo.nodes, ...repo.records.values()];
  const repeated = car(signed.cid, [...blocks, blocks[2] as Blk, blocks[5] as Blk]);
  const result = verifySynthetic(repeated);
  assert.ok(result.verified);
  if (result.verified) assert.equal(result.unreferencedBlocks, 0);
  assert.equal(reasonOf(verifySynthetic(repeated, { limits: { maxBlocks: blocks.length + 1 } })), "too_many_blocks");
  assert.ok(verifySynthetic(repeated, { limits: { maxBlocks: blocks.length + 2 } }).verified);
});

// --- CAR level refusals -----------------------------------------------------------------------------

test("synthetic repo: bad CAR files are refused", () => {
  const { bytes, repo, commit: signed } = buildRepoCar(S, manyPaths(8));
  const blocks = [signed, ...repo.nodes, ...repo.records.values()];
  // A block whose CID does not match its bytes.
  const victim = blocks[3] as Blk;
  const wrongCid = car(signed.cid, blocks.map((b) => (b === victim ? { cid: sha256Cid(Uint8Array.of(9), 0x71), data: b.data } : b)));
  assert.equal(reasonOf(verifySynthetic(wrongCid)), "block_hash_mismatch");
  const tampered = car(signed.cid, blocks.map((b) => (b === victim ? { cid: b.cid, data: Uint8Array.from([...b.data.slice(0, -1), (b.data[b.data.length - 1] as number) ^ 1]) } : b)));
  assert.equal(reasonOf(verifySynthetic(tampered)), "block_hash_mismatch");
  // The root is not in the file.
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, blocks.slice(1)))), "commit_missing");
  // Two roots, no roots, version 2, extra header key.
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, blocks, [signed.cid, signed.cid]))), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, blocks, []))), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(Uint8Array.of(0))), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(new Uint8Array())), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(Uint8Array.from({ length: 64 }, (_, i) => i * 7))), "malformed_car");
  // The root CID is raw, not dag-cbor.
  const rawRoot = sha256Cid(signed.data, CODEC_RAW);
  assert.equal(reasonOf(verifySynthetic(car(rawRoot, [{ cid: rawRoot, data: signed.data }, ...blocks.slice(1)]))), "malformed_commit");
  // The varint that sizes a section: seven bytes cannot be a length, a padded zero is not shortest form, a huge one overruns the file.
  assert.equal(reasonOf(verifySynthetic(Uint8Array.from([...bytes, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]))), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(Uint8Array.from([...bytes, 0x80, 0x00]))), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(Uint8Array.from([...bytes, ...varint(2 ** 31), 1, 2, 3]))), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(Uint8Array.from([...bytes, 0x80]))), "malformed_car");
});

test("size limits: the CAR, the block count, the blocks and the other limits are enforced", () => {
  const { bytes, repo } = buildRepoCar(S, manyPaths(60));
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: { maxCarBytes: bytes.length - 1 } })), "car_too_large");
  assert.ok(verifySynthetic(bytes, { limits: { maxCarBytes: bytes.length } }).verified);
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: { maxBlocks: 5 } })), "too_many_blocks");
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: { maxBlockBytes: 10 } })), "malformed_car");
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: { maxRecords: 59 } })), "too_many_records");
  assert.ok(verifySynthetic(bytes, { limits: { maxRecords: 60 } }).verified);
  assert.ok(repo.nodes.length > 2);
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: { maxMstDepth: 1 } })), "mst_too_deep");
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: { maxEntriesPerNode: 1 } })), "node_too_large");
});

test("limits cannot be raised past the hard ceilings, and bad values are refused", () => {
  const { bytes } = buildRepoCar(S, manyPaths(3));
  for (const key of Object.keys(HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS) as Array<keyof typeof HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS>) {
    assert.ok(DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS[key] <= HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS[key], key);
    assert.equal(reasonOf(verifySynthetic(bytes, { limits: { [key]: HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS[key] + 1 } })), "invalid_input", key);
    assert.equal(reasonOf(verifySynthetic(bytes, { limits: { [key]: 0 } })), "invalid_input", key);
    assert.equal(reasonOf(verifySynthetic(bytes, { limits: { [key]: 1.5 } })), "invalid_input", key);
    assert.ok(verifySynthetic(bytes, { limits: { [key]: HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS[key] } }).verified, key);
  }
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: null as never })), "invalid_input");
  assert.equal(reasonOf(verifySynthetic(bytes, { limits: "big" as never })), "invalid_input");
  assert.ok(Object.isFrozen(DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS) && Object.isFrozen(HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS));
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
  const { bytes } = buildRepoCar(S, manyPaths(40));
  const liar = new Liar(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  assert.equal(liar.length, 1);
  assert.equal(reasonOf(verifySynthetic(liar, { limits: { maxCarBytes: 100 } })), "car_too_large");
  // Within the limit the real bytes are what gets checked.
  assert.ok(verifySynthetic(liar).verified);
});

// --- Commit refusals --------------------------------------------------------------------------------

test("synthetic repo: bad commits are refused with their own reasons", () => {
  const repo = buildMst(manyPaths(8));
  const run = (signed: Blk) => reasonOf(verifySynthetic(car(signed.cid, [signed, ...repo.nodes, ...repo.records.values()])));
  assert.equal(run(commit(S, repo.rootCid, { extra: 1 })), "malformed_commit");
  assert.equal(run(commit(S, repo.rootCid, { prev: undefined })), "malformed_commit");
  assert.equal(run(commit(S, repo.rootCid, { version: 2 })), "unsupported_commit_version");
  assert.equal(run(commit(S, repo.rootCid, { version: 4 })), "unsupported_commit_version");
  assert.equal(run(commit(S, repo.rootCid, { version: "3" })), "malformed_commit");
  assert.equal(run(commit(S, repo.rootCid, { rev: "not-a-tid" })), "malformed_commit");
  assert.equal(run(commit(S, repo.rootCid, { did: "did:plc:someoneelse0000000000000" })), "commit_did_mismatch");
  assert.equal(run(commit(S, repo.rootCid, { did: 5 })), "malformed_commit");
  assert.equal(run(commit(S, sha256Cid(Uint8Array.of(1), CODEC_RAW))), "malformed_commit");
  assert.equal(run(commit(S, repo.rootCid, { prev: repo.rootCid })), undefined, "a prev link is allowed");
  assert.equal(run(commit(S, repo.rootCid, {}, { sigBytes: new Uint8Array(10) })), "malformed_signature");
  assert.equal(run(commit(S, repo.rootCid, {}, { sigBytes: new Uint8Array(64) })), "signature_mismatch");
  assert.equal(run(commit(S, repo.rootCid, {}, { high: true })), "high_s_signature");
  assert.equal(run(commit(signer("p256"), repo.rootCid)), "signature_mismatch");
  const p256 = signer("p256");
  assert.equal(reasonOf(verifySynthetic(buildRepoCar(p256, manyPaths(4), {}).bytes, {}, p256)), undefined);
  const p256High = commit(p256, repo.rootCid, {}, { high: true });
  assert.equal(reasonOf(verifySynthetic(car(p256High.cid, [p256High, ...repo.nodes, ...repo.records.values()]), {}, p256)), "high_s_signature");
});

test("a commit signed over different data does not verify: the signature covers the data CID", () => {
  const a = buildMst(manyPaths(6));
  const b = buildMst(manyPaths(7));
  const signedForA = commit(S, a.rootCid);
  // Swap in B's data CID but keep A's signature.
  const forged = blk({ did: DID, version: 3, data: b.rootCid, rev: tid(Date.parse("2026-11-01T00:00:00Z")), prev: null, sig: sigOf(signedForA) });
  assert.equal(reasonOf(verifySynthetic(car(forged.cid, [forged, ...b.nodes, ...b.records.values()]))), "signature_mismatch");
});
function sigOf(b: Blk): Uint8Array {
  return (decodeDagCbor(b.data) as { sig: Uint8Array }).sig;
}

test("the commit's age is checked after its signature", () => {
  const { bytes } = buildRepoCar(S, manyPaths(3));
  // The synthetic commit is dated 2026-11-01.
  assert.ok(verifySynthetic(bytes).verified);
  assert.ok(verifySynthetic(bytes, { maxCommitAgeMs: 60 * 86_400_000 }).verified);
  assert.equal(reasonOf(verifySynthetic(bytes, { maxCommitAgeMs: 86_400_000 })), "stale_commit");
  assert.equal(reasonOf(verifySynthetic(bytes, { now: "2026-10-01T00:00:00Z" })), "future_commit");
  assert.ok(verifySynthetic(bytes, { now: "2026-10-31T23:56:00Z" }).verified, "five minutes of skew is allowed");
  const bad = buildRepoCar(S, manyPaths(3), {}).repo;
  const future = commit(S, bad.rootCid, { rev: tid(Date.parse("2026-12-30T00:00:00Z")) });
  assert.equal(reasonOf(verifySynthetic(car(future.cid, [future, ...bad.nodes, ...bad.records.values()]))), "future_commit");
});

// --- Tree refusals ----------------------------------------------------------------------------------

/** A tree and a car builder for it, with the blocks of a variant swapped in. */
function variant(rootNode: DagCborValue, extra: Blk[], dropRecords: string[] = []) {
  const tree = buildTree();
  const root = blk(rootNode);
  const signed = commit(S, root.cid);
  const records = [...tree.records.entries()].filter(([k]) => !dropRecords.includes(k)).map(([, v]) => v);
  return { tree, bytes: car(signed.cid, [signed, root, ...extra, ...records]) };
}
const full = (rkey: string) => new TextEncoder().encode(`${COLLECTION}/${rkey}`);

test("synthetic tree: the base shape verifies, and a missing node or record is refused", () => {
  const tree = buildTree();
  const signed = commit(S, tree.root.cid);
  const everything = [signed, ...tree.blocks];
  const ok = verifySynthetic(car(signed.cid, everything));
  assert.ok(ok.verified);
  if (ok.verified) assert.equal(ok.recordCount, 4);
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, everything.filter((b) => b !== tree.leafRight)))), "incomplete_repo");
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, everything.filter((b) => b !== tree.leafLeft)))), "incomplete_repo");
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, everything.filter((b) => b !== tree.root)))), "incomplete_repo");
  for (const record of tree.records.values()) assert.equal(reasonOf(verifySynthetic(car(signed.cid, everything.filter((b) => b !== record)))), "incomplete_repo");
});

test("synthetic tree: keys out of order are refused, inside a node and across nodes", () => {
  const { keys, leafLeft, leafRight, records } = buildTree();
  const rec = (k: string) => (records.get(k) as Blk).cid;
  // Across nodes: the children are swapped, so the left subtree holds keys above the node's own key.
  const swapped = variant({ l: leafRight.cid, e: [{ k: full(keys.mid), p: 0, t: leafLeft.cid, v: rec(keys.mid) }] }, [leafLeft, leafRight]);
  assert.equal(reasonOf(verifySynthetic(swapped.bytes)), "key_order");
  // Inside a node: the second entry sorts before the first.
  const backwards = blk({ l: null, e: [{ k: full(keys.high2), p: 0, t: null, v: rec(keys.high2) }, { k: full(keys.high1), p: 0, t: null, v: rec(keys.high1) }] });
  const inNode = variant({ l: leafLeft.cid, e: [{ k: full(keys.mid), p: 0, t: backwards.cid, v: rec(keys.mid) }] }, [leafLeft, backwards]);
  assert.equal(reasonOf(verifySynthetic(inNode.bytes)), "malformed_tree");
});

test("synthetic tree: depth lies are refused", () => {
  const { keys, leafLeft, leafRight, records } = buildTree();
  const rec = (k: string) => (records.get(k) as Blk).cid;
  const root0 = keyWithHeight(2, "k00000", "kzzzzz");
  const root0Rec = blk({ $type: COLLECTION, root: 2 });
  // A layer 2 node linking straight to a layer 0 node skips a layer.
  const skip = blk({ l: leafLeft.cid, e: [{ k: full(root0), p: 0, t: null, v: root0Rec.cid }] });
  const skipSigned = commit(S, skip.cid);
  assert.equal(reasonOf(verifySynthetic(car(skipSigned.cid, [skipSigned, skip, leafLeft, root0Rec, ...records.values()]))), "depth_mismatch");
  // A node mixing a layer 1 key with layer 0 keys.
  const mixed = blk({ l: null, e: [{ k: full(keys.low), p: 0, t: null, v: rec(keys.low) }, { k: full(keys.mid), p: 0, t: null, v: rec(keys.mid) }] });
  const mixedSigned = commit(S, mixed.cid);
  assert.equal(reasonOf(verifySynthetic(car(mixedSigned.cid, [mixedSigned, mixed, ...records.values()]))), "depth_mismatch");
  // A child that claims the same layer as its parent.
  const sameLayer = blk({ l: null, e: [{ k: full(keys.mid), p: 0, t: null, v: rec(keys.mid) }] });
  const other = keyWithHeight(1, keys.mid, "kzzzzz");
  const otherRec = blk({ $type: COLLECTION, other: 1 });
  const bigger = blk({ l: sameLayer.cid, e: [{ k: full(other), p: 0, t: null, v: otherRec.cid }] });
  const biggerSigned = commit(S, bigger.cid);
  assert.equal(reasonOf(verifySynthetic(car(biggerSigned.cid, [biggerSigned, bigger, sameLayer, otherRec, ...records.values()]))), "depth_mismatch");
  // A layer 0 node cannot have a child, not even an empty one.
  const emptyChild = blk({ l: null, e: [] });
  const leaf = blk({ l: emptyChild.cid, e: [{ k: full(keys.low), p: 0, t: null, v: rec(keys.low) }] });
  const leafSigned = commit(S, leaf.cid);
  assert.equal(reasonOf(verifySynthetic(car(leafSigned.cid, [leafSigned, leaf, emptyChild, ...records.values()]))), "depth_mismatch");
  const withRight = blk({ l: null, e: [{ k: full(keys.low), p: 0, t: leafRight.cid, v: rec(keys.low) }] });
  const withRightSigned = commit(S, withRight.cid);
  assert.equal(reasonOf(verifySynthetic(car(withRightSigned.cid, [withRightSigned, withRight, leafRight, ...records.values()]))), "depth_mismatch");
});

test("synthetic tree: empty nodes are only allowed as links in a chain that ends at entries", () => {
  const { keys, leafLeft, records } = buildTree();
  const rec = (k: string) => (records.get(k) as Blk).cid;
  const empty = blk({ l: null, e: [] });
  // An empty node that points nowhere, below the top.
  const dead = variant({ l: empty.cid, e: [{ k: full(keys.mid), p: 0, t: null, v: rec(keys.mid) }] }, [empty]);
  assert.equal(reasonOf(verifySynthetic(dead.bytes)), "malformed_tree");
  // The top of the tree is an empty node that only points down.
  const onlyLeft = blk({ l: leafLeft.cid, e: [] });
  const signed = commit(S, onlyLeft.cid);
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, [signed, onlyLeft, leafLeft, ...records.values()]))), "malformed_tree");
  // An empty intermediate node between two real layers is kept, as the spec requires, and verifies.
  const mid2 = keyWithHeight(2, "k00000", "kzzzzz");
  const mid2Rec = blk({ $type: COLLECTION, two: 1 });
  const chain = blk({ l: leafLeft.cid, e: [] });
  const top = blk({ l: chain.cid, e: [{ k: full(mid2), p: 0, t: null, v: mid2Rec.cid }] });
  const topSigned = commit(S, top.cid);
  const result = verifySynthetic(car(topSigned.cid, [topSigned, top, chain, leafLeft, mid2Rec, ...records.values()]));
  assert.ok(result.verified);
  if (result.verified) assert.equal(result.recordCount, 2);
});

test("synthetic tree: a subtree cannot be linked twice", () => {
  const { keys, leafLeft, records } = buildTree();
  const rec = (k: string) => (records.get(k) as Blk).cid;
  const twice = variant({ l: leafLeft.cid, e: [{ k: full(keys.mid), p: 0, t: leafLeft.cid, v: rec(keys.mid) }] }, [leafLeft]);
  assert.equal(reasonOf(verifySynthetic(twice.bytes)), "shared_node");
});

test("synthetic tree: a node with too many entries is refused, at the default and at a set limit", () => {
  const rkeys: string[] = [];
  for (let i = 0; rkeys.length < DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS.maxEntriesPerNode + 1; i += 1) {
    const rkey = `h${i.toString().padStart(5, "0")}`;
    if (atprotoMstKeyHeight(`${COLLECTION}/${rkey}`) === 0) rkeys.push(rkey);
  }
  const { bytes, repo } = buildRepoCar(S, rkeys.map((k) => `${COLLECTION}/${k}`));
  assert.equal(repo.nodes.length, 1);
  assert.equal(reasonOf(verifySynthetic(bytes)), "node_too_large");
  assert.ok(verifySynthetic(bytes, { limits: { maxEntriesPerNode: rkeys.length } }).verified);
});

test("synthetic tree: a key that is not collection/rkey is refused", () => {
  const record = blk({ $type: COLLECTION });
  const one = (key: Uint8Array) => {
    const node = blk({ l: null, e: [{ k: key, p: 0, t: null, v: record.cid }] });
    const signed = commit(S, node.cid);
    return reasonOf(verifySynthetic(car(signed.cid, [signed, node, record])));
  };
  const enc = (text: string) => new TextEncoder().encode(text);
  assert.equal(one(enc(`${COLLECTION}/a/b`)), "invalid_record_path");
  assert.equal(one(enc("justonesegment")), "invalid_record_path");
  assert.equal(one(enc(`nodots/abc`)), "invalid_record_path");
  assert.equal(one(enc(`${COLLECTION}/..`)), "invalid_record_path");
  assert.equal(one(enc(`${COLLECTION}/.`)), "invalid_record_path");
  assert.equal(one(enc(`${COLLECTION}/`)), "invalid_record_path");
  assert.equal(one(enc(`${COLLECTION}/white space`)), "invalid_record_path");
  assert.equal(one(enc(`${COLLECTION}/caf\u00e9`)), "invalid_record_path");
  assert.equal(one(enc(`/${COLLECTION}`)), "invalid_record_path");
  assert.equal(one(Uint8Array.from([...enc(`${COLLECTION}/`), 0xff, 0xfe])), "invalid_record_path");
  assert.equal(one(enc(`${"a".repeat(318)}.b.c/x`)), "invalid_record_path");
  assert.equal(one(enc(`${COLLECTION}/${"x".repeat(513)}`)), "invalid_record_path");
});

test("synthetic tree: records have to be DAG-CBOR maps that the JSON form can carry", () => {
  const rkey = keyWithHeight(0, "k00000", "kzzzzz");
  const withValue = (value: RepoCid, blocks: Blk[]) => {
    const node = blk({ l: null, e: [{ k: full(rkey), p: 0, t: null, v: value }] });
    const signed = commit(S, node.cid);
    return reasonOf(verifySynthetic(car(signed.cid, [signed, node, ...blocks])));
  };
  const good = blk({ $type: COLLECTION });
  assert.equal(withValue(good.cid, [good]), undefined);
  // The hash matches, but the CID says raw bytes.
  const rawCid = sha256Cid(good.data, CODEC_RAW);
  assert.equal(withValue(rawCid, [{ cid: rawCid, data: good.data }]), "malformed_record");
  // Not a map.
  const list = blk([1, 2, 3]);
  assert.equal(withValue(list.cid, [list]), "malformed_record");
  const text = blk("hello");
  assert.equal(withValue(text.cid, [text]), "malformed_record");
  // Bytes that are not DAG-CBOR at all.
  const garbage = rawBlk(Uint8Array.of(0xff, 0xff));
  assert.equal(withValue(garbage.cid, [garbage]), "malformed_record");
  // A map that would print the same as a CID or a byte string.
  const link = blk({ sneaky: { $link: "bafyfake" } });
  assert.equal(withValue(link.cid, [link]), "malformed_record");
  const bytes = blk({ sneaky: { $bytes: "AAAA" } });
  assert.equal(withValue(bytes.cid, [bytes]), "malformed_record");
  // The record is not in the CAR.
  assert.equal(withValue(good.cid, []), "incomplete_repo");
  // The commit's data link has to be dag-cbor, and so does every link between nodes.
  const leafRaw = sha256Cid(rawNodeData(), CODEC_RAW);
  const upper = keyWithHeight(1, "k00000", "kzzzzz");
  const parentOfRaw = blk({ l: leafRaw, e: [{ k: full(upper), p: 0, t: null, v: good.cid }] });
  const signedParent = commit(S, parentOfRaw.cid);
  assert.equal(reasonOf(verifySynthetic(car(signedParent.cid, [signedParent, parentOfRaw, good, { cid: leafRaw, data: rawNodeData() }]))), "malformed_tree");
  const rawNode = sha256Cid(good.data, CODEC_RAW);
  const signed = commit(S, rawNode);
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, [signed, { cid: rawNode, data: good.data }]))), "malformed_commit");
});

// A real layer 0 node, so that only its raw codec (and not an empty body) can make it unacceptable.
function rawNodeData(): Uint8Array {
  return buildTree().leafLeft.data;
}

test("synthetic tree: prefix compression cannot claim more than the previous key holds", () => {
  const { keys, records } = buildTree();
  const rec = (k: string) => (records.get(k) as Blk).cid;
  const one = (entries: DagCborValue[]) => {
    const node = blk({ l: null, e: entries });
    const signed = commit(S, node.cid);
    return reasonOf(verifySynthetic(car(signed.cid, [signed, node, ...records.values()])));
  };
  // The first entry has nothing before it to share with.
  assert.equal(one([{ k: full(keys.low).subarray(3), p: 3, t: null, v: rec(keys.low) }]), "malformed_tree");
  // The second claims more bytes than the first key has.
  const first = full(keys.high1);
  assert.equal(one([{ k: first, p: 0, t: null, v: rec(keys.high1) }, { k: full(keys.high2), p: first.length + 1, t: null, v: rec(keys.high2) }]), "malformed_tree");
  // A negative or fractional prefix is not an integer count.
  assert.equal(one([{ k: full(keys.low), p: -1, t: null, v: rec(keys.low) }]), "malformed_tree");
});

test("synthetic tree: a node block that is not a node is refused", () => {
  const junk = blk({ l: null, e: [], extra: 1 });
  const signed = commit(S, junk.cid);
  assert.equal(reasonOf(verifySynthetic(car(signed.cid, [signed, junk]))), "malformed_tree");
  const entryJunk = blk({ l: null, e: [{ k: new Uint8Array(), p: 0, t: null, v: junk.cid, extra: 1 }] });
  const signed2 = commit(S, entryJunk.cid);
  assert.equal(reasonOf(verifySynthetic(car(signed2.cid, [signed2, entryJunk]))), "malformed_tree");
  const notAMap = blk([1]);
  const signed3 = commit(S, notAMap.cid);
  assert.equal(reasonOf(verifySynthetic(car(signed3.cid, [signed3, notAMap]))), "malformed_tree");
});

// --- Caller-owned input -----------------------------------------------------------------------------

test("input fields are read once, so a getter cannot make the checked values differ from the used ones", () => {
  const { bytes } = buildRepoCar(S, manyPaths(12));
  const good = { car: bytes, did: DID, didDocument: S.didDocument, now: NOW, maxCommitAgeMs: 90 * 86_400_000, limits: { maxRecords: 100 }, rejectUnreferencedBlocks: true };
  const reads: Record<string, number> = {};
  const evil: Record<string, unknown> = {};
  const bad: Record<string, unknown> = { car: new Uint8Array(4), did: "did:plc:evil", didDocument: {}, now: "garbage", maxCommitAgeMs: 1, limits: { maxRecords: 1 }, rejectUnreferencedBlocks: "no" };
  for (const key of Object.keys(good) as Array<keyof typeof good>) {
    if (key === "limits") continue;
    Object.defineProperty(evil, key, {
      enumerable: true,
      get() {
        reads[key] = (reads[key] ?? 0) + 1;
        return reads[key] === 1 ? good[key] : bad[key];
      }
    });
  }
  const limitsReads: Record<string, number> = {};
  Object.defineProperty(evil, "limits", {
    enumerable: true,
    get() {
      reads.limits = (reads.limits ?? 0) + 1;
      if (reads.limits > 1) return bad.limits;
      const limits: Record<string, unknown> = {};
      Object.defineProperty(limits, "maxRecords", {
        enumerable: true,
        get() {
          limitsReads.maxRecords = (limitsReads.maxRecords ?? 0) + 1;
          return limitsReads.maxRecords === 1 ? 100 : 1;
        }
      });
      return limits;
    }
  });
  const result = note(verifyRecommendationAtprotoRepo(evil as never));
  assert.ok(result.verified, String(reasonOf(result)));
  if (!result.verified) return;
  assert.equal(result.did, DID);
  assert.equal(result.verifiedAt, NOW);
  assert.equal(result.recordCount, 12);
  assert.deepEqual(reads, { car: 1, did: 1, didDocument: 1, now: 1, maxCommitAgeMs: 1, limits: 1, rejectUnreferencedBlocks: 1 });
  assert.deepEqual(limitsReads, { maxRecords: 1 });
});

test("bad parameters and garbage are refused without throwing", () => {
  const { bytes } = buildRepoCar(S, manyPaths(2));
  const base = { car: bytes, did: DID, didDocument: S.didDocument, now: NOW };
  const run = (extra: Record<string, unknown>) => reasonOf(note(verifyRecommendationAtprotoRepo({ ...base, ...extra } as never)));
  assert.equal(run({ car: "bytes" }), "invalid_input");
  assert.equal(run({ car: Array.from(bytes) }), "invalid_input");
  assert.equal(run({ car: undefined }), "invalid_input");
  assert.equal(run({ did: "nope" }), "invalid_input");
  assert.equal(run({ did: 5 }), "invalid_input");
  assert.equal(run({ did: `did:plc:${"a".repeat(2_100)}` }), "invalid_input");
  assert.equal(run({ now: "yesterday" }), "invalid_input");
  assert.equal(run({ now: undefined }), "invalid_input");
  assert.equal(run({ maxCommitAgeMs: 0 }), "invalid_input");
  assert.equal(run({ maxCommitAgeMs: 1.5 }), "invalid_input");
  assert.equal(run({ maxCommitAgeMs: "1" }), "invalid_input");
  assert.equal(run({ rejectUnreferencedBlocks: "yes" }), "invalid_input");
  assert.equal(run({ didDocument: null }), "did_mismatch");
  for (const junk of [null, undefined, 5, "x", []]) {
    const result = verifyRecommendationAtprotoRepo(junk as never);
    assert.equal(result.verified, false);
  }
  assert.equal(reasonOf(note(verifyRecommendationAtprotoRepo(null as never))), "invalid_input");
  const throwing = new Proxy({}, { get() { throw new Error("boom"); } });
  assert.equal(reasonOf(note(verifyRecommendationAtprotoRepo(throwing as never))), "invalid_input");
  const refusal = verifyRecommendationAtprotoRepo(null as never);
  assert.ok(Object.isFrozen(refusal));
});

// --- Registry and package surface -------------------------------------------------------------------

test("a verified repo is registered with a digest of a bounded snapshot, and lookalikes are not", () => {
  const a = buildRepoCar(S, manyPaths(10)).bytes;
  const b = buildRepoCar(S, manyPaths(11)).bytes;
  const ra = verifySynthetic(a);
  const rb = verifySynthetic(b);
  assert.ok(ra.verified && rb.verified);
  if (!ra.verified || !rb.verified) return;
  const da = verifiedProofMaterialDigest(ra);
  const db = verifiedProofMaterialDigest(rb);
  assert.ok(da !== undefined && db !== undefined && da !== db);
  assert.equal(verifiedProofMaterialDigest(verifySynthetic(a)), da, "the same repo digests the same");
  assert.equal(verifiedProofMaterialDigest({ ...ra }), undefined);
  assert.equal(verifiedProofMaterialDigest(JSON.parse(JSON.stringify({ ...ra }))), undefined);
  assert.match(ra.recordsDigest, /^[0-9a-f]{64}$/u);
  assert.notEqual(ra.recordsDigest, rb.recordsDigest);
  // A whole result alone is not attested, a record has to be selected (see the proof attestation tests).
  const attestation = createRecommendationProofAttestation({ proof: ra, subjectId: "s", sourceIds: ["a"], kind: "k", claim: "c", verifierId: "v" } as never);
  assert.deepEqual(attestation, { issued: false, reason: "selection_required" });
});

test("the public entrypoint exports the verifier and its limits", () => {
  assert.equal(publicApi.verifyRecommendationAtprotoRepo, verifyRecommendationAtprotoRepo);
  assert.equal(publicApi.RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES, RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES);
  assert.equal(publicApi.DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS, DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS);
  assert.equal(publicApi.HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS, HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS);
});

test("every failure code the verifier can return was produced by a test above", () => {
  const missing = RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES.filter((code) => !observed.has(code));
  assert.deepEqual(missing, []);
  assert.ok(observed.has("verified"));
});

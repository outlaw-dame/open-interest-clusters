import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { decodeDagCborPrefix, encodeDagCbor, type DagCborValue } from "../src/recommendation/atproto-dag-cbor.js";
import { verifyRecommendationAtprotoFirehoseFrame } from "../src/recommendation/atproto-firehose-verification.js";
import { verifyRecommendationAtprotoRepoRecordProof } from "../src/recommendation/atproto-repo-proof.js";
import { verifyRecommendationAtprotoRepo } from "../src/recommendation/atproto-repo-verification.js";
import { recommendationEvidenceContentDigest } from "../src/recommendation/evidence-attestation.js";
import { createRecommendationProofAttestation, RECOMMENDATION_PROOF_ATTESTATION_REFUSALS } from "../src/recommendation/proof-attestation.js";
import { COLLECTION, DID, buildRepoCar, signer } from "./helpers/atproto-synthetic-repo.js";

// Attestations for one record of a verified whole repo, and for one operation of a verified firehose
// commit. Inputs are the real getRepo CAR and the real relay frames from tests/fixtures (see the README
// there), plus a synthetic repo for the cases that need a repo the caller can change.
const REPO = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-repo-full-vector.json", import.meta.url), "utf8")) as {
  did: string;
  didDocument: unknown;
  commitCid: string;
  rev: string;
  carBase64: string;
  records: Array<{ path: string; cid: string }>;
};
const FRAMES = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-firehose-frames.json", import.meta.url), "utf8")) as {
  capturedAt: string;
  frames: Array<{ name: string; did: string; rev: string; seq: number; didDocument: unknown; frameBase64: string; expectedCommit: string }>;
};

const NOW = "2026-11-28T20:00:00.000Z";
const base = { subjectId: "subject", sourceIds: ["source"], kind: "starter_pack_provenance" as const, claim: "record is in the signed repo", verifierId: "repo-check" };

const realCar = () => new Uint8Array(Buffer.from(REPO.carBase64, "base64"));
const verifyRepo = (car: Uint8Array = realCar()) => verifyRecommendationAtprotoRepo({ car, did: REPO.did, didDocument: REPO.didDocument, now: NOW });
function frameFor(name: string) {
  const f = FRAMES.frames.find((x) => x.name === name);
  assert.ok(f);
  return f;
}
const frameBytes = (name: string) => new Uint8Array(Buffer.from(frameFor(name).frameBase64, "base64"));
function verifyFrame(name: string, bytes: Uint8Array = frameBytes(name)) {
  const f = frameFor(name);
  return verifyRecommendationAtprotoFirehoseFrame({ frame: bytes, did: f.did, didDocument: f.didDocument, now: FRAMES.capturedAt });
}

const PROFILE = "app.bsky.actor.profile/self";
const profileCid = (REPO.records.find((r) => r.path === PROFILE) as { cid: string }).cid;

function repoRecordProof() {
  const proof = verifyRepo();
  assert.ok(proof.verified);
  return proof;
}

// --- Whole repo ---------------------------------------------------------------------------------------

test("a record of a verified whole repo is attested with a digest of that record's snapshot only", () => {
  const proof = repoRecordProof();
  const record = [...proof.records()].find((r) => r.path === PROFILE);
  assert.ok(record);
  const issued = createRecommendationProofAttestation({ ...base, proof, select: { path: PROFILE } });
  assert.equal(issued.issued, true);
  if (!issued.issued) return;
  const snapshot = { proofType: "atproto_repo", did: REPO.did, path: PROFILE, recordCid: profileCid, rev: REPO.rev, commitCid: REPO.commitCid, record: record.record };
  assert.equal(issued.attestation.contentDigest, recommendationEvidenceContentDigest(snapshot));
  assert.equal(issued.attestation.mechanism, "protocol_signature");
  assert.equal(issued.attestation.verifiedAt, NOW);
  // Not the digest of the whole repo's material.
  const another = createRecommendationProofAttestation({ ...base, proof, select: { path: REPO.records[1]!.path } });
  assert.ok(another.issued);
  if (another.issued) assert.notEqual(another.attestation.contentDigest, issued.attestation.contentDigest);
  // The same evidence passes, evidence for another record or a changed value does not.
  assert.equal(createRecommendationProofAttestation({ ...base, proof, select: { path: PROFILE }, evidence: snapshot }).issued, true);
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select: { path: PROFILE }, evidence: { ...snapshot, path: REPO.records[1]!.path } }), { issued: false, reason: "evidence_mismatch" });
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select: { path: PROFILE }, evidence: { ...snapshot, rev: "3kdsdvchr2s24" } }), { issued: false, reason: "evidence_mismatch" });
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select: { path: PROFILE }, evidence: { ...snapshot, record: { other: 1 } } }), { issued: false, reason: "evidence_mismatch" });
});

test("a whole repo needs a selected record, and a path the repo does not hold is refused as absent", () => {
  const proof = repoRecordProof();
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof }), { issued: false, reason: "selection_required" });
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select: { path: "app.bsky.actor.profile/other" } }), { issued: false, reason: "record_absent" });
  assert.ok(RECOMMENDATION_PROOF_ATTESTATION_REFUSALS.includes("selection_required"));
  // Paths that are not collection/rkey are refused before any lookup.
  for (const path of ["", "self", "a/b/c", "app.bsky.actor.profile/", "../x", "app.bsky.actor.profile/..", " app.bsky.actor.profile/self", "app.bsky.actor.profile/self\n"]) {
    assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select: { path } }), { issued: false, reason: "invalid_attestation_input" }, JSON.stringify(path));
  }
  for (const select of [null, "app.bsky.actor.profile/self", 5, [], { path: 5 }, {}, { path: null }]) {
    assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select } as never), { issued: false, reason: "invalid_attestation_input" }, JSON.stringify(select));
  }
});

test("selecting a record is only for proofs that cover many, and a single-record proof behaves as before", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-repo-proof-vectors.json", import.meta.url), "utf8")) as {
    did: string;
    didDocument: unknown;
    present: { carBase64: string; collection: string; rkey: string };
  };
  const one = verifyRecommendationAtprotoRepoRecordProof({
    car: new Uint8Array(Buffer.from(fixture.present.carBase64, "base64")),
    did: fixture.did,
    collection: fixture.present.collection,
    rkey: fixture.present.rkey,
    didDocument: fixture.didDocument,
    now: NOW
  });
  assert.equal(createRecommendationProofAttestation({ ...base, proof: one }).issued, true);
  // A select on a proof that covers one record is refused rather than quietly ignored.
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: one, select: { path: `${fixture.present.collection}/${fixture.present.rkey}` } }), { issued: false, reason: "invalid_attestation_input" });
});

test("lookalikes, spread copies, structured clones and JSON copies of a verified repo are refused", () => {
  const proof = repoRecordProof();
  const select = { path: PROFILE };
  for (const fake of [
    { ...proof },
    JSON.parse(JSON.stringify(proof)),
    structuredClone({ ...proof, records: undefined }),
    Object.create(proof),
    Object.freeze({ verified: true, proofType: "atproto_repo", did: REPO.did, verifiedAt: NOW, records: proof.records })
  ]) {
    assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: fake, select }), { issued: false, reason: "not_a_verified_proof" });
  }
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: { verified: false, reason: "invalid_input" }, select }), { issued: false, reason: "not_a_verified_proof" });
});

test("changing the CAR bytes or the input after verification does not change what is attested", () => {
  const s = signer();
  const built = buildRepoCar(s, [`${COLLECTION}/a`, `${COLLECTION}/b`, `${COLLECTION}/c`]);
  const bytes = built.bytes;
  const input = { car: bytes, did: DID, didDocument: structuredClone(s.didDocument) as { id: string }, now: NOW };
  const proof = verifyRecommendationAtprotoRepo(input);
  assert.ok(proof.verified);
  if (!proof.verified) return;
  const select = { path: `${COLLECTION}/b` };
  const before = createRecommendationProofAttestation({ ...base, proof, select });
  assert.ok(before.issued);
  // Overwrite the caller's CAR, swap the document and the identifiers.
  bytes.fill(0);
  input.didDocument.id = "did:plc:someoneelse";
  input.did = "did:plc:someoneelse";
  input.now = "2030-01-01T00:00:00.000Z";
  const after = createRecommendationProofAttestation({ ...base, proof, select });
  assert.deepEqual(after, before);
  // And the same for the select object: changing it after the call has no effect on what was issued.
  const mutable = { path: `${COLLECTION}/a` };
  const first = createRecommendationProofAttestation({ ...base, proof, select: mutable });
  mutable.path = `${COLLECTION}/c`;
  const second = createRecommendationProofAttestation({ ...base, proof, select: { path: `${COLLECTION}/a` } });
  assert.deepEqual(first, second);
});

test("the path is read once, so a getter that changes its answer cannot split the checks from the digest", () => {
  const proof = repoRecordProof();
  let reads = 0;
  const select = {
    get path() {
      reads += 1;
      return reads === 1 ? PROFILE : REPO.records[1]!.path;
    }
  };
  const issued = createRecommendationProofAttestation({ ...base, proof, select });
  const expected = createRecommendationProofAttestation({ ...base, proof, select: { path: PROFILE } });
  assert.equal(reads, 1);
  assert.deepEqual(issued, expected);
});

test("a record digest is the same however often it is asked for, and tracks the record's value", () => {
  const s = signer();
  const a = buildRepoCar(s, [`${COLLECTION}/a`, `${COLLECTION}/b`]);
  const pa = verifyRecommendationAtprotoRepo({ car: a.bytes, did: DID, didDocument: s.didDocument, now: NOW });
  assert.ok(pa.verified);
  if (!pa.verified) return;
  const one = createRecommendationProofAttestation({ ...base, proof: pa, select: { path: `${COLLECTION}/a` } });
  const two = createRecommendationProofAttestation({ ...base, proof: pa, select: { path: `${COLLECTION}/a` } });
  assert.deepEqual(one, two);
  // The result does not expose the snapshot, so it cannot be edited through it.
  assert.equal(Object.hasOwn(pa, "select"), false);
  assert.throws(() => {
    "use strict";
    (pa as unknown as { recordsDigest: string }).recordsDigest = "x";
  });
});

// --- Firehose commit ----------------------------------------------------------------------------------

test("an operation of a verified firehose commit is attested with a digest of that operation's snapshot", () => {
  const f = frameFor("update");
  const proof = verifyFrame("update");
  assert.ok(proof.verified && proof.event === "commit");
  if (!proof.verified || proof.event !== "commit") return;
  const op = proof.operations[0]!;
  const issued = createRecommendationProofAttestation({ ...base, proof, select: { path: op.path } });
  assert.ok(issued.issued);
  if (!issued.issued) return;
  const snapshot = { proofType: "atproto_firehose_commit", did: f.did, action: "update", continuity: "unchained", path: op.path, recordCid: op.cid, rev: f.rev, commitCid: f.expectedCommit, record: op.record };
  assert.equal(issued.attestation.contentDigest, recommendationEvidenceContentDigest(snapshot));
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select: { path: op.path }, evidence: { ...snapshot, action: "create" } }), { issued: false, reason: "evidence_mismatch" });
  assert.equal(createRecommendationProofAttestation({ ...base, proof, select: { path: op.path }, evidence: snapshot }).issued, true);
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof }), { issued: false, reason: "selection_required" });
});

test("the attestation of a firehose operation says whether the commit was chained to stored repo state", () => {
  const f = frameFor("update");
  const unchained = verifyFrame("update");
  assert.ok(unchained.verified && unchained.event === "commit" && unchained.continuity === "unchained");
  if (!unchained.verified || unchained.event !== "commit") return;
  assert.ok(unchained.since !== null && unchained.prevDataCid !== null);
  const chained = verifyRecommendationAtprotoFirehoseFrame({
    frame: frameBytes("update"), did: f.did, didDocument: f.didDocument, now: FRAMES.capturedAt,
    repo: { rev: unchained.since as string, dataCid: unchained.prevDataCid as string }
  });
  assert.ok(chained.verified && chained.event === "commit" && chained.continuity === "chained");
  if (!chained.verified || chained.event !== "commit") return;
  const path = unchained.operations[0]!.path;
  const a = createRecommendationProofAttestation({ ...base, proof: unchained, select: { path } });
  const b = createRecommendationProofAttestation({ ...base, proof: chained, select: { path } });
  assert.ok(a.issued && b.issued);
  if (a.issued && b.issued) assert.notEqual(a.attestation.contentDigest, b.attestation.contentDigest);
});

test("a firehose commit refuses a path outside the commit and a delete, which holds no record to vouch for", () => {
  const created = verifyFrame("create");
  assert.ok(created.verified);
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: created, select: { path: "app.bsky.feed.like/3n3gdg4khh42u" } }), { issued: false, reason: "record_absent" });
  const mixed = verifyFrame("delete_and_create");
  assert.ok(mixed.verified && mixed.event === "commit");
  if (!mixed.verified || mixed.event !== "commit") return;
  const del = mixed.operations.find((o) => o.action === "delete")!;
  const create = mixed.operations.find((o) => o.action === "create")!;
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: mixed, select: { path: del.path } }), { issued: false, reason: "record_absent" });
  assert.equal(createRecommendationProofAttestation({ ...base, proof: mixed, select: { path: create.path } }).issued, true);
  const onlyDelete = verifyFrame("delete");
  assert.ok(onlyDelete.verified && onlyDelete.event === "commit");
  if (onlyDelete.verified && onlyDelete.event === "commit") {
    assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: onlyDelete, select: { path: onlyDelete.operations[0]!.path } }), { issued: false, reason: "record_absent" });
  }
});

test("the record of a different operation or commit is not accepted as evidence", () => {
  const a = verifyFrame("create");
  const b = verifyFrame("update");
  assert.ok(a.verified && b.verified && a.event === "commit" && b.event === "commit");
  if (!a.verified || !b.verified || a.event !== "commit" || b.event !== "commit") return;
  const issuedA = createRecommendationProofAttestation({ ...base, proof: a, select: { path: a.operations[0]!.path } });
  const issuedB = createRecommendationProofAttestation({ ...base, proof: b, select: { path: b.operations[0]!.path } });
  assert.ok(issuedA.issued && issuedB.issued);
  if (!issuedA.issued || !issuedB.issued) return;
  assert.notEqual(issuedA.attestation.contentDigest, issuedB.attestation.contentDigest);
  // Result b cannot be asked about a's path.
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: b, select: { path: a.operations[0]!.path } }), { issued: false, reason: "record_absent" });
});

test("lookalikes and copies of a verified firehose commit are refused", () => {
  const proof = verifyFrame("create");
  assert.ok(proof.verified && proof.event === "commit");
  if (!proof.verified || proof.event !== "commit") return;
  const select = { path: proof.operations[0]!.path };
  for (const fake of [{ ...proof }, JSON.parse(JSON.stringify(proof)), structuredClone(proof), Object.create(proof)]) {
    assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: fake, select }), { issued: false, reason: "not_a_verified_proof" });
  }
});

test("changing the frame bytes after verification does not change what is attested", () => {
  const bytes = frameBytes("create");
  const proof = verifyFrame("create", bytes);
  assert.ok(proof.verified && proof.event === "commit");
  if (!proof.verified || proof.event !== "commit") return;
  const select = { path: proof.operations[0]!.path };
  const before = createRecommendationProofAttestation({ ...base, proof, select });
  assert.ok(before.issued);
  bytes.fill(0);
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof, select }), before);
});

test("a frame that is not verified (tooBig, #sync, refused) cannot be attested", () => {
  const original = frameBytes("create");
  const header = decodeDagCborPrefix(original);
  const body = decodeDagCborPrefix(original.subarray(header.end));
  const tooBigBody = { ...(body.value as Record<string, DagCborValue>), tooBig: true };
  const headerBytes = encodeDagCbor(header.value);
  const bodyBytes = encodeDagCbor(tooBigBody);
  const tooBig = new Uint8Array(headerBytes.length + bodyBytes.length);
  tooBig.set(headerBytes, 0);
  tooBig.set(bodyBytes, headerBytes.length);
  const result = verifyFrame("create", tooBig);
  assert.equal(result.verified, false);
  assert.equal(result.outcome, "unverifiable");
  const select = { path: "app.bsky.feed.like/3n3gdg4khh42t" };
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: result, select }), { issued: false, reason: "not_a_verified_proof" });
  const flipped = original.slice();
  flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
  const refused = verifyFrame("create", flipped);
  assert.equal(refused.verified, false);
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: refused, select }), { issued: false, reason: "not_a_verified_proof" });
});

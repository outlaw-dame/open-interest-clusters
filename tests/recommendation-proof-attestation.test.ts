import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  createRecommendationEvidenceAttestation,
  createRecommendationProofAttestation,
  evaluateRecommendationEvidenceAttestation,
  normalizeRecommendationEvidenceVerificationOptions,
  recommendationEvidenceAttestationSourceIds,
  recommendationEvidenceContentDigest,
  verifyRecommendationAtprotoRepoRecordProof,
  verifyRecommendationHttpMessageSignature,
  verifyRecommendationObjectIntegrityProof,
  type RecommendationHttpSignatureMessage
} from "../src/index.js";
import { verifyRecommendationEvidence } from "../src/recommendation/evidence-verifier.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf8")) as any;
const REPO = fixture("atproto-repo-proof-vectors.json");
const W3C = fixture("data-integrity-eddsa-jcs-2022-vectors.json");

const SUBJECT = "user-123";
const NOW = "2026-11-28T20:00:00.000Z";
const CREATED = Math.floor(Date.parse(NOW) / 1000) - 10;

// A body whose digest the signature covers. The evidence handed to the verifier hook is parsed from it.
const BODY_TEXT = JSON.stringify({ setSourceId: "set:example/1", kind: "member_consent_revoked" });
const BODY = new TextEncoder().encode(BODY_TEXT);
const DIGEST_HEADER = `sha-256=:${createHash("sha256").update(BODY).digest("base64")}:`;
const EVIDENCE = JSON.parse(BODY_TEXT) as Record<string, unknown>;

const keys = generateKeyPairSync("ed25519");

function signedPost(options: { coverDigest?: boolean; expires?: number; body?: Uint8Array; keyId?: string } = {}): RecommendationHttpSignatureMessage {
  const ids = options.coverDigest === false ? ['"@method"', '"@authority"'] : ['"@method"', '"@authority"', '"content-digest"'];
  const values: Record<string, string> = { '"@method"': "POST", '"@authority"': "example.com", '"content-digest"': DIGEST_HEADER };
  const params = `(${ids.join(" ")});created=${CREATED};keyid="${options.keyId ?? "k1"}"${options.expires === undefined ? "" : `;expires=${options.expires}`}`;
  const base = [...ids.map((id) => `${id}: ${values[id]}`), `"@signature-params": ${params}`].join("\n");
  const signature = sign(null, Buffer.from(base), keys.privateKey).toString("base64");
  return {
    kind: "request", method: "POST", url: "https://example.com/inbox",
    headers: [["Host", "example.com"], ["Content-Digest", DIGEST_HEADER], ["Signature-Input", `s=${params}`], ["Signature", `s=:${signature}:`]],
    body: options.body ?? BODY
  };
}

const httpPolicy = (extra: Record<string, unknown> = {}) => ({
  now: NOW,
  standards: ["rfc9421" as const],
  requiredComponents: { rfc9421: ["@method", "content-digest"] },
  requireBodyDigest: true,
  resolveKey: () => ({ key: keys.publicKey }),
  ...extra
});

function input(proof: unknown, overrides: Record<string, unknown> = {}) {
  return {
    proof, subjectId: SUBJECT, sourceIds: recommendationEvidenceAttestationSourceIds("lifecycle_event", EVIDENCE),
    kind: "lifecycle_event" as const, claim: "signed delivery from the set owner", verifierId: "proof-check", evidence: EVIDENCE, ...overrides
  };
}

const requirement = (extra: Record<string, unknown> = {}) => ({
  subjectId: SUBJECT, sourceIds: ["set:example/1"], kind: "lifecycle_event" as const, now: NOW,
  requiredProof: "signature" as const, minimumAuthority: "protocol_native" as const,
  contentDigest: recommendationEvidenceContentDigest(EVIDENCE), ...extra
});

// --- Issuing from verified proofs ---------------------------------------------------------------

test("a verified HTTP signature with a matching body digest yields a signature-class attestation", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  assert.equal(proof.verified, true);
  const issued = createRecommendationProofAttestation(input(proof));
  assert.equal(issued.issued, true);
  if (!issued.issued) return;
  const a = issued.attestation;
  assert.equal(a.mechanism, "protocol_signature");
  assert.equal(a.proof, "signature");
  assert.equal(a.authority, "protocol_native");
  assert.equal(a.verifiedAt, NOW);
  assert.equal(a.contentDigest, recommendationEvidenceContentDigest(EVIDENCE));
  assert.equal(a.expiresAt, undefined);
  assert.deepEqual(evaluateRecommendationEvidenceAttestation(a, requirement()), { verified: true });
  // The attestation is for this content only.
  assert.equal((evaluateRecommendationEvidenceAttestation(a, requirement({ contentDigest: recommendationEvidenceContentDigest({ ...EVIDENCE, kind: "other" }) })) as { reason: string }).reason, "digest_mismatch");
});

test("an attestation from a verified proof satisfies a signature-only policy through the evidence hook", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  const issued = createRecommendationProofAttestation(input(proof));
  assert.equal(issued.issued, true);
  if (!issued.issued) return;
  const verifier = normalizeRecommendationEvidenceVerificationOptions({ minimumAttestation: "signature" });
  const ok = await verifyRecommendationEvidence(verifier, [EVIDENCE], "lifecycle_event", SUBJECT, NOW, undefined, [issued.attestation]);
  assert.equal(ok.evidenceVerification, "verified");
  assert.deepEqual([...ok.verifiedKinds], ["lifecycle_event"]);
  // Without the attestation, the same evidence is refused.
  await assert.rejects(verifyRecommendationEvidence(verifier, [EVIDENCE], "lifecycle_event", SUBJECT, NOW, undefined, []));
  // Other evidence, another subject and a later clock are refused too.
  await assert.rejects(verifyRecommendationEvidence(verifier, [{ ...EVIDENCE, kind: "x" }], "lifecycle_event", SUBJECT, NOW, undefined, [issued.attestation]));
  await assert.rejects(verifyRecommendationEvidence(verifier, [EVIDENCE], "lifecycle_event", "someone-else", NOW, undefined, [issued.attestation]));
  await assert.rejects(verifyRecommendationEvidence(verifier, [EVIDENCE], "lifecycle_event", SUBJECT, "2026-11-28T21:00:00.000Z", undefined, [issued.attestation]));
});

test("the attestation expires when the signature does", async () => {
  const expires = CREATED + 120;
  const proof = await verifyRecommendationHttpMessageSignature(signedPost({ expires }), httpPolicy());
  const issued = createRecommendationProofAttestation(input(proof));
  assert.equal(issued.issued, true);
  if (!issued.issued) return;
  assert.equal(issued.attestation.expiresAt, new Date(expires * 1000).toISOString());
  assert.equal((evaluateRecommendationEvidenceAttestation(issued.attestation, requirement({ now: new Date((expires + 5) * 1000).toISOString() })) as { reason: string }).reason, "attestation_expired");
});

test("a signature that covers no body digest is not enough", async () => {
  const headersOnly = await verifyRecommendationHttpMessageSignature(signedPost({ coverDigest: false }), httpPolicy({ requiredComponents: { rfc9421: ["@method"] }, requireBodyDigest: false }));
  assert.equal(headersOnly.verified, true);
  assert.deepEqual(createRecommendationProofAttestation(input(headersOnly)), { issued: false, reason: "body_not_bound" });
  const noBody = signedPost();
  delete (noBody as { body?: Uint8Array }).body;
  const unbound = await verifyRecommendationHttpMessageSignature(noBody, httpPolicy({ requireBodyDigest: false }));
  assert.equal(unbound.verified, true);
  assert.deepEqual(createRecommendationProofAttestation(input(unbound)), { issued: false, reason: "body_not_bound" });
});

test("evidence can be left out: the attestation then binds the verified body", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  const issued = createRecommendationProofAttestation(input(proof, { evidence: undefined }));
  assert.equal(issued.issued && issued.attestation.contentDigest, recommendationEvidenceContentDigest(EVIDENCE));
  // Key order and spacing in the signed body do not matter, since the digest is over the parsed value.
  const reordered = createRecommendationProofAttestation(input(proof, { evidence: { kind: "member_consent_revoked", setSourceId: "set:example/1" } }));
  assert.equal(reordered.issued, true);
});

test("evidence that is not what the signature covered is refused, whatever else is claimed", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  assert.equal(proof.verified, true);
  const different: unknown[] = [
    { totally: "different" },
    { ...EVIDENCE, kind: "member_consent_granted" },
    { ...EVIDENCE, extra: true },
    { setSourceId: "set:example/1" },
    [EVIDENCE],
    "member_consent_revoked",
    null
  ];
  for (const evidence of different) {
    assert.deepEqual(createRecommendationProofAttestation(input(proof, { evidence })), { issued: false, reason: "evidence_mismatch" }, JSON.stringify(evidence));
  }
  // Content that cannot be digested at all is an input problem, not a mismatch.
  assert.deepEqual(createRecommendationProofAttestation(input(proof, { evidence: { a: undefined } })), { issued: false, reason: "invalid_attestation_input" });
  // The same verified result still issues for the evidence it covered.
  assert.equal(createRecommendationProofAttestation(input(proof)).issued, true);
});

test("a body that is not JSON cannot back an attestation, though the signature verifies", async () => {
  for (const text of ["not json", "\u0000\u0001", ""]) {
    const raw = new TextEncoder().encode(text);
    const digest = `sha-256=:${createHash("sha256").update(raw).digest("base64")}:`;
    const params = `("@method" "content-digest");created=${CREATED};keyid="k1"`;
    const base = `"@method": POST\n"content-digest": ${digest}\n"@signature-params": ${params}`;
    const signature = sign(null, Buffer.from(base), keys.privateKey).toString("base64");
    const message: RecommendationHttpSignatureMessage = {
      kind: "request", method: "POST", url: "https://example.com/inbox",
      headers: [["Content-Digest", digest], ["Signature-Input", `s=${params}`], ["Signature", `s=:${signature}:`]], body: raw
    };
    const proof = await verifyRecommendationHttpMessageSignature(message, httpPolicy());
    assert.equal(proof.verified, true, text);
    assert.deepEqual(createRecommendationProofAttestation(input(proof, { evidence: undefined })), { issued: false, reason: "invalid_attestation_input" });
    assert.deepEqual(createRecommendationProofAttestation(input(proof, { evidence: "not json" })), { issued: false, reason: "invalid_attestation_input" });
  }
});

test("a verified eddsa-jcs-2022 proof binds the verified document unless other evidence is named", async () => {
  const did = `did:key:${W3C.publicKeyMultibase}`;
  const proof = await verifyRecommendationObjectIntegrityProof({
    document: W3C.securedCredential, now: "2023-02-25T00:00:00Z", expectedController: did,
    resolveVerificationMethod: () => ({ publicKeyMultibase: W3C.publicKeyMultibase, controller: did, relationships: ["assertionMethod"] })
  });
  assert.equal(proof.verified, true);
  const base = { proof, subjectId: SUBJECT, sourceIds: ["urn:uuid:58172aac-d8ba-11ed-83dd-0b3aef56cc33"], kind: "starter_pack_provenance" as const, claim: "credential signed by its issuer", verifierId: "di-check" };
  const issued = createRecommendationProofAttestation(base);
  assert.equal(issued.issued, true);
  if (!issued.issued) return;
  assert.equal(issued.attestation.contentDigest, recommendationEvidenceContentDigest(W3C.unsecuredCredential));
  assert.equal(issued.attestation.verifiedAt, "2023-02-25T00:00:00.000Z");
  assert.equal(issued.attestation.proof, "signature");
  // The same document named as evidence is fine. Any other value is refused: this is the audit's
  // reproduction, where a verified proof for one document minted an attestation for unrelated content.
  const same = createRecommendationProofAttestation({ ...base, evidence: W3C.unsecuredCredential });
  assert.equal(same.issued, true);
  assert.deepEqual(createRecommendationProofAttestation({ ...base, evidence: { totally: "different" } }), { issued: false, reason: "evidence_mismatch" });
  assert.deepEqual(createRecommendationProofAttestation({ ...base, evidence: { ...W3C.unsecuredCredential, name: "edited" } }), { issued: false, reason: "evidence_mismatch" });
  // The proof member is not part of what was signed.
  assert.deepEqual(createRecommendationProofAttestation({ ...base, evidence: W3C.securedCredential }), { issued: false, reason: "evidence_mismatch" });
});

test("a verified repo record binds the record, and an absence proof is refused", () => {
  const car = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
  const present = verifyRecommendationAtprotoRepoRecordProof({ car: car(REPO.present.carBase64), did: REPO.did, collection: REPO.present.collection, rkey: REPO.present.rkey, didDocument: REPO.didDocument, now: NOW });
  assert.equal(present.verified, true);
  if (!present.verified) return;
  const base = { proof: present, subjectId: SUBJECT, sourceIds: [`at://${REPO.did}/${REPO.present.collection}/${REPO.present.rkey}`], kind: "starter_pack_provenance" as const, claim: "profile record in the signed repo", verifierId: "repo-check" };
  const issued = createRecommendationProofAttestation(base);
  assert.equal(issued.issued, true);
  if (issued.issued) {
    assert.equal(issued.attestation.contentDigest, recommendationEvidenceContentDigest({ did: REPO.did, collection: REPO.present.collection, rkey: REPO.present.rkey, recordCid: REPO.present.recordCid, record: present.record, commitCid: present.commitCid }));
    // Evidence that leaves the commit out, or names another record, is not what was verified.
    assert.deepEqual(createRecommendationProofAttestation({ ...base, evidence: { did: REPO.did, collection: REPO.present.collection, rkey: REPO.present.rkey, recordCid: REPO.present.recordCid, record: present.record } }), { issued: false, reason: "evidence_mismatch" });
    assert.deepEqual(createRecommendationProofAttestation({ ...base, evidence: { totally: "different" } }), { issued: false, reason: "evidence_mismatch" });
    assert.deepEqual(createRecommendationProofAttestation({ ...base, evidence: { did: REPO.did, collection: REPO.present.collection, rkey: "other", commitCid: present.commitCid, recordCid: REPO.present.recordCid, record: present.record } }), { issued: false, reason: "evidence_mismatch" });
    assert.equal(issued.attestation.expiresAt, undefined);
  }
  const absent = verifyRecommendationAtprotoRepoRecordProof({ car: car(REPO.absent.carBase64), did: REPO.did, collection: REPO.absent.collection, rkey: REPO.absent.rkey, didDocument: REPO.didDocument, now: NOW });
  assert.equal(absent.verified && absent.status, "absent");
  assert.deepEqual(createRecommendationProofAttestation({ ...base, proof: absent }), { issued: false, reason: "record_absent" });
});

// --- Nothing unverified becomes a signature-class attestation -----------------------------------

test("failed proofs never produce an attestation", async () => {
  const failures = [
    await verifyRecommendationHttpMessageSignature({ ...signedPost(), method: "PUT" } as RecommendationHttpSignatureMessage, httpPolicy()),
    await verifyRecommendationHttpMessageSignature(signedPost({ body: new TextEncoder().encode("{}") }), httpPolicy()),
    await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy({ resolveKey: () => ({ key: generateKeyPairSync("ed25519").publicKey }) })),
    verifyRecommendationAtprotoRepoRecordProof({ car: new Uint8Array([1, 2, 3]), did: REPO.did, collection: "app.bsky.actor.profile", rkey: "self", didDocument: REPO.didDocument, now: NOW }),
    await verifyRecommendationObjectIntegrityProof({ document: { ...W3C.securedCredential, name: "tampered" }, now: "2023-02-25T00:00:00Z", expectedController: `did:key:${W3C.publicKeyMultibase}`, resolveVerificationMethod: () => ({ publicKeyMultibase: W3C.publicKeyMultibase, controller: `did:key:${W3C.publicKeyMultibase}`, relationships: ["assertionMethod"] }) })
  ];
  for (const failure of failures) {
    assert.equal(failure.verified, false);
    assert.deepEqual(createRecommendationProofAttestation(input(failure)), { issued: false, reason: "not_a_verified_proof" });
  }
});

test("a lookalike of a verified result is not accepted", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  assert.equal(proof.verified, true);
  const lookalikes: unknown[] = [
    { ...proof },
    JSON.parse(JSON.stringify(proof)),
    structuredClone(proof),
    Object.create(proof),
    Object.freeze({ verified: true, proofType: "http_message_signature", bodyBound: true, verifiedAt: NOW }),
    Object.freeze({ verified: true, proofType: "object_integrity_proof", document: EVIDENCE, verifiedAt: NOW }),
    Object.freeze({ verified: true, proofType: "atproto_repo_record", status: "present", verifiedAt: NOW }),
    new Proxy(proof, {}),
    null, undefined, 5, "verified", [], {}
  ];
  for (const fake of lookalikes) {
    assert.deepEqual(createRecommendationProofAttestation(input(fake)), { issued: false, reason: "not_a_verified_proof" });
  }
  assert.deepEqual(createRecommendationProofAttestation(null as never), { issued: false, reason: "not_a_verified_proof" });
});

test("origin-only attestations still fail a signature policy", async () => {
  const origin = createRecommendationEvidenceAttestation({
    subjectId: SUBJECT, sourceIds: ["set:example/1"], kind: "lifecycle_event", claim: "fetched from the owner's origin",
    mechanism: "https_origin", authority: "protocol_native", verifiedAt: NOW, verifierId: "origin-fetch", contentDigest: recommendationEvidenceContentDigest(EVIDENCE)
  });
  assert.equal(origin.proof, "origin");
  assert.equal((evaluateRecommendationEvidenceAttestation(origin, requirement()) as { reason: string }).reason, "proof_insufficient");
  const verifier = normalizeRecommendationEvidenceVerificationOptions({ minimumAttestation: "signature" });
  await assert.rejects(verifyRecommendationEvidence(verifier, [EVIDENCE], "lifecycle_event", SUBJECT, NOW, undefined, [origin]));
  // The issuer has no way to emit an origin attestation, and no input can ask for another mechanism.
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  const issued = createRecommendationProofAttestation({ ...input(proof), mechanism: "https_origin" } as never);
  assert.equal(issued.issued && issued.attestation.mechanism, "protocol_signature");
});

test("bad attestation inputs are refused without throwing", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  const bad: Array<Record<string, unknown>> = [
    { subjectId: "" }, { subjectId: " padded " }, { sourceIds: [] }, { sourceIds: ["a\u0000b"] }, { kind: "nope" }, { claim: "" }, { claim: "x".repeat(300) },
    { verifierId: "" }, { evidence: () => 1 }, { evidence: { a: undefined } }, { evidence: { a: Number.NaN } }, { evidence: new Date() }
  ];
  for (const override of bad) {
    assert.deepEqual(createRecommendationProofAttestation(input(proof, override)), { issued: false, reason: "invalid_attestation_input" }, JSON.stringify(override));
  }
});

// --- Changing caller-owned data after verification ----------------------------------------------
// The attestation has to describe what the verifier checked. Each case below changes something the
// caller still holds once verification is over, then asks for an attestation.

const attest = (proof: unknown, extra: Record<string, unknown> = {}) =>
  createRecommendationProofAttestation({ proof, subjectId: SUBJECT, sourceIds: ["s"], kind: "lifecycle_event", claim: "c", verifierId: "v", ...extra } as never);

test("overwriting the request body buffer after verification does not change what is attested", async () => {
  const text = JSON.stringify({ a: "AAAA" });
  const body = new TextEncoder().encode(text);
  const digestHeader = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
  const params = `("@method" "@authority" "content-digest");created=${CREATED};keyid="k1"`;
  const base = [`"@method": POST`, `"@authority": example.com`, `"content-digest": ${digestHeader}`, `"@signature-params": ${params}`].join("\n");
  const signature = sign(null, Buffer.from(base), keys.privateKey).toString("base64");
  const message: RecommendationHttpSignatureMessage = {
    kind: "request", method: "POST", url: "https://example.com/inbox",
    headers: [["Host", "example.com"], ["Content-Digest", digestHeader], ["Signature-Input", `s=${params}`], ["Signature", `s=:${signature}:`]],
    body
  };
  const proof = await verifyRecommendationHttpMessageSignature(message, httpPolicy());
  assert.equal(proof.verified, true);

  const verifiedDigest = recommendationEvidenceContentDigest({ a: "AAAA" });
  const swapped = { a: "BBBB" };
  body.set(new TextEncoder().encode(JSON.stringify(swapped)));
  const issued = attest(proof);
  assert.equal(issued.issued && issued.attestation.contentDigest, verifiedDigest);
  // The swapped document is not accepted as evidence, and the original still is.
  assert.deepEqual(attest(proof, { evidence: swapped }), { issued: false, reason: "evidence_mismatch" });
  assert.equal(attest(proof, { evidence: { a: "AAAA" } }).issued, true);
  // A buffer that is zeroed or emptied changes nothing either.
  body.fill(0);
  assert.equal((attest(proof) as { attestation: { contentDigest: string } }).attestation.contentDigest, verifiedDigest);
});

test("a body changed while the key resolver runs cannot make the attestation cover other bytes", async () => {
  const body = new Uint8Array(BODY);
  const message = signedPost({ body });
  const proof = await verifyRecommendationHttpMessageSignature(message, httpPolicy({
    resolveKey: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      body.set(new TextEncoder().encode(BODY_TEXT.replace("member_consent_revoked", "member_consent_x_revoked").slice(0, BODY.length)));
      return { key: keys.publicKey };
    }
  }));
  assert.equal(proof.verified, true);
  const issued = attest(proof);
  assert.equal(issued.issued && issued.attestation.contentDigest, recommendationEvidenceContentDigest(EVIDENCE));
});

test("a body that is a window onto a larger buffer is copied as that window", async () => {
  const backing = new Uint8Array(BODY.length + 20).fill(0x20);
  backing.set(BODY, 10);
  const proof = await verifyRecommendationHttpMessageSignature(signedPost({ body: backing.subarray(10, 10 + BODY.length) }), httpPolicy());
  assert.equal(proof.verified, true);
  backing.fill(0x7a);
  assert.equal((attest(proof) as { attestation: { contentDigest: string } }).attestation.contentDigest, recommendationEvidenceContentDigest(EVIDENCE));
});

test("changing the repo proof input after verification does not move the attested record", () => {
  const input = {
    car: new Uint8Array(Buffer.from(REPO.present.carBase64, "base64")), did: REPO.did, collection: REPO.present.collection,
    rkey: REPO.present.rkey, didDocument: structuredClone(REPO.didDocument), now: NOW
  };
  const proof = verifyRecommendationAtprotoRepoRecordProof(input);
  assert.equal(proof.verified, true);
  if (!proof.verified) return;
  const expected = recommendationEvidenceContentDigest({ did: REPO.did, collection: REPO.present.collection, rkey: REPO.present.rkey, commitCid: proof.commitCid, recordCid: proof.recordCid, record: proof.record });

  input.rkey = "other-rkey";
  input.collection = "app.bsky.feed.post";
  input.did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  input.car.fill(0);
  (input.didDocument as { id: string }).id = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const issued = attest(proof);
  assert.equal(issued.issued && issued.attestation.contentDigest, expected);
  // Evidence that names the changed coordinates is not what was verified.
  const altered = { did: input.did, collection: input.collection, rkey: input.rkey, commitCid: proof.commitCid, recordCid: proof.recordCid, record: proof.record };
  assert.deepEqual(attest(proof, { evidence: altered }), { issued: false, reason: "evidence_mismatch" });
  // The result reports what was checked.
  assert.equal(proof.rkey, REPO.present.rkey);
  assert.equal(proof.did, REPO.did);
});

test("repo proof input that answers differently on each read is checked and reported consistently", () => {
  let reads = 0;
  const input = {
    car: new Uint8Array(Buffer.from(REPO.present.carBase64, "base64")), did: REPO.did, collection: REPO.present.collection,
    get rkey() { reads += 1; return reads === 1 ? REPO.present.rkey : "other-rkey"; },
    didDocument: REPO.didDocument, now: NOW
  };
  const proof = verifyRecommendationAtprotoRepoRecordProof(input as never);
  assert.equal(proof.verified, true);
  if (!proof.verified) return;
  assert.equal(proof.rkey, REPO.present.rkey);
  assert.equal(proof.status, "present");
  const issued = attest(proof);
  assert.equal(issued.issued && issued.attestation.contentDigest,
    recommendationEvidenceContentDigest({ did: REPO.did, collection: REPO.present.collection, rkey: REPO.present.rkey, commitCid: proof.commitCid, recordCid: proof.recordCid, record: proof.record }));
});

test("the verified repo record cannot be edited through the result", () => {
  const proof = verifyRecommendationAtprotoRepoRecordProof({ car: new Uint8Array(Buffer.from(REPO.present.carBase64, "base64")), did: REPO.did, collection: REPO.present.collection, rkey: REPO.present.rkey, didDocument: REPO.didDocument, now: NOW });
  assert.equal(proof.verified, true);
  if (!proof.verified || proof.status !== "present") return;
  const before = (attest(proof) as { attestation: { contentDigest: string } }).attestation.contentDigest;
  const record = proof.record as Record<string, unknown>;
  assert.throws(() => { record.displayName = "edited"; }, TypeError);
  assert.throws(() => { record.added = true; }, TypeError);
  assert.throws(() => { (proof as { rkey: string }).rkey = "x"; }, TypeError);
  assert.equal((attest(proof) as { attestation: { contentDigest: string } }).attestation.contentDigest, before);
});

test("changing the document handed to the object proof verifier afterwards does not change the attestation", async () => {
  const did = `did:key:${W3C.publicKeyMultibase}`;
  const document = structuredClone(W3C.securedCredential);
  const proof = await verifyRecommendationObjectIntegrityProof({
    document, now: "2023-02-25T00:00:00Z", expectedController: did,
    resolveVerificationMethod: () => ({ publicKeyMultibase: W3C.publicKeyMultibase, controller: did, relationships: ["assertionMethod"] })
  });
  assert.equal(proof.verified, true);
  if (!proof.verified) return;
  const expected = recommendationEvidenceContentDigest(W3C.unsecuredCredential);
  document.name = "edited";
  document.credentialSubject.alumniOf = { id: "did:example:other" };
  document.proof.proofValue = "z";
  assert.equal((attest(proof) as { attestation: { contentDigest: string } }).attestation.contentDigest, expected);
  // The returned document is a frozen copy, at every depth, so it cannot be edited through the result.
  const returned = proof.document as { name?: string; credentialSubject: Record<string, unknown> };
  assert.throws(() => { returned.name = "edited"; }, TypeError);
  assert.throws(() => { returned.credentialSubject.added = 1; }, TypeError);
  assert.throws(() => { (proof as { document: unknown }).document = {}; }, TypeError);
  assert.equal((attest(proof) as { attestation: { contentDigest: string } }).attestation.contentDigest, expected);
});

test("evidence changed after the call does not change the issued digest, and evidence with hooks is refused", async () => {
  const proof = await verifyRecommendationHttpMessageSignature(signedPost(), httpPolicy());
  const verifiedDigest = recommendationEvidenceContentDigest(EVIDENCE);

  const evidence = { ...EVIDENCE };
  const first = attest(proof, { evidence });
  evidence.kind = "edited";
  const second = attest(proof, { evidence: { ...EVIDENCE } });
  assert.equal(first.issued && first.attestation.contentDigest, verifiedDigest);
  assert.equal(second.issued && second.attestation.contentDigest, verifiedDigest);
  assert.deepEqual(attest(proof, { evidence }), { issued: false, reason: "evidence_mismatch" });

  // A getter, a toJSON, an accessor on a nested value and a class instance are not plain data.
  let getterReads = 0;
  const withGetter = { get setSourceId() { getterReads += 1; return "set:example/1"; }, kind: "member_consent_revoked" };
  assert.deepEqual(attest(proof, { evidence: withGetter }), { issued: false, reason: "invalid_attestation_input" });
  assert.equal(getterReads, 0);
  assert.deepEqual(attest(proof, { evidence: { ...EVIDENCE, toJSON: () => EVIDENCE } }), { issued: false, reason: "invalid_attestation_input" });
  assert.deepEqual(attest(proof, { evidence: { ...EVIDENCE, nested: { get x() { return 1; } } } }), { issued: false, reason: "invalid_attestation_input" });
  class Shaped { setSourceId = "set:example/1"; kind = "member_consent_revoked"; }
  assert.deepEqual(attest(proof, { evidence: new Shaped() }), { issued: false, reason: "invalid_attestation_input" });

  // A Proxy that changes its answers. Whatever it does, an attestation is only ever issued for the verified digest.
  let calls = 0;
  const shifting = new Proxy({ ...EVIDENCE }, { get: (target, key, receiver) => (key === "kind" && ++calls > 1 ? "other" : Reflect.get(target, key, receiver)) });
  const viaProxy = attest(proof, { evidence: shifting });
  assert.ok(!viaProxy.issued || viaProxy.attestation.contentDigest === verifiedDigest);
  const throwing = new Proxy({}, { get() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } });
  assert.deepEqual(attest(proof, { evidence: throwing }), { issued: false, reason: "invalid_attestation_input" });
});

test("a second attestation after the caller changed things still carries the first digest", async () => {
  const body = new Uint8Array(BODY);
  const proof = await verifyRecommendationHttpMessageSignature(signedPost({ body }), httpPolicy());
  const first = attest(proof);
  body.fill(0x20);
  const second = attest(proof, { subjectId: "someone-else" });
  assert.equal(first.issued && second.issued && first.attestation.contentDigest === second.attestation.contentDigest, true);
});

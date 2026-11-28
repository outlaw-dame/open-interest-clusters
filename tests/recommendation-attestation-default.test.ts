import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

import {
  RecommendationEvidenceVerificationError,
  createInMemoryRecommendationProfileSignalReplacementStore,
  createRecommendationCandidateId,
  createRecommendationCuratedAccountSetSourceId,
  createRecommendationDerivedStateInvalidationOrchestrator,
  createRecommendationEngineOrchestrator,
  createRecommendationOnboardingLifecycle,
  createRecommendationProofAttestation,
  normalizeRecommendationCandidateLifecycleEvents,
  normalizeRecommendationEvidenceVerificationOptions,
  recommendationEvidenceAttestationSourceIds,
  verifyRecommendationHttpMessageSignature,
  type RecommendationCandidateLifecycleEvent,
  type RecommendationDerivedStateInvalidationRequest,
  type RecommendationEvidenceAttestation
} from "../src/index.js";
import { MEMBER_SET } from "./recommendation-candidate-action-plan-fixtures.js";

// This file pins the current default on purpose: the lifecycle does NOT require evidence
// attestations unless the caller sets `evidenceVerifier.minimumAttestation`. Turning that on by
// default is a breaking change for every v0.4.0 caller, and the precondition for it (a real adapter
// issuing attestations end to end) is written down in docs/proof-verification.md. If you flip the
// default, these tests are supposed to fail, and the changelog needs a breaking-change entry.

const LATER = "2026-11-28T19:30:00.000Z";
const NOW = "2026-11-28T20:00:00.000Z";
const SUBJECT = "user-123";
const SET_SOURCE_ID = createRecommendationCuratedAccountSetSourceId(MEMBER_SET.setProvider, MEMBER_SET.setId);
const REVOKED: RecommendationCandidateLifecycleEvent = {
  kind: "member_consent_revoked",
  occurredAt: LATER,
  candidateId: createRecommendationCandidateId({ kind: "account", protocol: "activitypub", nativeId: "https://example.test/users/alice", provider: "example.test" }),
  setSourceId: SET_SOURCE_ID
};
const [EVENT] = normalizeRecommendationCandidateLifecycleEvents([REVOKED], { now: NOW });

function lifecycleWith(evidenceVerifier: unknown) {
  const engine = createRecommendationEngineOrchestrator({ profileStore: createInMemoryRecommendationProfileSignalReplacementStore(), allowEmptySubjectInitialization: true, now: () => LATER });
  const calls: RecommendationDerivedStateInvalidationRequest[] = [];
  const invalidator = { async invalidate(request: RecommendationDerivedStateInvalidationRequest) { calls.push(request); } };
  const derived = createRecommendationDerivedStateInvalidationOrchestrator({ engine, now: () => LATER, invalidators: { embeddings: invalidator, candidate_cache: invalidator, explanation_cache: invalidator } });
  const lifecycle = createRecommendationOnboardingLifecycle({ derived, engine, now: () => NOW, ...(evidenceVerifier === undefined ? {} : { evidenceVerifier: evidenceVerifier as never }) });
  return { lifecycle, calls };
}

/** A real signed delivery, verified, then turned into an attestation for the event. */
async function issuedAttestation(): Promise<RecommendationEvidenceAttestation> {
  const keys = generateKeyPairSync("ed25519");
  const body = new TextEncoder().encode(JSON.stringify(REVOKED));
  const digest = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
  const created = Math.floor(Date.parse(NOW) / 1000) - 5;
  const params = `("@method" "@authority" "content-digest");created=${created};keyid="owner-key"`;
  const base = [`"@method": POST`, `"@authority": example.test`, `"content-digest": ${digest}`, `"@signature-params": ${params}`].join("\n");
  const proof = await verifyRecommendationHttpMessageSignature(
    {
      kind: "request", method: "POST", url: "https://example.test/inbox", body,
      headers: [["Content-Digest", digest], ["Signature-Input", `s=${params}`], ["Signature", `s=:${sign(null, Buffer.from(base), keys.privateKey).toString("base64")}:`]]
    },
    { now: NOW, standards: ["rfc9421"], requiredComponents: { rfc9421: ["@method", "@authority", "content-digest"] }, requireBodyDigest: true, resolveKey: () => ({ key: keys.publicKey }) }
  );
  const issued = createRecommendationProofAttestation({
    proof, subjectId: SUBJECT, sourceIds: recommendationEvidenceAttestationSourceIds("lifecycle_event", EVENT), kind: "lifecycle_event",
    claim: "delivery signed by the set owner's key", verifierId: "http-signature", evidence: EVENT
  });
  assert.equal(issued.issued, true);
  return (issued as { attestation: RecommendationEvidenceAttestation }).attestation;
}

test("default: a lifecycle with no evidenceVerifier takes events without attestations and says unverified", async () => {
  const { lifecycle, calls } = lifecycleWith(undefined);
  const result = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [REVOKED], now: NOW });
  assert.equal(result.evidenceVerification, "unverified");
  assert.equal(result.acceptedEventCount, 1);
  assert.ok(calls.length > 0);
});

test("default: attestations that a verified proof produced are ignored until the policy is switched on", async () => {
  const attestation = await issuedAttestation();
  assert.equal(attestation.proof, "signature");
  const { lifecycle } = lifecycleWith(undefined);
  const result = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [REVOKED], attestations: [attestation], now: NOW });
  assert.equal(result.evidenceVerification, "unverified");
});

test("opt in: the same call is refused without an attestation and verified with a real one", async () => {
  const attestation = await issuedAttestation();
  const { lifecycle, calls } = lifecycleWith({ minimumAttestation: "signature" });
  const refusal = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [REVOKED], now: NOW }).then(() => undefined, (e: unknown) => e);
  assert.ok(refusal instanceof RecommendationEvidenceVerificationError);
  assert.equal(calls.length, 0);
  const result = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [REVOKED], attestations: [attestation], now: NOW });
  assert.equal(result.evidenceVerification, "verified");
  assert.equal(result.verifierId, "attestation-policy");
  assert.equal(result.acceptedEventCount, 1);
});

test("the options helper does not invent a policy: an empty setting is an error, a plain verifier stays plain", () => {
  assert.throws(() => normalizeRecommendationEvidenceVerificationOptions({}), TypeError);
  const plain = normalizeRecommendationEvidenceVerificationOptions({ verifier: { id: "plain", verify: () => ({ verified: true }) } });
  assert.equal(plain.verifier.id, "plain");
});

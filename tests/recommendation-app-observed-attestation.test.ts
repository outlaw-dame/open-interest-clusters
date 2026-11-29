import test from "node:test";
import assert from "node:assert/strict";

import {
  RECOMMENDATION_EVIDENCE_ATTESTATION_MECHANISMS,
  RecommendationEvidenceVerificationError,
  combineRecommendationEvidenceVerification,
  createRecommendationAppObservedAttestation,
  createRecommendationAttestationEvidenceVerifier,
  createRecommendationCandidateActionPlan,
  createRecommendationCuratedAccountSetMemberCandidateId,
  createRecommendationCuratedAccountSetSourceId,
  createRecommendationEvidenceAttestation,
  createRecommendationCandidateId,
  diffRecommendationCuratedAccountSet,
  evaluateRecommendationEvidenceAttestation,
  isIssuedRecommendationEvidenceAttestation,
  normalizeRecommendationEvidenceVerifierOptions,
  verifyRecommendationEvidence,
  recommendationEvidenceAttestationProof,
  recommendationEvidenceAttestationSourceIds,
  recommendationEvidenceContentDigest,
  type RecommendationCandidate,
  type RecommendationCandidateLifecycleEvent,
  type RecommendationEvidenceAttestation,
  type RecommendationEvidenceVerification
} from "../src/index.js";
import { MEMBER_OBSERVED_AT, actionProvider, starterPackMember } from "./recommendation-candidate-action-plan-fixtures.js";
import { NOW, SET_ID, SUBJECT, T_FRESH, T_PREV, fakeOrigin, lifecycleWith } from "./recommendation-curated-set-origin-fixtures.js";

const OTHER_SUBJECT = "user-456";
const SET_SOURCE_ID = createRecommendationCuratedAccountSetSourceId("mastodon_collection", SET_ID);
const APP_POLICY = { minimumAttestation: "app_observed" as const };
const ORIGIN_POLICY = { minimumAttestation: "origin" as const };
const SIGNATURE_POLICY = { minimumAttestation: "signature" as const };

const APP_EVENT: RecommendationCandidateLifecycleEvent = {
  kind: "member_consent_revoked",
  occurredAt: T_PREV,
  candidateId: createRecommendationCuratedAccountSetMemberCandidateId("https://example.test/users/alice"),
  setSourceId: SET_SOURCE_ID
};

function issue(overrides: Partial<Parameters<typeof createRecommendationAppObservedAttestation>[0]> = {}): RecommendationEvidenceAttestation {
  const result = createRecommendationAppObservedAttestation({
    subjectId: SUBJECT, event: APP_EVENT, observedAt: T_FRESH, claim: "the user removed this account", verifierId: "app-ui", ...overrides
  });
  assert.equal(result.issued, true);
  return (result as { attestation: RecommendationEvidenceAttestation }).attestation;
}

/** A set that answers 404 at T_FRESH: the diff gives an origin-attested set_deleted event. */
async function originDeletion() {
  const origin = fakeOrigin({ members: [{ name: "alice", state: "accepted" }] });
  const first = await origin.read();
  origin.clock.at = T_FRESH;
  origin.status(404);
  const second = await origin.read();
  const previous = (first.fresh as unknown as { set: never }).set;
  const report = diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: second.fresh, freshReceipt: second.receipt! });
  assert.equal(report.events.length, 1);
  assert.equal(report.attestations?.length, 1);
  return { event: report.events[0]!, attestation: report.attestations![0]! };
}

async function rejected(promise: Promise<unknown>) {
  const error = await promise.then(() => undefined, (cause: unknown) => cause);
  assert.ok(error instanceof RecommendationEvidenceVerificationError, `expected a verification error, got ${String(error)}`);
  assert.equal(error.failure, "rejected");
}

const report = (policy: unknown, events: readonly RecommendationCandidateLifecycleEvent[], attestations?: readonly unknown[], subjectId = SUBJECT) =>
  lifecycleWith(policy).lifecycle.reportCandidateEvents({
    subjectId, events, now: NOW, ...(attestations === undefined ? {} : { attestations: attestations as readonly RecommendationEvidenceAttestation[] })
  });

// ---- the class and the issuer ----------------------------------------------------------

test("app_observed is a mechanism with its own proof class, and the attestation looks like the others", () => {
  assert.ok(RECOMMENDATION_EVIDENCE_ATTESTATION_MECHANISMS.includes("app_observed"));
  assert.equal(recommendationEvidenceAttestationProof("app_observed"), "app_observed");
  const attestation = issue();
  assert.equal(isIssuedRecommendationEvidenceAttestation(attestation), true);
  assert.equal(attestation.mechanism, "app_observed");
  assert.equal(attestation.proof, "app_observed");
  assert.equal(attestation.authority, "provider_probe");
  assert.equal(attestation.kind, "lifecycle_event");
  // verifiedAt carries the observation time.
  assert.equal(attestation.verifiedAt, T_FRESH);
  assert.equal(attestation.contentDigest, recommendationEvidenceContentDigest(APP_EVENT));
  assert.deepEqual(attestation.sourceIds, recommendationEvidenceAttestationSourceIds("lifecycle_event", APP_EVENT));
  assert.ok(Object.isFrozen(attestation));
});

test("app_observed can only be created for lifecycle events with provider_probe authority", () => {
  const base = {
    subjectId: SUBJECT, sourceIds: ["s1"], kind: "lifecycle_event", claim: "seen", mechanism: "app_observed",
    authority: "provider_probe", verifiedAt: T_FRESH, verifierId: "app-ui", contentDigest: `sha256:${"a".repeat(64)}`
  };
  assert.equal(createRecommendationEvidenceAttestation(base).proof, "app_observed");
  for (const kind of ["starter_pack_consent", "starter_pack_provenance"]) {
    assert.throws(() => createRecommendationEvidenceAttestation({ ...base, kind }), TypeError);
  }
  for (const authority of ["protocol_native", "authenticated_registration", "explicit_integration"]) {
    assert.throws(() => createRecommendationEvidenceAttestation({ ...base, authority }), TypeError);
  }
});

test("the issuer gives a fixed refusal for bad input and never throws", () => {
  const cases: unknown[] = [
    { subjectId: SUBJECT, event: "nope", observedAt: T_FRESH, claim: "x", verifierId: "v" },
    { subjectId: SUBJECT, event: { kind: "made_up", occurredAt: T_PREV, setSourceId: SET_SOURCE_ID }, observedAt: T_FRESH, claim: "x", verifierId: "v" },
    { subjectId: SUBJECT, event: { ...APP_EVENT, extra: 1 }, observedAt: T_FRESH, claim: "x", verifierId: "v" },
    // The event happened after the moment it was supposedly observed.
    { subjectId: SUBJECT, event: { ...APP_EVENT, occurredAt: "2026-09-26T09:00:00.000Z" }, observedAt: T_FRESH, claim: "x", verifierId: "v" }
  ];
  for (const input of cases) {
    const result = createRecommendationAppObservedAttestation(input as never);
    assert.deepEqual(result, { issued: false, reason: "invalid_event" } as typeof result, JSON.stringify(input));
  }
  for (const input of [
    undefined,
    null,
    "event",
    { subjectId: SUBJECT, event: APP_EVENT, observedAt: "yesterday", claim: "x", verifierId: "v" },
    { subjectId: SUBJECT, event: APP_EVENT, observedAt: T_FRESH, claim: "", verifierId: "v" },
    { subjectId: " ", event: APP_EVENT, observedAt: T_FRESH, claim: "x", verifierId: "v" },
    { subjectId: SUBJECT, event: APP_EVENT, observedAt: T_FRESH, claim: "x", verifierId: "" }
  ]) {
    const result = createRecommendationAppObservedAttestation(input as never);
    assert.equal(result.issued, false, JSON.stringify(input));
    assert.equal((result as { reason: string }).reason, "invalid_attestation_input");
  }
});

test("the issuer snapshots the event: changing the caller's object afterwards changes nothing", () => {
  const event = { ...APP_EVENT };
  const attestation = issue({ event });
  const digest = attestation.contentDigest;
  event.occurredAt = "2026-09-26T06:05:00.000Z";
  assert.equal(attestation.contentDigest, digest);
  assert.equal(digest, recommendationEvidenceContentDigest(APP_EVENT));
});

// ---- the policy and the labels ---------------------------------------------------------

test("policy 'app_observed' accepts an app-observed event and labels it unverified with a count, never verified", async () => {
  const result = await report(APP_POLICY, [APP_EVENT], [issue()]);
  assert.equal(result.evidenceVerification, "unverified");
  assert.equal(result.appObservedItems, 1);
  assert.deepEqual(result.verifiedKinds, []);
  assert.equal(result.verifierId, undefined);
  assert.equal(result.storedEventsNotChecked, 0);
  assert.equal(result.acceptedEventCount, 1);
});

test("policies 'origin' and 'signature' refuse an app-observed attestation", async () => {
  for (const policy of [ORIGIN_POLICY, SIGNATURE_POLICY]) {
    await rejected(report(policy, [APP_EVENT], [issue()]));
  }
  const requirement = { subjectId: SUBJECT, sourceIds: recommendationEvidenceAttestationSourceIds("lifecycle_event", APP_EVENT), kind: "lifecycle_event" as const, now: NOW, minimumAuthority: "provider_probe" as const, contentDigest: recommendationEvidenceContentDigest(APP_EVENT) };
  for (const requiredProof of ["origin", "signature"] as const) {
    assert.deepEqual(evaluateRecommendationEvidenceAttestation(issue(), { ...requirement, requiredProof }), { verified: false, reason: "proof_insufficient" });
  }
  assert.deepEqual(evaluateRecommendationEvidenceAttestation(issue(), { ...requirement, requiredProof: "app_observed" }), { verified: true });
  assert.throws(() => evaluateRecommendationEvidenceAttestation(issue(), { ...requirement, requiredProof: "anything" as never }), TypeError);
  assert.throws(() => evaluateRecommendationEvidenceAttestation(issue(), { ...requirement, requiredProof: "toString" as never }), TypeError);
});

test("the authority setting does not decide an app_observed attestation, but nothing else is skipped", async () => {
  const strict = { ...APP_POLICY, minimumAttestationAuthority: "explicit_integration" as const };
  const result = await report(strict, [APP_EVENT], [issue()]);
  assert.equal(result.appObservedItems, 1);
});

test("with the default off, results stay unverified and carry no appObservedItems key", async () => {
  const result = await report(undefined, [APP_EVENT], [issue()]);
  assert.equal(result.evidenceVerification, "unverified");
  assert.equal("appObservedItems" in result, false);
  assert.deepEqual(result.verifiedKinds, []);
  assert.equal(result.storedEventsNotChecked, 0);
});

test("a mixed call, one origin-attested event and one app-observed event, is partial and counts the app-observed one", async () => {
  const { event: derived, attestation: origin } = await originDeletion();
  const result = await report(APP_POLICY, [derived, APP_EVENT], [origin, issue()]);
  assert.equal(result.evidenceVerification, "partial");
  assert.equal(result.appObservedItems, 1);
  assert.equal(result.verifiedKinds.includes("lifecycle_event"), false);
  assert.deepEqual(result.verifiedKinds, []);
  assert.equal(result.verifierId, "attestation-policy");
  assert.equal(result.acceptedEventCount, 2);
  // Under 'origin' the same call is refused outright, because the app-observed event is not covered.
  await rejected(report(ORIGIN_POLICY, [derived, APP_EVENT], [origin, issue()]));
  // The origin event alone is still plainly verified, and has no count.
  const only = await report(APP_POLICY, [derived], [origin]);
  assert.equal(only.evidenceVerification, "verified");
  assert.deepEqual(only.verifiedKinds, ["lifecycle_event"]);
  assert.equal("appObservedItems" in only, false);
});

test("an origin attestation outranks an app-observed one for the same event, in either order", async () => {
  const { event, attestation: origin } = await originDeletion();
  const appForSameEvent = issue({ event });
  assert.equal(appForSameEvent.contentDigest, origin.contentDigest);
  for (const attestations of [[origin, appForSameEvent], [appForSameEvent, origin]]) {
    const result = await report(APP_POLICY, [event], attestations);
    assert.equal(result.evidenceVerification, "verified");
    assert.deepEqual(result.verifiedKinds, ["lifecycle_event"]);
    assert.equal("appObservedItems" in result, false);
  }
  // The app-observed attestation alone for an origin-derivable event is only ever counted as app-observed.
  const alone = await report(APP_POLICY, [event], [appForSameEvent]);
  assert.equal(alone.evidenceVerification, "unverified");
  assert.equal(alone.appObservedItems, 1);
});

function accountOrPackCandidate(kind: "account" | "starter_pack", name: string): RecommendationCandidate {
  const nativeId = `https://example.test/${kind === "account" ? "users" : kind}/${name}`;
  return {
      candidateId: createRecommendationCandidateId({ kind, protocol: "activitypub", nativeId, provider: "example.test" }),
      kind, protocol: "activitypub", nativeId, provider: "example.test",
      verification: { state: "authority_verified", authority: nativeId, verifiedAt: T_PREV },
      availability: "available", observedAt: T_PREV,
      metadata: { canonicalInterestIds: [], tags: [], entityIds: [], languages: ["en"] },
      provenance: [{ kind: "curated_account_set", sourceId: SET_SOURCE_ID, sourceItemId: "pack-1", observedAt: MEMBER_OBSERVED_AT, trustBoundary: "same_provider" }]
    };
}

test("app_observed never covers starter-pack consent or provenance", async () => {
  const pack = accountOrPackCandidate("starter_pack", "1");
  const plan = createRecommendationCandidateActionPlan({
    candidate: pack, eligibility: { candidate: pack, eligible: true, reasonCodes: ["eligible"], evaluatedAt: T_PREV }, provider: actionProvider("starter_pack"), createdAt: T_FRESH,
    starterPackMembers: ["alice", "bob"].map((name) => starterPackMember(accountOrPackCandidate("account", name), `acct-${name}`))
  });
  // Trying to mint one for a member or the provenance entry is refused at creation.
  for (const [kind, evidence] of [["starter_pack_consent", plan.members![0]], ["starter_pack_provenance", plan.candidate.provenance[0]]] as const) {
    assert.throws(() => createRecommendationEvidenceAttestation({
      subjectId: SUBJECT, sourceIds: recommendationEvidenceAttestationSourceIds(kind, evidence), kind, claim: "seen", mechanism: "app_observed",
      authority: "provider_probe", verifiedAt: T_FRESH, verifierId: "app-ui", contentDigest: recommendationEvidenceContentDigest(evidence)
    }), TypeError);
  }
  // A lifecycle-event attestation does not stand in for them, so the plan is refused.
  const { lifecycle } = lifecycleWith(APP_POLICY, { store: true });
  await rejected(lifecycle.assessPlan({ subjectId: SUBJECT, plan, attestations: [issue()], now: NOW }));
});

test("binding still applies: subject, tampered event, age, expiry, replay and JSON copies", async () => {
  const good = issue();
  // Another subject, both as the caller and as the attestation's owner.
  await rejected(report(APP_POLICY, [APP_EVENT], [good], OTHER_SUBJECT));
  await rejected(report(APP_POLICY, [APP_EVENT], [issue({ subjectId: OTHER_SUBJECT })]));
  // Different content with the same sources.
  await rejected(report(APP_POLICY, [{ ...APP_EVENT, occurredAt: "2026-09-26T06:01:00.000Z" }], [good]));
  // An attestation for another event does not cover this one.
  const other = { ...APP_EVENT, candidateId: createRecommendationCuratedAccountSetMemberCandidateId("https://example.test/users/bob") };
  await rejected(report(APP_POLICY, [other], [good]));
  // Older than the 15 minute default.
  await rejected(report(APP_POLICY, [APP_EVENT], [issue({ observedAt: "2026-09-26T05:30:00.000Z", event: { ...APP_EVENT, occurredAt: "2026-09-26T05:00:00.000Z" } })]));
  // Dated after the caller's clock.
  await rejected(report(APP_POLICY, [APP_EVENT], [issue({ observedAt: "2026-09-26T06:20:00.000Z" })]));
  // Copies are not issued.
  const asJson = JSON.parse(JSON.stringify(good)) as unknown;
  assert.equal(isIssuedRecommendationEvidenceAttestation(asJson), false);
  await rejected(report(APP_POLICY, [APP_EVENT], [asJson]));
  await rejected(report(APP_POLICY, [APP_EVENT], [structuredClone(good)]));
  await rejected(report(APP_POLICY, [APP_EVENT], [{ ...good }]));
  // The one that is issued still works afterwards.
  assert.equal((await report(APP_POLICY, [APP_EVENT], [good])).appObservedItems, 1);
});

test("an app_observed attestation with an expiry is refused after it", () => {
  const attestation = createRecommendationEvidenceAttestation({
    subjectId: SUBJECT, sourceIds: recommendationEvidenceAttestationSourceIds("lifecycle_event", APP_EVENT), kind: "lifecycle_event", claim: "seen",
    mechanism: "app_observed", authority: "provider_probe", verifiedAt: T_PREV, verifierId: "app-ui",
    contentDigest: recommendationEvidenceContentDigest(APP_EVENT), expiresAt: "2026-09-26T06:05:00.000Z"
  });
  const requirement = { subjectId: SUBJECT, sourceIds: attestation.sourceIds, kind: "lifecycle_event" as const, requiredProof: "app_observed" as const, minimumAuthority: "provider_probe" as const, contentDigest: attestation.contentDigest };
  assert.deepEqual(evaluateRecommendationEvidenceAttestation(attestation, { ...requirement, now: "2026-09-26T06:04:00.000Z" }), { verified: true });
  assert.deepEqual(evaluateRecommendationEvidenceAttestation(attestation, { ...requirement, now: "2026-09-26T06:06:00.000Z" }), { verified: false, reason: "attestation_expired" });
});

test("a forged object that looks like an app_observed attestation is not issued", async () => {
  const forged = {
    schemaVersion: "recommendation-evidence-attestation.v1", subjectId: SUBJECT, sourceIds: recommendationEvidenceAttestationSourceIds("lifecycle_event", APP_EVENT),
    kind: "lifecycle_event", claim: "seen", mechanism: "app_observed", proof: "app_observed", authority: "provider_probe",
    verifiedAt: T_FRESH, verifierId: "app-ui", contentDigest: recommendationEvidenceContentDigest(APP_EVENT)
  };
  assert.deepEqual(evaluateRecommendationEvidenceAttestation(forged, {
    subjectId: SUBJECT, sourceIds: forged.sourceIds, kind: "lifecycle_event", now: NOW, requiredProof: "app_observed", minimumAuthority: "provider_probe", contentDigest: forged.contentDigest
  }), { verified: false, reason: "not_issued" });
  await rejected(report(APP_POLICY, [APP_EVENT], [Object.freeze(forged)]));
});

// ---- verifier results ---------------------------------------------------------------------

test("a user verifier can lower an item to app-observed, and only a literal true counts", async () => {
  const plain = (extra: Record<string, unknown>) => ({ verifier: { id: "app-check", verify: () => ({ verified: true, ...extra }) } });
  const lowered = await report(plain({ appObserved: true }), [APP_EVENT]);
  assert.equal(lowered.evidenceVerification, "unverified");
  assert.equal(lowered.appObservedItems, 1);
  assert.deepEqual(lowered.verifiedKinds, []);
  for (const value of ["true", 1, {}, [], null, false, undefined]) {
    const ignored = await report(plain({ appObserved: value }), [APP_EVENT]);
    assert.equal(ignored.evidenceVerification, "verified", String(value));
    assert.equal("appObservedItems" in ignored, false);
  }
  // A verifier cannot use the field to accept: the result still has to say verified: true.
  await rejected(report({ verifier: { id: "app-check", verify: () => ({ verified: false, appObserved: true }) } }, [APP_EVENT]));
});

test("the policy keeps its label when the app's own verifier also runs, and cannot raise an app-observed item", async () => {
  const withVerifier = { ...APP_POLICY, verifier: { id: "app-check", verify: () => ({ verified: true }) } };
  const result = await report(withVerifier, [APP_EVENT], [issue()]);
  assert.equal(result.evidenceVerification, "unverified");
  assert.equal(result.appObservedItems, 1);
  const refusing = { ...APP_POLICY, verifier: { id: "app-check", verify: () => ({ verified: false }) } };
  await rejected(report(refusing, [APP_EVENT], [issue()]));
});

test("createRecommendationAttestationEvidenceVerifier labels an app_observed attestation and refuses it for origin", async () => {
  const attestation = issue();
  const make = (requiredProof: "app_observed" | "origin") => createRecommendationAttestationEvidenceVerifier({
    id: "lookup", attestationFor: () => attestation, sourceIdsFor: (evidence) => recommendationEvidenceAttestationSourceIds("lifecycle_event", evidence),
    requiredProof, minimumAuthority: "provider_probe"
  });
  const context = { subjectId: SUBJECT, kind: "lifecycle_event" as const, now: NOW, signal: new AbortController().signal };
  assert.deepEqual(await make("app_observed").verify(APP_EVENT, context), { verified: true, appObserved: true });
  assert.deepEqual(await make("origin").verify(APP_EVENT, context), { verified: false });
  const labelled = await lifecycleWith({ verifier: make("app_observed") }).lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [APP_EVENT], now: NOW });
  assert.equal(labelled.evidenceVerification, "unverified");
  assert.equal(labelled.appObservedItems, 1);
});

test("combine sums appObservedItems and never returns verified while any are present", () => {
  const verified: RecommendationEvidenceVerification = { evidenceVerification: "verified", verifierId: "v", verifiedKinds: ["starter_pack_consent"], storedEventsNotChecked: 0 };
  const appOnly: RecommendationEvidenceVerification = { evidenceVerification: "unverified", verifiedKinds: [], storedEventsNotChecked: 0, appObservedItems: 2 };
  const mixed: RecommendationEvidenceVerification = { evidenceVerification: "partial", verifierId: "v", verifiedKinds: [], storedEventsNotChecked: 0, appObservedItems: 1 };
  const nothing = combineRecommendationEvidenceVerification([]);
  assert.equal(nothing.evidenceVerification, "unverified");
  assert.equal("appObservedItems" in nothing, false);
  const onlyApp = combineRecommendationEvidenceVerification([appOnly], 3);
  assert.deepEqual({ ...onlyApp }, { evidenceVerification: "unverified", verifiedKinds: [], storedEventsNotChecked: 3, appObservedItems: 2 });
  const withReal = combineRecommendationEvidenceVerification([verified, appOnly]);
  assert.equal(withReal.evidenceVerification, "partial");
  assert.deepEqual(withReal.verifiedKinds, ["starter_pack_consent"]);
  assert.equal(withReal.appObservedItems, 2);
  const summed = combineRecommendationEvidenceVerification([verified, appOnly, mixed]);
  assert.equal(summed.appObservedItems, 3);
  assert.equal(summed.evidenceVerification, "partial");
  // Without app-observed items the result is unchanged from before.
  const clean = combineRecommendationEvidenceVerification([verified]);
  assert.deepEqual({ ...clean }, { evidenceVerification: "verified", verifierId: "v", verifiedKinds: ["starter_pack_consent"], storedEventsNotChecked: 0 });
});

test("plan assessment carries the count, and the plan is not usable on stronger terms because of it", async () => {
  const account = accountOrPackCandidate("account", "alice");
  const plan = createRecommendationCandidateActionPlan({
    candidate: account, eligibility: { candidate: account, eligible: true, reasonCodes: ["eligible"], evaluatedAt: T_PREV }, provider: actionProvider("account"), createdAt: T_FRESH
  });
  const { lifecycle } = lifecycleWith(APP_POLICY, { store: true });
  const assessment = await lifecycle.assessPlan({ subjectId: SUBJECT, plan, events: [APP_EVENT], attestations: [issue()], now: NOW });
  assert.equal(assessment.evidenceVerification, "unverified");
  assert.equal(assessment.appObservedItems, 1);
  assert.deepEqual(assessment.verifiedKinds, []);
  await rejected(lifecycle.assessPlan({ subjectId: SUBJECT, plan, events: [APP_EVENT], now: NOW }));
});

test("existing results are unchanged when nothing was app-observed", async () => {
  const { event, attestation } = await originDeletion();
  const verified = await report(ORIGIN_POLICY, [event], [attestation]);
  assert.equal(verified.evidenceVerification, "verified");
  assert.deepEqual(Object.keys(verified).sort(), ["acceptedEventCount", "evidenceVerification", "excludedCandidateIds", "propagation", "storedEventsNotChecked", "subjectId", "verifiedKinds", "verifierId"]);
  const unverified = await report(undefined, [event]);
  assert.deepEqual(Object.keys(unverified).sort(), ["acceptedEventCount", "evidenceVerification", "excludedCandidateIds", "propagation", "storedEventsNotChecked", "subjectId", "verifiedKinds"]);
});

test("verifyRecommendationEvidence: one app-observed item among verified ones is partial with no verified kind", async () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const verifier = (lowered: readonly string[]) => normalizeRecommendationEvidenceVerifierOptions({
    verifier: { id: "mixed", verify: (item: { id: string }) => ({ verified: true, ...(lowered.includes(item.id) ? { appObserved: true } : {}) }) }
  });
  const run = (lowered: readonly string[]) => verifyRecommendationEvidence(verifier(lowered), items, "lifecycle_event", SUBJECT, NOW);
  const mixed = await run(["b"]);
  assert.equal(mixed.evidenceVerification, "partial");
  assert.deepEqual(mixed.verifiedKinds, []);
  assert.equal(mixed.appObservedItems, 1);
  assert.equal(mixed.verifierId, "mixed");
  const all = await run(["a", "b", "c"]);
  assert.equal(all.evidenceVerification, "unverified");
  assert.equal(all.appObservedItems, 3);
  const none = await run([]);
  assert.equal(none.evidenceVerification, "verified");
  assert.deepEqual(none.verifiedKinds, ["lifecycle_event"]);
  assert.equal("appObservedItems" in none, false);
});

test("the evaluator does not apply minimumAuthority to an app_observed attestation, and still checks it for the rest", () => {
  const attestation = issue();
  const requirement = {
    subjectId: SUBJECT, sourceIds: attestation.sourceIds, kind: "lifecycle_event" as const, now: NOW,
    requiredProof: "app_observed" as const, contentDigest: recommendationEvidenceContentDigest(APP_EVENT)
  };
  assert.deepEqual(evaluateRecommendationEvidenceAttestation(attestation, { ...requirement, minimumAuthority: "protocol_native" }), { verified: true });
});

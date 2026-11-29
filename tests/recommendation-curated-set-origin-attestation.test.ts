import test from "node:test";
import assert from "node:assert/strict";

import * as api from "../src/index.js";
import {
  MAX_RECOMMENDATION_EVIDENCE_ATTESTATIONS_PER_CALL,
  RecommendationEvidenceVerificationError,
  createRecommendationCandidateActionPlan,
  createRecommendationCuratedAccountSetCandidateSourceAdapter,
  createRecommendationCuratedAccountSetMemberCandidateId,
  createRecommendationCuratedAccountSetSourceId,
  createRecommendationEvidenceAttestation,
  deriveRecommendationCuratedSetReadAttestations,
  diffRecommendationCuratedAccountSet,
  isIssuedRecommendationEvidenceAttestation,
  isIssuedRecommendationOriginReadReceipt,
  readRecommendationCandidateSourceAdapter,
  recommendationEvidenceAttestationSourceIds,
  recommendationEvidenceContentDigest,
  type RecommendationCandidateLifecycleEvent,
  type RecommendationCuratedAccountSet,
  type RecommendationEvidenceAttestation,
  type RecommendationOriginReadReceipt
} from "../src/index.js";
import { recommendationOriginReadReceiptSnapshot } from "../src/recommendation/origin-read-receipt.js";
import { actionProvider } from "./recommendation-candidate-action-plan-fixtures.js";
import {
  AUTHORIZATION, NOW, SET_ID, SUBJECT, T_FRESH, T_PREV,
  collectionClient, fakeFetch, fakeOrigin, jsonResponse, lifecycleWith, originTransport, collectionBody,
  type FakeSetShape
} from "./recommendation-curated-set-origin-fixtures.js";

const SET_SOURCE_ID = createRecommendationCuratedAccountSetSourceId("mastodon_collection", SET_ID);
const candidateId = (name: string) => createRecommendationCuratedAccountSetMemberCandidateId(`https://example.test/users/${name}`);
const ORIGIN_POLICY = { minimumAttestation: "origin" as const };
const PRIVATE_STRINGS = ["Secret Club Name", "Private-ish", "curatorhandle", "hiddenhashtag", "alicehandle", "bobhandle", "id-alice", "id-bob", "owner-1"];

const BEFORE: FakeSetShape = { members: [{ name: "alice", state: "accepted" }, { name: "bob", state: "accepted" }, { name: "carol", state: "accepted" }] };
// Bob is gone, carol is rejected, the set is hidden and marked sensitive.
const AFTER: FakeSetShape = { discoverable: false, sensitive: true, members: [{ name: "alice", state: "accepted" }, { name: "carol", state: "rejected" }] };

function foundSet(read: { fresh: { status: string } }): RecommendationCuratedAccountSet {
  const fresh = read.fresh as { status: string; set?: RecommendationCuratedAccountSet };
  assert.equal(fresh.status, "found");
  return fresh.set!;
}

/** First read at T_PREV, then the set changes and is read again at T_FRESH. The report carries the derived attestations. */
async function changedSet(after: FakeSetShape = AFTER) {
  const origin = fakeOrigin(BEFORE);
  const first = await origin.read();
  origin.clock.at = T_FRESH;
  origin.serve(after);
  const second = await origin.read();
  const previous = foundSet(first);
  const report = diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: second.fresh, freshReceipt: second.receipt! });
  return { origin, previous, second, report };
}

async function deleted() {
  const origin = fakeOrigin(BEFORE);
  const first = await origin.read();
  origin.clock.at = T_FRESH;
  origin.status(404);
  const second = await origin.read();
  const report = diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous: foundSet(first), fresh: second.fresh, freshReceipt: second.receipt! });
  return { origin, second, report };
}

/** A plan for the set as read at T_FRESH, with members and curated-set provenance taken from that read. */
async function planFromRead() {
  const origin = fakeOrigin({ members: [{ name: "alice", state: "accepted" }, { name: "bob", state: "accepted" }] });
  origin.clock.at = T_FRESH;
  const read = await origin.read();
  const set = foundSet(read);
  const adapter = createRecommendationCuratedAccountSetCandidateSourceAdapter({ id: "curated.sets", sets: [set] });
  const candidates = (await readRecommendationCandidateSourceAdapter(adapter, { requestId: "plan", candidateKinds: ["account", "starter_pack"], canonicalInterestIds: [], limit: 10 })).candidates;
  const pack = candidates.find((item) => item.kind === "starter_pack")!;
  const evaluatedAt = "2026-09-26T06:10:30.000Z";
  const members = candidates.filter((item) => item.kind === "account").map((item) => ({
    eligibility: { candidate: item, eligible: true as const, reasonCodes: ["eligible" as const], evaluatedAt, resolvedAccount: { id: item.provenance[0]!.sourceItemId!, uri: item.nativeId } },
    consent: { state: "accepted" as const, setProvider: "mastodon_collection", setId: SET_ID, observedAt: set.observedAt }
  }));
  const plan = createRecommendationCandidateActionPlan({
    candidate: pack, eligibility: { candidate: pack, eligible: true, reasonCodes: ["eligible"], evaluatedAt },
    provider: actionProvider("starter_pack"), createdAt: "2026-09-26T06:11:00.000Z", starterPackMembers: members
  });
  return { origin, read, set, plan, receipt: read.receipt! };
}

async function rejected(promise: Promise<unknown>) {
  const error = await promise.then(() => undefined, (cause: unknown) => cause);
  assert.ok(error instanceof RecommendationEvidenceVerificationError, `expected a verification error, got ${String(error)}`);
  assert.equal(error.failure, "rejected");
}

const kinds = (events: readonly RecommendationCandidateLifecycleEvent[]) => events.map((event) => event.kind).sort();

// ---- (2) the full path ---------------------------------------------------------------

test("end to end: transport read, diff with receipt, then reportCandidateEvents under 'origin' is accepted and verified", async () => {
  const { report } = await changedSet();
  assert.deepEqual(kinds(report.events), ["member_consent_rejected", "member_consent_revoked", "set_not_discoverable", "set_sensitive"]);
  assert.equal(report.attestations?.length, 4);
  assert.ok(report.attestations!.every((item) => isIssuedRecommendationEvidenceAttestation(item) && item.mechanism === "https_origin" && item.proof === "origin" && item.authority === "protocol_native"));
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY);
  const result = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: report.attestations!, now: NOW });
  assert.equal(result.evidenceVerification, "verified");
  assert.equal(result.acceptedEventCount, 4);
});

test("end to end: a set that answers 404 produces an attested set_deleted that the lifecycle accepts", async () => {
  const { report, second } = await deleted();
  assert.deepEqual(report.events, [{ kind: "set_deleted", occurredAt: T_FRESH, setSourceId: SET_SOURCE_ID }]);
  assert.equal(report.attestations?.length, 1);
  assert.equal(second.receipt?.outcome, "not_found");
  const result = await lifecycleWith(ORIGIN_POLICY).lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: report.attestations!, now: NOW });
  assert.equal(result.evidenceVerification, "verified");
});

test("end to end: plan assessment accepts derived consent and provenance attestations", async () => {
  const { plan, receipt } = await planFromRead();
  assert.equal(plan.members?.length, 2);
  const attestations = deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, plan, now: NOW });
  assert.deepEqual(attestations.map((item) => item.kind).sort(), ["starter_pack_consent", "starter_pack_consent", "starter_pack_provenance"]);
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY, { store: true });
  const assessment = await lifecycle.assessPlan({ subjectId: SUBJECT, plan, attestations, now: NOW });
  assert.equal(assessment.evidenceVerification, "verified");
  assert.equal(assessment.state, "valid");
  // With nothing attested the same call is refused, and so is a plan with the provenance left out.
  await rejected(lifecycle.assessPlan({ subjectId: SUBJECT, plan, now: NOW }));
  await rejected(lifecycle.assessPlan({ subjectId: SUBJECT, plan, attestations: attestations.filter((item) => item.kind === "starter_pack_consent"), now: NOW }));
  await rejected(lifecycle.assessPlan({ subjectId: SUBJECT, plan, attestations: attestations.filter((item) => item.kind !== "starter_pack_consent"), now: NOW }));
});

test("end to end: events attested from the diff are accepted by assessPlan as extra events", async () => {
  const { plan, set, receipt } = await planFromRead();
  const event: RecommendationCandidateLifecycleEvent = { kind: "member_consent_revoked", occurredAt: set.observedAt, candidateId: candidateId("zed"), setSourceId: SET_SOURCE_ID };
  // Zed is not in the read and the read lists its members completely, so the removal is implied.
  const attestations = deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, plan, events: [event], now: NOW });
  assert.equal(attestations.length, 4);
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY, { store: true });
  const assessment = await lifecycle.assessPlan({ subjectId: SUBJECT, plan, events: [event], attestations, now: NOW });
  assert.equal(assessment.evidenceVerification, "verified");
});

// ---- (3) refusals --------------------------------------------------------------------

test("refused under 'origin': no attestations, another subject, wrong source ids, tampered event, expired", async () => {
  const { report } = await changedSet();
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY);
  const good = report.attestations!;
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, now: NOW }));
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: [], now: NOW }));
  // Replay across subjects: the attestations were issued for SUBJECT.
  await rejected(lifecycle.reportCandidateEvents({ subjectId: "user-999", events: report.events, attestations: good, now: NOW }));
  // Right digest, wrong sources.
  const wrongSources = report.events.map((event) => createRecommendationEvidenceAttestation({
    subjectId: SUBJECT, sourceIds: ["curated-set:v1:not-this-one"], kind: "lifecycle_event", claim: "forged", mechanism: "https_origin",
    authority: "protocol_native", verifiedAt: T_FRESH, verifierId: "x", contentDigest: recommendationEvidenceContentDigest(event)
  }));
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: wrongSources, now: NOW }));
  // The event was changed after it was attested.
  const tampered = report.events.map((event, index) => (index === 0 ? { ...event, occurredAt: "2026-09-26T06:11:00.000Z" } : event));
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: tampered, attestations: good, now: NOW }));
  // Older than attestationMaxAgeMs.
  const strict = lifecycleWith({ ...ORIGIN_POLICY, attestationMaxAgeMs: 60_000 }).lifecycle;
  await rejected(strict.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: good, now: NOW }));
  const late = "2026-09-26T06:30:00.000Z";
  await rejected(lifecycleWith(ORIGIN_POLICY, { now: late }).lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: good, now: late }));
});

test("refused: the 'signature' policy and an authority floor above protocol_native both turn the origin attestations away", async () => {
  const { report } = await changedSet();
  const input = { subjectId: SUBJECT, events: report.events, attestations: report.attestations!, now: NOW };
  await rejected(lifecycleWith({ minimumAttestation: "signature" }).lifecycle.reportCandidateEvents(input));
  await rejected(lifecycleWith({ ...ORIGIN_POLICY, minimumAttestationAuthority: "authenticated_registration" }).lifecycle.reportCandidateEvents(input));
  const ok = await lifecycleWith({ ...ORIGIN_POLICY, minimumAttestationAuthority: "protocol_native" }).lifecycle.reportCandidateEvents(input);
  assert.equal(ok.evidenceVerification, "verified");
});

test("refused: JSON, structuredClone and spread copies of an attestation are never trusted", async () => {
  const { report } = await changedSet();
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY);
  const real = report.attestations!;
  const copies: Array<(item: RecommendationEvidenceAttestation) => unknown> = [
    (item) => JSON.parse(JSON.stringify(item)),
    (item) => structuredClone(item),
    (item) => ({ ...item })
  ];
  for (const copy of copies) {
    const attestations = real.map((item) => copy(item)) as RecommendationEvidenceAttestation[];
    assert.ok(attestations.every((item) => !isIssuedRecommendationEvidenceAttestation(item)));
    await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations, now: NOW }));
  }
});

test("refused: an attestation for one event does not cover a different event of the same set", async () => {
  const { origin, report } = await changedSet();
  const sensitive = report.attestations!.filter((item) => item.contentDigest === recommendationEvidenceContentDigest(report.events.find((event) => event.kind === "set_sensitive")));
  assert.equal(sensitive.length, 1);
  const deletedEvent: RecommendationCandidateLifecycleEvent = { kind: "set_deleted", occurredAt: T_FRESH, setSourceId: SET_SOURCE_ID };
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY);
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [deletedEvent], attestations: sensitive, now: NOW }));
  assert.equal(origin.fake.state.calls.length, 2);
});

test("refused: attestations from another set's receipt do not cover this set's events", async () => {
  const { report } = await changedSet();
  // A second set, "other", that answers 404.
  const fake = fakeFetch(() => new Response("gone", { status: 404 }));
  const other = api.createRecommendationMastodonCollectionClient({ baseUrl: "https://social.example", collectionId: "other", transport: originTransport(fake.fetchImpl, { at: T_FRESH }) });
  const otherRead = await other.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION });
  const otherSource = createRecommendationCuratedAccountSetSourceId("mastodon_collection", "other");
  // Its own deletion is attested, but the receipt does not imply a deletion of the first set.
  const otherDeleted: RecommendationCandidateLifecycleEvent = { kind: "set_deleted", occurredAt: T_FRESH, setSourceId: otherSource };
  const mine: RecommendationCandidateLifecycleEvent = { kind: "set_deleted", occurredAt: T_FRESH, setSourceId: SET_SOURCE_ID };
  const attestations = deriveRecommendationCuratedSetReadAttestations({ receipt: otherRead.receipt!, subjectId: SUBJECT, events: [otherDeleted, mine], now: NOW });
  assert.equal(attestations.length, 1);
  const { lifecycle } = lifecycleWith(ORIGIN_POLICY);
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [mine], attestations, now: NOW }));
  await rejected(lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations, now: NOW }));
  const own = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: [otherDeleted], attestations, now: NOW });
  assert.equal(own.evidenceVerification, "verified");
});

// ---- (4) derivation guards -----------------------------------------------------------

test("derivation: a fabricated revocation for a member the read still lists as accepted gets no attestation", async () => {
  const { origin } = await changedSet();
  const receipt = (await origin.read()).receipt!;
  const forged: RecommendationCandidateLifecycleEvent = { kind: "member_consent_revoked", occurredAt: T_FRESH, candidateId: candidateId("alice"), setSourceId: SET_SOURCE_ID };
  const real: RecommendationCandidateLifecycleEvent = { kind: "member_consent_revoked", occurredAt: T_FRESH, candidateId: candidateId("bob"), setSourceId: SET_SOURCE_ID };
  const out = deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, events: [forged, real], now: NOW });
  assert.deepEqual(out.map((item) => item.contentDigest), [recommendationEvidenceContentDigest(real)]);
});

test("derivation: a revocation is not implied when the read does not list every member", async () => {
  const origin = fakeOrigin({ ...BEFORE, omitAccounts: true });
  origin.clock.at = T_FRESH;
  const receipt = (await origin.read()).receipt!;
  const event: RecommendationCandidateLifecycleEvent = { kind: "member_consent_revoked", occurredAt: T_FRESH, candidateId: candidateId("bob"), setSourceId: SET_SOURCE_ID };
  assert.equal(deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, events: [event], now: NOW }).length, 0);
});

test("derivation: set events that the read contradicts get no attestation", async () => {
  const { origin } = await changedSet({ members: [{ name: "alice", state: "accepted" }] });
  origin.clock.at = T_FRESH;
  const receipt = (await origin.read()).receipt!;
  const event = (kind: RecommendationCandidateLifecycleEvent["kind"]): RecommendationCandidateLifecycleEvent => ({ kind, occurredAt: T_FRESH, setSourceId: SET_SOURCE_ID });
  // The set is found, discoverable and not sensitive.
  const events = [event("set_deleted"), event("set_not_discoverable"), event("set_sensitive")];
  assert.equal(deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, events, now: NOW }).length, 0);
});

test("derivation: a set_deleted event with a found receipt gets none, and a found-only event with a not_found receipt gets none", async () => {
  const { second } = await deleted();
  const sensitive: RecommendationCandidateLifecycleEvent = { kind: "set_sensitive", occurredAt: T_FRESH, setSourceId: SET_SOURCE_ID };
  const revoked: RecommendationCandidateLifecycleEvent = { kind: "member_consent_revoked", occurredAt: T_FRESH, candidateId: candidateId("bob"), setSourceId: SET_SOURCE_ID };
  assert.equal(deriveRecommendationCuratedSetReadAttestations({ receipt: second.receipt!, subjectId: SUBJECT, events: [sensitive, revoked], now: NOW }).length, 0);
  const { report } = await changedSet();
  void report;
  const found = await fakeOrigin(BEFORE).read();
  const gone: RecommendationCandidateLifecycleEvent = { kind: "set_deleted", occurredAt: found.receipt!.verifiedAt, setSourceId: SET_SOURCE_ID };
  assert.equal(deriveRecommendationCuratedSetReadAttestations({ receipt: found.receipt!, subjectId: SUBJECT, events: [gone], now: NOW }).length, 0);
});

test("derivation: events a set read cannot show get none, and a wrong time or set does not count", async () => {
  const { origin } = await changedSet();
  const receipt = (await origin.read()).receipt!;
  const base = { occurredAt: T_FRESH };
  const events = [
    { ...base, kind: "account_moved", candidateId: candidateId("alice") },
    { ...base, kind: "account_deleted", candidateId: candidateId("alice") },
    { ...base, kind: "verification_lost", candidateId: candidateId("alice") },
    { ...base, kind: "source_disappeared", sourceId: SET_SOURCE_ID },
    { ...base, kind: "provider_capability_lost", providerId: "example.test" },
    { ...base, kind: "set_sensitive", setSourceId: createRecommendationCuratedAccountSetSourceId("mastodon_collection", "other") },
    { kind: "set_sensitive", occurredAt: "2026-09-26T06:00:00.000Z", setSourceId: SET_SOURCE_ID },
    { kind: "set_sensitive", setSourceId: SET_SOURCE_ID },
    null, "text", 7
  ];
  // Nothing in the first ten is implied. Sets differ or the time is wrong. The last three are not events.
  assert.equal(deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, events: events as never, now: NOW }).length, 0);
});

test("derivation: consent bindings and provenance need the same set, time and an accepted member", async () => {
  const { plan, receipt, set } = await planFromRead();
  const members = plan.members!;
  const derive = (override: Partial<typeof plan>, rec = receipt) =>
    deriveRecommendationCuratedSetReadAttestations({ receipt: rec, subjectId: SUBJECT, plan: { ...plan, ...override } as never, now: NOW });
  // Wrong observation time on one binding: that one is dropped, the other and the provenance stay.
  const wrongTime = derive({ members: [{ ...members[0]!, consentObservedAt: T_PREV }, members[1]!] });
  assert.equal(wrongTime.filter((item) => item.kind === "starter_pack_consent").length, 1);
  // A different account id or URI, a different set, and a revoked state.
  const swapped = derive({ members: [{ ...members[0]!, accountId: "id-mallory" }, { ...members[1]!, accountUri: "https://example.test/users/mallory" }] });
  assert.equal(swapped.filter((item) => item.kind === "starter_pack_consent").length, 0);
  const otherSet = derive({ members: [{ ...members[0]!, consentSetSourceId: createRecommendationCuratedAccountSetSourceId("mastodon_collection", "other") }] });
  assert.equal(otherSet.filter((item) => item.kind === "starter_pack_consent").length, 0);
  const revoked = derive({ members: [{ ...members[0]!, consentState: "revoked" as never }] });
  assert.equal(revoked.filter((item) => item.kind === "starter_pack_consent").length, 0);
  // Provenance: the wrong item id or time is not attested, and without members nothing is.
  const provenance = plan.candidate.provenance.filter((item) => item.kind === "curated_account_set");
  assert.equal(provenance.length, 1);
  const badProvenance = (change: Record<string, unknown>) => derive({ candidate: { ...plan.candidate, provenance: [{ ...provenance[0]!, ...change }] } as never });
  assert.equal(badProvenance({ sourceItemId: "id-mallory" }).filter((item) => item.kind === "starter_pack_provenance").length, 0);
  assert.equal(badProvenance({ observedAt: T_PREV }).filter((item) => item.kind === "starter_pack_provenance").length, 0);
  assert.equal(badProvenance({ sourceId: "curated-set:v1:other" }).filter((item) => item.kind === "starter_pack_provenance").length, 0);
  assert.equal(badProvenance({ kind: "provider_discovery" }).filter((item) => item.kind === "starter_pack_provenance").length, 0);
  assert.equal(derive({ members: undefined } as never).length, 0);
  assert.equal(derive({ members: [] }).length, 0);
  assert.equal(badProvenance({}).filter((item) => item.kind === "starter_pack_provenance").length, 1);
  assert.equal(set.id, SET_ID);
});

test("derivation: a not_found receipt attests no member consent or provenance", async () => {
  const { plan } = await planFromRead();
  const { second } = await deleted();
  assert.equal(deriveRecommendationCuratedSetReadAttestations({ receipt: second.receipt!, subjectId: SUBJECT, plan, now: NOW }).length, 0);
});

test("derivation: the receipt keeps its own frozen copy, so the caller's set cannot change what was attested", async () => {
  const { second, previous } = await changedSet();
  const receipt = second.receipt!;
  const fresh = second.fresh as { status: "found"; set: RecommendationCuratedAccountSet };
  const snapshot = recommendationOriginReadReceiptSnapshot(receipt);
  assert.equal(snapshot?.outcome, "found");
  const copy = (snapshot as { set: RecommendationCuratedAccountSet }).set;
  assert.notEqual(copy, fresh.set);
  assert.deepEqual(copy, fresh.set);
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy.members) && Object.isFrozen(copy.members[0]) && Object.isFrozen(copy.hashtags));
  assert.equal(receipt.contentDigest, recommendationEvidenceContentDigest(fresh.set));
  // A caller who edits a mutable copy of the set (say, to make bob look revoked) cannot reuse the receipt.
  const edited = structuredClone(fresh.set);
  (edited.members as unknown as Array<{ state: string }>)[0]!.state = "revoked";
  assert.throws(() => diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: { status: "found", set: edited }, freshReceipt: receipt }), TypeError);
});

test("diff: throws for a receipt that is mismatched, foreign, not issued, for a swapped fresh set, or with an unknown read", async () => {
  const origin = fakeOrigin(BEFORE);
  const first = await origin.read();
  const previous = foundSet(first);
  origin.clock.at = T_FRESH;
  origin.serve(AFTER);
  const second = await origin.read();
  const input = { subjectId: SUBJECT, previous, fresh: second.fresh };
  const receipt = second.receipt!;
  assert.doesNotThrow(() => diffRecommendationCuratedAccountSet({ ...input, freshReceipt: receipt }));

  // Not issued: a JSON copy, a structured clone, a spread, or nonsense.
  for (const fake of [JSON.parse(JSON.stringify(receipt)), structuredClone(receipt), { ...receipt }, {}, "receipt", 1, null]) {
    assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, freshReceipt: fake as never }), /not issued/u);
  }
  // A real receipt, but from the earlier read: same set, different content.
  assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, freshReceipt: first.receipt! }), /does not match/u);
  // A swapped fresh set: the receipt vouches for a different read than the one handed in.
  assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, fresh: { status: "found", set: { ...previous, observedAt: T_FRESH } }, freshReceipt: receipt }), /does not match/u);
  // Outcome disagrees with the fresh read.
  assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, fresh: { status: "not_found", provider: "mastodon_collection", setId: SET_ID, observedAt: T_FRESH }, freshReceipt: receipt }), /does not match/u);
  origin.status(404);
  const gone = await origin.read();
  assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, fresh: gone.fresh, freshReceipt: receipt }), /does not match/u);
  // The matching pair is fine.
  assert.doesNotThrow(() => diffRecommendationCuratedAccountSet({ ...input, fresh: gone.fresh, freshReceipt: gone.receipt! }));
  // A not_found receipt does not vouch for a different not_found read (another time).
  assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, fresh: { ...gone.fresh, observedAt: "2026-09-26T06:11:00.000Z" } as never, freshReceipt: gone.receipt! }), /does not match/u);
  // An unknown read says nothing, so it cannot carry a receipt.
  assert.throws(() => diffRecommendationCuratedAccountSet({ ...input, fresh: { status: "unknown" }, freshReceipt: receipt }), TypeError);
});

test("diff: a receipt for another set is refused", async () => {
  const origin = fakeOrigin(BEFORE);
  const previous = foundSet(await origin.read());
  origin.clock.at = T_FRESH;
  // A different set that really exists, read through the same shipped transport.
  const other = api.createRecommendationMastodonCollectionClient({ baseUrl: "https://social.example", collectionId: "c2", transport: origin.transport });
  origin.fake.state.respond = () => jsonResponse({ ...(collectionBody(BEFORE) as object), collection: { ...((collectionBody(BEFORE) as { collection: object }).collection), id: "c2" } });
  const foreign = await other.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION });
  assert.ok(foreign.receipt !== undefined);
  assert.throws(() => diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: foreign.fresh, freshReceipt: foreign.receipt! }), TypeError);
  origin.serve(AFTER);
  const mine = await origin.read();
  assert.throws(() => diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: mine.fresh, freshReceipt: foreign.receipt! }), /different curated account set/u);
});

test("derive: refuses a receipt that is not issued, a bad subject, a bad clock, a future receipt and an oversized list", async () => {
  const { second } = await changedSet();
  const receipt = second.receipt as RecommendationOriginReadReceipt;
  const events = [{ kind: "set_sensitive", occurredAt: T_FRESH, setSourceId: SET_SOURCE_ID }] as const;
  const call = (change: Record<string, unknown>) => () => deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, events: [...events], now: NOW, ...change } as never);
  assert.equal(call({})().length, 1);
  for (const fake of [{ ...receipt }, structuredClone(receipt), JSON.parse(JSON.stringify(receipt)), undefined, null]) assert.throws(call({ receipt: fake }), TypeError);
  for (const subjectId of ["", " user", undefined, 5]) assert.throws(call({ subjectId }), TypeError, String(subjectId));
  assert.throws(call({ now: "yesterday" }), TypeError);
  assert.throws(call({ now: undefined }), TypeError);
  // The receipt was verified at T_FRESH, so a clock before that is refused.
  assert.throws(call({ now: T_PREV }), /future/u);
  assert.throws(call({ events: new Array(MAX_RECOMMENDATION_EVIDENCE_ATTESTATIONS_PER_CALL + 1).fill(events[0]) }), TypeError);
  assert.throws(call({ events: "nope" }), TypeError);
  assert.throws(() => deriveRecommendationCuratedSetReadAttestations(null as never), TypeError);
});

test("a receipt cannot be minted or forged through the public API", async () => {
  const names = Object.keys(api);
  assert.ok(!names.some((name) => /mint/iu.test(name)), "no mint function is exported");
  assert.ok(!names.includes("recommendationOriginReadReceiptSnapshot"));
  assert.ok(names.includes("isIssuedRecommendationOriginReadReceipt"));
  const { second } = await changedSet();
  const receipt = second.receipt!;
  assert.ok(isIssuedRecommendationOriginReadReceipt(receipt));
  assert.ok(Object.isFrozen(receipt));
  const literal = { ...receipt };
  for (const fake of [literal, structuredClone(receipt), JSON.parse(JSON.stringify(receipt)), Object.create(receipt), null, undefined, "x"]) {
    assert.equal(isIssuedRecommendationOriginReadReceipt(fake), false);
  }
  assert.throws(() => deriveRecommendationCuratedSetReadAttestations({ receipt: literal as never, subjectId: SUBJECT, now: NOW }), TypeError);
  // The snapshot lives beside the receipt, not on it.
  assert.deepEqual(Object.keys(receipt).sort(), ["contentDigest", "origin", "outcome", "schemaVersion", "setSourceId", "verifiedAt", "verifierId"]);
});

// ---- (5) behavior with the policy off, and without a receipt -------------------------------

test("with the policy off, derived attestations are ignored and the result stays unverified", async () => {
  const { report } = await changedSet();
  const { lifecycle } = lifecycleWith(undefined);
  const result = await lifecycle.reportCandidateEvents({ subjectId: SUBJECT, events: report.events, attestations: report.attestations!, now: NOW });
  assert.equal(result.evidenceVerification, "unverified");
  assert.equal(result.acceptedEventCount, 4);
});

test("diff without freshReceipt gives the same report as before, with no attestations key", async () => {
  const withReceipt = (await changedSet()).report;
  const origin = fakeOrigin(BEFORE);
  const previous = foundSet(await origin.read());
  origin.clock.at = T_FRESH;
  origin.serve(AFTER);
  const fresh = (await origin.read()).fresh;
  const plain = diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh });
  assert.equal("attestations" in plain, false);
  assert.deepEqual(Object.keys(plain).sort(), ["events", "noLongerAcceptedCandidateIds", "outcome", "setSourceId", "subjectId"]);
  const { attestations: _dropped, ...rest } = withReceipt;
  assert.deepEqual(plain, rest);
  const unknown = diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: { status: "unknown" } });
  assert.equal("attestations" in unknown, false);
});

test("a receipt attests nothing more than the events the diff produced", async () => {
  const { report } = await changedSet({ members: BEFORE.members });
  assert.equal(report.outcome, "unchanged");
  assert.deepEqual(report.attestations, []);
  assert.ok(Object.isFrozen(report.attestations));
});

// ---- (6) privacy ---------------------------------------------------------------------------------

test("receipts and derived attestations carry no set name, description, curator, hashtag or handle", async () => {
  const { report, second } = await changedSet();
  const { plan, receipt } = await planFromRead();
  const planned = deriveRecommendationCuratedSetReadAttestations({ receipt, subjectId: SUBJECT, plan, now: NOW });
  const dump = JSON.stringify([report.attestations, second.receipt, receipt, planned]);
  for (const text of PRIVATE_STRINGS) assert.equal(dump.includes(text), false, text);
  // The account URIs that consent is bound to are in the plan attestations on purpose, and nothing else about the members.
  assert.ok(planned.some((item) => item.sourceIds.includes("https://example.test/users/alice")));
  assert.equal(JSON.stringify(report.attestations).includes("https://example.test/users"), false);
  assert.ok(recommendationEvidenceAttestationSourceIds("lifecycle_event", report.events[0]).length > 0);
});

import test from "node:test";
import assert from "node:assert/strict";
import { RECOMMENDATION_GLOBAL_CATALOG_V1, createRecommendationCatalogIndex, createRecommendationOnboardingSelection, createRecommendationStructuredExplanation, type RecommendationCandidate, type RecommendationColdStartMatchedProfileTarget, type RecommendationFirstSessionResult } from "../src/index.js";
import { createFakeAccountCandidate } from "../examples/fakes.js";
import { EVIDENCE_COPY, describeCandidateEvidence, describeEventEvidence, describePlan, describeSessionState, explainRecommendation, PLAN_BLOCKED_COPY, REASON_COPY, SESSION_STATE_COPY } from "../examples/view-models.js";
import { T0, setup } from "./phase8-reference-fixtures.js";

const CATALOG = createRecommendationCatalogIndex(RECOMMENDATION_GLOBAL_CATALOG_V1);
const selection = createRecommendationOnboardingSelection({ catalog: RECOMMENDATION_GLOBAL_CATALOG_V1, selectedTopicIds: ["gaming"], selectedCanonicalTagIds: [], allowAutoFollowHashtags: false, selectedAt: T0, storageTarget: "local_app" });

function result(overrides: Partial<RecommendationFirstSessionResult>): RecommendationFirstSessionResult {
  return { requestId: "r", subjectId: "s", profileUpdatedAt: T0, profileSignalCount: 3, discoveredCandidateCount: 2, eligibleCandidateCount: 2, eligibilityFailureCount: 0, sourceFailures: [], recommendations: [], ...overrides };
}
const ZERO = { deterministic: 0, entity: 0, graph: 0, embedding: 0, bandit: 0, contextual: 0, session: 0 };
function structured(candidate: RecommendationCandidate, matchedProfileTargets: RecommendationColdStartMatchedProfileTarget[] = []) {
  return createRecommendationStructuredExplanation({
    generated: { candidate, match: { canonicalInterestIds: [], tags: [], entityIds: [], matchedProfileTargets, profileAffinityWeight: 0, languageCompatibility: "not_requested", matchedLanguages: [] } },
    eligibility: { candidate, eligible: true },
    components: ZERO
  });
}
const oneRecommendation = [{ candidate: createFakeAccountCandidate("dana", T0, ["gaming"]), score: 0.5, rank: 1, components: [] as never }];

test("every empty and partial state in the design table maps to its own copy", () => {
  const cases: [Partial<RecommendationFirstSessionResult>, keyof typeof SESSION_STATE_COPY][] = [
    [{ profileSignalCount: 0 }, "no_picks"],
    [{ discoveredCandidateCount: 0, eligibleCandidateCount: 0 }, "nothing_found"],
    [{ eligibleCandidateCount: 0 }, "none_eligible"],
    [{ sourceFailures: [{ sourceId: "a", code: "source_read_failed" }], recommendations: oneRecommendation }, "partial"],
    [{ eligibilityFailureCount: 1, recommendations: oneRecommendation }, "partial"],
    [{ sourceFailures: [{ sourceId: "a", code: "source_read_failed" }], discoveredCandidateCount: 0, eligibleCandidateCount: 0 }, "all_failed"],
    [{ recommendations: oneRecommendation }, "ready"]
  ];
  for (const [overrides, expected] of cases) {
    const view = describeSessionState(result(overrides));
    assert.equal(view.state, expected);
    assert.equal(view.text, SESSION_STATE_COPY[expected]);
  }
  // Empty picks win over everything else, so a withdrawal shows the empty state and not an error.
  assert.equal(describeSessionState(result({ profileSignalCount: 0, sourceFailures: [{ sourceId: "a", code: "source_read_failed" }] })).state, "no_picks");
});

test("a reason is only as specific as the facts: no pick match and no curator gives the generic line", () => {
  const stranger = createFakeAccountCandidate("zed", T0, ["cooking"]);
  const reason = explainRecommendation({ structuredExplanation: structured(stranger) }, selection, CATALOG);
  assert.equal(reason.copyKey, "generic");
  assert.equal(reason.text, REASON_COPY.generic);
  assert.deepEqual(reason.values, {});
});

test("a curator is named when there is no matching pick", () => {
  const base = createFakeAccountCandidate("zed", T0, ["cooking"]);
  const candidate = { ...base, provenance: [{ kind: "curated_account_set" as const, sourceId: "curated-set:v1:x", sourceItemId: "1", curator: "curator-1", observedAt: T0, trustBoundary: "same_provider" as const }] };
  const reason = explainRecommendation({ structuredExplanation: structured(candidate) }, selection, CATALOG);
  assert.equal(reason.copyKey, "curated_set");
  assert.equal(reason.text, "This account is in a collection by curator-1.");
});

test("only checked evidence earns a badge", () => {
  const checked = describeCandidateEvidence(createFakeAccountCandidate("dana", T0, []), { appVouched: false });
  assert.deepEqual([checked.showVerifiedBadge, checked.state], [true, "authority_verified"]);
  for (const state of ["unverified_hint", "source_asserted"] as const) {
    const candidate = { ...createFakeAccountCandidate("x", T0, []), verification: { state } };
    const view = describeCandidateEvidence(candidate, { appVouched: false });
    assert.equal(view.showVerifiedBadge, false, state);
    assert.match(view.text, /Not checked/u);
    assert.equal(view.level, "not_checked", state);
  }
  assert.equal(checked.level, "checked");
  assert.equal(describeEventEvidence({ evidenceVerification: "unverified" }).showVerifiedBadge, false);
  assert.equal(describeEventEvidence({ evidenceVerification: "partial" }).showVerifiedBadge, false);
  assert.equal(describeEventEvidence({ evidenceVerification: "verified" }).showVerifiedBadge, true);
});

test("a candidate the app vouches for never gets the badge, even when its state says authority_verified", () => {
  const stamped = createFakeAccountCandidate("alice", T0, []);
  assert.equal(stamped.verification.state, "authority_verified");
  const view = describeCandidateEvidence(stamped, { appVouched: true });
  assert.equal(view.showVerifiedBadge, false);
  assert.equal(view.level, "app_vouched");
  assert.equal(view.text, EVIDENCE_COPY.app_vouched);
  assert.doesNotMatch(view.text, /Confirmed|Not checked/u);
  // Only an explicit "not vouched" gives the same candidate the badge, so the flag is what changes the answer.
  assert.equal(describeCandidateEvidence(stamped, { appVouched: false }).level, "checked");
});

test("a candidate stamped authority_verified never gets a badge unless the caller says it was not app-vouched", () => {
  const stamped = createFakeAccountCandidate("alice", T0, []);
  assert.equal(stamped.verification.state, "authority_verified");
  const canonical = { ...stamped, verification: { state: "canonical" as const } };
  // The type requires the option. These calls are what plain JavaScript or a forgotten field would send.
  const omitted = describeCandidateEvidence(stamped, undefined as never);
  const empty = describeCandidateEvidence(stamped, {} as never);
  const wrongType = describeCandidateEvidence(stamped, { appVouched: "no" as never });
  for (const view of [omitted, empty, wrongType, describeCandidateEvidence(canonical, {} as never)]) {
    assert.equal(view.showVerifiedBadge, false);
    assert.equal(view.level, "not_checked");
    assert.equal(view.text, EVIDENCE_COPY.unverified);
  }
  assert.equal(describeCandidateEvidence(canonical, { appVouched: false }).showVerifiedBadge, true);
});

test("a plan view always asks for confirmation and shows why a plan is blocked", async () => {
  const { onboarding } = setup();
  await onboarding.select(["gaming"]);
  const candidate = (await onboarding.recommend("r1")).items[0]?.recommendation.candidate;
  assert.ok(candidate);
  const { plan } = await onboarding.plan(candidate);
  assert.equal(describePlan(plan).needsConfirmation, true);
  assert.equal(describePlan(plan, { state: "valid" }).blockedReason, undefined);
  assert.equal(describePlan(plan, { state: "stale" }).blockedReason, PLAN_BLOCKED_COPY.stale);
  assert.equal(describePlan(plan, { state: "invalid" }).blockedReason, PLAN_BLOCKED_COPY.invalid);
});

test("the reason names a picked topic from the engine's matched targets, not from the candidate's own metadata", () => {
  const base = createFakeAccountCandidate("zed", T0, ["cooking"]);
  const curatedSet = [{ kind: "curated_account_set" as const, sourceId: "curated-set:v1:x", sourceItemId: "1", curator: "curator-1", observedAt: T0, trustBoundary: "same_provider" as const }];
  const hint = [{ kind: "third_party_directory_hint" as const, sourceId: "dir", observedAt: T0, trustBoundary: "third_party" as const }];
  const target = [{ kind: "canonical_interest" as const, key: "gaming", weight: 0.9 }];

  assert.equal(explainRecommendation({ structuredExplanation: structured(base, target) }, selection, CATALOG).copyKey, "picked_topic");
  assert.equal(explainRecommendation({ structuredExplanation: structured({ ...base, provenance: curatedSet }, target) }, selection, CATALOG).copyKey, "picked_topic_and_set");
  assert.equal(explainRecommendation({ structuredExplanation: structured({ ...base, provenance: hint }, target) }, selection, CATALOG).copyKey, "directory_hint_topic");
  assert.equal(explainRecommendation({ structuredExplanation: structured({ ...base, provenance: hint }) }, selection, CATALOG).copyKey, "directory_hint");
  // The candidate's own metadata no longer matters: a target the user did not pick is not named.
  const other = [{ kind: "canonical_interest" as const, key: "cooking", weight: 0.9 }];
  assert.equal(explainRecommendation({ structuredExplanation: structured(createFakeAccountCandidate("dana", T0, ["gaming"]), other) }, selection, CATALOG).copyKey, "generic");
  // A topic matched through one of its tags is named too.
  const tag = CATALOG.canonicalTagIdsByTopicId.get("gaming")?.[0];
  assert.ok(tag !== undefined);
  assert.equal(explainRecommendation({ structuredExplanation: structured(base, [{ kind: "hashtag", key: tag.toUpperCase(), weight: 0.5 }]) }, selection, CATALOG).copyKey, "picked_topic");
});

test("without a structured explanation the reason says less instead of guessing", () => {
  const reason = explainRecommendation({}, selection, CATALOG);
  assert.equal(reason.copyKey, "generic");
  assert.equal(reason.text, REASON_COPY.generic);
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  createRecommendationCandidateId,
  createRecommendationExecutionOrchestrator,
  createRecommendationFirstSessionOrchestrator,
  createRecommendationStructuredExplanation,
  normalizeRecommendationStructuredExplanation,
  serveCandidates,
  type RecommendationCandidate,
  type RecommendationCandidateProvenance,
  type RecommendationCandidateSourceAdapter,
  type RecommendationColdStartMatchFeatures,
  type RecommendationProfileSnapshot,
  type RecommendationStructuredExplanation
} from "../src/index.js";

const NOW = "2026-09-25T00:00:00.000Z";
const SECRET_SOURCE = "secret-source-id-7f3a";
const SECRET_ITEM = "secret-item-id-91bc";
const SECRET_URL = "https://example.test/private-path/9d2e";
const COMPONENTS = { deterministic: 0.5, entity: 0, graph: -0.25, embedding: 0.25, bandit: 0, contextual: 0, session: 0 };

function provenance(kind: RecommendationCandidateProvenance["kind"], extra: Partial<RecommendationCandidateProvenance> = {}): RecommendationCandidateProvenance {
  return { kind, sourceId: SECRET_SOURCE, sourceItemId: SECRET_ITEM, sourceUrl: SECRET_URL, observedAt: NOW, trustBoundary: "same_provider", ...extra };
}

function candidate(nativeId = "did:plc:alice", sources: readonly RecommendationCandidateProvenance[] = [provenance("provider_discovery")]): RecommendationCandidate {
  const kind = "account" as const;
  const protocol = "atproto" as const;
  const provider = "bsky.app";
  return {
    candidateId: createRecommendationCandidateId({ kind, protocol, nativeId, provider }),
    kind, protocol, nativeId, provider,
    uri: `https://bsky.app/profile/${nativeId}`,
    verification: { state: "authority_verified", authority: "bsky.app", verifiedAt: NOW },
    availability: "available",
    observedAt: NOW,
    metadata: { canonicalInterestIds: ["gaming.playstation"], tags: [], entityIds: [], languages: ["en"] },
    provenance: sources
  };
}

function match(overrides: Partial<RecommendationColdStartMatchFeatures> = {}): RecommendationColdStartMatchFeatures {
  return {
    canonicalInterestIds: ["gaming.playstation"], tags: [], entityIds: [],
    matchedProfileTargets: [{ kind: "canonical_interest", key: "gaming.playstation", weight: 0.8 }],
    profileAffinityWeight: 0.8, languageCompatibility: "compatible", matchedLanguages: ["en"],
    ...overrides
  };
}

function build(c = candidate(), m = match(), components = COMPONENTS): RecommendationStructuredExplanation {
  return createRecommendationStructuredExplanation({ generated: { candidate: c, match: m }, eligibility: { candidate: c, eligible: true }, components });
}

test("the explanation names the matched target, source kind, language, score parts and verification", () => {
  const explanation = build(candidate("did:plc:alice", [provenance("curated_account_set", { curator: "curator-1" })]));
  assert.deepEqual(explanation.reasonCodes, ["matched_canonical_interest", "language_compatible", "from_curated_collection"]);
  assert.deepEqual(explanation.matchedTargets, [{ kind: "canonical_interest", key: "gaming.playstation", weight: 0.8 }]);
  assert.deepEqual(explanation.sources, [{ kind: "curated_account_set", trustBoundary: "same_provider", curator: "curator-1" }]);
  assert.deepEqual(explanation.language, { compatibility: "compatible", matched: ["en"] });
  // Zero parts are left out. The rest are ordered by size, then by the fixed component order.
  assert.deepEqual(explanation.scoreComponents, [
    { component: "deterministic", contribution: 0.5 },
    { component: "graph", contribution: -0.25 },
    { component: "embedding", contribution: 0.25 }
  ]);
  assert.deepEqual(explanation.verification, { state: "authority_verified", authority: "bsky.app" });
  assert.equal(explanation.candidateKind, "account");
});

test("directory hints alone are flagged as hint-only, and mixed sources are not", () => {
  const hint = provenance("third_party_directory_hint", { trustBoundary: "third_party" });
  assert.ok(build(candidate("a", [hint])).reasonCodes.includes("directory_hint_only"));
  assert.ok(!build(candidate("a", [hint, provenance("provider_discovery")])).reasonCodes.includes("directory_hint_only"));
  assert.ok(!build(candidate("a", [])).reasonCodes.includes("directory_hint_only"));
});

test("the same facts give the same explanation whatever order they arrive in", () => {
  const sources = [
    provenance("provider_discovery"),
    provenance("curated_account_set", { curator: "b" }),
    provenance("curated_account_set", { curator: "a", sourceId: "other-source" }),
    provenance("provider_discovery", { sourceId: "duplicate-kind" })
  ];
  const targets = [
    { kind: "hashtag" as const, key: "ps5", weight: 0.4 },
    { kind: "canonical_interest" as const, key: "gaming.playstation", weight: 0.8 },
    { kind: "entity" as const, key: "ent:1", weight: 0.4 }
  ];
  const first = build(candidate("did:plc:alice", sources), match({ matchedProfileTargets: targets }));
  const second = build(candidate("did:plc:alice", [...sources].reverse()), match({ matchedProfileTargets: [...targets].reverse() }));
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  // Provenance entries that differ only in source ID collapse into one source.
  assert.equal(first.sources.length, 3);
  assert.deepEqual(first.matchedTargets.map((target) => target.key), ["gaming.playstation", "ent:1", "ps5"]);
  // Sorted by kind first (curated sets before provider discovery), then by curator.
  assert.deepEqual(first.sources.map((source) => source.curator), ["a", "b", undefined]);
});

test("the explanation never carries source IDs, item IDs, URLs, native IDs or URIs", () => {
  const c = candidate("did:plc:private-looking-id");
  const explanation = build(c);
  const json = JSON.stringify(explanation);
  for (const secret of [SECRET_SOURCE, SECRET_ITEM, SECRET_URL, "did:plc:private-looking-id", "https://bsky.app/profile", "sourceId", "sourceUrl", "nativeId", "uri"]) {
    assert.ok(!json.includes(secret), `leaked ${secret}`);
  }
  // Only the documented keys exist, at every level.
  assert.deepEqual(Object.keys(explanation).sort(), ["candidateId", "candidateKind", "language", "matchedTargets", "reasonCodes", "schemaVersion", "scoreComponents", "sources", "verification"]);
  assert.deepEqual(Object.keys(explanation.sources[0] ?? {}).sort(), ["kind", "trustBoundary"]);
});

test("extra fields on the eligibility result, such as account or move data, do not reach the output", () => {
  const c = candidate();
  const eligibility = { candidate: c, eligible: true as const, reasonCodes: ["eligible"], evaluatedAt: NOW, resolvedAccount: { handle: "hidden-handle.test" }, moveChain: ["hidden-move-target"] };
  const explanation = createRecommendationStructuredExplanation({ generated: { candidate: c, match: match() }, eligibility, components: COMPONENTS });
  const json = JSON.stringify(explanation);
  assert.ok(!json.includes("hidden-handle") && !json.includes("hidden-move-target") && !json.includes("evaluatedAt"));
});

test("an ineligible, mismatched or malformed input is refused instead of explained", () => {
  const c = candidate();
  const other = candidate("did:plc:bob");
  assert.throws(() => createRecommendationStructuredExplanation({ generated: { candidate: c, match: match() }, eligibility: { candidate: c, eligible: false }, components: COMPONENTS }), /eligible candidate/u);
  assert.throws(() => createRecommendationStructuredExplanation({ generated: { candidate: c, match: match() }, eligibility: { candidate: other, eligible: true }, components: COMPONENTS }), /same identity/u);
  assert.throws(() => createRecommendationStructuredExplanation(null as never), TypeError);
  assert.throws(() => build(c, match({ matchedProfileTargets: [{ kind: "hashtag", key: "bad\u0000key", weight: 0.1 }] })), /Invalid recommendation structured explanation/u);
  assert.throws(() => build(c, match({ matchedProfileTargets: [{ kind: "hashtag", key: "x", weight: Number.NaN }] })), TypeError);
});

test("the explanation is bounded and frozen", () => {
  const many = Array.from({ length: 40 }, (_unused, index) => ({ kind: "hashtag" as const, key: `tag-${String(index).padStart(2, "0")}`, weight: 0.5 }));
  const sources = Array.from({ length: 20 }, (_unused, index) => provenance("provider_discovery", { curator: `curator-${String(index).padStart(2, "0")}` }));
  const explanation = build(candidate("did:plc:alice", sources), match({ matchedProfileTargets: many }));
  assert.equal(explanation.matchedTargets.length, 16);
  assert.equal(explanation.sources.length, 8);
  assert.ok(Object.isFrozen(explanation) && Object.isFrozen(explanation.matchedTargets) && Object.isFrozen(explanation.sources[0]) && Object.isFrozen(explanation.language));
});

test("normalize rejects unknown keys, unknown values, wrong binding and unsafe text", () => {
  const good = build();
  const clone = (): Record<string, unknown> => JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
  assert.deepEqual(normalizeRecommendationStructuredExplanation(clone(), good.candidateId), good);
  const mutations: [string, (value: any) => void][] = [
    ["top-level extra key", (value) => { value.sourceId = "x"; }],
    ["nested extra key", (value) => { value.sources[0].sourceId = "x"; }],
    ["target extra key", (value) => { value.matchedTargets[0].raw = "x"; }],
    ["unknown reason", (value) => { value.reasonCodes.push("moderation_hidden"); }],
    ["duplicate reason", (value) => { value.reasonCodes.push(value.reasonCodes[0]); }],
    ["unknown source kind", (value) => { value.sources[0].kind = "nope"; }],
    ["unknown trust boundary", (value) => { value.sources[0].trustBoundary = "nope"; }],
    ["unknown component", (value) => { value.scoreComponents[0].component = "secret_signal"; }],
    ["duplicate component", (value) => { value.scoreComponents.push(value.scoreComponents[0]); }],
    ["non-finite weight", (value) => { value.matchedTargets[0].weight = "NaN"; }],
    ["control character", (value) => { value.matchedTargets[0].key = "a\nb"; }],
    ["padded key", (value) => { value.matchedTargets[0].key = " a"; }],
    ["oversized key", (value) => { value.matchedTargets[0].key = "k".repeat(513); }],
    ["too many targets", (value) => { value.matchedTargets = Array.from({ length: 17 }, () => value.matchedTargets[0]); }],
    ["bad version", (value) => { value.schemaVersion = "v2"; }],
    ["bad language state", (value) => { value.language.compatibility = "maybe"; }],
    ["bad verification state", (value) => { value.verification.state = "trusted"; }],
    ["bad candidate kind", (value) => { value.candidateKind = "everything"; }]
  ];
  for (const [name, mutate] of mutations) {
    const value = clone();
    mutate(value);
    assert.throws(() => normalizeRecommendationStructuredExplanation(value), TypeError, name);
  }
  assert.throws(() => normalizeRecommendationStructuredExplanation(clone(), "some-other-candidate"), /not bound/u);
  for (const bad of [null, [], "text", 4]) assert.throws(() => normalizeRecommendationStructuredExplanation(bad), TypeError);
  const output = normalizeRecommendationStructuredExplanation(clone());
  assert.ok(Object.isFrozen(output));
});

test("negative zero is normalized so equal inputs serialize equally", () => {
  const explanation = build(candidate(), match({ matchedProfileTargets: [{ kind: "keyword", key: "ps5", weight: -0 }] }));
  assert.ok(Object.is(explanation.matchedTargets[0]?.weight, 0));
});

test("serving attaches a structured explanation only to the candidate it describes", () => {
  const a = build(candidate("did:plc:a"));
  const b = build(candidate("did:plc:b"));
  const results = [
    { clusterId: a.candidateId, score: 2, components: { deterministic: 2, entity: 0, graph: 0, embedding: 0, bandit: 0, contextual: 0, session: 0 } },
    { clusterId: b.candidateId, score: 1, components: { deterministic: 1, entity: 0, graph: 0, embedding: 0, bandit: 0, contextual: 0, session: 0 } }
  ];
  const response = serveCandidates({
    requestId: "r1",
    candidates: results,
    // b's slot holds a's explanation, which must not be served under b.
    structuredExplanations: new Map([[a.candidateId, a], [b.candidateId, a]])
  });
  assert.equal(response.candidates[0]?.structuredExplanation, a);
  assert.equal(response.candidates[1]?.structuredExplanation, undefined);
  assert.equal(serveCandidates({ requestId: "r2", candidates: results }).candidates[0]?.structuredExplanation, undefined);
});

test("the execution orchestrator checks resolver output before it is served", async () => {
  const id = "cluster-1";
  const base = {
    engine: { readProfile: async () => PROFILE },
    buildScoringInput: () => ({ deterministic: new Map([[id, 1]]) })
  };
  const valid = { ...build(candidate()), candidateId: id };
  const run = (resolved: unknown) => createRecommendationExecutionOrchestrator({
    ...base,
    resolveStructuredExplanations: () => resolved as never
  }).execute({ subjectId: "s", requestId: "r" });

  const ok = await run(new Map([[id, valid]]));
  assert.deepEqual(ok.response.candidates[0]?.structuredExplanation, valid);
  assert.ok(Object.isFrozen(ok.response.candidates[0]?.structuredExplanation));
  await assert.rejects(run(new Map([["not-scored", valid]])), /not bound to a scored candidate/u);
  await assert.rejects(run(new Map([[id, { ...valid, candidateId: "other" }]])), /not bound/u);
  await assert.rejects(run(new Map([[id, { ...valid, sourceId: "leak" }]])), /Invalid recommendation structured explanation/u);
  await assert.rejects(run(null), /Invalid recommendation structured explanation result/u);
  assert.throws(() => createRecommendationExecutionOrchestrator({ ...base, resolveStructuredExplanations: 3 as never }), TypeError);
  // Not asking for structured explanations leaves the field out.
  const plain = await createRecommendationExecutionOrchestrator(base).execute({ subjectId: "s", requestId: "r" });
  assert.equal(plain.response.candidates[0]?.structuredExplanation, undefined);
});

const PROFILE: RecommendationProfileSnapshot = {
  schemaVersion: "recommendation-profile.v1",
  updatedAt: NOW,
  signalCount: 1,
  entries: [{
    target: { kind: "canonical_interest", key: "gaming.playstation" },
    score: 0.9, confidence: 0.9, signalCount: 1, positiveSignalCount: 1, negativeSignalCount: 0, neutralSignalCount: 0,
    privacyBoundaries: ["local_only"], protocols: ["app_local"], sourceVisibilities: ["local_only"], updatedAt: NOW
  }]
};

function source(items: readonly RecommendationCandidate[]): RecommendationCandidateSourceAdapter {
  return {
    id: SECRET_SOURCE,
    protocols: ["atproto"],
    candidateKinds: ["account"],
    authority: "provider_native",
    transport: "local",
    privacy: { sourceVisibility: "public", accessBasis: "atproto_public_repo", containsPrivateData: false, containsThirdPartyData: false, serverSideProcessing: false, providerPolicyAllowsProcessing: true },
    capabilities: ["discover", "returns_public_metadata", "returns_authority_verified_identity"],
    read: () => ({ candidates: items })
  };
}

test("the first-session orchestrator returns a structured explanation for each recommendation and keeps the old one", async () => {
  const alice = candidate("did:plc:alice", [provenance("curated_account_set", { curator: "curator-1" })]);
  const bob = candidate("did:plc:bob");
  const orchestrator = createRecommendationFirstSessionOrchestrator({
    engine: { readProfile: async () => PROFILE },
    sources: [source([alice, bob])],
    candidateKinds: ["account"],
    evaluateEligibility: ({ candidate: generated }) => ({ candidate: generated.candidate, eligible: true, reasonCodes: ["eligible"], evaluatedAt: NOW }),
    resolveExplanations: (scored) => new Map(scored.map((item) => [item.clusterId, { clusterId: item.clusterId, summary: "Ranked using explicit local interests.", components: [], confidence: 0.5 }]))
  });
  const run = () => orchestrator.execute({ subjectId: "local-user", requestId: "r-1", languages: ["en"], limit: 10 });
  const result = await run();
  assert.equal(result.recommendations.length, 2);
  for (const recommendation of result.recommendations) {
    const explanation = recommendation.structuredExplanation;
    assert.ok(explanation !== undefined);
    assert.equal(explanation.candidateId, recommendation.candidate.candidateId);
    assert.deepEqual(explanation.matchedTargets.map((target) => target.key), ["gaming.playstation"]);
    assert.ok(explanation.reasonCodes.includes("matched_canonical_interest") && explanation.reasonCodes.includes("language_compatible"));
    assert.ok(explanation.scoreComponents.some((entry) => entry.component === "deterministic"));
    assert.equal(recommendation.explanation?.summary, "Ranked using explicit local interests.");
    const json = JSON.stringify(explanation);
    for (const secret of [SECRET_SOURCE, SECRET_ITEM, SECRET_URL, "did:plc:", "reasonCodes\":[\"eligible"]) assert.ok(!json.includes(secret), secret);
  }
  const curated = result.recommendations.find((item) => item.candidate.candidateId === alice.candidateId);
  assert.deepEqual(curated?.structuredExplanation?.sources, [{ kind: "curated_account_set", trustBoundary: "same_provider", curator: "curator-1" }]);
  // Running it again over the same inputs gives the same explanations.
  const again = await run();
  assert.deepEqual(again.recommendations.map((item) => item.structuredExplanation), result.recommendations.map((item) => item.structuredExplanation));
});

test("the first-session orchestrator explains only candidates that were served", async () => {
  const alice = candidate("did:plc:alice");
  const bob = candidate("did:plc:bob");
  const orchestrator = createRecommendationFirstSessionOrchestrator({
    engine: { readProfile: async () => PROFILE },
    sources: [source([alice, bob])],
    candidateKinds: ["account"],
    evaluateEligibility: ({ candidate: generated }) => generated.candidate.candidateId === bob.candidateId
      ? { candidate: generated.candidate, eligible: false, reasonCodes: ["viewer_safety_denied"], evaluatedAt: NOW }
      : { candidate: generated.candidate, eligible: true, reasonCodes: ["eligible"], evaluatedAt: NOW }
  });
  const result = await orchestrator.execute({ subjectId: "local-user", requestId: "r-2" });
  assert.deepEqual(result.recommendations.map((item) => item.candidate.candidateId), [alice.candidateId]);
  assert.ok(!JSON.stringify(result.recommendations).includes("viewer_safety_denied"));
});

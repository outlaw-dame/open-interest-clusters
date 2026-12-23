import test from "node:test";
import assert from "node:assert/strict";

import {
  applyFeedbackEvent,
  applyLocalFeedback,
  createBanditArmState,
  createLocalPreferenceProfile,
  createRecommendationCandidateId,
  createRecommendationFirstSessionOrchestrator,
  getBanditPreference,
  hybridScore,
  addExplicitInterest,
  scoreLocalPreference,
  type RecommendationCandidate,
  type RecommendationCandidateSourceAdapter,
  type RecommendationColdStartCandidateSignals,
  type RecommendationProfileEntry,
  type RecommendationProfileSnapshot
} from "../src/index.js";

const NOW = "2026-09-25T00:00:00.000Z";

function entry(kind: "hashtag" | "moderation_label", key: string, score: number): RecommendationProfileEntry {
  return {
    target: { kind, key },
    score,
    confidence: 0.9,
    signalCount: 1,
    positiveSignalCount: score > 0 ? 1 : 0,
    negativeSignalCount: score < 0 ? 1 : 0,
    neutralSignalCount: 0,
    privacyBoundaries: ["local_only"],
    protocols: ["app_local"],
    sourceVisibilities: ["local_only"],
    updatedAt: NOW
  };
}

function profile(...entries: RecommendationProfileEntry[]): RecommendationProfileSnapshot {
  return { schemaVersion: "recommendation-profile.v1", updatedAt: NOW, signalCount: entries.length, entries };
}

function account(name: string, tags: string[], languages: string[] = []): RecommendationCandidate {
  const identity = { kind: "account" as const, protocol: "atproto" as const, nativeId: `did:plc:${name}`, provider: "bsky.app" };
  return {
    candidateId: createRecommendationCandidateId(identity),
    ...identity,
    verification: { state: "authority_verified", authority: "bsky.app", verifiedAt: NOW },
    availability: "available",
    observedAt: NOW,
    metadata: { canonicalInterestIds: [], tags, entityIds: [], languages },
    provenance: [{ kind: "provider_discovery", sourceId: "test-source", observedAt: NOW, trustBoundary: "same_provider" }]
  };
}

async function recommend(options: {
  profile: RecommendationProfileSnapshot;
  accounts: RecommendationCandidate[];
  signals?: Array<[RecommendationCandidate, RecommendationColdStartCandidateSignals]>;
  languages?: string[];
  maxCandidates?: number;
  onRead?: (request: unknown) => void;
}) {
  const source: RecommendationCandidateSourceAdapter = {
    id: "test-source",
    protocols: ["atproto"],
    candidateKinds: ["account"],
    authority: "provider_native",
    transport: "local",
    privacy: {
      sourceVisibility: "public",
      accessBasis: "atproto_public_repo",
      containsPrivateData: false,
      containsThirdPartyData: false,
      serverSideProcessing: false,
      providerPolicyAllowsProcessing: true
    },
    capabilities: ["discover", "returns_public_metadata", "returns_authority_verified_identity"],
    read: (request) => {
      options.onRead?.(request);
      return { candidates: options.accounts };
    }
  };
  const result = await createRecommendationFirstSessionOrchestrator({
    engine: { readProfile: async () => options.profile },
    sources: [source],
    candidateKinds: ["account"],
    ...(options.maxCandidates === undefined ? {} : { maxCandidates: options.maxCandidates }),
    evaluateEligibility: ({ candidate }) => ({
      candidate: candidate.candidate, eligible: true, reasonCodes: ["eligible"], evaluatedAt: NOW
    })
  }).execute({
    subjectId: "reader",
    requestId: "request-1",
    ...(options.languages === undefined ? {} : { languages: options.languages }),
    ...(options.signals === undefined
      ? {}
      : { candidateSignals: new Map(options.signals.map(([candidate, value]) => [candidate.candidateId, value])) })
  });
  return result.recommendations;
}

const names = (items: Awaited<ReturnType<typeof recommend>>) =>
  items.map((item) => item.candidate.nativeId.replace("did:plc:", ""));

test("an account followed by people the reader follows is suggested without a shared interest, and says why", async () => {
  const friend = account("friend", ["cooking"]);
  const stranger = account("stranger", ["cooking"]);
  const items = await recommend({
    profile: profile(entry("hashtag", "rust", 0.9)),
    accounts: [friend, stranger],
    signals: [[friend, { followedByCount: 4 }]]
  });
  assert.deepEqual(names(items), ["friend"]);
  assert.ok((items[0]?.components.graph ?? 0) > 0);
  assert.deepEqual(items[0]?.structuredExplanation?.reasonCodes, ["followed_by_followed_accounts"]);
  assert.equal(items[0]?.structuredExplanation?.followedByCount, 4);
});

test("more shared follows rank higher, and work with an empty profile", async () => {
  const few = account("a-few", []);
  const many = account("b-many", []);
  const items = await recommend({
    profile: profile(),
    accounts: [few, many],
    signals: [[few, { followedByCount: 1 }], [many, { followedByCount: 6 }]]
  });
  assert.deepEqual(names(items), ["b-many", "a-few"]);
});

test("a shared-follow count of zero does not admit an account", async () => {
  const nobody = account("nobody", []);
  assert.deepEqual(await recommend({ profile: profile(), accounts: [nobody], signals: [[nobody, { followedByCount: 0 }]] }), []);
});

test("equal interest matches are ordered by evidence instead of ID, including at the candidate cap", async () => {
  const quiet = account("a-quiet", ["rust"]);
  const active = account("z-active", ["rust"]);
  const input = {
    profile: profile(entry("hashtag", "rust", 0.9)),
    accounts: [quiet, active],
    signals: [[quiet, { evidenceStrength: 0.05 }], [active, { evidenceStrength: 0.9 }]] as Array<[RecommendationCandidate, RecommendationColdStartCandidateSignals]>
  };
  assert.deepEqual(names(await recommend(input)), ["z-active", "a-quiet"]);
  assert.deepEqual(names(await recommend({ ...input, maxCandidates: 1 })), ["z-active"]);
});

test("a disliked topic lowers an account, and a moderation label does not", async () => {
  const plain = account("z-plain", ["rust"]);
  const mixed = account("a-mixed", ["rust", "crypto"]);
  const accounts = [plain, mixed];
  const disliked = await recommend({ profile: profile(entry("hashtag", "rust", 0.9), entry("hashtag", "crypto", -0.6)), accounts });
  assert.deepEqual(names(disliked), ["z-plain", "a-mixed"]);
  assert.ok((disliked[0]?.score ?? 0) > (disliked[1]?.score ?? 0));

  const moderated = await recommend({ profile: profile(entry("hashtag", "rust", 0.9), entry("moderation_label", "crypto", -0.6)), accounts });
  assert.equal(moderated[0]?.score, moderated[1]?.score);
});

test("a dislike also lowers an account found through shared follows", async () => {
  const liked = account("z-liked", ["cooking"]);
  const disliked = account("a-disliked", ["crypto"]);
  const items = await recommend({
    profile: profile(entry("hashtag", "crypto", -0.6)),
    accounts: [liked, disliked],
    signals: [[liked, { followedByCount: 3 }], [disliked, { followedByCount: 3 }]]
  });
  assert.deepEqual(names(items), ["z-liked", "a-disliked"]);
});

test("a language matches its regional forms in both directions, but not another language or script", async () => {
  const compatibility = async (reader: string, author: string) => {
    const [item] = await recommend({
      profile: profile(entry("hashtag", "rust", 0.9)),
      accounts: [account("writer", ["rust"], [author])],
      languages: [reader]
    });
    return item?.structuredExplanation?.language.compatibility;
  };
  assert.equal(await compatibility("en", "en-US"), "compatible");
  assert.equal(await compatibility("en-GB", "en"), "compatible");
  assert.equal(await compatibility("pt-BR", "pt-PT"), "compatible");
  assert.equal(await compatibility("zh", "zh-Hant"), "compatible");
  assert.equal(await compatibility("en", "es"), "incompatible");
  assert.equal(await compatibility("zh-Hans", "zh-Hant-TW"), "incompatible");
});

test("candidate signals never reach a candidate source", async () => {
  const friend = account("friend", []);
  let request: unknown;
  await recommend({
    profile: profile(),
    accounts: [friend],
    signals: [[friend, { followedByCount: 7 }]],
    onRead: (value) => { request = value; }
  });
  assert.ok(request !== undefined);
  const sent = JSON.stringify(request);
  for (const secret of ["followedByCount", "candidateSignals", "did:plc:friend", "reader"]) assert.ok(!sent.includes(secret), secret);
});

test("malformed candidate signals are refused", async () => {
  const friend = account("friend", []);
  for (const bad of [{ followedByCount: -1 }, { followedByCount: 1.5 }, { evidenceStrength: 1.1 }, { evidenceStrength: Number.NaN }]) {
    await assert.rejects(recommend({ profile: profile(), accounts: [friend], signals: [[friend, bad]] }), TypeError);
  }
});

function feedback(event: "hide" | "save", times: number) {
  // Feedback decays against the real clock, so it has to be recent.
  let state = createBanditArmState();
  for (let index = 0; index < times; index += 1) state = applyFeedbackEvent(state, event);
  return state;
}

test("hidden items rank below items never shown, and saved items above them", () => {
  // From little feedback overall to a lot, because the exploration bonus grows with the total.
  for (const times of [1, 5]) {
    for (const totalBanditObservations of [2, 100, 1_000_000]) {
      const ranked = hybridScore({
        deterministic: new Map([["hidden", 0.5], ["unseen", 0.5], ["saved", 0.5]]),
        banditStates: new Map([["hidden", feedback("hide", times)], ["saved", feedback("save", times)]]),
        totalBanditObservations
      });
      assert.deepEqual(ranked.map((item) => item.clusterId), ["saved", "unseen", "hidden"]);
    }
  }
});

test("without any feedback the bandit adds nothing", () => {
  const [only] = hybridScore({ deterministic: new Map([["a", 0.5]]), banditStates: new Map() });
  assert.equal(only?.score, 0.5);
});

test("bandit preference is zero without feedback, negative for hides and positive for saves", () => {
  assert.equal(getBanditPreference(createBanditArmState(0), { now: 0 }), 0);
  assert.ok(getBanditPreference(feedback("hide", 5)) < 0);
  assert.ok(getBanditPreference(feedback("save", 5)) > 0);
});

test("hiding a chosen interest lowers its local weight", () => {
  const chosen = addExplicitInterest(createLocalPreferenceProfile(1), "gaming.playstation", 2);
  const hidden = applyLocalFeedback(chosen, { clusterId: "gaming.playstation", eventType: "hide", occurredAt: Date.now() });
  assert.ok(scoreLocalPreference(hidden, "gaming.playstation").weight < scoreLocalPreference(chosen, "gaming.playstation").weight);
});

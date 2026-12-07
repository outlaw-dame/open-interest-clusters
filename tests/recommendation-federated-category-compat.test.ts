import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS,
  createRecommendationCandidateId,
  createRecommendationMastodonAccountFeaturedTagsClient,
  createRecommendationMastodonTrendingTagsClient,
  createRecommendationStructuredExplanation,
  normalizeHashtag,
  normalizeRecommendationCandidate,
  normalizeRecommendationCandidateProvenance,
  type RecommendationCandidate
} from "../src/index.js";

const NOW = "2026-09-25T00:00:00.000Z";

function provenance(trustBoundary: string): Record<string, unknown> {
  return { kind: "public_object_category", sourceId: "ap.example", observedAt: NOW, trustBoundary };
}

test("public_object_category is a new provenance kind, appended after the existing ones", () => {
  assert.deepEqual(RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS.slice(0, 13), [
    "onboarding_interest_match", "curated_account_set", "legacy_follow_pack", "starter_pack", "featured_hashtag", "public_trend",
    "public_profile_metadata", "public_interaction_graph", "labeler_discovery", "provider_discovery", "third_party_directory_hint",
    "instance_directory_metadata", "local_catalog"
  ]);
  assert.equal(RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS.at(-1), "public_object_category");
  assert.equal(RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS.length, 14);
});

test("category provenance is accepted from remote trust boundaries and refused as user-owned", () => {
  for (const boundary of ["remote_provider", "third_party", "unknown", "same_provider"]) {
    assert.equal(normalizeRecommendationCandidateProvenance(provenance(boundary)).kind, "public_object_category", boundary);
  }
  assert.throws(() => normalizeRecommendationCandidateProvenance(provenance("user_owned")), /not user-owned/u);
});

test("a topic candidate and its structured explanation accept the new kind, and the explanation holds no IRIs", () => {
  const secret = "https://secret.example/vocab/private-category";
  const candidate: RecommendationCandidate = normalizeRecommendationCandidate({
    candidateId: createRecommendationCandidateId({ kind: "topic", protocol: "activitypub", nativeId: "music" }),
    kind: "topic", protocol: "activitypub", nativeId: "music",
    verification: { state: "source_asserted" },
    availability: "unknown", observedAt: NOW,
    metadata: { canonicalInterestIds: ["music"], tags: [], entityIds: [], languages: [] },
    provenance: [{ ...provenance("remote_provider"), sourceItemId: secret, sourceUrl: secret }]
  });
  assert.equal(candidate.provenance[0]?.kind, "public_object_category");
  const explanation = createRecommendationStructuredExplanation({
    generated: { candidate, match: {
      canonicalInterestIds: ["music"], tags: [], entityIds: [],
      matchedProfileTargets: [{ kind: "canonical_interest", key: "music", weight: 0.5 }],
      profileAffinityWeight: 0.5, languageCompatibility: "unknown", matchedLanguages: []
    } },
    eligibility: { candidate, eligible: true },
    components: { deterministic: 0.5, entity: 0, graph: 0, embedding: 0, bandit: 0, contextual: 0, session: 0 }
  });
  assert.deepEqual(explanation.sources, [{ kind: "public_object_category", trustBoundary: "remote_provider" }]);
  assert.equal(JSON.stringify(explanation).includes("secret.example"), false);
  assert.equal(explanation.verification.state, "source_asserted");
});

test("Hashtag handling is unchanged for inputs without Category tags (byte-identical golden)", async () => {
  const authorization = { status: "authorized", subjectId: "viewer", checkedAt: NOW, sourceVisibility: "public", accessBasis: "public_web" } as const;
  const featured = await createRecommendationMastodonAccountFeaturedTagsClient({
    baseUrl: "https://social.example", accountId: "42",
    transport: { get: () => ({ observedAt: NOW, body: [
      { id: "7", name: "OpenSource", url: "https://social.example/@a/tagged/OpenSource", statuses_count: "23", last_status_at: "2026-07-30T10:00:00.000Z" },
      { id: "8", name: "Jazz", url: "https://social.example/@a/tagged/Jazz", statuses_count: 2 }
    ] }) }
  }).read({ subjectId: "viewer", authorization });
  const trending = await createRecommendationMastodonTrendingTagsClient({
    baseUrl: "https://social.example", limit: 5,
    transport: { get: () => ({ observedAt: NOW, body: [{ name: "Saxophone", url: "https://social.example/tags/Saxophone", history: [{ day: String(Date.parse(NOW) / 1000), uses: "9", accounts: "3" }] }] }) }
  }).read({ subjectId: "viewer", authorization });
  const hashtags = ["#Saxophone", "#Jazz", "ＪＡＺＺ", "  #OpenSource  "].map((value) => normalizeHashtag(value));
  const golden = JSON.parse(readFileSync(new URL("../../tests/fixtures/hashtag-golden-no-category.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(JSON.stringify({ featured, trending, hashtags })), golden);
});

test("nothing outside the new modules imports them, so existing behavior cannot depend on categories", () => {
  const root = new URL("../src/recommendation/", import.meta.url);
  const allowed = new Set(["federated-category-claims.js", "federated-category-trust.js", "federated-category-catalog.js", "federated-category-candidates.js", "federated-category-internal.js", "federated-category-order.js"]);
  const offenders: string[] = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".js") || allowed.has(name)) continue;
    if (/federated-category/u.test(readFileSync(new URL(name, root), "utf8"))) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});

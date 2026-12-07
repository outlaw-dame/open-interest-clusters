import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1,
  createRecommendationCatalogIndex,
  createRecommendationStructuredExplanation,
  normalizeRecommendationCandidate,
  normalizeRecommendationCatalog,
  type RecommendationCatalog,
  type RecommendationCandidate
} from "../src/index.js";
import {
  RECOMMENDATION_FEDERATED_CATEGORY_AFFINITY_LIMITS,
  buildFederatedCategoryTopicCandidates,
  getFederatedCategoryInterestTargets,
  resolveFederatedCategoryAffinity
} from "../src/recommendation/federated-category-candidates.js";
import {
  normalizeActivityPubCategoryTags,
  type RecommendationFederatedCategoryClaim
} from "../src/recommendation/federated-category-claims.js";
import { createFederatedCategoryTrustStore } from "../src/recommendation/federated-category-trust.js";

const FEP = JSON.parse(readFileSync(new URL("../../tests/fixtures/fep-2fa1-examples.json", import.meta.url), "utf8")) as Record<string, any>;
const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_AFFINITY_LIMITS;
const NOW = "2026-09-25T00:00:00.000Z";
const CANDIDATE_OPTIONS = { sourceId: "activitypub-public-objects", observedAt: NOW };

// Same test catalog as the catalog tests: the shipped one knows Q638 but not Q8341.
const base = normalizeRecommendationCatalog(RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1);
const catalog: RecommendationCatalog = {
  ...base,
  topics: base.topics.map((topic) => topic.id === "music.releases"
    ? { ...topic, entityRefs: [...(topic.entityRefs ?? []), { source: "wikidata" as const, id: "Q8341", label: "Jazz" }] }
    : topic)
};
const index = createRecommendationCatalogIndex(catalog);

function claims(tags: unknown[], origin: string, authenticated = false): RecommendationFederatedCategoryClaim[] {
  return [...normalizeActivityPubCategoryTags(tags, { publisherOrigin: origin, publisherOriginAuthenticated: authenticated }).claims];
}

function tag(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "Category", id, name: "Thing", ...extra };
}

test("an object with no Category tags, or only hashtags, gives no affinity and no candidates", () => {
  const none = claims(FEP.lautiEvent.tag.filter((entry: any) => entry.type === "Hashtag"), "https://lauti.example");
  const result = resolveFederatedCategoryAffinity(none, { index });
  assert.deepEqual(result, { affinities: [], truncated: false });
  assert.deepEqual(buildFederatedCategoryTopicCandidates(result.affinities, CANDIDATE_OPTIONS), []);
});

test("LAUTI example: the label fallback gives hashtag-style tokens, and the category IRI never becomes a tag", () => {
  const result = resolveFederatedCategoryAffinity(claims(FEP.lautiEvent.tag, "https://lauti.example"), { index });
  assert.deepEqual(result.affinities.map((entry) => [entry.categoryIri, entry.tags, entry.entityIds]), [
    ["https://lauti.example/vocab/topic/jazz", ["jazz"], []],
    ["https://lauti.example/vocab/type/concert", ["concert"], []]
  ]);
  // One label per claim, the closest language: English by default, German when asked.
  const german = resolveFederatedCategoryAffinity(claims(FEP.lautiEvent.tag, "https://lauti.example"), { index, preferredLanguages: ["de"] });
  assert.deepEqual(german.affinities.map((entry) => [entry.displayName, entry.tags]), [["Jazz", ["jazz"]], ["Konzert", ["konzert"]]]);
  const candidates = buildFederatedCategoryTopicCandidates(result.affinities, CANDIDATE_OPTIONS);
  for (const candidate of candidates) {
    assert.equal(candidate.kind, "topic");
    assert.equal(candidate.protocol, "activitypub");
    assert.ok(candidate.metadata.tags.every((value) => !value.includes("/") && !value.includes(":")), "no IRI in tags");
    assert.deepEqual(candidate.metadata.languages, []);
  }
  assert.equal(JSON.stringify(candidates.map((candidate) => candidate.metadata)).includes("lauti.example"), false);
});

test("the label fallback only takes hashtag-shaped labels and can be switched off", () => {
  const input = claims([
    tag("https://a.example/c/1", { name: "Live music" }),
    tag("https://a.example/c/2", { name: "12345" }),
    tag("https://a.example/c/3", { name: "Jazz!" }),
    tag("https://a.example/c/4", { name: "ＪＡＺＺ" })
  ], "https://a.example");
  assert.deepEqual(resolveFederatedCategoryAffinity(input, { index }).affinities.map((entry) => [entry.categoryIri, entry.tags]), [
    ["https://a.example/c/4", ["jazz"]]
  ]);
  assert.deepEqual(resolveFederatedCategoryAffinity(input, { index, labelFallback: false }), { affinities: [], truncated: false });
  assert.throws(() => resolveFederatedCategoryAffinity(input, { index, labelFallback: "yes" as never }), /fallback/u);
});

test("catalog matches need trust, and a matched category does not also contribute label tokens", () => {
  const input = claims([FEP.videoApplicationCategory], "https://video-application.example", true);
  const untrusted = resolveFederatedCategoryAffinity(input, { index });
  assert.deepEqual(untrusted.affinities.map((entry) => [entry.entityIds, entry.tags]), [[[], ["music"]]]);

  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example"] });
  const trusted = resolveFederatedCategoryAffinity(input, { index, store });
  assert.deepEqual(trusted.affinities.map((entry) => [entry.entityIds, entry.canonicalInterestIds.includes("music"), entry.tags]), [[["wikidata:Q638"], true, []]]);
});

test("a hostile category claiming exactMatch to Wikidata gets no catalog affinity, only its own label token", () => {
  const input = claims([tag("https://evil.example/c/music", { name: "Casino", exactMatch: ["https://www.wikidata.org/entity/Q638"] })], "https://evil.example", true);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://good.example"] });
  const result = resolveFederatedCategoryAffinity(input, { index, store });
  assert.deepEqual(result.affinities.map((entry) => [entry.entityIds, entry.canonicalInterestIds, entry.tags]), [[[], [], ["casino"]]]);
});

test("candidates are topics, never above source_asserted, and unverified without an authenticated origin", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example"] });
  const authenticated = resolveFederatedCategoryAffinity(claims([FEP.videoApplicationCategory], "https://video-application.example", true), { index, store });
  const anonymous = resolveFederatedCategoryAffinity(claims([FEP.videoApplicationCategory], "https://video-application.example", false), { index, store });
  const [a] = buildFederatedCategoryTopicCandidates(authenticated.affinities, CANDIDATE_OPTIONS);
  const [b] = buildFederatedCategoryTopicCandidates(anonymous.affinities, CANDIDATE_OPTIONS);
  assert.equal(a!.verification.state, "source_asserted");
  assert.equal(b!.verification.state, "unverified_hint");
  for (const candidate of [a!, b!]) {
    assert.equal(candidate.verification.authority, undefined);
    assert.equal(candidate.availability, "unknown");
    assert.equal(candidate.uri, undefined);
    assert.deepEqual(candidate.provenance.map((entry) => [entry.kind, entry.trustBoundary, entry.sourceId]), [["public_object_category", "remote_provider", "activitypub-public-objects"]]);
  }
  // Round trip through the normal candidate normalizer: the builder did not bend any rule.
  assert.deepEqual(normalizeRecommendationCandidate(a), a);
});

test("two publishers of one category give one candidate with one provenance entry each, in any order", () => {
  const first = claims([tag("https://shared.example/c/jazz", { name: "Jazz" })], "https://shared.example", true);
  const second = claims([tag("https://shared.example/c/jazz", { name: "Jazz" })], "https://mirror.example", false);
  const forward = resolveFederatedCategoryAffinity([...first, ...second], { index });
  const backward = resolveFederatedCategoryAffinity([...second, ...first], { index });
  assert.deepEqual(forward, backward);
  const [candidate] = buildFederatedCategoryTopicCandidates(forward.affinities, CANDIDATE_OPTIONS);
  assert.deepEqual(candidate!.provenance.map((entry) => entry.sourceItemId), ["https://mirror.example", "https://shared.example"]);
  assert.equal(candidate!.verification.state, "source_asserted");
});

test("determinism: shuffled claims and a rebuilt run give identical affinities and candidates", () => {
  const input = [
    ...claims(FEP.lautiEvent.tag, "https://lauti.example"),
    ...claims([FEP.videoApplicationCategory, FEP.instanceJazzCategory], "https://video-application.example", true)
  ];
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example"] });
  const run = (value: RecommendationFederatedCategoryClaim[]) => {
    const result = resolveFederatedCategoryAffinity(value, { index, store });
    return JSON.stringify([result, buildFederatedCategoryTopicCandidates(result.affinities, CANDIDATE_OPTIONS)]);
  };
  const expected = run(input);
  for (const shuffled of [[...input].reverse(), [...input.slice(2), ...input.slice(0, 2)]]) assert.equal(run(shuffled), expected);
});

test("the caller's claim array is not reordered or kept", () => {
  const input = claims(FEP.lautiEvent.tag, "https://lauti.example").reverse();
  const before = input.map((claim) => claim.categoryIri);
  resolveFederatedCategoryAffinity(input, { index });
  assert.deepEqual(input.map((claim) => claim.categoryIri), before);
});

test("bounds: claims over the limit are cut by the ordering rule, not by IRI order, and flagged", () => {
  const many = Array.from({ length: LIMITS.maxClaims + 1 }, (_, i) =>
    claims([tag(`https://flood.example/c/${String(i).padStart(5, "0")}`, { name: `t${i}` })], "https://flood.example")[0]!);
  const result = resolveFederatedCategoryAffinity(many, { index });
  assert.equal(result.truncated, true);
  assert.equal(result.affinities.length, LIMITS.maxAffinities);
  assert.deepEqual(resolveFederatedCategoryAffinity([...many].reverse(), { index }), result, "arrival order does not matter");
  assert.deepEqual(result.affinities.map((entry) => entry.categoryIri), result.affinities.map((entry) => entry.categoryIri).sort());
  const atLimit = resolveFederatedCategoryAffinity(many.slice(0, LIMITS.maxAffinities), { index });
  assert.equal(atLimit.truncated, false);
  assert.equal(atLimit.affinities.length, LIMITS.maxAffinities);
});

test("bounds: publishers per category are capped, and tokens per category are capped", () => {
  const crowd = Array.from({ length: LIMITS.maxPublishersPerCategory + 3 }, (_, i) =>
    claims([tag("https://shared.example/c/jazz", { name: "Jazz" })], `https://p${String(i).padStart(3, "0")}.example`)[0]!);
  const result = resolveFederatedCategoryAffinity(crowd, { index });
  assert.equal(result.affinities[0]!.publishers.length, LIMITS.maxPublishersPerCategory);
  assert.equal(result.truncated, true);
  const [candidate] = buildFederatedCategoryTopicCandidates(result.affinities, CANDIDATE_OPTIONS);
  assert.equal(candidate!.provenance.length, LIMITS.maxPublishersPerCategory);

  const labels = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`l${String.fromCharCode(97 + i)}`, `word${i}`]));
  const wide = resolveFederatedCategoryAffinity(claims([{ type: "Category", id: "https://w.example/c/1", nameMap: labels }], "https://w.example"), { index });
  assert.ok(wide.affinities[0]!.tags.length <= LIMITS.maxTagsPerCategory);
});

test("forged inputs are refused: plain claims, plain affinities, parsed JSON", () => {
  const real = claims([tag("https://a.example/c/jazz", { name: "Jazz" })], "https://a.example");
  assert.throws(() => resolveFederatedCategoryAffinity([{ ...real[0]! }], { index }), /claim/u);
  assert.throws(() => resolveFederatedCategoryAffinity("x" as never, { index }), /input/u);
  const result = resolveFederatedCategoryAffinity(real, { index });
  const forged = JSON.parse(JSON.stringify(result.affinities));
  assert.throws(() => buildFederatedCategoryTopicCandidates(forged, CANDIDATE_OPTIONS), /affinity/u);
  assert.throws(() => getFederatedCategoryInterestTargets(forged[0]), /affinity/u);
  assert.throws(() => buildFederatedCategoryTopicCandidates("x" as never, CANDIDATE_OPTIONS), /input/u);
  assert.throws(() => resolveFederatedCategoryAffinity(real, { index, store: { trustedVocabularyOrigins: [] } as never }), /trust store/u);
});

test("provenance rules still apply: a public category is never user-owned, and bad options are refused", () => {
  const { affinities } = resolveFederatedCategoryAffinity(claims([tag("https://a.example/c/jazz", { name: "Jazz" })], "https://a.example"), { index });
  assert.throws(() => buildFederatedCategoryTopicCandidates(affinities, { ...CANDIDATE_OPTIONS, trustBoundary: "user_owned" }), /user-owned/u);
  assert.throws(() => buildFederatedCategoryTopicCandidates(affinities, { ...CANDIDATE_OPTIONS, observedAt: "yesterday" }), /timestamp/u);
  assert.throws(() => buildFederatedCategoryTopicCandidates(affinities, { ...CANDIDATE_OPTIONS, sourceId: "" }), /source ID/u);
});

test("interest targets are entities, interests and hashtags, with no polarity, weight or action", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example"] });
  const [affinity] = resolveFederatedCategoryAffinity(claims([FEP.videoApplicationCategory], "https://video-application.example", true), { index, store }).affinities;
  const targets = getFederatedCategoryInterestTargets(affinity!);
  assert.ok(targets.some((target) => target.kind === "entity" && target.key === "wikidata:Q638"));
  assert.ok(targets.every((target) => Object.keys(target).sort().join() === "key,kind"));
  assert.ok(Object.isFrozen(targets) && targets.every(Object.isFrozen));
  const tagOnly = resolveFederatedCategoryAffinity(claims([tag("https://a.example/c/jazz", { name: "Jazz" })], "https://a.example"), { index }).affinities[0]!;
  assert.deepEqual(getFederatedCategoryInterestTargets(tagOnly), [{ kind: "hashtag", key: "jazz" }]);
});

test("the existing structured explanation covers a category candidate and shows no IRI, origin or label", () => {
  const input = claims([tag("https://secret.example/vocab/private-jazz", { name: "Jazz" })], "https://secret.example", true);
  const { affinities } = resolveFederatedCategoryAffinity(input, { index });
  const [candidate] = buildFederatedCategoryTopicCandidates(affinities, CANDIDATE_OPTIONS) as [RecommendationCandidate];
  const explanation = createRecommendationStructuredExplanation({
    generated: { candidate, match: {
      canonicalInterestIds: [], tags: ["jazz"], entityIds: [],
      matchedProfileTargets: [{ kind: "hashtag", key: "jazz", weight: 0.5 }],
      profileAffinityWeight: 0.5, languageCompatibility: "unknown", matchedLanguages: []
    } },
    eligibility: { candidate, eligible: true },
    components: { deterministic: 0.5, entity: 0, graph: 0, embedding: 0, bandit: 0, contextual: 0, session: 0 }
  });
  assert.deepEqual(explanation.reasonCodes, ["matched_hashtag"]);
  assert.deepEqual(explanation.sources, [{ kind: "public_object_category", trustBoundary: "remote_provider" }]);
  assert.equal(explanation.verification.state, "source_asserted");
  assert.equal(JSON.stringify(explanation).includes("secret.example"), false);
});

test("no network, and nothing from a profile, signal or consent record goes in or comes out", () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network access is not allowed here"); }) as typeof fetch;
  try {
    const result = resolveFederatedCategoryAffinity(claims(FEP.lautiEvent.tag, "https://lauti.example"), { index });
    assert.deepEqual(Object.keys(result).sort(), ["affinities", "truncated"]);
    for (const affinity of result.affinities) {
      assert.deepEqual(Object.keys(affinity).sort(), ["canonicalInterestIds", "categoryIri", "displayName", "entityIds", "publishers", "tags"]);
    }
    buildFederatedCategoryTopicCandidates(result.affinities, CANDIDATE_OPTIONS);
  } finally {
    globalThis.fetch = original;
  }
});

test("bounds: unusable claims fill the claim limit, and a claim with better evidence past it still stays", () => {
  const filler = Array.from({ length: LIMITS.maxClaims }, (_, i) =>
    claims([tag(`https://flood.example/a/${String(i).padStart(5, "0")}`, { name: "12345" })], "https://flood.example")[0]!);
  const late = claims([tag("https://flood.example/z/jazz", { name: "Jazz" })], "https://flood.example")[0]!;
  const result = resolveFederatedCategoryAffinity([late, ...filler], { index });
  assert.equal(result.truncated, true);
  // Exactly one of the 1,025 claims is left out, and whichever one it is does not depend on the order they arrive in.
  assert.deepEqual(resolveFederatedCategoryAffinity([...filler, late].reverse(), { index }), result);
  const withRoom = resolveFederatedCategoryAffinity([late, ...filler.slice(1)], { index });
  assert.deepEqual(withRoom.affinities.map((entry) => entry.tags), [["jazz"]]);
  assert.equal(withRoom.truncated, false);
  // A claim whose own IRI is a catalog entity ranks above the unusable ones, so it is never the one left out.
  const music = claims([{ type: "Category", id: "https://www.wikidata.org/entity/Q638", name: "Music" }], "https://flood.example")[0]!;
  const kept = resolveFederatedCategoryAffinity([...filler, music], { index });
  assert.equal(kept.truncated, true);
  assert.deepEqual(kept.affinities.map((entry) => entry.entityIds), [["wikidata:Q638"]]);
});

test("bounds: label tokens from several publishers of one category are capped too", () => {
  const input = Array.from({ length: 10 }, (_, i) =>
    claims([{ type: "Category", id: "https://w.example/c/1", name: `word${i}` }], `https://p${i}.example`)[0]!);
  const [affinity] = resolveFederatedCategoryAffinity(input, { index }).affinities;
  assert.equal(affinity!.tags.length, LIMITS.maxTagsPerCategory);
  assert.deepEqual(affinity!.tags, ["word0", "word1", "word2", "word3", "word4", "word5", "word6", "word7"]);
});

test("label fallback: the closest language entry is used, one label per claim", () => {
  const tokens = (nameMap: Record<string, string>, preferredLanguages?: string[]) => {
    const result = resolveFederatedCategoryAffinity(
      claims([{ type: "Category", id: "https://l.example/c/1", nameMap }], "https://l.example"),
      { index, ...(preferredLanguages === undefined ? {} : { preferredLanguages }) }
    );
    return result.affinities[0]!.tags;
  };
  const all = { de: "Konzert", en: "Concert", fr: "Concerto", "en-GB": "Gig", und: "Event", "pt-BR": "Show" };
  assert.deepEqual(tokens(all), ["concert"], "default is English, exact match");
  assert.deepEqual(tokens(all, ["fr", "en"]), ["concerto"], "first preferred language that has an entry");
  assert.deepEqual(tokens(all, ["zh", "de"]), ["konzert"], "skips languages with no entry");
  assert.deepEqual(tokens(all, ["en-GB"]), ["gig"], "exact regional match");
  assert.deepEqual(tokens({ en: "Concert", de: "Konzert" }, ["en-AU"]), ["concert"], "parent tag for a regional wish");
  assert.deepEqual(tokens({ "en-US": "Concert", de: "Konzert" }, ["en"]), ["concert"], "regional entry for a plain wish");
  assert.deepEqual(tokens({ de: "Konzert", "en-US": "Concert", "en-GB": "Gig" }, ["en-AU"]), ["gig"], "same primary language, first in sorted order");
  assert.deepEqual(tokens({ "zh-CN": "Simplified", "zh-Hant": "Traditional" }, ["zh-Hant-TW"]), ["traditional"], "a parent tag beats a sibling that sorts earlier");
  assert.deepEqual(tokens({ "zh-CN": "Simplified", "zh-Hant-TW": "Taiwan" }, ["zh-Hant"]), ["taiwan"], "a child tag beats a sibling that sorts earlier");
  assert.deepEqual(tokens({ de: "Konzert", und: "Event" }, ["zh"]), ["event"], "und when nothing is close");
  assert.deepEqual(tokens({ de: "Konzert", fr: "Concerto" }, ["zh"]), ["konzert"], "first label in sorted order as the last resort");
  assert.deepEqual(tokens({ de: "Konzert", en: "Concert" }, []), ["konzert"], "no preference behaves like the last resort");
});

test("preferredLanguages is validated and read once", () => {
  const input = claims([tag("https://l.example/c/1", { name: "Jazz" })], "https://l.example");
  for (const bad of ["en", [1], ["not a tag!"], ["en", ""], Array.from({ length: 9 }, () => "en"), [`en-${"x".repeat(40)}`]]) {
    assert.throws(() => resolveFederatedCategoryAffinity(input, { index, preferredLanguages: bad as never }), /preferred languages/u);
  }
  assert.ok(resolveFederatedCategoryAffinity(input, { index, preferredLanguages: ["EN-gb", "en-GB"] }).affinities.length === 1, "case is canonicalized and repeats are ignored");
  let reads = 0;
  const options = { index, get preferredLanguages(): string[] { reads += 1; return reads === 1 ? ["en"] : (null as never); } };
  resolveFederatedCategoryAffinity(input, options);
  assert.equal(reads, 1);
});

test("the display name follows the same closest-language rule, and the result does not depend on claim order", () => {
  const withLabels = (origin: string, nameMap: Record<string, string>) => claims([{ type: "Category", id: "https://l.example/c/1", nameMap }], origin)[0]!;
  const input = [withLabels("https://a.example", { de: "Konzert", en: "Concert" }), withLabels("https://b.example", { de: "Auftritt", en: "Gig" })];
  const result = resolveFederatedCategoryAffinity(input, { index });
  assert.deepEqual(result.affinities.map((entry) => [entry.displayName, entry.tags]), [["Concert", ["concert", "gig"]]]);
  assert.deepEqual(resolveFederatedCategoryAffinity([...input].reverse(), { index }), result);
  assert.equal(resolveFederatedCategoryAffinity(input, { index, preferredLanguages: ["de"] }).affinities[0]!.displayName, "Auftritt");
});

test("bounds: catalog matches past the match limit are cut and the result says so", () => {
  const ids = Array.from({ length: 70 }, (_, i) => `Q${900_000 + i}`);
  const big: RecommendationCatalog = {
    ...base,
    topics: base.topics.map((topic, position) => position === 0
      ? { ...topic, entityRefs: ids.map((id) => ({ source: "wikidata" as const, id })) }
      : topic)
  };
  const store = createFederatedCategoryTrustStore({
    mappings: ids.map((id) => ({ subject: "https://m.example/c/everything", predicate: "exactMatch" as const, object: `https://www.wikidata.org/entity/${id}` }))
  });
  const result = resolveFederatedCategoryAffinity(claims([tag("https://m.example/c/everything")], "https://m.example"), { index: createRecommendationCatalogIndex(big), store });
  assert.equal(result.truncated, true);
  assert.equal(result.affinities[0]!.entityIds.length, 64);
});

test("one publisher with an authenticated and an unauthenticated claim counts as authenticated", () => {
  const input = [
    ...claims([tag("https://a.example/c/jazz", { name: "Jazz fusion" })], "https://a.example", true),
    ...claims([tag("https://a.example/c/jazz", { name: "Jazz" })], "https://a.example", false)
  ];
  for (const ordered of [input, [...input].reverse()]) {
    assert.deepEqual(resolveFederatedCategoryAffinity(ordered, { index }).affinities[0]!.publishers, [{ origin: "https://a.example", authenticated: true, idOnPublisherOrigin: true }]);
  }
});

test("candidates do not depend on the order of the affinities, and a repeated affinity is refused", () => {
  const { affinities } = resolveFederatedCategoryAffinity(claims(FEP.lautiEvent.tag, "https://lauti.example"), { index });
  assert.equal(affinities.length, 2);
  const forward = buildFederatedCategoryTopicCandidates(affinities, CANDIDATE_OPTIONS);
  assert.deepEqual(buildFederatedCategoryTopicCandidates([...affinities].reverse(), CANDIDATE_OPTIONS), forward);
  assert.throws(() => buildFederatedCategoryTopicCandidates([affinities[0]!, affinities[0]!], CANDIDATE_OPTIONS), /Duplicate/u);
});

test("claims and affinities that grow while they are read are cut at the length they had at entry", () => {
  const first = claims([tag("https://a.example/c/first", { name: "First" })], "https://a.example");
  const extra = claims([tag("https://a.example/c/extra", { name: "Extra" })], "https://a.example");
  const live: RecommendationFederatedCategoryClaim[] = [];
  Object.defineProperty(live, "0", { enumerable: true, configurable: true, get(): RecommendationFederatedCategoryClaim { live.push(extra[0]!); return first[0]!; } });
  live.length = 1;
  const result = resolveFederatedCategoryAffinity(live, { index });
  assert.deepEqual(result.affinities.map((entry) => entry.categoryIri), ["https://a.example/c/first"]);

  const both = resolveFederatedCategoryAffinity([...first, ...extra], { index }).affinities;
  const grow: typeof both[number][] = [];
  Object.defineProperty(grow, "0", { enumerable: true, configurable: true, get() { grow.push(both[1]!); return both[0]!; } });
  grow.length = 1;
  assert.deepEqual(buildFederatedCategoryTopicCandidates(grow, CANDIDATE_OPTIONS).map((entry) => entry.nativeId), [both[0]!.categoryIri]);
  assert.throws(() => resolveFederatedCategoryAffinity(new Array(2 ** 31) as never, { index }), /Too many/u);
  assert.throws(() => buildFederatedCategoryTopicCandidates(new Array(2 ** 31) as never, CANDIDATE_OPTIONS), /Too many/u);
});

test("a forged claim is refused wherever it sits, including past the claim limit", () => {
  const real = claims([tag("https://a.example/c/ok", { name: "Ok" })], "https://a.example")[0]!;
  const many = Array.from({ length: LIMITS.maxClaims }, () => real);
  assert.throws(() => resolveFederatedCategoryAffinity([...many, { ...real }], { index }), /Invalid federated category claim\./u);
  assert.throws(() => resolveFederatedCategoryAffinity([...many, null as never], { index }), /Invalid federated category claim\./u);
});

test("options are read once: a getter cannot turn the label fallback on after the type check", () => {
  let reads = 0;
  const options = {
    index,
    get labelFallback(): boolean { reads += 1; return reads === 1 ? false : (("x" as unknown) as boolean); }
  };
  const result = resolveFederatedCategoryAffinity(claims([tag("https://a.example/c/jazz", { name: "Jazz" })], "https://a.example"), options);
  assert.deepEqual(result.affinities, []);
  assert.equal(reads, 1);
});

test("candidate options are read once each, so a getter cannot pass validation and then change the trust boundary", () => {
  const { affinities } = resolveFederatedCategoryAffinity(claims([tag("https://a.example/c/jazz", { name: "Jazz" })], "https://a.example"), { index });
  let reads = 0;
  const options = {
    sourceId: "activitypub-public-objects",
    observedAt: NOW,
    get trustBoundary(): "remote_provider" { reads += 1; return (reads === 1 ? "remote_provider" : "user_owned") as "remote_provider"; }
  };
  const [candidate] = buildFederatedCategoryTopicCandidates(affinities, options);
  assert.equal(reads, 1);
  assert.equal(candidate?.provenance[0]?.trustBoundary, "remote_provider");
});

test("160 hostile categories from ten origins cannot push a legitimate trusted category out of the 64 places", () => {
  // The hostile IRIs and origins sort before the legitimate ones, which is what used to cut it.
  const hostile = Array.from({ length: 160 }, (_, n) =>
    claims([tag(`https://a${String(n % 10)}.example/c/${String(n).padStart(3, "0")}`, { name: `Hostile${n}` })], `https://a${String(n % 10)}.example`)[0]!);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const legit = claims([tag("https://zzz.example/c/music", { name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] })], "https://zzz.example", true);
  const result = resolveFederatedCategoryAffinity([...hostile, ...legit], { index, store });
  assert.equal(result.truncated, true);
  assert.equal(result.affinities.length, LIMITS.maxAffinities);
  const kept = result.affinities.find((entry) => entry.categoryIri === "https://zzz.example/c/music");
  assert.deepEqual(kept?.entityIds, ["wikidata:Q638"]);
  assert.deepEqual(resolveFederatedCategoryAffinity([...hostile, ...legit].reverse(), { index, store }), result);
});

test("with no trust at all, one flooding origin still leaves a place for each quiet origin", () => {
  const flood = Array.from({ length: 200 }, (_, n) => claims([tag(`https://aaa.example/c/${String(n).padStart(3, "0")}`, { name: `Flood${n}` })], "https://aaa.example")[0]!);
  const quiet = Array.from({ length: 20 }, (_, n) => claims([tag(`https://q${String(n).padStart(2, "0")}.example/c/jazz`, { name: `Quiet${n}` })], `https://q${String(n).padStart(2, "0")}.example`)[0]!);
  const result = resolveFederatedCategoryAffinity([...flood, ...quiet], { index });
  assert.equal(result.affinities.length, LIMITS.maxAffinities);
  assert.equal(result.affinities.filter((entry) => entry.categoryIri.startsWith("https://q")).length, 20);
  assert.equal(result.affinities.filter((entry) => entry.categoryIri.startsWith("https://aaa.example/")).length, LIMITS.maxAffinities - 20);
});

test("the same flood past the claim limit cannot push out a trusted claim either", () => {
  const flood = Array.from({ length: LIMITS.maxClaims + 200 }, (_, n) => claims([tag(`https://s${String(n).padStart(5, "0")}.example/c/x`, { name: `Flood${n}` })], `https://s${String(n).padStart(5, "0")}.example`)[0]!);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const legit = claims([tag("https://zzz.example/c/music", { name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] })], "https://zzz.example", true);
  const result = resolveFederatedCategoryAffinity([...flood, ...legit], { index, store });
  assert.ok(result.affinities.some((entry) => entry.categoryIri === "https://zzz.example/c/music" && entry.entityIds[0] === "wikidata:Q638"));
});

test("160 hostile categories from 160 different origins still lose to a trusted route, because evidence ranks before turns", () => {
  const hostile = Array.from({ length: 160 }, (_, n) =>
    claims([tag(`https://a${String(n).padStart(3, "0")}.example/c/x`, { name: `Hostile${n}` })], `https://a${String(n).padStart(3, "0")}.example`)[0]!);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const legit = claims([tag("https://zzz.example/c/music", { name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] })], "https://zzz.example", true);
  const result = resolveFederatedCategoryAffinity([...hostile, ...legit], { index, store });
  assert.equal(result.affinities.length, LIMITS.maxAffinities);
  assert.ok(result.affinities.some((entry) => entry.categoryIri === "https://zzz.example/c/music" && entry.entityIds[0] === "wikidata:Q638"));
});

test("a trusted route outranks a bare catalog IRI when both compete for the last places", () => {
  const ids = Array.from({ length: 70 }, (_, i) => `Q${900_000 + i}`);
  const wide = createRecommendationCatalogIndex({
    ...base,
    topics: base.topics.map((topic, position) => position === 0
      ? { ...topic, entityRefs: [...(topic.entityRefs ?? []), ...ids.map((id) => ({ source: "wikidata" as const, id }))] }
      : topic)
  });
  // Seventy categories whose own IRI is a catalog entity, each from its own origin, so only evidence can separate them.
  const bare = ids.map((id, n) => claims([{ type: "Category", id: `https://www.wikidata.org/entity/${id}`, name: id }], `https://b${String(n).padStart(2, "0")}.example`)[0]!);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const legit = claims([tag("https://zzz.example/c/music", { name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] })], "https://zzz.example", true);
  const result = resolveFederatedCategoryAffinity([...bare, ...legit], { index: wide, store });
  assert.equal(result.affinities.length, LIMITS.maxAffinities);
  assert.ok(result.affinities.some((entry) => entry.categoryIri === "https://zzz.example/c/music"));
});

test("source_asserted needs the publisher to own the category IRI, and an operator mapping does not change that", () => {
  const state = (iri: string, origin: string, authenticated: boolean, store?: ReturnType<typeof createFederatedCategoryTrustStore>) => {
    const { affinities } = resolveFederatedCategoryAffinity(claims([tag(iri, { name: "Music" })], origin, authenticated), { index, ...(store === undefined ? {} : { store }) });
    return buildFederatedCategoryTopicCandidates(affinities, CANDIDATE_OPTIONS).map((candidate) => candidate.verification.state);
  };
  const Q638 = "https://www.wikidata.org/entity/Q638";
  // An authenticated origin that calls Wikidata's entity its own category has not said anything about itself.
  assert.deepEqual(state(Q638, "https://hostile.example", true), ["unverified_hint"]);
  assert.deepEqual(state("https://elsewhere.example/c/music", "https://hostile.example", true), ["unverified_hint"]);
  // Its own category, authenticated: source_asserted. Not authenticated: still only a hint.
  assert.deepEqual(state("https://hostile.example/c/music", "https://hostile.example", true), ["source_asserted"]);
  assert.deepEqual(state("https://hostile.example/c/music", "https://hostile.example", false), ["unverified_hint"]);
  // The operator mapping Q638 says something about Q638, not about this publisher. A hostile origin
  // that names it as its own id still only gets a hint, authenticated or not.
  const mapped = createFederatedCategoryTrustStore({ mappings: [{ subject: Q638, predicate: "exactMatch", object: "https://m.example/c/music" }] });
  assert.deepEqual(state(Q638, "https://hostile.example", true, mapped), ["unverified_hint"]);
  assert.deepEqual(state(Q638, "https://hostile.example", false, mapped), ["unverified_hint"]);
  // The owner of a mapped category keeps source_asserted.
  const own = createFederatedCategoryTrustStore({ mappings: [{ subject: "https://m.example/c/music", predicate: "exactMatch", object: Q638 }] });
  assert.deepEqual(state("https://m.example/c/music", "https://m.example", true, own), ["source_asserted"]);
  assert.deepEqual(state("https://m.example/c/music", "https://hostile.example", true, own), ["unverified_hint"]);
});

test("one publisher that owns the category is enough, and a foreign authenticated one adds nothing", () => {
  const both = [
    ...claims([tag("https://owner.example/c/music", { name: "Music" })], "https://owner.example", true),
    ...claims([tag("https://owner.example/c/music", { name: "Music" })], "https://other.example", true)
  ];
  const { affinities } = resolveFederatedCategoryAffinity(both, { index });
  assert.deepEqual(affinities[0]!.publishers.map((entry) => [entry.origin, entry.idOnPublisherOrigin]), [["https://other.example", false], ["https://owner.example", true]]);
  assert.deepEqual(buildFederatedCategoryTopicCandidates(affinities, CANDIDATE_OPTIONS).map((entry) => entry.verification.state), ["source_asserted"]);
  const foreignOnly = resolveFederatedCategoryAffinity(both.slice(1), { index }).affinities;
  assert.deepEqual(buildFederatedCategoryTopicCandidates(foreignOnly, CANDIDATE_OPTIONS).map((entry) => entry.verification.state), ["unverified_hint"]);
});

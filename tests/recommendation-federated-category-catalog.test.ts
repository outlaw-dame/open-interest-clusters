import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1,
  createRecommendationCatalogIndex,
  normalizeRecommendationCatalog,
  type RecommendationCatalog
} from "../src/index.js";
import { isRecommendationCatalogWikidataId } from "../src/recommendation/catalog-entity-resolution.js";
import {
  RECOMMENDATION_FEDERATED_CATEGORY_CATALOG_LIMITS,
  resolveFederatedCategoryClaimsToCatalog
} from "../src/recommendation/federated-category-catalog.js";
import {
  getFederatedCategoryWikidataId,
  normalizeActivityPubCategoryTags,
  type RecommendationFederatedCategoryClaim
} from "../src/recommendation/federated-category-claims.js";
import { createFederatedCategoryTrustStore } from "../src/recommendation/federated-category-trust.js";

const FEP = JSON.parse(readFileSync(new URL("../../tests/fixtures/fep-2fa1-examples.json", import.meta.url), "utf8")) as Record<string, any>;
const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_CATALOG_LIMITS;

// The shipped entity catalog knows Q638 (Music) but not Q8341 (Jazz). This copy adds Q8341 to one
// topic so the FEP's jazz example has something to resolve to. It is a test catalog, not shipped data.
function catalogWithJazz(): RecommendationCatalog {
  const base = normalizeRecommendationCatalog(RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1);
  return {
    ...base,
    topics: base.topics.map((topic) => topic.id === "music.releases"
      ? { ...topic, entityRefs: [...(topic.entityRefs ?? []), { source: "wikidata" as const, id: "Q8341", label: "Jazz" }] }
      : topic)
  };
}

const index = createRecommendationCatalogIndex(catalogWithJazz());

function claims(tags: unknown[], origin: string, authenticated = false): RecommendationFederatedCategoryClaim[] {
  return [...normalizeActivityPubCategoryTags(tags, { publisherOrigin: origin, publisherOriginAuthenticated: authenticated }).claims];
}

test("Q638 and Q8341 resolve when a trusted mapping or trusted claim connects them (FEP examples)", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example", "https://event-instance.example"] });
  const result = resolveFederatedCategoryClaimsToCatalog(
    [...claims([FEP.videoApplicationCategory], "https://video-application.example", true), ...claims([FEP.instanceJazzCategory], "https://event-instance.example", true)],
    index,
    { store }
  );
  assert.deepEqual(result.matches.map((match) => [match.categoryIri, match.entityRef.id, match.relation, match.via]), [
    ["https://event-instance.example/vocab/topic/jazz", "Q8341", "same", "trusted_exact_match"],
    ["https://video-application.example/vocab/category/music", "Q638", "same", "trusted_exact_match"]
  ]);
  assert.deepEqual(result.matches[0]!.topicIds, ["music.releases"]);
  assert.deepEqual(result.matches[1]!.topicIds, ["music"]);
  assert.equal(result.truncated, false);
});

test("without trust, a claim's Wikidata exactMatch resolves to nothing", () => {
  const input = [...claims([FEP.videoApplicationCategory], "https://video-application.example", true), ...claims([FEP.summaryEvent.tag[0]], "https://instance.example", true)];
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(input, index).matches, []);
  const other = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://elsewhere.example"] });
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(input, index, { store: other }).matches, []);
});

test("a hostile object cannot reach a catalog topic by claiming exactMatch to Wikidata", () => {
  const hostile = claims(Array.from({ length: 16 }, (_, i) => ({
    type: "Category", id: `https://hostile.example/c/${i}`, name: `x${i}`, exactMatch: ["http://www.wikidata.org/entity/Q638", "https://www.wikidata.org/entity/Q8341"]
  })), "https://hostile.example", true);
  assert.equal(hostile.length, 16);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example"] });
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(hostile, index, { store }).matches, []);
});

test("a category whose own id is a Wikidata IRI resolves by the same-IRI rule, http or https", () => {
  const own = claims([{ type: "Category", id: "https://www.wikidata.org/entity/Q638", name: "Music" }], "https://instance.example");
  const result = resolveFederatedCategoryClaimsToCatalog(own, index);
  assert.deepEqual(result.matches.map((match) => [match.entityRef.id, match.via]), [["Q638", "own_iri"]]);
  // The FEP writes Wikidata with http in its examples. As an id that is refused, as a relation it is rewritten.
  assert.deepEqual(claims([{ type: "Category", id: "http://www.wikidata.org/entity/Q638", name: "Music" }], "https://instance.example"), []);
  const viaMapping = createFederatedCategoryTrustStore({ mappings: [{ subject: "https://lauti.example/vocab/topic/jazz", predicate: "exactMatch", object: "http://www.wikidata.org/entity/Q8341" }] });
  const jazz = claims([FEP.lautiEvent.tag[1]], "https://lauti.example");
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(jazz, index, { store: viaMapping }).matches.map((match) => [match.entityRef.id, match.via]), [["Q8341", "mapping_exact_match"]]);
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(jazz, index).matches, [], "without the table, a lauti.example IRI is opaque");
});

test("malformed Wikidata ids are refused and never reach the catalog lookup", () => {
  for (const id of ["Q0", "Q01", "Q", "q638", "Q638x", "Q12345678901234567", "P31", "Q-1", "Q6 38"]) {
    assert.equal(isRecommendationCatalogWikidataId(id), false, id);
    assert.equal(getFederatedCategoryWikidataId(`https://www.wikidata.org/entity/${id}`), null, id);
  }
  assert.equal(isRecommendationCatalogWikidataId("Q1234567890123456"), true);
  assert.equal(getFederatedCategoryWikidataId("https://www.wikidata.org/entity/Q638"), "Q638");
  assert.equal(getFederatedCategoryWikidataId("https://www.wikidata.org/wiki/Q638"), null);
  assert.equal(getFederatedCategoryWikidataId("https://wikidata.org/entity/Q638"), null);
  // Through the claim normalizer the bad ids never become relation values at all.
  const claim = claims([{ type: "Category", id: "https://x.example/c", name: "x", exactMatch: ["https://www.wikidata.org/entity/Q0", "https://www.wikidata.org/entity/Q01", "https://www.wikidata.org/entity/Qabc"] }], "https://x.example", true)[0]!;
  assert.deepEqual(claim.exactMatch, []);
});

test("closeMatch and broader are not applied by default, and a local table can opt in to broader only", () => {
  const store = createFederatedCategoryTrustStore({
    mappings: [
      { subject: "https://lauti.example/vocab/topic/jazz", predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q8341" },
      { subject: "https://www.wikidata.org/entity/Q8341", predicate: "broader", object: "https://www.wikidata.org/entity/Q638" },
      { subject: "https://lauti.example/vocab/topic/jazz", predicate: "closeMatch", object: "https://www.wikidata.org/entity/Q638" }
    ]
  });
  const jazz = claims([{ ...FEP.lautiEvent.tag[1], closeMatch: "https://www.wikidata.org/entity/Q638", broader: "https://www.wikidata.org/entity/Q638" }], "https://lauti.example", true);
  const defaults = resolveFederatedCategoryClaimsToCatalog(jazz, index, { store });
  assert.deepEqual(defaults.matches.map((match) => match.entityRef.id), ["Q8341"], "no broader, no close");
  const withDepth = resolveFederatedCategoryClaimsToCatalog(jazz, index, { store, maxBroaderDepth: 1 });
  assert.deepEqual(withDepth.matches.map((match) => [match.entityRef.id, match.relation]), [["Q638", "broader"], ["Q8341", "same"]]);
  // The claim's own broader never counts: with an empty table nothing changes at any depth.
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(jazz, index, { maxBroaderDepth: 3 }).matches, []);
});

test("when the same entity is reached as same and as broader, it is reported once, as same", () => {
  const store = createFederatedCategoryTrustStore({
    mappings: [
      { subject: "https://lauti.example/vocab/topic/jazz", predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q638" },
      { subject: "https://lauti.example/vocab/topic/jazz", predicate: "broader", object: "https://www.wikidata.org/entity/Q638" }
    ]
  });
  const jazz = claims([FEP.lautiEvent.tag[1]], "https://lauti.example");
  const result = resolveFederatedCategoryClaimsToCatalog(jazz, index, { store, maxBroaderDepth: 1 });
  assert.deepEqual(result.matches.map((match) => match.relation), ["same"]);
});

test("maxMatches is enforced at the limit and just over, with a truncation flag", () => {
  const own = Array.from({ length: 3 }, (_, i) => ({ type: "Category", id: `https://www.wikidata.org/entity/Q${i === 0 ? 638 : i === 1 ? 8341 : 7889}`, name: `n${i}` }));
  const input = claims(own, "https://instance.example");
  assert.equal(input.length, 3);
  const exact = resolveFederatedCategoryClaimsToCatalog(input, index, { maxMatches: 3 });
  assert.equal(exact.matches.length, 3);
  assert.equal(exact.truncated, false);
  const capped = resolveFederatedCategoryClaimsToCatalog(input, index, { maxMatches: 2 });
  assert.equal(capped.matches.length, 2);
  assert.equal(capped.truncated, true);
  // Which two stay is settled by the ordering rule, not by IRI order or input order. The output is still sorted.
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog([...input].reverse(), index, { maxMatches: 2 }), capped);
  assert.deepEqual(capped.matches.map((match) => match.categoryIri), [...capped.matches.map((match) => match.categoryIri)].sort());
  for (const bad of [0, -1, 1.5, LIMITS.hardMaxMatches + 1, "3" as unknown as number, NaN]) {
    assert.throws(() => resolveFederatedCategoryClaimsToCatalog(input, index, { maxMatches: bad }), /maxMatches/u);
  }
  assert.equal(resolveFederatedCategoryClaimsToCatalog(input, index, { maxMatches: LIMITS.hardMaxMatches }).matches.length, 3);
});

test("the same claim twice, or two objects tagged with one category IRI, give one match", () => {
  const store = createFederatedCategoryTrustStore({ mappings: [{ subject: "https://lauti.example/vocab/topic/jazz", predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q8341" }] });
  const one = claims([FEP.lautiEvent.tag[1]], "https://lauti.example");
  const two = claims([FEP.lautiEvent.tag[1]], "https://other-object.example");
  assert.equal(resolveFederatedCategoryClaimsToCatalog([...one, ...one, ...two], index, { store }).matches.length, 1);
});

test("lookups are capped at 128 distinct Wikidata ids per call, and the result says so", () => {
  // One category can reach at most maxRelationResults ids through the table, so the rows are spread
  // over several categories of 50 rows each.
  const rowsFor = (count: number) => Array.from({ length: count }, (_, i) => ({
    subject: `https://many.example/c/root${Math.floor(i / 50)}`, predicate: "exactMatch" as const, object: `https://www.wikidata.org/entity/Q${900000000 + i}`
  }));
  const roots = (count: number) => claims(
    Array.from({ length: Math.ceil(count / 50) }, (_, r) => ({ type: "Category", id: `https://many.example/c/root${r}`, name: `root${r}` })),
    "https://many.example"
  );
  const run = (count: number) => resolveFederatedCategoryClaimsToCatalog(roots(count), index, { store: createFederatedCategoryTrustStore({ mappings: rowsFor(count) }) });
  assert.equal(run(LIMITS.maxLookups - 1).truncated, false);
  assert.equal(run(LIMITS.maxLookups).truncated, false);
  assert.equal(run(LIMITS.maxLookups + 1).truncated, true);
  assert.deepEqual(run(2_000).matches, [], "none of these ids is in the catalog, and the work stayed bounded");
});

test("determinism: shuffled claims and shuffled table rows give identical output", () => {
  const rows = [
    { subject: "https://a.example/1", predicate: "exactMatch" as const, object: "https://www.wikidata.org/entity/Q638" },
    { subject: "https://b.example/1", predicate: "exactMatch" as const, object: "https://www.wikidata.org/entity/Q8341" },
    { subject: "https://c.example/1", predicate: "exactMatch" as const, object: "https://www.wikidata.org/entity/Q7889" }
  ];
  const input = ["a", "b", "c"].map((letter) => claims([{ type: "Category", id: `https://${letter}.example/1`, name: letter }], `https://${letter}.example`)[0]!);
  const base = JSON.stringify(resolveFederatedCategoryClaimsToCatalog(input, index, { store: createFederatedCategoryTrustStore({ mappings: rows }) }));
  const permutations = [[2, 1, 0], [1, 0, 2], [0, 2, 1]];
  for (const order of permutations) {
    const shuffled = order.map((position) => input[position]!);
    const reversedRows = [...rows].reverse();
    assert.equal(JSON.stringify(resolveFederatedCategoryClaimsToCatalog(shuffled, index, { store: createFederatedCategoryTrustStore({ mappings: reversedRows }) })), base);
  }
});

test("the caller's claim array is read once up front and never changed", () => {
  const input = claims([FEP.lautiEvent.tag[1]], "https://lauti.example");
  const frozenCopy = Object.freeze([...input]);
  const store = createFederatedCategoryTrustStore({ mappings: [{ subject: input[0]!.categoryIri, predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q638" }] });
  const result = resolveFederatedCategoryClaimsToCatalog(frozenCopy, index, { store });
  input.length = 0;
  assert.equal(result.matches.length, 1, "result is a snapshot");
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.matches) && Object.isFrozen(result.matches[0]));
});

test("inputs that are not normalizer claims are refused, and no network is touched", () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network access is not allowed here"); }) as typeof fetch;
  try {
    const real = claims([FEP.lautiEvent.tag[1]], "https://lauti.example");
    assert.throws(() => resolveFederatedCategoryClaimsToCatalog([{ ...real[0]! }], index), /claim/u);
    assert.throws(() => resolveFederatedCategoryClaimsToCatalog("nope" as never, index), /catalog input/u);
    assert.throws(() => resolveFederatedCategoryClaimsToCatalog(real, index, { store: { trustedVocabularyOrigins: [] } as never }), /trust store/u);
    assert.deepEqual(resolveFederatedCategoryClaimsToCatalog([], index), { matches: [], truncated: false });
  } finally {
    globalThis.fetch = original;
  }
});

test("the result holds only matches and a flag: no profile, signal or viewer data goes in or comes out", () => {
  const result = resolveFederatedCategoryClaimsToCatalog(claims([FEP.lautiEvent.tag[1]], "https://lauti.example"), index);
  assert.deepEqual(Object.keys(result).sort(), ["matches", "truncated"]);
});

test("claim order never decides the reported route when two publishers share a category IRI", () => {
  const tag = { type: "Category", id: "https://instance.example/vocab/music", name: "Music", exactMatch: "https://www.wikidata.org/entity/Q638" };
  const trusted = claims([tag], "https://instance.example", true);
  const untrusted = claims([tag], "https://other.example", false);
  const store = createFederatedCategoryTrustStore({
    trustedVocabularyOrigins: ["https://instance.example"],
    mappings: [{ subject: tag.id, predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q638" }]
  });
  const forward = resolveFederatedCategoryClaimsToCatalog([...trusted, ...untrusted], index, { store });
  const backward = resolveFederatedCategoryClaimsToCatalog([...untrusted, ...trusted], index, { store });
  assert.deepEqual(backward, forward);
  assert.deepEqual(forward.matches.map((match) => match.via), ["trusted_exact_match"]);
  // Only the untrusted claim: the operator's table is the one thing that connects it.
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(untrusted, index, { store }).matches.map((match) => match.via), ["mapping_exact_match"]);
});

test("the caller's claim array keeps its order (no in-place sort)", () => {
  const input = claims([FEP.lautiEvent.tag[0], FEP.lautiEvent.tag[1]], "https://lauti.example");
  const store = createFederatedCategoryTrustStore({ mappings: [
    { subject: input[0]!.categoryIri, predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q638" },
    { subject: input[1]!.categoryIri, predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q8341" }
  ] });
  const reversed = [...input].reverse();
  const before = [...reversed];
  const result = resolveFederatedCategoryClaimsToCatalog(reversed, index, { store });
  assert.equal(result.matches.length, 2);
  assert.deepEqual(reversed, before);
  assert.deepEqual(reversed.map((claim) => claim.categoryIri), before.map((claim) => claim.categoryIri));
});

test("two publishers sharing an IRI: an entity one reaches as same and the other as broader is reported as same, in any order", () => {
  const tag = { type: "Category", id: "https://instance.example/vocab/music", name: "Music", exactMatch: "https://www.wikidata.org/entity/Q638" };
  const trusted = claims([tag], "https://instance.example", true);
  const untrusted = claims([tag], "https://other.example", false);
  const store = createFederatedCategoryTrustStore({
    trustedVocabularyOrigins: ["https://instance.example"],
    mappings: [{ subject: tag.id, predicate: "broader", object: "https://www.wikidata.org/entity/Q638" }]
  });
  const options = { store, maxBroaderDepth: 1 };
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(untrusted, index, options).matches.map((match) => match.relation), ["broader"]);
  for (const input of [[...trusted, ...untrusted], [...untrusted, ...trusted]]) {
    assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(input, index, options).matches.map((match) => match.relation), ["same"]);
  }
});

test("a claims array that grows while it is read is cut at the length it had at entry", () => {
  const first = claims([{ type: "Category", id: "https://w.example/c/first", name: "First" }], "https://w.example");
  const extra = claims([{ type: "Category", id: "https://www.wikidata.org/entity/Q638", name: "Music" }], "https://w.example");
  const live: RecommendationFederatedCategoryClaim[] = [];
  Object.defineProperty(live, "0", { enumerable: true, configurable: true, get(): RecommendationFederatedCategoryClaim { live.push(extra[0]!); return first[0]!; } });
  live.length = 1;
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog(live, index), { matches: [], truncated: false });
});

test("an array of claims with an absurd length is refused before anything is read", () => {
  assert.throws(() => resolveFederatedCategoryClaimsToCatalog(new Array(2 ** 31) as never, index), /Too many/u);
});

test("a hub with 10,000 rows and 1,024 claims naming it resolves quickly, in bounded memory, and says it was cut", () => {
  const hub = "https://www.wikidata.org/entity/Q638";
  const rows = Array.from({ length: 10_000 }, (_, n) => ({ subject: `https://hub.example/c/spoke${String(n).padStart(5, "0")}`, predicate: "exactMatch" as const, object: hub }));
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: rows });
  const many = Array.from({ length: 1_024 }, (_, n) =>
    claims([{ type: "Category", id: `https://trusted.example/c/${n}`, name: "x", exactMatch: [hub] }], "https://trusted.example", true)[0]!);
  const memoryBefore = process.memoryUsage().heapUsed;
  const started = process.hrtime.bigint();
  const result = resolveFederatedCategoryClaimsToCatalog(many, index, { store, maxMatches: 64 });
  const milliseconds = Number(process.hrtime.bigint() - started) / 1e6;
  const memoryGrowth = process.memoryUsage().heapUsed - memoryBefore;
  assert.equal(result.truncated, true);
  assert.ok(result.matches.length > 0 && result.matches.length <= 64);
  // Before the cap, this took about 9 s and 1.5 GB. The bounds are loose so a slow runner passes.
  assert.ok(milliseconds < 3_000, `took ${milliseconds} ms`);
  assert.ok(memoryGrowth < 400 * 1024 * 1024, `grew ${memoryGrowth} bytes`);
  const reversed = resolveFederatedCategoryClaimsToCatalog([...many].reverse(), index, { store, maxMatches: 64 });
  assert.deepEqual(reversed, result);
});

test("catalog limits cut by evidence: a trusted route is kept when hostile own-IRI claims fill the match limit", () => {
  const ids = Array.from({ length: 70 }, (_, i) => `Q${900_000 + i}`);
  const base = normalizeRecommendationCatalog(RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1);
  const big = createRecommendationCatalogIndex({
    ...base,
    topics: base.topics.map((topic, position) => position === 0
      ? { ...topic, entityRefs: [...(topic.entityRefs ?? []), ...ids.map((id) => ({ source: "wikidata" as const, id }))] }
      : topic)
  });
  const hostile = ids.map((id, n) => claims([{ type: "Category", id: `https://www.wikidata.org/entity/${id}`, name: id }], `https://aaa${String(n).padStart(2, "0")}.example`)[0]!);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const legit = claims([{ type: "Category", id: "https://zzz.example/c/music", name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] }], "https://zzz.example", true);
  const result = resolveFederatedCategoryClaimsToCatalog([...hostile, ...legit], big, { store, maxMatches: 8 });
  assert.equal(result.truncated, true);
  assert.equal(result.matches.length, 8);
  assert.ok(result.matches.some((match) => match.categoryIri === "https://zzz.example/c/music" && match.via === "trusted_exact_match"));
  assert.deepEqual(resolveFederatedCategoryClaimsToCatalog([...hostile, ...legit].reverse(), big, { store, maxMatches: 8 }), result);
});

test("past the claim limit, claims with a trusted route stay and the call says it cut", () => {
  const flood = Array.from({ length: LIMITS.maxClaims + 50 }, (_, n) => claims([{ type: "Category", id: `https://s${String(n).padStart(5, "0")}.example/c/x`, name: "x" }], `https://s${String(n).padStart(5, "0")}.example`)[0]!);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const legit = claims([{ type: "Category", id: "https://zzz.example/c/music", name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] }], "https://zzz.example", true);
  const result = resolveFederatedCategoryClaimsToCatalog([...flood, ...legit], index, { store });
  assert.equal(result.truncated, true);
  assert.deepEqual(result.matches.map((match) => match.entityRef.id), ["Q638"]);
});

test("the match limit gives each origin a turn: a flood from one origin does not hide a single claim from another", () => {
  const ids = Array.from({ length: 70 }, (_, i) => `Q${900_000 + i}`);
  const base = normalizeRecommendationCatalog(RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1);
  const wide = createRecommendationCatalogIndex({
    ...base,
    topics: base.topics.map((topic, position) => position === 0
      ? { ...topic, entityRefs: [...(topic.entityRefs ?? []), ...ids.map((id) => ({ source: "wikidata" as const, id }))] }
      : topic)
  });
  const flood = claims(ids.map((id) => ({ type: "Category", id: `https://www.wikidata.org/entity/${id}`, name: id })), "https://aaa.example");
  const quiet = claims([{ type: "Category", id: "https://www.wikidata.org/entity/Q638", name: "Music" }], "https://zzz.example");
  const result = resolveFederatedCategoryClaimsToCatalog([...flood, ...quiet], wide, { maxMatches: 2 });
  assert.equal(result.matches.length, 2);
  assert.ok(result.matches.some((match) => match.entityRef.id === "Q638"));
});

test("every malformed claim gets the same fixed refusal, with few claims or many", () => {
  const index = createRecommendationCatalogIndex(normalizeRecommendationCatalog(RECOMMENDATION_GLOBAL_ENTITY_CATALOG_V1));
  const real = normalizeActivityPubCategoryTags([{ type: "Category", id: "https://a.example/c/x", name: "x" }], { publisherOrigin: "https://a.example" }).claims[0]!;
  const bad: unknown[] = [null, undefined, 1, "text", [], {}, { ...real }, Object.freeze({ ...real }), JSON.parse(JSON.stringify(real))];
  for (const entry of bad) {
    for (const filler of [0, 1_100]) {
      const claims = [...Array.from({ length: filler }, () => real), entry] as never;
      assert.throws(
        () => resolveFederatedCategoryClaimsToCatalog(claims, index),
        (error: unknown) => error instanceof TypeError && error.message === "Invalid federated category claim."
      );
    }
  }
});

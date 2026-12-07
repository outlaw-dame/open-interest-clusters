import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  normalizeActivityPubCategoryTags,
  type RecommendationFederatedCategoryClaim
} from "../src/recommendation/federated-category-claims.js";
import {
  RECOMMENDATION_FEDERATED_CATEGORY_TRUST_LIMITS,
  areFederatedCategoryClaimsSame,
  createFederatedCategoryTrustStore,
  getFederatedCategoryRelations,
  getTrustedFederatedCategoryExactMatches
} from "../src/recommendation/federated-category-trust.js";

const FEP = JSON.parse(readFileSync(new URL("../../tests/fixtures/fep-2fa1-examples.json", import.meta.url), "utf8")) as Record<string, any>;
const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_TRUST_LIMITS;
const Q638 = "https://www.wikidata.org/entity/Q638";
const Q8341 = "https://www.wikidata.org/entity/Q8341";

function claimFor(
  value: Record<string, unknown>,
  publisherOrigin: string,
  publisherOriginAuthenticated = false
): RecommendationFederatedCategoryClaim {
  const { claims } = normalizeActivityPubCategoryTags([value], { publisherOrigin, publisherOriginAuthenticated });
  assert.equal(claims.length, 1);
  return claims[0]!;
}

const videoApp = (authenticated = false): RecommendationFederatedCategoryClaim =>
  claimFor(FEP.videoApplicationCategory, "https://video-application.example", authenticated);
const eventInstanceJazz = (authenticated = false): RecommendationFederatedCategoryClaim =>
  claimFor(FEP.instanceJazzCategory, "https://event-instance.example", authenticated);

test("default store is fail-closed: no exactMatch is trusted, however it is claimed", () => {
  const claim = videoApp(true);
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(claim), []);
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(claim, createFederatedCategoryTrustStore()), []);
  const relations = getFederatedCategoryRelations(claim);
  assert.deepEqual(relations.same, [{ iri: claim.categoryIri, via: "own_iri" }]);
  assert.deepEqual(relations.close, []);
  assert.deepEqual(relations.broader, []);
});

test("FEP security warning: a hostile Category claiming exactMatch to a trusted category is not trusted", () => {
  // The operator trusts the music vocabulary at trusted.example, and trusts Wikidata as a target.
  const store = createFederatedCategoryTrustStore({
    trustedVocabularyOrigins: ["https://trusted.example"],
    allowedExactMatchTargetOrigins: ["https://www.wikidata.org"],
    mappings: [{ subject: "https://trusted.example/vocab/music", predicate: "exactMatch", object: Q638 }]
  });
  const trustedMusic = claimFor({ type: "Category", id: "https://trusted.example/vocab/music", name: "Music", exactMatch: Q638 }, "https://trusted.example", true);
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(trustedMusic, store), [Q638]);

  const hostileClaims: Array<[string, RecommendationFederatedCategoryClaim]> = [
    ["claims the trusted category's IRI as exactMatch", claimFor({ type: "Category", id: "https://hostile.example/c/spam", name: "Spam", exactMatch: ["https://trusted.example/vocab/music", Q638] }, "https://hostile.example", true)],
    ["same, unauthenticated publisher", claimFor({ type: "Category", id: "https://hostile.example/c/spam", name: "Spam", exactMatch: [Q638] }, "https://hostile.example", false)],
    ["uses the trusted origin's id but is published from elsewhere", claimFor({ type: "Category", id: "https://trusted.example/vocab/music", name: "Music", exactMatch: ["https://hostile.example/target"] }, "https://hostile.example", true)],
    ["trusted origin but publisher origin not authenticated", claimFor({ type: "Category", id: "https://trusted.example/vocab/music", name: "Music", exactMatch: ["https://hostile.example/target"] }, "https://trusted.example", false)],
    ["claims to be a trusted origin through a look-alike host", claimFor({ type: "Category", id: "https://trusted.example.hostile.example/vocab/music", name: "Music", exactMatch: [Q638] }, "https://trusted.example.hostile.example", true)],
    ["trusted origin spelled with a Cyrillic letter", claimFor({ type: "Category", id: "https://truѕted.example/vocab/music", name: "Music", exactMatch: [Q638] }, "https://truѕted.example", true)]
  ];
  for (const [label, hostile] of hostileClaims) {
    assert.deepEqual(getTrustedFederatedCategoryExactMatches(hostile, store), [], label);
    // Carrying the trusted category's own IRI is "the same category" by the FEP's first rule, but the
    // extra exactMatch values that claim brings along are still not believed (checked above and below).
    const sameIri = hostile.categoryIri === trustedMusic.categoryIri;
    assert.equal(areFederatedCategoryClaimsSame(hostile, trustedMusic, store), sameIri, label);
    assert.equal(areFederatedCategoryClaimsSame(trustedMusic, hostile, store), sameIri, label);
    const identities = getFederatedCategoryRelations(hostile, store).same.map((entry) => entry.iri);
    assert.equal(identities.includes("https://hostile.example/target"), false, label);
    // Q638 is reachable for the trusted IRI only because the operator's mapping row says so.
    assert.equal(identities.includes(Q638), sameIri, label);
  }
});

test("a trusted, authenticated publisher cannot vouch for a category id that lives on another origin", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"] });
  const borrowed = claimFor({ type: "Category", id: "https://other.example/vocab/music", name: "Music", exactMatch: Q638 }, "https://trusted.example", true);
  assert.equal(borrowed.idOnPublisherOrigin, false);
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(borrowed, store), []);
  const own = claimFor({ type: "Category", id: "https://trusted.example/vocab/music", name: "Music", exactMatch: Q638 }, "https://trusted.example", true);
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(own, store), [Q638]);
});

test("FEP security warning: the trust decision never comes from the object being classified", () => {
  // Every field a hostile object controls is set to look as trusted as it can. Only the store counts.
  const hostile = claimFor({
    type: "Category", id: "https://hostile.example/c/1", name: "Music", inScheme: "https://trusted.example/scheme#Trusted",
    exactMatch: [Q638, "https://trusted.example/vocab/music"], trusted: true, publisherOriginAuthenticated: true, idOnPublisherOrigin: true
  }, "https://hostile.example");
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"] });
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(hostile, store), []);
  assert.equal(hostile.publisherOriginAuthenticated, false);
  // And a fake store handed over as data is refused outright.
  const fake = JSON.parse(JSON.stringify({ trustedVocabularyOrigins: ["https://hostile.example"], allowedExactMatchTargetOrigins: [], mappingCount: 0 }));
  assert.throws(() => getTrustedFederatedCategoryExactMatches(hostile, fake), /trust store/u);
  assert.throws(() => getFederatedCategoryRelations(hostile, { ...store }), /trust store/u);
});

test("claims that did not come from the normalizer are refused", () => {
  const real = videoApp(true);
  assert.throws(() => getTrustedFederatedCategoryExactMatches({ ...real }), /claim/u);
  assert.throws(() => getFederatedCategoryRelations(JSON.parse(JSON.stringify(real))), /claim/u);
  assert.throws(() => areFederatedCategoryClaimsSame(real, { ...real }), /claim/u);
});

test("Option B: a trusted, authenticated origin vouches for its own exactMatch (FEP examples)", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://video-application.example"] });
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(videoApp(true), store), [
    "https://event-application.example/vocab/topic/jazz", Q638
  ]);
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(videoApp(false), store), [], "unauthenticated publisher");
  const restricted = createFederatedCategoryTrustStore({
    trustedVocabularyOrigins: ["https://video-application.example"],
    allowedExactMatchTargetOrigins: ["https://www.wikidata.org"]
  });
  assert.deepEqual(getTrustedFederatedCategoryExactMatches(videoApp(true), restricted), [Q638]);
});

test("FEP matching rule 1: the same IRI is the same category, with no trust needed", () => {
  const a = claimFor({ type: "Category", id: "https://x.example/c/jazz", name: "Jazz" }, "https://one.example");
  const b = claimFor({ type: "Category", id: "https://x.example/c/jazz", name: "Jazzmusik" }, "https://two.example");
  assert.equal(areFederatedCategoryClaimsSame(a, b), true);
  const other = claimFor({ type: "Category", id: "https://x.example/c/blues", name: "Blues" }, "https://one.example");
  assert.equal(areFederatedCategoryClaimsSame(a, other), false);
});

test("FEP matching rule 2: a trusted exactMatch to the other category's IRI, in either direction", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example", "https://video-application.example"] });
  const instanceJazz = eventInstanceJazz(true);
  const appJazz = claimFor({ type: "Category", id: "https://event-application.example/vocab/topic/jazz", name: "Jazz" }, "https://event-application.example");
  assert.equal(areFederatedCategoryClaimsSame(instanceJazz, appJazz, store), true);
  assert.equal(areFederatedCategoryClaimsSame(appJazz, instanceJazz, store), true);
  assert.equal(areFederatedCategoryClaimsSame(eventInstanceJazz(false), appJazz, store), false, "untrusted claim");
  assert.equal(areFederatedCategoryClaimsSame(instanceJazz, appJazz), false, "empty store");
});

test("FEP matching rule 3: both have a trusted exactMatch to the same IRI, and each side needs its own trust", () => {
  const instanceJazz = eventInstanceJazz(true);
  const videoMusic = videoApp(true);
  // Both point at https://event-application.example/vocab/topic/jazz.
  const both = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example", "https://video-application.example"] });
  assert.equal(areFederatedCategoryClaimsSame(instanceJazz, videoMusic, both), true);
  // Only one side trusted: a shared target must not merge them.
  const oneSide = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example"] });
  assert.equal(areFederatedCategoryClaimsSame(instanceJazz, videoMusic, oneSide), false);
  // Even a hub the operator trusts as a target does not turn an untrusted claim into a trusted one.
  const hubOnly = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example"], allowedExactMatchTargetOrigins: ["https://www.wikidata.org"] });
  const hostileToHub = claimFor({ type: "Category", id: "https://hostile.example/c/1", name: "x", exactMatch: Q638 }, "https://hostile.example", true);
  const instanceToHub = claimFor({ type: "Category", id: "https://event-instance.example/c/music", name: "Music", exactMatch: Q638 }, "https://event-instance.example", true);
  assert.equal(areFederatedCategoryClaimsSame(instanceToHub, hostileToHub, hubOnly), false);
  assert.equal(areFederatedCategoryClaimsSame(instanceToHub, hostileToHub, createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example", "https://hostile.example"] })), true, "only when the operator trusts both");
});

test("the relation is symmetric and reflexive", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example", "https://video-application.example"] });
  const claims = [eventInstanceJazz(true), videoApp(true), claimFor({ type: "Category", id: "https://z.example/c", name: "z" }, "https://z.example")];
  for (const left of claims) {
    assert.equal(areFederatedCategoryClaimsSame(left, left, store), true);
    for (const right of claims) {
      assert.equal(areFederatedCategoryClaimsSame(left, right, store), areFederatedCategoryClaimsSame(right, left, store));
    }
  }
});

test("Option C: mapping rows are the operator's word, with one table hop and no more", () => {
  const store = createFederatedCategoryTrustStore({
    mappings: [
      { subject: "https://lauti.example/vocab/topic/jazz", predicate: "exactMatch", object: Q8341 },
      { subject: Q8341, predicate: "exactMatch", object: "https://second.example/hop" },
      { subject: Q8341, predicate: "closeMatch", object: "https://close.example/bebop" },
      { subject: Q8341, predicate: "broader", object: Q638 },
      { subject: Q638, predicate: "broader", object: "https://www.wikidata.org/entity/Q1" }
    ]
  });
  const jazz = claimFor({ type: "Category", id: "https://lauti.example/vocab/topic/jazz", name: "Jazz" }, "https://lauti.example");
  const relations = getFederatedCategoryRelations(jazz, store);
  assert.deepEqual(relations.same, [
    { iri: "https://lauti.example/vocab/topic/jazz", via: "own_iri" },
    { iri: Q8341, via: "mapping_exact_match" }
  ]);
  assert.equal(relations.same.some((entry) => entry.iri === "https://second.example/hop"), false, "second hop is not followed");
  assert.deepEqual(relations.close, ["https://close.example/bebop"]);
  assert.deepEqual(relations.broader, [], "depth 0 by default");
  assert.deepEqual(getFederatedCategoryRelations(jazz, store, { maxBroaderDepth: 1 }).broader, [{ iri: Q638, depth: 1 }]);
  assert.deepEqual(getFederatedCategoryRelations(jazz, store, { maxBroaderDepth: 2 }).broader, [
    { iri: Q638, depth: 1 }, { iri: "https://www.wikidata.org/entity/Q1", depth: 2 }
  ]);
  const instanceJazz = claimFor({ type: "Category", id: "https://event-instance.example/vocab/topic/jazz", name: "Jazz", exactMatch: Q8341 }, "https://event-instance.example", true);
  assert.equal(areFederatedCategoryClaimsSame(jazz, instanceJazz, store), false, "the instance's own claim is untrusted, so it cannot join through Q8341");
});

test("the claim's own closeMatch and broader are never applied", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://event-instance.example"] });
  const relations = getFederatedCategoryRelations(eventInstanceJazz(true), store, { maxBroaderDepth: 3 });
  assert.deepEqual(relations.broader, []);
  assert.deepEqual(relations.close, []);
  const video = getFederatedCategoryRelations(videoApp(true), store, { maxBroaderDepth: 3 });
  assert.deepEqual(video.close, []);
});

test("broader cycles and deep chains are cut by the depth cap and the visited set", () => {
  const chain = Array.from({ length: 10 }, (_, i) => ({
    subject: `https://chain.example/c/${i}`, predicate: "broader" as const, object: `https://chain.example/c/${(i + 1) % 10}`
  }));
  const store = createFederatedCategoryTrustStore({ mappings: chain });
  const start = claimFor({ type: "Category", id: "https://chain.example/c/0", name: "c0" }, "https://chain.example");
  const result = getFederatedCategoryRelations(start, store, { maxBroaderDepth: LIMITS.maxBroaderDepth });
  assert.deepEqual(result.broader.map((entry) => entry.depth), [1, 2, 3]);
  const selfLoop = createFederatedCategoryTrustStore({ mappings: [{ subject: "https://chain.example/c/0", predicate: "broader", object: "https://chain.example/c/1" }, { subject: "https://chain.example/c/1", predicate: "broader", object: "https://chain.example/c/0" }] });
  assert.deepEqual(getFederatedCategoryRelations(start, selfLoop, { maxBroaderDepth: 3 }).broader, [{ iri: "https://chain.example/c/1", depth: 1 }]);
  for (const depth of [-1, 4, 1.5, NaN, "2" as unknown as number]) {
    assert.throws(() => getFederatedCategoryRelations(start, store, { maxBroaderDepth: depth }), /broader depth/u);
  }
});

test("close results are capped, exclude identities, and exactMatch rows work from either end", () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ subject: "https://wide.example/c/root", predicate: "closeMatch" as const, object: `https://wide.example/c/near${String(i).padStart(3, "0")}` }));
  const root = claimFor({ type: "Category", id: "https://wide.example/c/root", name: "root" }, "https://wide.example");
  assert.equal(getFederatedCategoryRelations(root, createFederatedCategoryTrustStore({ mappings: rows })).close.length, LIMITS.maxRelationResults);

  const overlap = createFederatedCategoryTrustStore({ mappings: [
    { subject: "https://wide.example/c/root", predicate: "exactMatch", object: "https://wide.example/c/twin" },
    { subject: "https://wide.example/c/root", predicate: "closeMatch", object: "https://wide.example/c/twin" },
    { subject: "https://wide.example/c/root", predicate: "closeMatch", object: "https://wide.example/c/near" }
  ] });
  const related = getFederatedCategoryRelations(root, overlap);
  assert.deepEqual(related.same.map((entry) => entry.iri), ["https://wide.example/c/root", "https://wide.example/c/twin"]);
  assert.deepEqual(related.close, ["https://wide.example/c/near"], "an identity is not also reported as close");

  // The row was written as root -> twin. A claim on the object side sees the subject too.
  const twin = claimFor({ type: "Category", id: "https://wide.example/c/twin", name: "twin" }, "https://wide.example");
  assert.deepEqual(getFederatedCategoryRelations(twin, overlap).same.map((entry) => entry.iri), ["https://wide.example/c/root", "https://wide.example/c/twin"]);
  assert.equal(areFederatedCategoryClaimsSame(root, twin, overlap), true);
});

test("broader fan-out is capped", () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ subject: "https://wide.example/c/root", predicate: "broader" as const, object: `https://wide.example/c/p${String(i).padStart(3, "0")}` }));
  const store = createFederatedCategoryTrustStore({ mappings: rows });
  const root = claimFor({ type: "Category", id: "https://wide.example/c/root", name: "root" }, "https://wide.example");
  assert.equal(getFederatedCategoryRelations(root, store, { maxBroaderDepth: 1 }).broader.length, LIMITS.maxRelationResults);
});

test("store configuration is validated, copied, and thrown on when invalid", () => {
  const bad: unknown[] = [
    { trustedVocabularyOrigins: ["http://a.example"] }, { trustedVocabularyOrigins: ["https://a.example/path"] }, { trustedVocabularyOrigins: "https://a.example" },
    { trustedVocabularyOrigins: ["https://127.0.0.1"] }, { trustedVocabularyOrigins: [5] },
    { allowedExactMatchTargetOrigins: ["javascript:1"] },
    { mappings: [{ subject: "https://a.example/x", predicate: "sameAs", object: "https://a.example/y" }] },
    { mappings: [{ subject: "https://a.example/x", predicate: "exactMatch", object: "javascript:1" }] },
    { mappings: [{ subject: "https://a.example/x", predicate: "exactMatch", object: "https://a.example/x" }] },
    { mappings: [null] }, { mappings: "x" }, { mappings: [[]] }, null
  ];
  for (const config of bad) assert.throws(() => createFederatedCategoryTrustStore(config as never), /trust configuration/u, JSON.stringify(config));
  const tooMany = Array.from({ length: LIMITS.maxMappings + 1 }, (_, i) => ({ subject: `https://a.example/${i}`, predicate: "exactMatch" as const, object: `https://b.example/${i}` }));
  assert.throws(() => createFederatedCategoryTrustStore({ mappings: tooMany }), /trust configuration/u);
  assert.equal(createFederatedCategoryTrustStore({ mappings: tooMany.slice(0, LIMITS.maxMappings) }).mappingCount, LIMITS.maxMappings);
  assert.throws(() => createFederatedCategoryTrustStore({ trustedVocabularyOrigins: Array.from({ length: LIMITS.maxTrustedVocabularyOrigins + 1 }, (_, i) => `https://o${i}.example`) }), /trust configuration/u);

  const origins = ["https://video-application.example"];
  const rows = [{ subject: "https://a.example/x", predicate: "exactMatch" as const, object: "https://b.example/y" }];
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: origins, mappings: rows });
  origins.push("https://later.example");
  rows[0]!.object = "https://changed.example/y";
  assert.deepEqual(store.trustedVocabularyOrigins, ["https://video-application.example"]);
  assert.ok(Object.isFrozen(store));
  const x = claimFor({ type: "Category", id: "https://a.example/x", name: "x" }, "https://a.example");
  assert.deepEqual(getFederatedCategoryRelations(x, store).same.map((entry) => entry.iri), ["https://a.example/x", "https://b.example/y"]);
});

test("output does not depend on the order of the configuration", () => {
  const rows = [
    { subject: "https://a.example/1", predicate: "exactMatch" as const, object: "https://b.example/1" },
    { subject: "https://a.example/1", predicate: "exactMatch" as const, object: "https://c.example/1" },
    { subject: "https://a.example/1", predicate: "closeMatch" as const, object: "https://d.example/1" },
    { subject: "https://a.example/1", predicate: "broader" as const, object: "https://e.example/1" }
  ];
  const claim = claimFor({ type: "Category", id: "https://a.example/1", name: "one" }, "https://a.example");
  const forward = JSON.stringify(getFederatedCategoryRelations(claim, createFederatedCategoryTrustStore({ mappings: rows, trustedVocabularyOrigins: ["https://z.example", "https://y.example"] }), { maxBroaderDepth: 2 }));
  const backward = JSON.stringify(getFederatedCategoryRelations(claim, createFederatedCategoryTrustStore({ mappings: [...rows].reverse(), trustedVocabularyOrigins: ["https://y.example", "https://z.example"] }), { maxBroaderDepth: 2 }));
  assert.equal(forward, backward);
});

test("flooding: sixteen hostile categories with exactMatch spam resolve to nothing without trust", () => {
  const tags = Array.from({ length: 40 }, (_, i) => ({
    type: "Category", id: `https://spam.example/c/${i}`, name: `Spam ${i}`,
    exactMatch: Array.from({ length: 8 }, (_, j) => `https://www.wikidata.org/entity/Q${638 + j}`)
  }));
  const { claims, ignoredCount } = normalizeActivityPubCategoryTags(tags, { publisherOrigin: "https://spam.example", publisherOriginAuthenticated: true });
  assert.equal(claims.length, 16);
  assert.equal(ignoredCount, 24);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://other.example"] });
  for (const claim of claims) {
    assert.deepEqual(getTrustedFederatedCategoryExactMatches(claim, store), []);
    assert.equal(getFederatedCategoryRelations(claim, store).same.length, 1);
  }
});

test("mapping rows and origin lists are copied at construction: a getter that grows the live array adds nothing", () => {
  const rows: Array<{ subject: string; predicate: "exactMatch"; object: string }> = [];
  rows.push({
    subject: "https://a.example/c/one",
    predicate: "exactMatch",
    get object(): string {
      for (let n = 0; n < 5; n += 1) rows.push({ subject: `https://a.example/c/extra${n}`, predicate: "exactMatch", object: Q638 });
      return Q8341;
    }
  });
  const store = createFederatedCategoryTrustStore({ mappings: rows });
  assert.equal(store.mappingCount, 1);
  const claim = claimFor({ type: "Category", id: "https://a.example/c/extra1", name: "x" }, "https://a.example");
  assert.deepEqual(getFederatedCategoryRelations(claim, store).same.map((entry) => entry.via), ["own_iri"]);

  const origins: string[] = ["https://one.example"];
  Object.defineProperty(origins, "0", {
    enumerable: true,
    get(): string {
      origins.push("https://two.example", "https://three.example");
      return "https://one.example";
    }
  });
  const originStore = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: origins });
  assert.deepEqual(originStore.trustedVocabularyOrigins, ["https://one.example"]);
});

test("a growing array cannot get past the configuration limits", () => {
  const origins: unknown[] = Array.from({ length: LIMITS.maxTrustedVocabularyOrigins }, (_, n) => `https://o${n}.example`);
  Object.defineProperty(origins, "0", { enumerable: true, get(): string { origins.push("https://extra.example"); return "https://o0.example"; } });
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: origins as string[] });
  assert.equal(store.trustedVocabularyOrigins.length, LIMITS.maxTrustedVocabularyOrigins);
  assert.ok(!store.trustedVocabularyOrigins.includes("https://extra.example"));
});

test("configuration fields are read once, so a getter cannot pass the type check and then hand back something else", () => {
  let reads = 0;
  const config = {
    get mappings(): never[] | string {
      reads += 1;
      return reads === 1 ? [] : "not an array";
    }
  };
  assert.equal(createFederatedCategoryTrustStore(config as never).mappingCount, 0);
  assert.equal(reads, 1);
});

const HUB = "https://hub.example/c/hub";
function hubRows(count: number): Array<{ subject: string; predicate: "exactMatch"; object: string }> {
  return Array.from({ length: count }, (_, n) => ({ subject: `https://hub.example/c/spoke${String(n).padStart(5, "0")}`, predicate: "exactMatch" as const, object: HUB }));
}

test("a mapping hub with thousands of rows adds at most maxRelationResults identities from the table, and says it was cut", () => {
  const rows = hubRows(LIMITS.maxMappings);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: rows });
  const claim = claimFor({ type: "Category", id: "https://trusted.example/c/x", name: "x", exactMatch: [HUB] }, "https://trusted.example", true);
  const relations = getFederatedCategoryRelations(claim, store);
  assert.equal(relations.same.length, LIMITS.maxRelationResults + 2);
  assert.equal(relations.same.filter((entry) => entry.via === "mapping_exact_match").length, LIMITS.maxRelationResults);
  assert.equal(relations.truncated, true);
  // The claim's own IRI and its trusted target are never the ones that get cut.
  assert.deepEqual(relations.same.filter((entry) => entry.via !== "mapping_exact_match").map((entry) => entry.iri).sort(), [HUB, "https://trusted.example/c/x"]);
  // The cut is the same whatever order the rows arrived in.
  const shuffled = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: [...rows].reverse() });
  assert.deepEqual(getFederatedCategoryRelations(claim, shuffled), relations);
  // Spokes beyond the cap still reach the hub from their own side, so identity is not lost by the cut.
  const lateSpoke = claimFor({ type: "Category", id: `https://hub.example/c/spoke${String(LIMITS.maxMappings - 1).padStart(5, "0")}`, name: "x" }, "https://hub.example");
  assert.equal(areFederatedCategoryClaimsSame(claim, lateSpoke, store), true);
});

test("close, broader and table identities are capped when several hubs feed one claim", () => {
  const hubs = ["a", "b", "c"].map((letter) => `https://hub.example/c/hub-${letter}`);
  const rows = hubs.flatMap((hub) => [
    ...Array.from({ length: 100 }, (_, n) => ({ subject: hub, predicate: "exactMatch" as const, object: `${hub}/same${String(n).padStart(3, "0")}` })),
    ...Array.from({ length: 100 }, (_, n) => ({ subject: hub, predicate: "closeMatch" as const, object: `${hub}/close${String(n).padStart(3, "0")}` })),
    ...Array.from({ length: 100 }, (_, n) => ({ subject: hub, predicate: "broader" as const, object: `${hub}/up${String(n).padStart(3, "0")}` }))
  ]);
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: rows });
  const claim = claimFor({ type: "Category", id: "https://trusted.example/c/x", name: "x", exactMatch: hubs }, "https://trusted.example", true);
  const relations = getFederatedCategoryRelations(claim, store, { maxBroaderDepth: 1 });
  assert.equal(relations.same.filter((entry) => entry.via === "mapping_exact_match").length, LIMITS.maxRelationResults);
  assert.equal(relations.close.length, LIMITS.maxRelationResults);
  assert.equal(relations.broader.length, LIMITS.maxRelationResults);
  assert.equal(relations.truncated, true);
  const small = getFederatedCategoryRelations(claim, createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: rows.slice(0, 3) }));
  assert.equal(small.truncated, false);
});

test("operation budget: resolving a claim against a 10,000-row hub touches a bounded number of set entries", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: hubRows(LIMITS.maxMappings) });
  const claim = claimFor({ type: "Category", id: "https://trusted.example/c/x", name: "x", exactMatch: [HUB] }, "https://trusted.example", true);
  const originalAdd = Set.prototype.add;
  let adds = 0;
  Set.prototype.add = function patched(this: Set<unknown>, value: unknown): Set<unknown> {
    adds += 1;
    return originalAdd.call(this, value);
  };
  try {
    getFederatedCategoryRelations(claim, store, { maxBroaderDepth: 3 });
  } finally {
    Set.prototype.add = originalAdd;
  }
  // Without the per-IRI cap this is above 10,000.
  assert.ok(adds > 0 && adds < 1_000, `${adds} set additions`);
});

test("a hub does not make a claim expensive: 1,024 claims against a 10,000-row hub finish quickly", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://trusted.example"], mappings: hubRows(LIMITS.maxMappings) });
  const claims = Array.from({ length: 1_024 }, (_, n) =>
    claimFor({ type: "Category", id: `https://trusted.example/c/${n}`, name: "x", exactMatch: [HUB] }, "https://trusted.example", true));
  const started = process.hrtime.bigint();
  const results = claims.map((claim) => getFederatedCategoryRelations(claim, store, { maxBroaderDepth: 3 }));
  const milliseconds = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(results.every((entry) => entry.same.length <= LIMITS.maxRelationResults + 2 && entry.truncated));
  // Before the cap one call like this took about nine seconds. The bound is loose on purpose.
  assert.ok(milliseconds < 3_000, `took ${milliseconds} ms`);
});

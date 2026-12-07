import assert from "node:assert/strict";
import test from "node:test";

import { normalizeActivityPubCategoryTags } from "../src/recommendation/federated-category-claims.js";
import {
  getFederatedCategoryClaimTier,
  orderFederatedCategoryItems,
  selectFederatedCategoryClaims
} from "../src/recommendation/federated-category-order.js";
import { createFederatedCategoryTrustStore } from "../src/recommendation/federated-category-trust.js";

interface Item { tier: number; origin: string; id: string }
const key = (item: Item) => item;
const PINNED_FIRST_THREE = ["a133", "a009", "a064"];
const item = (tier: number, origin: string, id: string): Item => ({ tier, origin, id });

function shuffled<T>(values: readonly T[], seed: number): T[] {
  const copy = [...values];
  let state = seed;
  for (let index = copy.length - 1; index > 0; index -= 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const other = state % (index + 1);
    [copy[index], copy[other]] = [copy[other]!, copy[index]!];
  }
  return copy;
}

test("a stronger tier always comes first, whatever the IRI or origin sorts like", () => {
  const items = [item(2, "https://a.example", "a"), item(1, "https://b.example", "b"), item(0, "https://zzz.example", "zzz")];
  assert.deepEqual(orderFederatedCategoryItems(items, key).map((entry) => entry.tier), [0, 1, 2]);
});

test("origins take turns inside a tier, so one origin cannot fill the places before the others get one", () => {
  const flood = Array.from({ length: 100 }, (_, n) => item(2, "https://flood.example", `a${String(n).padStart(3, "0")}`));
  const others = [item(2, "https://b.example", "b"), item(2, "https://c.example", "c")];
  const ordered = orderFederatedCategoryItems([...flood, ...others], key);
  assert.deepEqual(new Set(ordered.slice(0, 3).map((entry) => entry.origin)), new Set(["https://flood.example", "https://b.example", "https://c.example"]));
  // Once the small origins run out, the rest is the flood's, and nothing is lost.
  assert.equal(ordered.length, 102);
  assert.equal(new Set(ordered.map((entry) => entry.id)).size, 102);
});

test("the order does not depend on the order of the input, and equal items are interchangeable", () => {
  const items = Array.from({ length: 200 }, (_, n) => item(n % 3, `https://o${n % 7}.example`, `id${n}`));
  const expected = JSON.stringify(orderFederatedCategoryItems(items, key));
  for (let seed = 1; seed <= 5; seed += 1) assert.equal(JSON.stringify(orderFederatedCategoryItems(shuffled(items, seed), key)), expected);
  assert.deepEqual(orderFederatedCategoryItems([], key), []);
});

test("claims: a trusted route ranks above a mapped IRI its owner claims, then a bare Wikidata IRI, then anything else", () => {
  const store = createFederatedCategoryTrustStore({
    trustedVocabularyOrigins: ["https://trusted.example"],
    mappings: [{ subject: "https://mapped.example/c/jazz", predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q8341" }]
  });
  const make = (id: string, origin: string, authenticated: boolean, extra: Record<string, unknown> = {}) =>
    normalizeActivityPubCategoryTags([{ type: "Category", id, name: "x", ...extra }], { publisherOrigin: origin, publisherOriginAuthenticated: authenticated }).claims[0]!;
  const trusted = make("https://trusted.example/c/m", "https://trusted.example", true, { exactMatch: ["https://www.wikidata.org/entity/Q638"] });
  const unauthenticated = make("https://trusted.example/c/m", "https://trusted.example", false, { exactMatch: ["https://www.wikidata.org/entity/Q638"] });
  const mapped = make("https://mapped.example/c/jazz", "https://mapped.example", false);
  const mappedByStranger = make("https://mapped.example/c/jazz", "https://anyone.example", false);
  const wikidata = make("https://www.wikidata.org/entity/Q638", "https://anyone.example", false);
  const plain = make("https://anyone.example/c/plain", "https://anyone.example", false);
  assert.deepEqual(
    [trusted, mapped, wikidata, plain, unauthenticated, mappedByStranger].map((claim) => getFederatedCategoryClaimTier(claim, store)),
    [0, 1, 2, 3, 3, 3]
  );
  assert.equal(getFederatedCategoryClaimTier(trusted, undefined), 3, "an empty store trusts and maps nothing");
});

test("selecting claims keeps everything at the limit and flags only when something was left out", () => {
  const claims = normalizeActivityPubCategoryTags(
    Array.from({ length: 5 }, (_, n) => ({ type: "Category", id: `https://a.example/c/${n}`, name: "x" })),
    { publisherOrigin: "https://a.example" }
  ).claims;
  assert.deepEqual(selectFederatedCategoryClaims(claims, undefined, 5), { claims: [...claims], truncated: false });
  const cut = selectFederatedCategoryClaims(claims, undefined, 4);
  assert.equal(cut.claims.length, 4);
  assert.equal(cut.truncated, true);
  assert.deepEqual(selectFederatedCategoryClaims(shuffled(claims, 3), undefined, 4), cut);
});

test("inside one origin, the order is a spread by hash, not the order of the IRIs the publisher picked", () => {
  const items = Array.from({ length: 200 }, (_, n) => item(2, "https://one.example", `a${String(n).padStart(3, "0")}`));
  const ids = orderFederatedCategoryItems(items, key).map((entry) => entry.id);
  assert.notDeepEqual(ids.slice(0, 64), items.slice(0, 64).map((entry) => entry.id));
  // Pinned so that a change to the salt or the hash input is noticed: it reorders everything.
  assert.deepEqual(ids.slice(0, 3), PINNED_FIRST_THREE);
});

test("claims: past the limit, a trusted route stays among more sybil origins than there are places", () => {
  const store = createFederatedCategoryTrustStore({ trustedVocabularyOrigins: ["https://zzz.example"] });
  const sybils = Array.from({ length: 1_100 }, (_, n) => normalizeActivityPubCategoryTags(
    [{ type: "Category", id: `https://s${String(n).padStart(4, "0")}.example/c/x`, name: "x" }],
    { publisherOrigin: `https://s${String(n).padStart(4, "0")}.example` }
  ).claims[0]!);
  const legit = normalizeActivityPubCategoryTags(
    [{ type: "Category", id: "https://zzz.example/c/music", name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] }],
    { publisherOrigin: "https://zzz.example", publisherOriginAuthenticated: true }
  ).claims[0]!;
  const kept = selectFederatedCategoryClaims([...sybils, legit], store, 1_024);
  assert.equal(kept.claims.length, 1_024);
  assert.ok(kept.claims.includes(legit));
});

test("claims: past the limit, one flooding origin leaves a place for each quiet origin", () => {
  const make = (origin: string, n: number) => normalizeActivityPubCategoryTags(
    [{ type: "Category", id: `${origin}/c/${n}`, name: "x" }], { publisherOrigin: origin }
  ).claims[0]!;
  const flood = Array.from({ length: 1_100 }, (_, n) => make("https://aaa.example", n));
  const quiet = Array.from({ length: 100 }, (_, n) => make(`https://q${String(n).padStart(3, "0")}.example`, 0));
  const kept = selectFederatedCategoryClaims([...flood, ...quiet], undefined, 1_024);
  assert.ok(quiet.every((claim) => kept.claims.includes(claim)));
  assert.equal(kept.claims.filter((claim) => claim.publisherOrigin === "https://aaa.example").length, 1_024 - 100);
});

test("claims: past the limit, a trusted route stays among more origins than there are places that all name one mapped IRI", () => {
  const mappedIri = "https://mapped.example/c/music";
  const store = createFederatedCategoryTrustStore({
    trustedVocabularyOrigins: ["https://zzz-trusted.example"],
    mappings: [{ subject: mappedIri, predicate: "exactMatch", object: "https://www.wikidata.org/entity/Q638" }]
  });
  const hostile = Array.from({ length: 1_100 }, (_, n) => {
    const origin = `https://a${String(n).padStart(4, "0")}.example`;
    return normalizeActivityPubCategoryTags([{ type: "Category", id: mappedIri, name: "x" }], { publisherOrigin: origin }).claims[0]!;
  });
  const legit = normalizeActivityPubCategoryTags(
    [{ type: "Category", id: "https://zzz-trusted.example/c/music", name: "Music", exactMatch: ["https://www.wikidata.org/entity/Q638"] }],
    { publisherOrigin: "https://zzz-trusted.example", publisherOriginAuthenticated: true }
  ).claims[0]!;
  const kept = selectFederatedCategoryClaims([...hostile, legit], store, 1_024);
  assert.equal(kept.claims.length, 1_024);
  assert.ok(kept.claims.includes(legit));
  assert.equal(kept.truncated, true);
});

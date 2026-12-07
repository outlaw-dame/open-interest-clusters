import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  RECOMMENDATION_FEDERATED_CATEGORY_LIMITS,
  getFederatedCategoryWikidataId,
  isRecommendationFederatedCategoryClaim,
  normalizeActivityPubCategoryTag,
  normalizeActivityPubCategoryTags,
  normalizeFederatedCategoryIri
} from "../src/recommendation/federated-category-claims.js";
import { hasUnsafeControlCharacter, stripControlAndInvisibleCharacters } from "../src/recommendation/control-characters.js";

const FEP = JSON.parse(readFileSync(new URL("../../tests/fixtures/fep-2fa1-examples.json", import.meta.url), "utf8")) as Record<string, any>;
const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_LIMITS;
const ORIGIN = "https://instance.example";
const opts = { publisherOrigin: ORIGIN };

function category(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "Category", id: `${ORIGIN}/vocab/topic/music`, name: "Music", ...overrides };
}

// A fetch that fails the test if anything in the normalizer reaches for the network.
function withNoNetwork<T>(run: () => T): T {
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network access is not allowed here"); }) as typeof fetch;
  try { return run(); } finally { globalThis.fetch = original; }
}

test("FEP summary example: Music category keeps its relations as untrusted claims", () => {
  const result = withNoNetwork(() => normalizeActivityPubCategoryTags(FEP.summaryEvent.tag, opts));
  assert.equal(result.claims.length, 1);
  const claim = result.claims[0]!;
  assert.equal(claim.categoryIri, "https://instance.example/vocab/topic/music");
  assert.equal(claim.publisherOrigin, ORIGIN);
  assert.equal(claim.idOnPublisherOrigin, true);
  assert.equal(claim.publisherOriginAuthenticated, false);
  assert.deepEqual(claim.labels, [{ language: "und", text: "Music" }]);
  assert.equal(claim.scheme, "https://w3id.org/fep/2fa1#Topic");
  assert.deepEqual(claim.exactMatch, ["https://app.example/vocab/topic/music", "https://www.wikidata.org/entity/Q638"]);
  assert.deepEqual(claim.closeMatch, ["https://events.example/vocab/category/music"]);
  assert.deepEqual(claim.broader, []);
  assert.equal(isRecommendationFederatedCategoryClaim(claim), true);
  assert.ok(Object.isFrozen(claim) && Object.isFrozen(claim.labels) && Object.isFrozen(claim.exactMatch));
});

test("FEP LAUTI example: two categories are read and the Hashtags are left alone", () => {
  const tags = FEP.lautiEvent.tag as unknown[];
  const before = JSON.stringify(tags);
  const result = normalizeActivityPubCategoryTags(tags, { publisherOrigin: "https://lauti.example" });
  assert.deepEqual(result.claims.map((claim) => claim.categoryIri), [
    "https://lauti.example/vocab/topic/jazz",
    "https://lauti.example/vocab/type/concert"
  ]);
  assert.deepEqual(result.claims[1]!.labels, [{ language: "de", text: "Konzert" }, { language: "en", text: "Concert" }]);
  assert.equal(result.claims[1]!.scheme, "https://w3id.org/fep/2fa1#Form");
  assert.deepEqual(result.refused, []);
  assert.equal(JSON.stringify(tags), before, "input is not modified");
});

test("FEP video application category: http Wikidata is rewritten to https and the nameMap is sorted", () => {
  const result = normalizeActivityPubCategoryTag(FEP.videoApplicationCategory, { publisherOrigin: "https://video-application.example" });
  assert.ok(result.ok);
  assert.deepEqual(result.claim.labels.map((label) => label.language), ["de", "en", "fr"]);
  assert.deepEqual(result.claim.exactMatch, ["http://www.wikidata.org/entity/Q638", "https://event-application.example/vocab/topic/jazz"].map((iri) => iri.replace("http://", "https://")).sort());
  assert.deepEqual(result.claim.closeMatch, ["https://event-application.example/vocab/category/music"]);
});

test("FEP instance category: exactMatch to Wikidata Q8341 and a single broader string", () => {
  const result = normalizeActivityPubCategoryTag(FEP.instanceJazzCategory, { publisherOrigin: "https://event-instance.example" });
  assert.ok(result.ok);
  assert.ok(result.claim.exactMatch.includes("https://www.wikidata.org/entity/Q8341"));
  assert.deepEqual(result.claim.broader, ["https://www.wikidata.org/entity/Q638"]);
});

test("FEP Appendix A stub (repaired JSON): a lone exactMatch string is accepted", () => {
  const result = normalizeActivityPubCategoryTag(FEP.appendixAStub, { publisherOrigin: "https://video-instance.example" });
  assert.ok(result.ok);
  assert.deepEqual(result.claim.exactMatch, ["https://video-application.example/vocab/category/HOWTO"]);
  assert.equal(result.claim.scheme, undefined);
});

test("objects without Category tags yield nothing and no refusals", () => {
  for (const tag of [undefined, null, [], [{ type: "Hashtag", name: "#a" }, { type: "Mention", href: "https://a.example/u" }, "https://a.example/x", 4, null]]) {
    assert.deepEqual(normalizeActivityPubCategoryTags(tag, opts), { claims: [], refused: [], ignoredCount: 0 });
  }
});

test("a single Category object in place of an array is accepted", () => {
  assert.equal(normalizeActivityPubCategoryTags(category(), opts).claims.length, 1);
});

test("publisherOrigin must be a public https origin", () => {
  for (const origin of ["http://instance.example", "https://user@instance.example", "https://127.0.0.1", "https://localhost", "https://instance.example/path", "", 5]) {
    assert.throws(() => normalizeActivityPubCategoryTags([category()], { publisherOrigin: origin as string }), /publisher origin/u);
  }
  assert.throws(() => normalizeActivityPubCategoryTags([category()], { publisherOrigin: ORIGIN, publisherOriginAuthenticated: "yes" as unknown as boolean }), /authentication flag/u);
});

test("IRI rules: allowed forms", () => {
  assert.equal(normalizeFederatedCategoryIri("https://Example.COM:443/a/../b"), "https://example.com/b");
  assert.equal(normalizeFederatedCategoryIri("http://www.wikidata.org/entity/Q638"), "https://www.wikidata.org/entity/Q638");
  assert.equal(normalizeFederatedCategoryIri("https://www.wikidata.org/entity/Q638"), "https://www.wikidata.org/entity/Q638");
  assert.equal(getFederatedCategoryWikidataId("https://www.wikidata.org/entity/Q638"), "Q638");
  assert.equal(normalizeFederatedCategoryIri("https://münchen.example/vocab"), "https://xn--mnchen-3ya.example/vocab");
});

test("IRI rules: hostile forms are refused", () => {
  const refused = [
    "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ftp://a.example/x", "mailto:a@b.example",
    "http://instance.example/vocab", "http://www.wikidata.org/entity/Q0", "http://www.wikidata.org/wiki/Q638", "http://wikidata.org/entity/Q638",
    "https://user:pw@instance.example/x", "https://user@instance.example/x", "https://instance.example:8443/x",
    "https://instance.example/x#frag", "https://instance.example/x#", "https://instance.example/x?",
    "https://127.0.0.1/x", "https://2130706433/x", "https://0x7f.1/x", "https://[::1]/x", "https://localhost/x", "https://printer.local/x", "https://intranet/x", "https://a.example./x",
    "https://instance.example/a b", "https://instance.example/a\nb", "https://instance.example/\u0001x", "https://instance.example/\u007fx", "https://instance.example/\u0085x", "https://instance.example/\u202ex", "https://instance.example/\u200bx", "https://instance.example\\@evil.example/x",
    "https://www.wikidata.org/entity/Q638?x=1", "https://www.wikidata.org/entity/Q638#x", "https://www.wikidata.org/entity/Q01", "https://www.wikidata.org/entity/Q638/extra", "https://www.wikidata.org/",
    `https://instance.example/${"a".repeat(LIMITS.maxIriLength)}`,
    "", " https://instance.example/x", 5, null, {}, ["https://instance.example/x"]
  ];
  for (const value of refused) assert.equal(normalizeFederatedCategoryIri(value), null, JSON.stringify(value));
  const edge = `https://instance.example/${"a".repeat(LIMITS.maxIriLength - "https://instance.example/".length)}`;
  assert.equal(edge.length, LIMITS.maxIriLength);
  assert.equal(normalizeFederatedCategoryIri(edge), edge);
});

test("an IDN look-alike never equals the genuine host", () => {
  const genuine = normalizeFederatedCategoryIri("https://example.com/vocab/music");
  const lookalike = normalizeFederatedCategoryIri("https://exаmple.com/vocab/music"); // Cyrillic a
  assert.ok(genuine !== null && lookalike !== null);
  assert.notEqual(lookalike, genuine);
  assert.match(lookalike, /^https:\/\/xn--/u);
});

test("category id must be https, and a category id may not be an http Wikidata IRI", () => {
  for (const id of ["http://instance.example/c", "http://www.wikidata.org/entity/Q638", "javascript:1", undefined, 7, "https://u:p@instance.example/c", "https://instance.example/c#x"]) {
    assert.deepEqual(normalizeActivityPubCategoryTag(category({ id }), opts), { ok: false, reason: "invalid_id" });
  }
});

test("wrong types and shapes are refused with fixed reasons", () => {
  assert.deepEqual(normalizeActivityPubCategoryTag("x", opts), { ok: false, reason: "not_an_object" });
  assert.deepEqual(normalizeActivityPubCategoryTag([], opts), { ok: false, reason: "not_an_object" });
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ type: "Hashtag" }), opts), { ok: false, reason: "unsupported_type" });
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ type: ["Category", "Collection"] }), opts), { ok: false, reason: "unsupported_type" });
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: undefined }), opts), { ok: false, reason: "missing_label" });
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: 5 }), opts), { ok: false, reason: "missing_label" });
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: "\u202e\u200b  " }), opts), { ok: false, reason: "missing_label" });
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: "x".repeat(LIMITS.maxLabelLength + 1) }), opts), { ok: false, reason: "missing_label" });
  const throwing = { type: "Category", get id(): string { throw new Error("boom"); } };
  assert.deepEqual(normalizeActivityPubCategoryTag(throwing, opts), { ok: false, reason: "unreadable" });
  // A claim made of other claims' objects: only plain IRI strings count in relations.
  const result = normalizeActivityPubCategoryTag(category({ exactMatch: [{ id: "https://a.example/x" }, 3, null, "https://a.example/ok"] }), opts);
  assert.ok(result.ok);
  assert.deepEqual(result.claim.exactMatch, ["https://a.example/ok"]);
});

test("label limits: length edge, control and bidi characters, and unicode normalization", () => {
  const atLimit = "x".repeat(LIMITS.maxLabelLength);
  const ok = normalizeActivityPubCategoryTag(category({ name: atLimit }), opts);
  assert.ok(ok.ok);
  assert.equal(ok.claim.labels[0]!.text.length, LIMITS.maxLabelLength);
  const stripped = normalizeActivityPubCategoryTag(category({ name: "Ja\u0000z\u202ez\u200b\u0085\u202a\n\tLive\u2066" }), opts);
  assert.ok(stripped.ok);
  assert.equal(stripped.claim.labels[0]!.text, "Jazz Live");
  assert.equal(hasUnsafeControlCharacter(stripped.claim.labels[0]!.text), false);
  const compat = normalizeActivityPubCategoryTag(category({ name: "ｍｕｓｉｃ" }), opts);
  assert.ok(compat.ok);
  assert.equal(compat.claim.labels[0]!.text, "music");
  assert.equal(stripControlAndInvisibleCharacters("a\u0007b\u200fc\ufeffd"), "abcd");
});

test("nameMap: language keys must be BCP 47, entries are capped, and bad keys are dropped", () => {
  const good = normalizeActivityPubCategoryTag(category({ name: undefined, nameMap: { "pt-BR": "Música", EN: "Music", "zh-hant-tw": "音樂" } }), opts);
  assert.ok(good.ok);
  assert.deepEqual(good.claim.labels.map((label) => label.language), ["en", "pt-BR", "zh-Hant-TW"]);

  // A well-formed tag that is simply too long (43 characters) is refused by the length cap, not by BCP 47.
  assert.equal(Intl.getCanonicalLocales("de-DE-u-ca-gregory-nu-latn-hc-h23-ks-level1").length, 1);
  for (const key of ["", "en_US", "e n", "x".repeat(40), "de-DE-u-ca-gregory-nu-latn-hc-h23-ks-level1", "en-\u202e", "*", "en--US", "-en", "\u0000"]) {
    assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: undefined, nameMap: { [key]: "x" } }), opts), { ok: false, reason: "missing_label" }, JSON.stringify(key));
  }
  const onlyBad = JSON.parse(`{"__proto__":"x","":"y","en_US":"z","a b":"w"}`);
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: undefined, nameMap: onlyBad }), opts), { ok: false, reason: "missing_label" });
  assert.equal(({} as Record<string, unknown>).x, undefined, "prototype untouched");

  // Falls back to `name` when the map yields nothing usable.
  const fallback = normalizeActivityPubCategoryTag(category({ nameMap: onlyBad }), opts);
  assert.ok(fallback.ok);
  assert.deepEqual(fallback.claim.labels, [{ language: "und", text: "Music" }]);

  const atLimit = Object.fromEntries(Array.from({ length: LIMITS.maxLabels }, (_, i) => [`l${String.fromCharCode(97 + i)}`, `n${i}`]));
  assert.ok(normalizeActivityPubCategoryTag(category({ nameMap: atLimit }), opts).ok);
  const over = Object.fromEntries(Array.from({ length: LIMITS.maxLabels + 1 }, (_, i) => [`l${String.fromCharCode(97 + i)}`, `n${i}`]));
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ nameMap: over }), opts), { ok: false, reason: "label_map_too_large" });
  const huge = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, "x"]));
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ nameMap: huge }), opts), { ok: false, reason: "label_map_too_large" });
});

test("relation limits: at the limit passes, over it refuses the claim, bad values are skipped", () => {
  const values = (count: number): string[] => Array.from({ length: count }, (_, i) => `https://m.example/c/${i}`);
  for (const key of ["exactMatch", "closeMatch", "broader"] as const) {
    const ok = normalizeActivityPubCategoryTag(category({ [key]: values(LIMITS.maxRelationValues) }), opts);
    assert.ok(ok.ok);
    assert.equal(ok.claim[key].length, LIMITS.maxRelationValues);
    assert.deepEqual(normalizeActivityPubCategoryTag(category({ [key]: values(LIMITS.maxRelationValues + 1) }), opts), { ok: false, reason: "relation_too_large" });
    assert.deepEqual(normalizeActivityPubCategoryTag(category({ [key]: values(100_000) }), opts), { ok: false, reason: "relation_too_large" });
  }
  const mixed = normalizeActivityPubCategoryTag(category({ exactMatch: ["javascript:1", "https://m.example/a", "https://m.example/a", `${ORIGIN}/vocab/topic/music`, "http://evil.example/x"] }), opts);
  assert.ok(mixed.ok);
  assert.deepEqual(mixed.claim.exactMatch, ["https://m.example/a"], "duplicates, self references and non-https values are dropped");
});

test("per-object bounds: 16 categories kept in sorted order, extras counted, 256 scan limit refuses everything", () => {
  const make = (count: number): Record<string, unknown>[] =>
    Array.from({ length: count }, (_, i) => category({ id: `${ORIGIN}/c/${String(i).padStart(4, "0")}`, name: `C${i}` }));
  const atLimit = normalizeActivityPubCategoryTags(make(LIMITS.maxCategoriesPerObject), opts);
  assert.equal(atLimit.claims.length, LIMITS.maxCategoriesPerObject);
  assert.equal(atLimit.ignoredCount, 0);
  const over = normalizeActivityPubCategoryTags(make(LIMITS.maxCategoriesPerObject + 1).reverse(), opts);
  assert.equal(over.claims.length, LIMITS.maxCategoriesPerObject);
  assert.equal(over.ignoredCount, 1);
  assert.equal(over.claims.at(-1)!.categoryIri, `${ORIGIN}/c/0015`, "the extra is the last one in sorted order, not the last one received");
  const scanEdge = normalizeActivityPubCategoryTags(make(LIMITS.maxTagEntriesScanned), opts);
  assert.equal(scanEdge.claims.length, LIMITS.maxCategoriesPerObject);
  const flood = normalizeActivityPubCategoryTags(make(LIMITS.maxTagEntriesScanned + 1), opts);
  assert.deepEqual(flood, { claims: [], refused: [{ reason: "too_many_tags", count: 1 }], ignoredCount: 0 });
  const hugeFlood = normalizeActivityPubCategoryTags(new Array(2_000_000).fill(null), opts);
  assert.equal(hugeFlood.refused[0]!.reason, "too_many_tags");
});

test("determinism: shuffled tags give identical claims, including which duplicate wins", () => {
  const tags: unknown[] = [
    category({ id: `${ORIGIN}/c/b`, name: "B", exactMatch: "https://m.example/1" }),
    category({ id: `${ORIGIN}/c/a`, nameMap: { en: "A", de: "A-de" } }),
    category({ id: `${ORIGIN}/c/a`, name: "Different A" }),
    category({ id: `${ORIGIN}/c/c`, name: "C" }),
    { type: "Hashtag", name: "#x" },
    category({ type: "Hashtag" }),
    "noise"
  ];
  const baseline = JSON.stringify(normalizeActivityPubCategoryTags(tags, opts));
  const parsed = JSON.parse(baseline);
  assert.deepEqual(parsed.refused, [{ reason: "duplicate_id", count: 1 }]);
  // The duplicate with the smaller serialized form wins, whatever order the tags arrive in.
  assert.deepEqual(parsed.claims.find((claim: { categoryIri: string }) => claim.categoryIri.endsWith("/c/a")).labels, [{ language: "de", text: "A-de" }, { language: "en", text: "A" }]);
  let seed = 7;
  for (let round = 0; round < 50; round += 1) {
    const shuffled = [...tags];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const j = seed % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    assert.equal(JSON.stringify(normalizeActivityPubCategoryTags(shuffled, opts)), baseline);
  }
});

test("snapshot: the claim does not change when the caller edits the input afterwards, and a getter is read once", () => {
  const input = category({ exactMatch: ["https://m.example/a"], nameMap: { en: "Music" } }) as Record<string, any>;
  const tags = [input];
  const { claims } = normalizeActivityPubCategoryTags(tags, opts);
  const before = JSON.stringify(claims);
  input.exactMatch.push("https://m.example/b");
  input.nameMap.en = "Changed";
  input.id = "https://elsewhere.example/x";
  tags.push(category({ id: `${ORIGIN}/late` }));
  assert.equal(JSON.stringify(claims), before);

  let reads = 0;
  const flipping = { type: "Category", get id(): string { reads += 1; return reads === 1 ? `${ORIGIN}/c/1` : "javascript:1"; }, name: "x" };
  const result = normalizeActivityPubCategoryTag(flipping, opts);
  assert.ok(result.ok);
  assert.equal(reads, 1);
});

test("a claim cannot be forged: plain objects, parsed JSON and clones are not claims", () => {
  const real = normalizeActivityPubCategoryTags([category()], opts).claims[0]!;
  assert.equal(isRecommendationFederatedCategoryClaim(JSON.parse(JSON.stringify(real))), false);
  assert.equal(isRecommendationFederatedCategoryClaim({ ...real }), false);
  assert.equal(isRecommendationFederatedCategoryClaim(structuredClone(real)), false);
  assert.equal(isRecommendationFederatedCategoryClaim(null), false);
});

test("an object from another origin can carry a category, and that is recorded", () => {
  const claim = normalizeActivityPubCategoryTags([category({ id: "https://other.example/vocab/music" })], opts).claims[0]!;
  assert.equal(claim.idOnPublisherOrigin, false);
  const marked = normalizeActivityPubCategoryTags([category()], { publisherOrigin: ORIGIN, publisherOriginAuthenticated: true }).claims[0]!;
  assert.equal(marked.publisherOriginAuthenticated, true);
});

test("no source in this module reaches the network", () => {
  withNoNetwork(() => {
    normalizeActivityPubCategoryTags(FEP.lautiEvent.tag, opts);
    normalizeActivityPubCategoryTag(FEP.videoApplicationCategory, opts);
  });
});

test("a hostile Proxy or getter in `tag` ends in one fixed refusal and never throws", () => {
  const { proxy, revoke } = Proxy.revocable([], {});
  revoke();
  const throwing = new Proxy([{ type: "Category" }], { get() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } });
  for (const hostile of [proxy, throwing]) {
    const result = normalizeActivityPubCategoryTags(hostile, opts);
    assert.deepEqual(result.claims, []);
    assert.deepEqual(result.refused, [{ reason: "unreadable", count: 1 }]);
  }
  // A revoked proxy as a single entry is skipped like any non-object.
  const entry = Proxy.revocable({}, {});
  entry.revoke();
  assert.deepEqual(normalizeActivityPubCategoryTags([entry.proxy, category()], opts).claims.length, 1);
});

test("options are read once: a getter that says undefined and then true does not authenticate the origin", () => {
  let reads = 0;
  const options = {
    publisherOrigin: ORIGIN,
    get publisherOriginAuthenticated(): boolean {
      reads += 1;
      return (reads === 1 ? undefined : true) as boolean;
    }
  };
  const single = normalizeActivityPubCategoryTag(category(), options);
  assert.equal(single.ok && single.claim.publisherOriginAuthenticated, false);
  assert.equal(reads, 1);
  reads = 0;
  const batch = normalizeActivityPubCategoryTags([category()], options);
  assert.equal(batch.claims[0]?.publisherOriginAuthenticated, false);
  assert.equal(reads, 1);
});

test("only https IRIs pass: blob, ws, wss, ftp, file, data, javascript and plain http are refused everywhere an IRI is read", () => {
  // `blob:https://a.example/x` has the origin `https://a.example`, so an origin check alone lets it through.
  const hostile = [
    "blob:https://instance.example/x", "blob:https://www.wikidata.org/entity/Q638",
    "ws://instance.example/x", "wss://instance.example/x", "ftp://instance.example/x",
    "file://instance.example/x", "data:text/plain,x", "javascript:alert(1)", "http://instance.example/x"
  ];
  for (const iri of hostile) {
    assert.equal(normalizeFederatedCategoryIri(iri), null, iri);
    assert.deepEqual(normalizeActivityPubCategoryTag(category({ id: iri }), opts), { ok: false, reason: "invalid_id" }, iri);
    const related = normalizeActivityPubCategoryTag(category({ exactMatch: [iri], closeMatch: iri, broader: [iri] }), opts);
    assert.ok(related.ok, iri);
    assert.deepEqual([related.claim.exactMatch, related.claim.closeMatch, related.claim.broader], [[], [], []], iri);
    assert.throws(() => normalizeActivityPubCategoryTag(category(), { publisherOrigin: iri }), /publisher origin/u, iri);
    const scheme = normalizeActivityPubCategoryTag(category({ inScheme: iri }), opts);
    assert.ok(scheme.ok && scheme.claim.scheme === undefined, iri);
  }
});

test("a tag array that grows while it is read is cut at the length it had when the call started", () => {
  const late = (n: number): Record<string, unknown> => category({ id: `${ORIGIN}/late/${n}` });
  const tags: unknown[] = [];
  tags.push({
    type: "Category",
    name: "First",
    get id(): string {
      for (let n = 0; n < 20; n += 1) tags.push(late(n));
      return `${ORIGIN}/first`;
    }
  });
  const result = normalizeActivityPubCategoryTags(tags, opts);
  assert.deepEqual(result.claims.map((claim) => claim.categoryIri), [`${ORIGIN}/first`]);
  assert.equal(result.ignoredCount, 0);
  assert.deepEqual(result.refused, []);

  // The scan limit is checked against the length at entry, and growth cannot sneak past it.
  const full: unknown[] = Array.from({ length: LIMITS.maxTagEntriesScanned }, (_, n) => late(n));
  full[0] = { type: "Category", name: "x", get id(): string { full.push(late(9_999)); return `${ORIGIN}/first`; } };
  const capped = normalizeActivityPubCategoryTags(full, opts);
  assert.equal(capped.claims.length + capped.ignoredCount, LIMITS.maxTagEntriesScanned);
});

test("labels: the length pre-check refuses an oversized label before cleaning, and a long label that cleans short is kept", () => {
  const limit = LIMITS.maxLabelLength * 8;
  const padded = "\u200b".repeat(limit - 5) + "Music";
  assert.equal(padded.length, limit);
  const kept = normalizeActivityPubCategoryTag(category({ name: padded }), opts);
  assert.ok(kept.ok);
  assert.deepEqual(kept.claim.labels, [{ language: "und", text: "Music" }]);
  const over = normalizeActivityPubCategoryTag(category({ name: "\u200b".repeat(limit - 4) + "Music" }), opts);
  assert.deepEqual(over, { ok: false, reason: "missing_label" });
  // After cleaning, the final length limit still applies.
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ name: "a".repeat(LIMITS.maxLabelLength + 1) }), opts), { ok: false, reason: "missing_label" });
});

test("category ids are length-checked before parsing: one character over the limit is refused, even with a valid origin", () => {
  const prefix = `${ORIGIN}/`;
  const atLimit = prefix + "a".repeat(LIMITS.maxIriLength - prefix.length);
  assert.ok(normalizeActivityPubCategoryTag(category({ id: atLimit }), opts).ok);
  assert.deepEqual(normalizeActivityPubCategoryTag(category({ id: `${atLimit}a` }), opts), { ok: false, reason: "invalid_id" });
  // A relation value past the limit is skipped, not truncated.
  const related = normalizeActivityPubCategoryTag(category({ exactMatch: [`${atLimit}a`] }), opts);
  assert.ok(related.ok && related.claim.exactMatch.length === 0);
});

test("a relation array that grows while it is read is cut at its starting length and refused above the cap", () => {
  for (const relation of ["exactMatch", "closeMatch", "broader"] as const) {
    let reads = 0;
    const growing = new Proxy(["https://a.example/1"], {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) {
          reads += 1;
          target.push(`https://a.example/${target.length + 1}`);
        }
        return Reflect.get(target, key, receiver);
      }
    });
    const claim = normalizeActivityPubCategoryTag(category({ [relation]: growing }), opts);
    assert.ok(claim.ok, relation);
    assert.deepEqual(claim.claim[relation], ["https://a.example/1"]);
    assert.equal(reads, 1);
    // Unbounded: every read of `length` says one more. It must be read once and refused, not looped on.
    let lengthReads = 0;
    const unbounded = new Proxy([] as string[], {
      get(target, key, receiver) {
        if (key === "length") { lengthReads += 1; return 1_000_000_000; }
        return Reflect.get(target, key, receiver);
      }
    });
    assert.deepEqual(normalizeActivityPubCategoryTag(category({ [relation]: unbounded }), opts), { ok: false, reason: "relation_too_large" });
    assert.equal(lengthReads, 1);
  }
});

test("a huge type list is refused by its length, without reading its elements", () => {
  let elementReads = 0;
  const type = new Proxy([] as string[], {
    get(target, key, receiver) {
      if (key === "length") return 1_000_000_000;
      if (typeof key === "string" && /^\d+$/u.test(key)) { elementReads += 1; if (elementReads > 100) throw new Error("read too far"); }
      return Reflect.get(target, key, receiver);
    }
  });
  const result = normalizeActivityPubCategoryTags([category({ type })], opts);
  assert.deepEqual(result.claims, []);
  assert.deepEqual(result.refused, []);
  assert.equal(elementReads, 0);
});

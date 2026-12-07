import { normalizePublicHttpsOrigin } from "../fetch/public-json-fetcher.js";
import { isRecommendationCatalogWikidataId } from "./catalog-entity-resolution.js";
import { canonicalLanguageTag, compareText, snapshotArray } from "./federated-category-internal.js";
import { hasInvisibleFormatCharacter, hasUnsafeControlCharacter, stripControlAndInvisibleCharacters } from "./control-characters.js";

// Reads `Category` objects from the `tag` of a public ActivityPub object (FEP-2fa1, a DRAFT) and
// turns each one into a bounded, frozen claim. A claim says "the publisher of this object says
// the object belongs to this category". It says nothing about the category itself, and nothing
// here fetches an IRI. Whether a claimed `exactMatch` means anything is decided later, by local
// configuration only (see federated-category-trust.ts).

export const RECOMMENDATION_FEDERATED_CATEGORY_LIMITS = Object.freeze({
  /** Entries in `tag` that are looked at. More than this and the whole array is refused. */
  maxTagEntriesScanned: 256,
  /** Claims kept per object. Extras are dropped in sorted IRI order. */
  maxCategoriesPerObject: 16,
  /** Values per `exactMatch`, `closeMatch` or `broader`. More than this refuses the claim. */
  maxRelationValues: 8,
  /** Entries in a `nameMap`. More than this refuses the claim. */
  maxLabels: 8,
  maxLabelLength: 128,
  maxIriLength: 2_048,
  maxLanguageTagLength: 35
});

export const RECOMMENDATION_FEDERATED_CATEGORY_REFUSAL_REASONS = [
  "not_an_object",
  "unsupported_type",
  "invalid_id",
  "missing_label",
  "label_map_too_large",
  "relation_too_large",
  "duplicate_id",
  "unreadable",
  "too_many_tags"
] as const;
export type RecommendationFederatedCategoryRefusalReason =
  typeof RECOMMENDATION_FEDERATED_CATEGORY_REFUSAL_REASONS[number];

export interface RecommendationFederatedCategoryLabel {
  /** Canonical BCP 47 tag, or `und` for a plain `name`. */
  language: string;
  text: string;
}

export interface RecommendationFederatedCategoryClaim {
  /** Normalized https IRI of the category. */
  categoryIri: string;
  /** https origin of the object that carried the tag. The claim is bound to it. */
  publisherOrigin: string;
  /** True when the integrator says it authenticated `publisherOrigin`. Nothing in here checks that. */
  publisherOriginAuthenticated: boolean;
  /** True when `categoryIri` is on `publisherOrigin`, which the FEP asks for. */
  idOnPublisherOrigin: boolean;
  /** Sorted by language then text. At least one. */
  labels: readonly RecommendationFederatedCategoryLabel[];
  /** Display only. The FEP lets consumers ignore it. */
  scheme?: string;
  /** Claimed, not trusted. Sorted, unique, at most `maxRelationValues`. */
  exactMatch: readonly string[];
  closeMatch: readonly string[];
  broader: readonly string[];
}

export interface RecommendationFederatedCategoryNormalizeOptions {
  /**
   * Origin the object was actually obtained from (the authenticated fetch or delivery origin).
   * Do not copy it from the object's own `id` or `attributedTo`, because the object chooses those
   * itself and a hostile one can name any origin, including a trusted one.
   */
  publisherOrigin: string;
  /**
   * Set only when the caller has authenticated `publisherOrigin` by its own means (for example a
   * verified HTTP signature or a direct HTTPS fetch of that origin). Defaults to false. Never set it
   * from something the classified object says about itself.
   */
  publisherOriginAuthenticated?: boolean;
}

export type RecommendationFederatedCategoryNormalizeResult =
  | { ok: true; claim: RecommendationFederatedCategoryClaim }
  | { ok: false; reason: RecommendationFederatedCategoryRefusalReason };

export interface RecommendationFederatedCategoryBatchResult {
  claims: readonly RecommendationFederatedCategoryClaim[];
  /** Fixed reasons with counts, sorted by reason. Never contains caller text. */
  refused: readonly { reason: RecommendationFederatedCategoryRefusalReason; count: number }[];
  /** Valid claims left out because of `maxCategoriesPerObject`. */
  ignoredCount: number;
}

const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_LIMITS;
const WIKIDATA_ENTITY_PATH_PREFIX = "/entity/";
const WIKIDATA_HOST = "www.wikidata.org";
const FORBIDDEN_IRI_CHARACTERS = /[\s\\<>"{}|^`]/u;
const MAX_TYPE_ENTRIES = 8;
const claimBrand = new WeakSet<object>();

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    // Array.isArray throws on a revoked Proxy. Treat that as "not something we can read".
    return false;
  }
}

function isWikidataEntityUrl(url: URL): boolean {
  return url.pathname.startsWith(WIKIDATA_ENTITY_PATH_PREFIX) &&
    isRecommendationCatalogWikidataId(url.pathname.slice(WIKIDATA_ENTITY_PATH_PREFIX.length)) &&
    url.search === "" && url.hash === "";
}

function parseIri(value: unknown, allowFragment: boolean, allowWikidataHttp: boolean): URL | null {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.maxIriLength) return null;
  if (hasUnsafeControlCharacter(value) || hasInvisibleFormatCharacter(value) || FORBIDDEN_IRI_CHARACTERS.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.username !== "" || url.password !== "" || url.port !== "") return null;
  if (url.hash !== "" && !allowFragment) return null;
  if ((value.endsWith("#") && !allowFragment) || value.endsWith("?")) return null;
  if (url.protocol === "http:") {
    // The FEP's own examples write Wikidata with http. That one host is rewritten to https below,
    // and every other http IRI is refused.
    if (!allowWikidataHttp || url.hostname !== WIKIDATA_HOST) return null;
    if (!isWikidataEntityUrl(url)) return null;
    url.protocol = "https:";
  } else if (url.protocol !== "https:") {
    return null;
  }
  try {
    // Refuses IP literals, internal names, bare single-label hosts and trailing dots.
    normalizePublicHttpsOrigin(url.origin);
  } catch {
    return null;
  }
  if (url.hostname === WIKIDATA_HOST && !isWikidataEntityUrl(url)) {
    // Anything on the Wikidata host that is not a plain entity IRI is not an identity we recognize.
    return null;
  }
  return url;
}

/**
 * Normalizes an IRI used as a category id or a relation target. Returns null when it is refused.
 *
 * Rules: https only, except `http://www.wikidata.org/entity/Q...` which is rewritten to https;
 * at most 2048 characters; no whitespace, control, invisible or bidi characters; no userinfo or
 * port; no fragment; a public-looking host (no IP literal, no internal suffix). The result is the
 * WHATWG URL form, so host case, default ports and dot segments are settled and an internationalized
 * host appears in punycode. Two hosts that merely look alike stay different IRIs.
 */
export function normalizeFederatedCategoryIri(value: unknown): string | null {
  return parseIri(value, false, true)?.href ?? null;
}

/** Same as {@link normalizeFederatedCategoryIri}, but a fragment is allowed (scheme IRIs such as `...#Topic`). */
function normalizeSchemeIri(value: unknown): string | null {
  return parseIri(value, true, false)?.href ?? null;
}

/** Returns the Wikidata entity id (for example `Q638`) for a normalized Wikidata IRI, otherwise null. */
export function getFederatedCategoryWikidataId(normalizedIri: string): string | null {
  const prefix = `https://${WIKIDATA_HOST}${WIKIDATA_ENTITY_PATH_PREFIX}`;
  if (!normalizedIri.startsWith(prefix)) return null;
  const id = normalizedIri.slice(prefix.length);
  return isRecommendationCatalogWikidataId(id) ? id : null;
}

function cleanLabel(value: unknown): string | null {
  if (typeof value !== "string" || value.length > LIMITS.maxLabelLength * 8) return null;
  const text = stripControlAndInvisibleCharacters(value.replace(/[\t\n\r]+/gu, " "))
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim();
  return text.length === 0 || text.length > LIMITS.maxLabelLength ? null : text;
}

type LabelRead = { labels: RecommendationFederatedCategoryLabel[] } | { refused: RecommendationFederatedCategoryRefusalReason };

function readLabels(nameMap: unknown, name: unknown): LabelRead {
  const labels: RecommendationFederatedCategoryLabel[] = [];
  if (isRecord(nameMap)) {
    const keys = Object.keys(nameMap);
    if (keys.length > LIMITS.maxLabels) return { refused: "label_map_too_large" };
    for (const key of keys) {
      const language = canonicalLanguageTag(key, LIMITS.maxLanguageTagLength);
      const text = cleanLabel(nameMap[key]);
      if (language !== null && text !== null) labels.push({ language, text });
    }
  }
  if (labels.length === 0) {
    const text = cleanLabel(name);
    if (text !== null) labels.push({ language: "und", text });
  }
  if (labels.length === 0) return { refused: "missing_label" };
  const unique = new Map<string, RecommendationFederatedCategoryLabel>();
  for (const label of labels) unique.set(`${label.language}\u0000${label.text}`, label);
  return {
    labels: [...unique.values()].sort((left, right) =>
      compareText(left.language, right.language) || compareText(left.text, right.text)
    )
  };
}

type RelationRead = { values: string[] } | { refused: "relation_too_large" };

function readRelation(value: unknown, ownIri: string): RelationRead {
  if (value === undefined || value === null) return { values: [] };
  // The caller's array is read once (length, then each index), so a Proxy that grows while it is
  // read cannot get past the limit or keep the loop going.
  const entries = snapshotArray(Array.isArray(value) ? value : [value], LIMITS.maxRelationValues);
  if (entries === null) return { refused: "relation_too_large" };
  const values = new Set<string>();
  for (const entry of entries) {
    // Only plain IRI strings count. Embedded objects are not followed, and a bad value is skipped.
    const iri = normalizeFederatedCategoryIri(entry);
    if (iri !== null && iri !== ownIri) values.add(iri);
  }
  return { values: [...values].sort(compareText) };
}

function hasCategoryType(type: unknown): boolean | null {
  if (type === "Category") return true;
  if (Array.isArray(type)) {
    // Read once. A type list this long is not a Category object in any form this reader knows.
    const types = snapshotArray(type, MAX_TYPE_ENTRIES);
    if (types === null) return false;
    // `["Category", "Collection"]` is Appendix D of the FEP, which this reader does not support.
    return types.length === 1 && types[0] === "Category" ? true : types.includes("Category") ? null : false;
  }
  return false;
}

function publisherOriginOf(options: RecommendationFederatedCategoryNormalizeOptions): { origin: string; authenticated: boolean } {
  if (options === null || typeof options !== "object") throw new TypeError("Invalid federated category options.");
  // Each option is read once. A getter that answers differently the second time must not matter.
  const { publisherOrigin, publisherOriginAuthenticated } = options;
  let origin: string;
  try {
    origin = normalizePublicHttpsOrigin(publisherOrigin);
  } catch {
    throw new TypeError("Invalid federated category publisher origin.");
  }
  if (publisherOriginAuthenticated !== undefined && typeof publisherOriginAuthenticated !== "boolean") {
    throw new TypeError("Invalid federated category publisher authentication flag.");
  }
  return { origin, authenticated: publisherOriginAuthenticated === true };
}

type EntryResult = RecommendationFederatedCategoryNormalizeResult | { ok: false; reason: "other_type" };

function normalizeEntry(value: unknown, publisher: { origin: string; authenticated: boolean }): EntryResult {
  if (!isRecord(value)) return { ok: false, reason: "not_an_object" };
  // Every property is read exactly once, so a getter cannot show different values to different checks.
  let type: unknown, id: unknown, nameMap: unknown, name: unknown, inScheme: unknown, exactMatch: unknown, closeMatch: unknown, broader: unknown;
  try {
    ({ type, id, nameMap, name, inScheme, exactMatch, closeMatch, broader } = value);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const categoryType = hasCategoryType(type);
  if (categoryType === false) return { ok: false, reason: "other_type" };
  if (categoryType === null) return { ok: false, reason: "unsupported_type" };
  const categoryIri = parseIri(id, false, false)?.href;
  if (categoryIri === undefined) return { ok: false, reason: "invalid_id" };
  let labelRead: LabelRead, exact: RelationRead, close: RelationRead, broad: RelationRead;
  try {
    labelRead = readLabels(nameMap, name);
    exact = readRelation(exactMatch, categoryIri);
    close = readRelation(closeMatch, categoryIri);
    broad = readRelation(broader, categoryIri);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if ("refused" in labelRead) return { ok: false, reason: labelRead.refused };
  if ("refused" in exact) return { ok: false, reason: exact.refused };
  if ("refused" in close) return { ok: false, reason: close.refused };
  if ("refused" in broad) return { ok: false, reason: broad.refused };
  const scheme = normalizeSchemeIri(inScheme);
  const claim: RecommendationFederatedCategoryClaim = Object.freeze({
    categoryIri,
    publisherOrigin: publisher.origin,
    publisherOriginAuthenticated: publisher.authenticated,
    idOnPublisherOrigin: new URL(categoryIri).origin === publisher.origin,
    labels: Object.freeze(labelRead.labels.map((label) => Object.freeze(label))),
    ...(scheme === null ? {} : { scheme }),
    exactMatch: Object.freeze(exact.values),
    closeMatch: Object.freeze(close.values),
    broader: Object.freeze(broad.values)
  });
  claimBrand.add(claim);
  return { ok: true, claim };
}

/** Normalizes one tag entry. Entries that are not `Category` objects are refused as `unsupported_type`. */
export function normalizeActivityPubCategoryTag(
  value: unknown,
  options: RecommendationFederatedCategoryNormalizeOptions
): RecommendationFederatedCategoryNormalizeResult {
  const result = normalizeEntry(value, publisherOriginOf(options));
  return result.ok || result.reason !== "other_type" ? result : { ok: false, reason: "unsupported_type" };
}

/** True only for claims made by this module. Plain objects, parsed JSON and clones are not claims. */
export function isRecommendationFederatedCategoryClaim(value: unknown): value is RecommendationFederatedCategoryClaim {
  return typeof value === "object" && value !== null && claimBrand.has(value);
}

function claimSortKey(claim: RecommendationFederatedCategoryClaim): string {
  return JSON.stringify([
    claim.categoryIri,
    claim.labels.map((label) => [label.language, label.text]),
    claim.scheme ?? "",
    claim.exactMatch,
    claim.closeMatch,
    claim.broader
  ]);
}

/**
 * Reads the `tag` value of an object (an array, or a single entry) and returns its `Category`
 * claims. Hashtags, mentions, emoji and anything else are skipped without a trace. The result does
 * not depend on the order of the input: duplicates by IRI are settled by a total order, and extras
 * past `maxCategoriesPerObject` are dropped in sorted IRI order.
 */
export function normalizeActivityPubCategoryTags(
  tag: unknown,
  options: RecommendationFederatedCategoryNormalizeOptions
): RecommendationFederatedCategoryBatchResult {
  const publisher = publisherOriginOf(options);
  try {
    return readCategoryTags(tag, publisher);
  } catch {
    // A hostile Proxy or getter in `tag` can throw anywhere. One fixed reason, no caller text.
    return Object.freeze({
      claims: Object.freeze([]),
      refused: Object.freeze([Object.freeze({ reason: "unreadable" as const, count: 1 })]),
      ignoredCount: 0
    });
  }
}

function readCategoryTags(
  tag: unknown,
  publisher: { origin: string; authenticated: boolean }
): RecommendationFederatedCategoryBatchResult {
  const refused = new Map<RecommendationFederatedCategoryRefusalReason, number>();
  const refuse = (reason: RecommendationFederatedCategoryRefusalReason): void => {
    refused.set(reason, (refused.get(reason) ?? 0) + 1);
  };
  const result = (claims: RecommendationFederatedCategoryClaim[], ignoredCount: number): RecommendationFederatedCategoryBatchResult =>
    Object.freeze({
      claims: Object.freeze(claims),
      refused: Object.freeze([...refused.entries()]
        .sort((left, right) => compareText(left[0], right[0]))
        .map(([reason, count]) => Object.freeze({ reason, count }))),
      ignoredCount
    });

  if (tag === undefined || tag === null) return result([], 0);
  // Length once, then each entry once, so nothing below can be fed by a live array that grows.
  const entries = snapshotArray(Array.isArray(tag) ? tag : [tag], LIMITS.maxTagEntriesScanned);
  if (entries === null) {
    refuse("too_many_tags");
    return result([], 0);
  }

  const byIri = new Map<string, RecommendationFederatedCategoryClaim>();
  for (const entry of entries) {
    const normalized = normalizeEntry(entry, publisher);
    if (!normalized.ok) {
      // Hashtags, mentions and emoji are not ours to report. Non-objects are skipped the same way.
      if (normalized.reason !== "other_type" && normalized.reason !== "not_an_object") refuse(normalized.reason);
      continue;
    }
    const existing = byIri.get(normalized.claim.categoryIri);
    if (existing === undefined) {
      byIri.set(normalized.claim.categoryIri, normalized.claim);
    } else {
      refuse("duplicate_id");
      if (claimSortKey(normalized.claim) < claimSortKey(existing)) byIri.set(normalized.claim.categoryIri, normalized.claim);
    }
  }

  const sorted = [...byIri.values()].sort((left, right) => compareText(left.categoryIri, right.categoryIri));
  return result(sorted.slice(0, LIMITS.maxCategoriesPerObject), Math.max(0, sorted.length - LIMITS.maxCategoriesPerObject));
}

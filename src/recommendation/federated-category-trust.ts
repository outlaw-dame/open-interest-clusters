import { normalizePublicHttpsOrigin } from "../fetch/public-json-fetcher.js";
import { compareText, snapshotArray } from "./federated-category-internal.js";
import {
  isRecommendationFederatedCategoryClaim,
  normalizeFederatedCategoryIri,
  type RecommendationFederatedCategoryClaim
} from "./federated-category-claims.js";

// Local trust for FEP-2fa1 category claims. FEP-2fa1 warns that a hostile Category can claim an
// `exactMatch` to a trusted category. So nothing here believes a claim because of what the claim
// says. A claimed `exactMatch` counts only when this store, which the integrator builds from its
// own configuration, says so. The default store is empty, and an empty store trusts nothing.

export const RECOMMENDATION_FEDERATED_CATEGORY_TRUST_LIMITS = Object.freeze({
  maxTrustedVocabularyOrigins: 256,
  maxAllowedTargetOrigins: 64,
  maxMappings: 10_000,
  /** Hard cap on `maxBroaderDepth`. The default is 0, meaning `broader` is not followed. */
  maxBroaderDepth: 3,
  /**
   * Hard cap on each of `same`, `close` and `broader` for one claim, and on the table rows read
   * from any one IRI. It is what keeps the work for one claim independent of the table size.
   */
  maxRelationResults: 64
});

export const RECOMMENDATION_FEDERATED_CATEGORY_MAPPING_PREDICATES = ["exactMatch", "closeMatch", "broader"] as const;
export type RecommendationFederatedCategoryMappingPredicate =
  typeof RECOMMENDATION_FEDERATED_CATEGORY_MAPPING_PREDICATES[number];

/** One row of a local mapping table (the same idea as an SSSOM row, as plain JSON). */
export interface RecommendationFederatedCategoryMappingRow {
  subject: string;
  predicate: RecommendationFederatedCategoryMappingPredicate;
  object: string;
}

export interface RecommendationFederatedCategoryTrustConfig {
  /**
   * Option B. https origins whose own categories may vouch for an `exactMatch`. A claim counts only
   * when its category id is on this origin, the object was published from the same origin, and the
   * caller marked that origin as authenticated.
   */
  trustedVocabularyOrigins?: readonly string[];
  /**
   * Optional limit on Option B. When non-empty, a trusted origin's `exactMatch` is accepted only
   * when the target is on one of these origins (for example Wikidata).
   */
  allowedExactMatchTargetOrigins?: readonly string[];
  /** Option C. A local mapping table. Rows are trusted because the operator wrote them. */
  mappings?: readonly RecommendationFederatedCategoryMappingRow[];
}

export interface RecommendationFederatedCategoryTrustStore {
  readonly trustedVocabularyOrigins: readonly string[];
  readonly allowedExactMatchTargetOrigins: readonly string[];
  readonly mappingCount: number;
}

export const RECOMMENDATION_FEDERATED_CATEGORY_IDENTITY_VIAS = [
  "own_iri",
  "trusted_exact_match",
  "mapping_exact_match"
] as const;
export type RecommendationFederatedCategoryIdentityVia =
  typeof RECOMMENDATION_FEDERATED_CATEGORY_IDENTITY_VIAS[number];

export interface RecommendationFederatedCategoryIdentity {
  iri: string;
  via: RecommendationFederatedCategoryIdentityVia;
}

export interface RecommendationFederatedCategoryBroaderMatch {
  iri: string;
  /** 1 is a direct `broader` row. */
  depth: number;
}

export interface RecommendationFederatedCategoryRelations {
  /** Same category: the claim's own IRI, trusted `exactMatch` targets, and one mapping-table hop. Sorted by IRI. The table adds at most `maxRelationResults` of them. */
  same: readonly RecommendationFederatedCategoryIdentity[];
  /** `closeMatch` rows of the local table, one hop from `same`. A suggestion, never applied for you. */
  close: readonly string[];
  /** `broader` rows of the local table, up to `maxBroaderDepth`. Empty at the default depth of 0. */
  broader: readonly RecommendationFederatedCategoryBroaderMatch[];
  /** True when a limit cut `same`, `close` or `broader`, or when a table entry had more rows than were read. */
  truncated: boolean;
}

interface StoreInternals {
  origins: ReadonlySet<string>;
  targetOrigins: ReadonlySet<string>;
  exact: ReadonlyMap<string, readonly string[]>;
  close: ReadonlyMap<string, readonly string[]>;
  broader: ReadonlyMap<string, readonly string[]>;
}

const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_TRUST_LIMITS;
const CAP = LIMITS.maxRelationResults;
const PREDICATES = new Set<string>(RECOMMENDATION_FEDERATED_CATEGORY_MAPPING_PREDICATES);
const internals = new WeakMap<object, StoreInternals>();
const VIA_ORDER: Record<RecommendationFederatedCategoryIdentityVia, number> = {
  own_iri: 0,
  trusted_exact_match: 1,
  mapping_exact_match: 2
};

function invalidConfig(): never {
  throw new TypeError("Invalid federated category trust configuration.");
}

function originList(value: unknown, max: number): string[] {
  if (value === undefined) return [];
  const entries = Array.isArray(value) ? snapshotArray(value, max) : null;
  if (entries === null) invalidConfig();
  const origins = new Set<string>();
  for (const entry of entries) {
    try {
      origins.add(normalizePublicHttpsOrigin(entry));
    } catch {
      invalidConfig();
    }
  }
  return [...origins].sort(compareText);
}

function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  const set = map.get(from) ?? new Set<string>();
  set.add(to);
  map.set(from, set);
}

function freezeMap(map: Map<string, Set<string>>): ReadonlyMap<string, readonly string[]> {
  return new Map([...map.entries()].map(([key, value]) => [key, Object.freeze([...value].sort(compareText))]));
}

/**
 * Builds a trust store from configuration. Every value is validated and copied, so changing the
 * caller's arrays afterwards changes nothing. Invalid configuration throws; it is never skipped
 * silently. Call it with no argument to get the fail-closed store that trusts nothing.
 */
export function createFederatedCategoryTrustStore(
  config: RecommendationFederatedCategoryTrustConfig = {}
): RecommendationFederatedCategoryTrustStore {
  if (config === null || typeof config !== "object") invalidConfig();
  // Each field is read once, so a getter cannot answer differently to the type check and the copy.
  const { trustedVocabularyOrigins, allowedExactMatchTargetOrigins, mappings } = config;
  const trustedOrigins = originList(trustedVocabularyOrigins, LIMITS.maxTrustedVocabularyOrigins);
  const targetOrigins = originList(allowedExactMatchTargetOrigins, LIMITS.maxAllowedTargetOrigins);

  const exact = new Map<string, Set<string>>();
  const close = new Map<string, Set<string>>();
  const broader = new Map<string, Set<string>>();
  const rows = mappings === undefined
    ? []
    : Array.isArray(mappings) ? snapshotArray(mappings, LIMITS.maxMappings) : null;
  if (rows === null) invalidConfig();
  let mappingCount = 0;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) invalidConfig();
    const { subject, predicate, object } = row;
    const from = normalizeFederatedCategoryIri(subject);
    const to = normalizeFederatedCategoryIri(object);
    if (from === null || to === null || from === to || typeof predicate !== "string" || !PREDICATES.has(predicate)) invalidConfig();
    mappingCount += 1;
    if (predicate === "broader") {
      addEdge(broader, from, to);
    } else {
      // exactMatch and closeMatch are symmetric in SKOS.
      const target = predicate === "exactMatch" ? exact : close;
      addEdge(target, from, to);
      addEdge(target, to, from);
    }
  }

  const store: RecommendationFederatedCategoryTrustStore = Object.freeze({
    trustedVocabularyOrigins: Object.freeze(trustedOrigins),
    allowedExactMatchTargetOrigins: Object.freeze(targetOrigins),
    mappingCount
  });
  internals.set(store, {
    origins: new Set(trustedOrigins),
    targetOrigins: new Set(targetOrigins),
    exact: freezeMap(exact),
    close: freezeMap(close),
    broader: freezeMap(broader)
  });
  return store;
}

const EMPTY_STORE = createFederatedCategoryTrustStore();

function storeInternals(store: RecommendationFederatedCategoryTrustStore | undefined): StoreInternals {
  const found = internals.get(store ?? EMPTY_STORE);
  // A look-alike object, such as parsed JSON, is never accepted as a store.
  if (found === undefined) throw new TypeError("Invalid federated category trust store.");
  return found;
}

function requireClaim(claim: unknown): RecommendationFederatedCategoryClaim {
  if (!isRecommendationFederatedCategoryClaim(claim)) throw new TypeError("Invalid federated category claim.");
  return claim;
}

function targetAllowed(target: string, state: StoreInternals): boolean {
  return state.targetOrigins.size === 0 || state.targetOrigins.has(new URL(target).origin);
}

/**
 * The `exactMatch` targets of a claim that the store trusts, sorted. Empty for an empty store, for
 * an unauthenticated publisher, for a category id that is not on the publisher's own origin, and
 * for an origin that is not on the trusted list. What the claim says about itself never matters.
 */
export function getTrustedFederatedCategoryExactMatches(
  claim: RecommendationFederatedCategoryClaim,
  store?: RecommendationFederatedCategoryTrustStore
): readonly string[] {
  const checked = requireClaim(claim);
  const state = storeInternals(store);
  if (!checked.publisherOriginAuthenticated || !checked.idOnPublisherOrigin || !state.origins.has(checked.publisherOrigin)) {
    return Object.freeze([]);
  }
  return Object.freeze(checked.exactMatch.filter((target) => targetAllowed(target, state)));
}

/**
 * True when the operator's table has an `exactMatch` row for this IRI, on either side. It says
 * nothing about any claim, only that the operator has written something about this category.
 */
export function isFederatedCategoryIriMapped(iri: string, store?: RecommendationFederatedCategoryTrustStore): boolean {
  return storeInternals(store).exact.has(iri);
}

/**
 * Rows of the local table that start at any of `from`, deduplicated and sorted. A hub with ten
 * thousand rows contributes at most `maxRelationResults` of them per IRI, so the work for one
 * claim is bounded by the limit and not by the size of the table.
 */
function mappingHop(
  from: Iterable<string>,
  map: ReadonlyMap<string, readonly string[]>
): { values: string[]; truncated: boolean } {
  const values = new Set<string>();
  let truncated = false;
  for (const iri of from) {
    const row = map.get(iri);
    if (row === undefined) continue;
    if (row.length > CAP) truncated = true;
    for (let index = 0; index < row.length && index < CAP; index += 1) values.add(row[index] as string);
  }
  return { values: [...values].sort(compareText), truncated };
}

function sameIdentities(
  claim: RecommendationFederatedCategoryClaim,
  state: StoreInternals,
  store: RecommendationFederatedCategoryTrustStore | undefined
): { identities: RecommendationFederatedCategoryIdentity[]; truncated: boolean } {
  const found = new Map<string, RecommendationFederatedCategoryIdentity["via"]>();
  const add = (iri: string, via: RecommendationFederatedCategoryIdentity["via"]): void => {
    const current = found.get(iri);
    if (current === undefined || VIA_ORDER[via] < VIA_ORDER[current]) found.set(iri, via);
  };
  add(claim.categoryIri, "own_iri");
  for (const target of getTrustedFederatedCategoryExactMatches(claim, store)) add(target, "trusted_exact_match");
  // One table hop from what is known so far, and no more. The claim's own IRI and its trusted
  // targets always stay (at most nine), and the table adds up to the limit in sorted order.
  const hop = mappingHop([...found.keys()], state.exact);
  let truncated = hop.truncated;
  let fromTable = 0;
  for (const iri of hop.values) {
    if (found.has(iri)) continue;
    if (fromTable >= CAP) {
      truncated = true;
      break;
    }
    add(iri, "mapping_exact_match");
    fromTable += 1;
  }
  return {
    identities: [...found.entries()]
      .map(([iri, via]) => Object.freeze({ iri, via }))
      .sort((left, right) => compareText(left.iri, right.iri)),
    truncated
  };
}

function boundedDepth(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > LIMITS.maxBroaderDepth) {
    throw new TypeError("Invalid federated category broader depth.");
  }
  return value;
}

/**
 * Resolves a claim against the local store. Only the store can add anything beyond the claim's own
 * IRI. The claim's `closeMatch` and `broader` are never read here, because the FEP calls them
 * suggestions. Cycles in the table are cut by a visited set. Every list is capped at
 * `maxRelationResults`, and `truncated` says when a cap cut something, so a large mapping hub
 * cannot make one claim expensive.
 */
export function getFederatedCategoryRelations(
  claim: RecommendationFederatedCategoryClaim,
  store?: RecommendationFederatedCategoryTrustStore,
  options: { maxBroaderDepth?: number } = {}
): RecommendationFederatedCategoryRelations {
  const checked = requireClaim(claim);
  if (options === null || typeof options !== "object") throw new TypeError("Invalid federated category relation options.");
  const depthLimit = boundedDepth(options.maxBroaderDepth);
  const state = storeInternals(store);
  const { identities: same, truncated: sameTruncated } = sameIdentities(checked, state, store);
  const sameIris = same.map((entry) => entry.iri);
  const sameSet = new Set(sameIris);
  const closeHop = mappingHop(sameIris, state.close);
  const closeAll = closeHop.values.filter((iri) => !sameSet.has(iri));
  let truncated = sameTruncated || closeHop.truncated || closeAll.length > CAP;

  const visited = new Set<string>(sameIris);
  const broaderResults: RecommendationFederatedCategoryBroaderMatch[] = [];
  let frontier = sameIris;
  for (let depth = 1; depth <= depthLimit && frontier.length > 0; depth += 1) {
    const hop = mappingHop(frontier, state.broader);
    if (hop.truncated) truncated = true;
    const next: string[] = [];
    for (const iri of hop.values) {
      if (visited.has(iri)) continue;
      if (broaderResults.length >= CAP) {
        truncated = true;
        break;
      }
      visited.add(iri);
      next.push(iri);
      broaderResults.push(Object.freeze({ iri, depth }));
    }
    frontier = next;
  }

  return Object.freeze({
    same: Object.freeze(same),
    close: Object.freeze(closeAll.slice(0, CAP)),
    broader: Object.freeze(broaderResults),
    truncated
  });
}

/**
 * FEP-2fa1: two categories are the same when they have the same IRI, or one has a trusted
 * `exactMatch` to the other's IRI, or both have a trusted `exactMatch` to the same IRI. A shared
 * target does not make an untrusted claim trusted: each side needs its own trusted edge. Symmetric.
 */
export function areFederatedCategoryClaimsSame(
  left: RecommendationFederatedCategoryClaim,
  right: RecommendationFederatedCategoryClaim,
  store?: RecommendationFederatedCategoryTrustStore
): boolean {
  const state = storeInternals(store);
  const leftIris = new Set(sameIdentities(requireClaim(left), state, store).identities.map((entry) => entry.iri));
  return sameIdentities(requireClaim(right), state, store).identities.some((entry) => leftIris.has(entry.iri));
}

import { resolveRecommendationCatalogEntityFromIndex } from "./catalog-index.js";
import type { RecommendationCatalogIndex } from "./catalog-index.js";
import type { RecommendationCatalogEntityRef } from "./catalog.js";
import { getFederatedCategoryWikidataId, isRecommendationFederatedCategoryClaim, type RecommendationFederatedCategoryClaim } from "./federated-category-claims.js";
import { FEDERATED_CATEGORY_MAX_SNAPSHOT_ELEMENTS, compareText, snapshotArray } from "./federated-category-internal.js";
import { orderFederatedCategoryItems, selectFederatedCategoryClaims } from "./federated-category-order.js";
import {
  getFederatedCategoryRelations,
  getTrustedFederatedCategoryExactMatches,
  type RecommendationFederatedCategoryTrustStore
} from "./federated-category-trust.js";

// Maps federated category claims onto entities the local catalog already knows (today: Wikidata).
// This only relates a remote category to an existing local topic. It never adds a topic, and it
// never writes anything. The result is a set of claims by the publisher, so any later use must stay
// positive affinity: it can raise interest in something, and it must not filter, hide or gate.

export const RECOMMENDATION_FEDERATED_CATEGORY_CATALOG_LIMITS = Object.freeze({
  defaultMaxMatches: 16,
  hardMaxMatches: 64,
  /** Distinct Wikidata ids looked up per call, whatever the claim count. */
  maxLookups: 128,
  /** Claims resolved per call. Extra claims are left out by the rule in `docs/phase9-federated-categories.md`. */
  maxClaims: 1_024
});

export const RECOMMENDATION_FEDERATED_CATEGORY_CATALOG_RELATIONS = ["same", "broader"] as const;
export type RecommendationFederatedCategoryCatalogRelation =
  typeof RECOMMENDATION_FEDERATED_CATEGORY_CATALOG_RELATIONS[number];

export interface RecommendationFederatedCategoryCatalogMatch {
  /** The claim this came from. */
  categoryIri: string;
  entityRef: RecommendationCatalogEntityRef;
  /** `same` for a claim identity, `broader` only when a local table row and a depth above 0 allowed it. */
  relation: RecommendationFederatedCategoryCatalogRelation;
  /** How the claim reached the entity. `broader` matches have no `via`. */
  via?: "own_iri" | "trusted_exact_match" | "mapping_exact_match";
  topicIds: readonly string[];
  canonicalTagIds: readonly string[];
}

export interface RecommendationFederatedCategoryCatalogOptions {
  store?: RecommendationFederatedCategoryTrustStore;
  /** Default 16, at most 64. */
  maxMatches?: number;
  /** Default 0. Above 0 follows `broader` rows of the local table only, never the claim's own `broader`. */
  maxBroaderDepth?: number;
}

export interface RecommendationFederatedCategoryCatalogResult {
  matches: readonly RecommendationFederatedCategoryCatalogMatch[];
  /** True when matches or lookups were cut off at a limit. */
  truncated: boolean;
}

const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_CATALOG_LIMITS;
// Two claims can share a category IRI (different publishers). When they reach the same entity by
// different routes, the most direct route (same before broader, own IRI before a trusted claim, before a table hop) is reported, whatever order the claims arrived in.
const VIA_ORDER = { none: 0, own_iri: 1, trusted_exact_match: 2, mapping_exact_match: 3 } as const;

interface CatalogCandidate {
  categoryIri: string;
  origin: string;
  id: string;
  relation: RecommendationFederatedCategoryCatalogRelation;
  via?: RecommendationFederatedCategoryCatalogMatch["via"];
}

// Within one category and entity, "same" beats "broader", then the more direct route wins, then the smaller origin.
function compareCandidates(left: CatalogCandidate, right: CatalogCandidate): number {
  return (left.relation === right.relation ? 0 : left.relation === "same" ? -1 : 1) ||
    VIA_ORDER[left.via ?? "none"] - VIA_ORDER[right.via ?? "none"] || compareText(left.origin, right.origin);
}

function boundedMaxMatches(value: unknown): number {
  if (value === undefined) return LIMITS.defaultMaxMatches;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > LIMITS.hardMaxMatches) {
    throw new TypeError("Invalid federated category maxMatches.");
  }
  return value;
}

/**
 * Looks up each claim's identities in a catalog index. Wikidata IRIs (http or https, already
 * rewritten to https by the normalizer) are reduced to a Q-id and resolved through the same entity
 * lookup as hashtags use. Other IRIs are opaque and match nothing here. No network access.
 * The result is sorted by category IRI, then entity id, and does not depend on claim order.
 */
export function resolveFederatedCategoryClaimsToCatalog(
  claims: readonly RecommendationFederatedCategoryClaim[],
  index: RecommendationCatalogIndex,
  options: RecommendationFederatedCategoryCatalogOptions = {}
): RecommendationFederatedCategoryCatalogResult {
  if (!Array.isArray(claims) || options === null || typeof options !== "object") {
    throw new TypeError("Invalid federated category catalog input.");
  }
  // Every option is read once, up front.
  const { store, maxMatches: requestedMaxMatches, maxBroaderDepth } = options;
  const maxMatches = boundedMaxMatches(requestedMaxMatches);
  const relationOptions = maxBroaderDepth === undefined ? {} : { maxBroaderDepth };
  // Snapshot before doing any work, so a caller changing the array later changes nothing. The
  // candidates are sorted below, so the order of the claims does not matter and is not sorted here.
  const ordered = snapshotArray(claims, FEDERATED_CATEGORY_MAX_SNAPSHOT_ELEMENTS);
  if (ordered === null) throw new TypeError("Too many federated category claims.");

  // Anything that is not a claim made by the normalizer gets one fixed refusal, whatever it is and
  // however many claims there are (null, a primitive, a plain or foreign object).
  for (const claim of ordered) {
    if (!isRecommendationFederatedCategoryClaim(claim)) throw new TypeError("Invalid federated category claim.");
  }

  let truncated = false;
  // One resolution per distinct (category IRI, trusted targets): claims that repeat a category give
  // the store the same question, so it is asked once.
  const resolved = new Map<string, ReturnType<typeof getFederatedCategoryRelations>>();
  // Past the claim limit, which claims stay is decided by evidence and fair share, not by the
  // order the publishers chose for their IRIs. See federated-category-order.ts.
  const selected = selectFederatedCategoryClaims(ordered, store, LIMITS.maxClaims);
  if (selected.truncated) truncated = true;

  const best = new Map<string, CatalogCandidate>();
  const consider = (candidate: CatalogCandidate): void => {
    const key = `${candidate.categoryIri}\u0000${candidate.id}`;
    const current = best.get(key);
    // The same claim passed twice, or two objects tagged with one category IRI, count once. The most
    // direct route wins, and the smaller origin settles a tie, whatever order the claims arrived in.
    if (current === undefined || compareCandidates(candidate, current) < 0) best.set(key, candidate);
  };
  for (const claim of selected.claims) {
    const key = JSON.stringify([claim.categoryIri, getTrustedFederatedCategoryExactMatches(claim, store)]);
    let relations = resolved.get(key);
    if (relations === undefined) {
      relations = getFederatedCategoryRelations(claim, store, relationOptions);
      resolved.set(key, relations);
    }
    if (relations.truncated) truncated = true;
    for (const identity of relations.same) {
      const id = getFederatedCategoryWikidataId(identity.iri);
      if (id !== null) consider({ categoryIri: claim.categoryIri, origin: claim.publisherOrigin, id, relation: "same", via: identity.via });
    }
    for (const broader of relations.broader) {
      const id = getFederatedCategoryWikidataId(broader.iri);
      if (id !== null) consider({ categoryIri: claim.categoryIri, origin: claim.publisherOrigin, id, relation: "broader" });
    }
  }

  const lookups = new Map<string, ReturnType<typeof resolveRecommendationCatalogEntityFromIndex>>();
  const matches: RecommendationFederatedCategoryCatalogMatch[] = [];
  // Limits cut from the end of this order: trusted and mapped routes first, then fair share by origin.
  const ordering = orderFederatedCategoryItems([...best.values()], (candidate) => ({
    tier: candidate.via === "trusted_exact_match" || candidate.via === "mapping_exact_match" ? 0 : candidate.via === "own_iri" ? 1 : 2,
    origin: candidate.origin,
    id: `${candidate.categoryIri}\u0000${candidate.id}`
  }));
  for (const candidate of ordering) {
    if (!lookups.has(candidate.id)) {
      if (lookups.size >= LIMITS.maxLookups) {
        truncated = true;
        continue;
      }
      lookups.set(candidate.id, resolveRecommendationCatalogEntityFromIndex(index, { source: "wikidata", id: candidate.id }));
    }
    const resolution = lookups.get(candidate.id);
    if (resolution === null || resolution === undefined) continue;
    if (matches.length >= maxMatches) {
      truncated = true;
      break;
    }
    matches.push(Object.freeze({
      categoryIri: candidate.categoryIri,
      entityRef: resolution.entityRef,
      relation: candidate.relation,
      ...(candidate.via === undefined ? {} : { via: candidate.via }),
      topicIds: resolution.topicIds,
      canonicalTagIds: resolution.canonicalTagIds
    }));
  }
  matches.sort((left, right) => compareText(left.categoryIri, right.categoryIri) || compareText(left.entityRef.id, right.entityRef.id));

  return Object.freeze({ matches: Object.freeze(matches), truncated });
}

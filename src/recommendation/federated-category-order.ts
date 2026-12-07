import { sha256Hex } from "../runtime/hash.js";
import { getFederatedCategoryWikidataId, type RecommendationFederatedCategoryClaim } from "./federated-category-claims.js";
import { compareText } from "./federated-category-internal.js";
import {
  getTrustedFederatedCategoryExactMatches,
  isFederatedCategoryIriMapped,
  type RecommendationFederatedCategoryTrustStore
} from "./federated-category-trust.js";

// Which claims, matches and categories survive a limit. A publisher picks its own category IRIs and
// origins, so neither plain IRI order nor arrival order may decide who gets cut. The rule, in order:
//
//   1. Evidence route. Tier 0 is a trusted `exactMatch`, which needs an authenticated publisher on
//      the trusted list that owns its category id. Tier 1 is an IRI the operator's table maps, claimed
//      by the origin that owns it. Tier 2 is an IRI that is already a Wikidata entity. Tier 3 is
//      everything else. A claim that merely names a mapped IRI it does not own is not tier 1.
//   2. Fair share. Inside a tier, origins take turns, one item each per round, so one origin that
//      floods a tier can fill at most its share of the places.
//   3. Within one origin, a hash of the item with a fixed salt, then the text itself. The hash only
//      spreads items evenly. Because the salt is public, it is not relied on to stop anyone, and
//      the turns in step 2 are what limit a flood.
//
// The result depends only on the items, never on the order they arrived in. Internal, not exported
// from the package index.

const ORDER_SALT = "open-interest-clusters:federated-category-order:v1";

export interface FederatedCategoryOrderKey {
  /** 0 is the strongest evidence. */
  tier: number;
  origin: string;
  /** Identifies the item. Two items with the same id are interchangeable for ordering. */
  id: string;
}

export function orderFederatedCategoryItems<T>(items: readonly T[], keyOf: (item: T) => FederatedCategoryOrderKey): T[] {
  const keyed = items.map((item) => {
    const key = keyOf(item);
    return { item, key, spread: sha256Hex(`${ORDER_SALT}\u0000${key.origin}\u0000${key.id}`) };
  });
  keyed.sort((left, right) =>
    left.key.tier - right.key.tier || compareText(left.key.origin, right.key.origin) ||
    compareText(left.spread, right.spread) || compareText(left.key.id, right.key.id)
  );
  const ordered: T[] = [];
  let start = 0;
  while (start < keyed.length) {
    let end = start;
    const tier = keyed[start]!.key.tier;
    while (end < keyed.length && keyed[end]!.key.tier === tier) end += 1;
    // `keyed` is sorted by origin inside a tier, so the buckets below come out in origin order.
    const buckets: Array<{ items: T[]; next: number }> = [];
    for (let at = start; at < end; at += 1) {
      const last = buckets[buckets.length - 1];
      if (last !== undefined && keyed[at - 1]!.key.origin === keyed[at]!.key.origin) last.items.push(keyed[at]!.item);
      else buckets.push({ items: [keyed[at]!.item], next: 0 });
    }
    let active = buckets;
    while (active.length > 0) {
      for (const bucket of active) ordered.push(bucket.items[bucket.next++] as T);
      active = active.filter((bucket) => bucket.next < bucket.items.length);
    }
    start = end;
  }
  return ordered;
}

/** Evidence tier of a claim before any catalog lookup, from the store and the claim's own IRI only. */
export function getFederatedCategoryClaimTier(
  claim: RecommendationFederatedCategoryClaim,
  store: RecommendationFederatedCategoryTrustStore | undefined
): number {
  if (getTrustedFederatedCategoryExactMatches(claim, store).length > 0) return 0;
  if (claim.idOnPublisherOrigin && isFederatedCategoryIriMapped(claim.categoryIri, store)) return 1;
  return getFederatedCategoryWikidataId(claim.categoryIri) === null ? 3 : 2;
}

/**
 * Keeps at most `max` claims by the rule above and says whether any were left out. The caller's
 * array is not changed.
 */
export function selectFederatedCategoryClaims(
  claims: readonly RecommendationFederatedCategoryClaim[],
  store: RecommendationFederatedCategoryTrustStore | undefined,
  max: number
): { claims: RecommendationFederatedCategoryClaim[]; truncated: boolean } {
  if (claims.length <= max) return { claims: [...claims], truncated: false };
  const ordered = orderFederatedCategoryItems(claims, (claim) => ({
    tier: getFederatedCategoryClaimTier(claim, store),
    origin: claim.publisherOrigin,
    id: JSON.stringify([claim.categoryIri, claim.labels, claim.scheme ?? "", claim.exactMatch, claim.closeMatch, claim.broader, claim.publisherOriginAuthenticated])
  }));
  return { claims: ordered.slice(0, max), truncated: true };
}

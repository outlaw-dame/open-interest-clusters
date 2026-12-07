import { normalizeHashtag } from "../normalization/hashtags.js";
import type { RecommendationCatalogIndex } from "./catalog-index.js";
import {
  createRecommendationCandidateId,
  normalizeRecommendationCandidate,
  type RecommendationCandidate,
  type RecommendationCandidateVerificationState
} from "./candidate-domain.js";
import { resolveFederatedCategoryClaimsToCatalog } from "./federated-category-catalog.js";
import {
  RECOMMENDATION_FEDERATED_CATEGORY_LIMITS as CLAIM_LIMITS,
  isRecommendationFederatedCategoryClaim,
  type RecommendationFederatedCategoryClaim,
  type RecommendationFederatedCategoryLabel
} from "./federated-category-claims.js";
import { FEDERATED_CATEGORY_MAX_SNAPSHOT_ELEMENTS, canonicalLanguageTag, compareText, snapshotArray } from "./federated-category-internal.js";
import { orderFederatedCategoryItems, selectFederatedCategoryClaims } from "./federated-category-order.js";
import { isFederatedCategoryIriMapped, type RecommendationFederatedCategoryTrustStore } from "./federated-category-trust.js";
import type { RecommendationInterestTarget } from "./interest-signal.js";
import type { RecommendationSourceTrustBoundary } from "./source-adapter.js";

// Step 3 of the federated category plan: pure, opt-in builders that turn category claims into
// positive affinity. Nothing here is called by an existing source adapter, nothing fetches, and
// nothing reads a profile or a signal. The output can raise interest in a topic. It never filters,
// hides, ranks down or gates anything, because FEP-2fa1 forbids a category from acting that way.

export const RECOMMENDATION_FEDERATED_CATEGORY_AFFINITY_LIMITS = Object.freeze({
  /** Claims looked at per call. Which ones stay is decided by evidence and fair share. The rest are counted in `truncated`. */
  maxClaims: 1_024,
  /** Categories returned per call. */
  maxAffinities: 64,
  /** Distinct publisher origins kept per category. Matches the candidate provenance limit. */
  maxPublishersPerCategory: 32,
  /** Hashtag-style label tokens kept per category. */
  maxTagsPerCategory: 8,
  maxHashtagLength: 100
});

export interface RecommendationFederatedCategoryPublisher {
  origin: string;
  /** Whatever the caller said when it normalized the claim. Nothing here verifies it. */
  authenticated: boolean;
  /** True when the category IRI is on this origin, so the publisher is speaking about its own category. */
  idOnPublisherOrigin: boolean;
}

export interface RecommendationFederatedCategoryAffinity {
  /** Public IRI of the category, as the publisher wrote it. Never leaves this module as a tag. */
  categoryIri: string;
  /** Who claimed it, sorted by origin. Each entry is one "this publisher says" fact. */
  publishers: readonly RecommendationFederatedCategoryPublisher[];
  /** True when the operator's mapping table has an `exactMatch` row for this category IRI. */
  mappedByStore: boolean;
  /** First label in language, then text order. Untrusted display text. */
  displayName: string;
  /** Catalog entity keys such as `wikidata:Q638`, sorted. Empty when the catalog does not know the category. */
  entityIds: readonly string[];
  /** Catalog topic and canonical tag ids for those entities, sorted. */
  canonicalInterestIds: readonly string[];
  /** Hashtag-style tokens from the labels. Only filled when no catalog entity matched. */
  tags: readonly string[];
}

export interface RecommendationFederatedCategoryAffinityOptions {
  index: RecommendationCatalogIndex;
  store?: RecommendationFederatedCategoryTrustStore;
  /** Default 0. Only a local table can add `broader` entities. */
  maxBroaderDepth?: number;
  /**
   * Default true. A category the catalog does not know may contribute its label as a hashtag-style
   * token, the way the FEP allows. It goes through `normalizeHashtag` and the same shape check the
   * directory source uses, and it adds no trust.
   */
  labelFallback?: boolean;
  /**
   * Languages to prefer when a claim has labels in several, most wanted first, at most 8 BCP 47
   * tags. Default `["en"]`. FEP-2fa1 says to use the closest language entry of `nameMap`, so the
   * fallback takes one label per claim: an exact match, then a parent or child tag (`en` for
   * `en-GB`), then the same primary language, then `und`, then the first label in sorted order.
   */
  preferredLanguages?: readonly string[];
}

export interface RecommendationFederatedCategoryAffinityResult {
  affinities: readonly RecommendationFederatedCategoryAffinity[];
  /** True when claims, matches or categories were cut off at a limit. */
  truncated: boolean;
}

export interface RecommendationFederatedCategoryCandidateOptions {
  /** Identifies the local source in provenance, for example `activitypub-public-objects`. */
  sourceId: string;
  /** RFC 3339 time the objects were read. The caller's clock, not the object's. */
  observedAt: string;
  /** Default `remote_provider`. `user_owned` is refused, because a public object is not the user's data. */
  trustBoundary?: RecommendationSourceTrustBoundary;
}

const LIMITS = RECOMMENDATION_FEDERATED_CATEGORY_AFFINITY_LIMITS;
const DEFAULT_PREFERRED_LANGUAGES: readonly string[] = Object.freeze(["en"]);
const MAX_PREFERRED_LANGUAGES = 8;
const HASHTAG_SHAPE = new RegExp(`^[\\p{Letter}\\p{Number}_]{1,${LIMITS.maxHashtagLength}}$`, "u");
const NUMERIC_ONLY = /^\d+$/u;
const affinityBrand = new WeakSet<object>();

function hashtagToken(label: string): string | null {
  const token = normalizeHashtag(label);
  return HASHTAG_SHAPE.test(token) && !NUMERIC_ONLY.test(token) ? token : null;
}

function languageDistance(wanted: string, have: string): number {
  if (have === wanted) return 0;
  if (wanted.startsWith(`${have}-`)) return 1;
  if (have.startsWith(`${wanted}-`)) return 2;
  return have.split("-")[0] === wanted.split("-")[0] ? 3 : Number.POSITIVE_INFINITY;
}

/**
 * The label FEP-2fa1 asks for: the closest language entry. Walks the preferred languages in order
 * and takes the nearest label for the first one that has any, then `und`, then the first label.
 * `labels` is already sorted by language and text, so ties settle the same way every time.
 */
function closestLabel(labels: readonly RecommendationFederatedCategoryLabel[], preferred: readonly string[]): RecommendationFederatedCategoryLabel {
  for (const wanted of preferred) {
    let best: RecommendationFederatedCategoryLabel | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const label of labels) {
      const distance = languageDistance(wanted, label.language);
      if (distance < bestDistance) {
        best = label;
        bestDistance = distance;
      }
    }
    if (best !== undefined) return best;
  }
  return labels.find((label) => label.language === "und") ?? (labels[0] as RecommendationFederatedCategoryLabel);
}

function readPreferredLanguages(value: unknown): readonly string[] {
  if (value === undefined) return DEFAULT_PREFERRED_LANGUAGES;
  const entries = Array.isArray(value) ? snapshotArray(value, MAX_PREFERRED_LANGUAGES) : null;
  if (entries === null) throw new TypeError("Invalid federated category preferred languages.");
  return Object.freeze(entries.map((entry) => {
    const canonical = typeof entry === "string" ? canonicalLanguageTag(entry, CLAIM_LIMITS.maxLanguageTagLength) : null;
    if (canonical === null) throw new TypeError("Invalid federated category preferred languages.");
    return canonical;
  }));
}

/**
 * Groups claims by category IRI and relates each category to the catalog through the trust store.
 * Pure and deterministic: the result does not depend on the order of `claims`, and the caller's
 * array is not changed. A category with neither a catalog match nor a usable label is left out.
 */
export function resolveFederatedCategoryAffinity(
  claims: readonly RecommendationFederatedCategoryClaim[],
  options: RecommendationFederatedCategoryAffinityOptions
): RecommendationFederatedCategoryAffinityResult {
  if (!Array.isArray(claims) || options === null || typeof options !== "object") {
    throw new TypeError("Invalid federated category affinity input.");
  }
  // Every option is read once, up front.
  const { index, store, maxBroaderDepth, labelFallback, preferredLanguages } = options;
  if (labelFallback !== undefined && typeof labelFallback !== "boolean") {
    throw new TypeError("Invalid federated category label fallback flag.");
  }
  const preferred = readPreferredLanguages(preferredLanguages);
  const snapshot = snapshotArray(claims, FEDERATED_CATEGORY_MAX_SNAPSHOT_ELEMENTS);
  if (snapshot === null) throw new TypeError("Too many federated category claims.");
  for (const claim of snapshot) {
    if (!isRecommendationFederatedCategoryClaim(claim)) throw new TypeError("Invalid federated category claim.");
  }
  // Claims past the limit are left out by evidence and fair share, never by the order of the IRIs
  // the publishers picked. The kept claims are then sorted, so nothing below depends on arrival order.
  const selected = selectFederatedCategoryClaims(snapshot, store, LIMITS.maxClaims);
  let truncated = selected.truncated;
  const sortedClaims = selected.claims.sort((left, right) =>
    compareText(left.categoryIri, right.categoryIri) || compareText(left.publisherOrigin, right.publisherOrigin) ||
    compareText(JSON.stringify(left.labels), JSON.stringify(right.labels))
  );

  const catalog = resolveFederatedCategoryClaimsToCatalog(sortedClaims, index, {
    maxMatches: 64,
    ...(maxBroaderDepth === undefined ? {} : { maxBroaderDepth }),
    ...(store === undefined ? {} : { store })
  });
  truncated ||= catalog.truncated;

  const byIri = new Map<string, RecommendationFederatedCategoryClaim[]>();
  for (const claim of sortedClaims) byIri.set(claim.categoryIri, [...(byIri.get(claim.categoryIri) ?? []), claim]);

  const entries: Array<{ affinity: RecommendationFederatedCategoryAffinity; tier: number }> = [];
  for (const [categoryIri, group] of byIri) {
    const publishers = new Map<string, { authenticated: boolean; idOnPublisherOrigin: boolean }>();
    for (const claim of group) {
      const known = publishers.get(claim.publisherOrigin);
      publishers.set(claim.publisherOrigin, {
        authenticated: (known?.authenticated ?? false) || claim.publisherOriginAuthenticated,
        // The same IRI and origin always give the same answer, so this never changes between claims.
        idOnPublisherOrigin: claim.idOnPublisherOrigin
      });
    }
    const matches = catalog.matches.filter((match) => match.categoryIri === categoryIri);
    const entityIds = new Set(matches.map((match) => `${match.entityRef.source}:${match.entityRef.id}`));
    const interestIds = new Set(matches.flatMap((match) => [...match.topicIds, ...match.canonicalTagIds]));
    // One label per claim, the closest language, as the FEP asks. Claims are in a fixed order, so is this.
    const chosen = group.map((claim) => closestLabel(claim.labels, preferred));
    const tags = new Set<string>();
    if (matches.length === 0 && labelFallback !== false) {
      for (const label of chosen) {
        const token = hashtagToken(label.text);
        if (token !== null) tags.add(token);
      }
    }
    if (entityIds.size === 0 && interestIds.size === 0 && tags.size === 0) continue;
    if (publishers.size > LIMITS.maxPublishersPerCategory) truncated = true;
    const firstLabel = closestLabel(
      chosen.sort((left, right) => compareText(left.language, right.language) || compareText(left.text, right.text)),
      preferred
    );
    const affinity: RecommendationFederatedCategoryAffinity = Object.freeze({
      categoryIri,
      publishers: Object.freeze([...publishers.entries()]
        .sort((left, right) => compareText(left[0], right[0]))
        .slice(0, LIMITS.maxPublishersPerCategory)
        .map(([origin, facts]) => Object.freeze({ origin, ...facts }))),
      mappedByStore: isFederatedCategoryIriMapped(categoryIri, store),
      displayName: firstLabel.text,
      entityIds: Object.freeze([...entityIds].sort(compareText)),
      canonicalInterestIds: Object.freeze([...interestIds].sort(compareText)),
      tags: Object.freeze([...tags].sort(compareText).slice(0, LIMITS.maxTagsPerCategory))
    });
    affinityBrand.add(affinity);
    // The catalog keeps at most 64 matches, so at most 64 categories can have one. A category the
    // catalog knows therefore always fits, and the cut below only ever drops label-only categories.
    const tier = matches.length > 0 ? 0 : 1;
    entries.push({ affinity, tier });
  }

  let kept = entries;
  if (entries.length > LIMITS.maxAffinities) {
    truncated = true;
    kept = orderFederatedCategoryItems(entries, (entry) => ({
      tier: entry.tier,
      origin: entry.affinity.publishers[0]?.origin ?? "",
      id: entry.affinity.categoryIri
    })).slice(0, LIMITS.maxAffinities);
  }
  const affinities = kept.map((entry) => entry.affinity).sort((left, right) => compareText(left.categoryIri, right.categoryIri));
  return Object.freeze({ affinities: Object.freeze(affinities), truncated });
}

function requireAffinity(value: unknown): RecommendationFederatedCategoryAffinity {
  if (typeof value !== "object" || value === null || !affinityBrand.has(value)) {
    throw new TypeError("Invalid federated category affinity.");
  }
  return value as RecommendationFederatedCategoryAffinity;
}

/**
 * Builds `topic` candidates, one per category IRI. The verification state is `unverified_hint`,
 * and `source_asserted` only when a publisher origin was marked authenticated and either the
 * category IRI is on that same origin or the operator's mapping table names it. It never goes
 * higher. `metadata.tags` holds only hashtag-style label tokens, never the category IRI. The
 * explanation builder already handles these candidates, and shows only the provenance kind and
 * trust boundary, with no IRI or origin. Affinities that did not come from
 * {@link resolveFederatedCategoryAffinity} are refused.
 */
export function buildFederatedCategoryTopicCandidates(
  affinities: readonly RecommendationFederatedCategoryAffinity[],
  options: RecommendationFederatedCategoryCandidateOptions
): readonly RecommendationCandidate[] {
  if (!Array.isArray(affinities) || options === null || typeof options !== "object") {
    throw new TypeError("Invalid federated category candidate input.");
  }
  const { sourceId, observedAt, trustBoundary } = options;
  const snapshot = snapshotArray(affinities, FEDERATED_CATEGORY_MAX_SNAPSHOT_ELEMENTS);
  if (snapshot === null) throw new TypeError("Too many federated category affinities.");
  const checked = snapshot.map(requireAffinity);
  const candidates = checked.map((affinity) => {
    // An authenticated publisher speaking about its own category, or about one the operator mapped,
    // counts as `source_asserted`. An authenticated publisher that names someone else's IRI as its
    // own category id (a Wikidata entity, say) has only made a hint.
    const state: RecommendationCandidateVerificationState = affinity.publishers.some((publisher) =>
      publisher.authenticated && (publisher.idOnPublisherOrigin || affinity.mappedByStore))
      ? "source_asserted"
      : "unverified_hint";
    return normalizeRecommendationCandidate({
      candidateId: createRecommendationCandidateId({ kind: "topic", protocol: "activitypub", nativeId: affinity.categoryIri }),
      kind: "topic",
      protocol: "activitypub",
      nativeId: affinity.categoryIri,
      verification: { state },
      availability: "unknown",
      observedAt,
      metadata: {
        displayName: affinity.displayName,
        canonicalInterestIds: affinity.canonicalInterestIds,
        tags: affinity.tags,
        entityIds: affinity.entityIds,
        languages: []
      },
      provenance: affinity.publishers.map((publisher) => ({
        kind: "public_object_category",
        sourceId,
        sourceItemId: publisher.origin,
        observedAt,
        trustBoundary: trustBoundary ?? "remote_provider"
      }))
    });
  });
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.candidateId)) throw new TypeError("Duplicate federated category candidate.");
    seen.add(candidate.candidateId);
  }
  return Object.freeze(candidates.sort((left, right) => compareText(left.nativeId, right.nativeId)));
}

/**
 * The interest targets a category supports: catalog entities and hashtag-style tokens. They carry
 * no polarity and no weight, and nothing here creates a signal, so the caller's own consent path
 * and scoring decide what, if anything, to do with them. Only positive use is meant.
 */
export function getFederatedCategoryInterestTargets(
  affinity: RecommendationFederatedCategoryAffinity
): readonly RecommendationInterestTarget[] {
  const checked = requireAffinity(affinity);
  return Object.freeze([
    ...checked.entityIds.map((key) => Object.freeze({ kind: "entity" as const, key })),
    ...checked.canonicalInterestIds.map((key) => Object.freeze({ kind: "canonical_interest" as const, key })),
    ...checked.tags.map((key) => Object.freeze({ kind: "hashtag" as const, key }))
  ]);
}

import { deepFreeze } from "../utils/deep-freeze.js";
import type { RecommendationCuratedAccountSet } from "./activitypub-curated-account-sets.js";
import { createRecommendationCuratedAccountSetSourceId } from "./curated-account-set-candidate-source.js";
import { recommendationEvidenceContentDigest } from "./evidence-attestation.js";

// Internal. A receipt says "the library's own https transport read this set from this origin and got
// this answer". Only the transport-backed curated-set clients mint one, through
// `mintRecommendationOriginReadReceipt`, which is not exported from the package entry point. The
// registry works like proof-registry.ts: a literal, a JSON copy or a structured clone of a receipt is
// never in the map, so it is never trusted.
//
// Each entry also holds a private, deep-frozen copy of what was read. It is taken when the receipt is
// issued, so changing the caller's set object afterwards cannot change what was attested. The copy
// never appears on the receipt, so it cannot be moved onto another object.

export const RECOMMENDATION_ORIGIN_READ_RECEIPT_SCHEMA_VERSION = "recommendation-origin-read-receipt.v1";

export interface RecommendationOriginReadReceipt {
  readonly schemaVersion: typeof RECOMMENDATION_ORIGIN_READ_RECEIPT_SCHEMA_VERSION;
  /** The https origin the read went to. */
  readonly origin: string;
  /** When the transport got its answer (RFC 3339). */
  readonly verifiedAt: string;
  readonly verifierId: string;
  /** From `createRecommendationCuratedAccountSetSourceId`. */
  readonly setSourceId: string;
  readonly outcome: "found" | "not_found";
  /** `recommendationEvidenceContentDigest` of the set read, or of the not-found answer. */
  readonly contentDigest: string;
}

/** What the receipt vouches for. Plain frozen data, only reachable through `recommendationOriginReadReceiptSnapshot`. */
export type RecommendationOriginReadSnapshot =
  | { readonly outcome: "found"; readonly set: RecommendationCuratedAccountSet }
  | { readonly outcome: "not_found"; readonly provider: string; readonly setId: string; readonly observedAt: string };

const ISSUED = new WeakMap<object, RecommendationOriginReadSnapshot>();

/** The digest a receipt carries for a not-found answer. The change diff uses the same shape to check a fresh read against its receipt. */
export function recommendationNotFoundReadDigest(read: { provider: string; setId: string; observedAt: string }): string {
  return recommendationEvidenceContentDigest({ status: "not_found", provider: read.provider, setId: read.setId, observedAt: read.observedAt });
}

export interface MintRecommendationOriginReadReceiptInput {
  origin: string;
  verifiedAt: string;
  verifierId: string;
  read:
    | { status: "found"; set: RecommendationCuratedAccountSet }
    | { status: "not_found"; provider: string; setId: string; observedAt: string };
}

/** Internal. Not part of the public API. Throws if the read cannot be copied or digested. */
export function mintRecommendationOriginReadReceipt(input: MintRecommendationOriginReadReceiptInput): RecommendationOriginReadReceipt {
  const { read } = input;
  let snapshot: RecommendationOriginReadSnapshot;
  let setSourceId: string;
  let contentDigest: string;
  if (read.status === "found") {
    const copy = deepFreeze(structuredClone(read.set));
    snapshot = Object.freeze({ outcome: "found" as const, set: copy });
    setSourceId = createRecommendationCuratedAccountSetSourceId(copy.provider, copy.id);
    contentDigest = recommendationEvidenceContentDigest(copy);
  } else {
    snapshot = Object.freeze({ outcome: "not_found" as const, provider: read.provider, setId: read.setId, observedAt: read.observedAt });
    setSourceId = createRecommendationCuratedAccountSetSourceId(read.provider, read.setId);
    contentDigest = recommendationNotFoundReadDigest(read);
  }
  const receipt: RecommendationOriginReadReceipt = Object.freeze({
    schemaVersion: RECOMMENDATION_ORIGIN_READ_RECEIPT_SCHEMA_VERSION,
    origin: input.origin,
    verifiedAt: input.verifiedAt,
    verifierId: input.verifierId,
    setSourceId,
    outcome: read.status,
    contentDigest
  });
  ISSUED.set(receipt, snapshot);
  return receipt;
}

/** True only for receipts minted by this library's own transport-backed clients in this process. */
export function isIssuedRecommendationOriginReadReceipt(value: unknown): value is RecommendationOriginReadReceipt {
  return value !== null && typeof value === "object" && ISSUED.has(value);
}

/** Internal. The frozen copy of the read behind an issued receipt, or undefined for anything else. */
export function recommendationOriginReadReceiptSnapshot(value: unknown): RecommendationOriginReadSnapshot | undefined {
  return value !== null && typeof value === "object" ? ISSUED.get(value) : undefined;
}

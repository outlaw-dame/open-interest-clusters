import { recommendationEvidenceContentDigest } from "./evidence-attestation.js";

// Internal. Verified proof results are registered here by the verifiers that produce them, so the
// attestation issuer can tell a result a verifier returned from a lookalike object a caller built.
// A literal, a parsed JSON copy or a structured clone is never in the map.
//
// Each entry also keeps a way to get at the content the verifier actually checked (the signed
// document, the body whose digest the signature covered, or the record and commit). It never appears on
// the result, so it cannot be copied onto a different object, and the attestation issuer refuses any
// evidence that does not digest to the same value. The digest is worked out lazily, because most
// verified results are never attested.
//
// Rule for callers: a `material` function may only return or read a private snapshot taken at
// verification time (a copied Uint8Array, a deep-frozen value, or primitives). It must not touch the
// caller's input, message or policy objects, which the caller can still change. The snapshot lives as
// long as the result does (the map is weak), so it is bounded by the verifier's own input limits.

export type RecommendationVerifiedProofType =
  | "http_message_signature"
  | "object_integrity_proof"
  | "atproto_repo_record"
  | "atproto_repo"
  | "atproto_firehose_commit";

interface Entry {
  material: () => unknown;
  // Only for results that cover many items (a whole repo, a firehose commit). Returns the snapshot of the one
  // item at `path`, or undefined if the result has no such item. Same rule as `material`: private data only.
  select: ((path: string) => unknown) | undefined;
  // undefined: not worked out yet. null: the material cannot be digested (not JSON, too large), so no attestation.
  digest: string | null | undefined;
}

const VERIFIED = new WeakMap<object, Entry>();

/** `material` returns the content an attestation may vouch for. It may throw if there is none. */
export function registerVerifiedProofResult<T extends object>(result: T, material: () => unknown, select?: (path: string) => unknown): T {
  VERIFIED.set(result, { material, select, digest: undefined });
  return result;
}

export function isRegisteredVerifiedProofResult(value: unknown): boolean {
  return value !== null && typeof value === "object" && VERIFIED.has(value);
}

/** The digest of what the verifier checked, or undefined for anything that is not a registered result. */
export function verifiedProofMaterialDigest(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const entry = VERIFIED.get(value);
  if (entry === undefined) return undefined;
  if (entry.digest === undefined) {
    try {
      entry.digest = recommendationEvidenceContentDigest(entry.material());
    } catch {
      entry.digest = null;
    }
  }
  return entry.digest ?? undefined;
}

/**
 * The digest of the snapshot of the one item at `path`, or undefined if the result is not registered,
 * cannot select, has no such item, or the snapshot cannot be digested. Nothing is cached here. Each
 * `select` does its own lookup, which for a whole repo is one map hit after the first call.
 */
export function verifiedProofSelectionDigest(value: unknown, path: string): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const entry = VERIFIED.get(value);
  if (entry?.select === undefined) return undefined;
  try {
    const snapshot = entry.select(path);
    return snapshot === undefined ? undefined : recommendationEvidenceContentDigest(snapshot);
  } catch {
    return undefined;
  }
}

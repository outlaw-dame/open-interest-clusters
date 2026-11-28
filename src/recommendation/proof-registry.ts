// Internal. Verified proof results are registered here by the verifiers that produce them, so the
// attestation issuer can tell a result a verifier returned from a lookalike object a caller built.
// A literal, a parsed JSON copy or a structured clone is never in the set.

export type RecommendationVerifiedProofType =
  | "http_message_signature"
  | "object_integrity_proof"
  | "atproto_repo_record";

const VERIFIED = new WeakSet<object>();

export function registerVerifiedProofResult<T extends object>(result: T): T {
  VERIFIED.add(result);
  return result;
}

export function isRegisteredVerifiedProofResult(value: unknown): boolean {
  return value !== null && typeof value === "object" && VERIFIED.has(value);
}

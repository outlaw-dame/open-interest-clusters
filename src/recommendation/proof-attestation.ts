import {
  createRecommendationEvidenceAttestation,
  recommendationEvidenceContentDigest,
  type RecommendationEvidenceAttestation
} from "./evidence-attestation.js";
import type { RecommendationEvidenceKind } from "./evidence-verifier.js";
import { isRegisteredVerifiedProofResult, verifiedProofMaterialDigest } from "./proof-registry.js";

// Turns a verified proof into a signature-class evidence attestation. The only things accepted are
// the frozen results that verifyRecommendationHttpMessageSignature, verifyRecommendationObjectIntegrityProof
// and verifyRecommendationAtprotoRepoRecordProof returned with `verified: true` in this process. An
// object that merely looks like one, a failed result, or an origin-only fetch is refused, so nothing
// here can produce a signature-class attestation without a proof that actually checked out. The
// attestation's content digest is the digest of material the verifier snapshotted at verification time
// (a copy of the body, the frozen document, or the frozen record and coordinates), never of anything the
// caller still holds, so later changes to the caller's buffers or input objects do not reach it. The mechanism is
// `protocol_signature` and the authority `protocol_native`, as for label attestations.
// See docs/proof-verification.md.

export const RECOMMENDATION_PROOF_ATTESTATION_REFUSALS = [
  "not_a_verified_proof",
  "record_absent",
  "body_not_bound",
  "evidence_mismatch",
  "invalid_attestation_input"
] as const;
export type RecommendationProofAttestationRefusal = typeof RECOMMENDATION_PROOF_ATTESTATION_REFUSALS[number];

export type RecommendationProofAttestationResult =
  | { readonly issued: true; readonly attestation: RecommendationEvidenceAttestation }
  | { readonly issued: false; readonly reason: RecommendationProofAttestationRefusal };

export interface RecommendationProofAttestationInput {
  /** A `verified: true` result from one of the three proof verifiers. */
  proof: unknown;
  subjectId: string;
  /** The sources the evidence relies on. Needs to match what the evidence verifier derives from the evidence. */
  sourceIds: readonly string[];
  kind: RecommendationEvidenceKind;
  /** Short plain statement of what the proof was used to establish. */
  claim: string;
  verifierId: string;
  /**
   * Optional. The attestation always binds the material the verifier checked, so there is nothing to
   * supply. If given, it must digest (`recommendationEvidenceContentDigest`) to exactly that material or
   * the call is refused as `evidence_mismatch`. That makes this a way to assert "the evidence I am about
   * to hand the evidence verifier hook is what the proof covered". The material is:
   *
   * - Object integrity proofs: the verified `document`.
   * - Repo records: `{ did, collection, rkey, commitCid, recordCid, record }` from the result.
   * - HTTP message signatures: the body that the covered digest matched, parsed with `JSON.parse` from
   *   UTF-8. The signature must have covered a body digest that matched a supplied body (`bodyBound`),
   *   and the body has to be JSON, otherwise the call is refused. Evidence derived from the body some
   *   other way is not accepted, because the library cannot tell what it came from.
   */
  evidence?: unknown;
}

const refuse = (reason: RecommendationProofAttestationRefusal): RecommendationProofAttestationResult =>
  Object.freeze({ issued: false as const, reason });

function secondsToIso(seconds: unknown): string | undefined {
  return typeof seconds === "number" && Number.isSafeInteger(seconds) ? new Date(seconds * 1000).toISOString() : undefined;
}

/**
 * Issues a `protocol_signature` attestation for a proof that verified. Every other input comes back
 * as a fixed refusal and nothing is marked verified. The attestation's `verifiedAt` is the clock the
 * verifier was given, not the time of this call, and it expires when the proof does (`expires`).
 * A repo proof that shows a record is absent is a real result but not a positive claim, so it is
 * refused. Does not throw for bad input.
 *
 * What the attestation proves: this process verified a signature by the resolved key over exactly the
 * content whose digest it carries (the document, the JSON body that matched a covered digest in a
 * signed HTTP message, or the repo record at that commit). The subject, source ids, kind and claim are the
 * caller's statement about what that content is for, and nothing here checks them against it. One
 * verified result can back several attestations. It does not say that the key belongs to the identity
 * you care about (the key resolver or DID document you supplied decided that), or that the signed state
 * is still current.
 */
export function createRecommendationProofAttestation(input: RecommendationProofAttestationInput): RecommendationProofAttestationResult {
  const proof = input?.proof as Record<string, unknown> | undefined;
  if (!isRegisteredVerifiedProofResult(proof) || (proof as Record<string, unknown>).verified !== true) return refuse("not_a_verified_proof");
  const verified = proof as Record<string, unknown>;

  let expiresAt: string | undefined;
  switch (verified.proofType) {
    case "http_message_signature":
      if (verified.bodyBound !== true) return refuse("body_not_bound");
      expiresAt = secondsToIso(verified.expires);
      break;
    case "object_integrity_proof":
      expiresAt = typeof verified.expires === "string" ? verified.expires : undefined;
      break;
    case "atproto_repo_record":
      if (verified.status !== "present") return refuse("record_absent");
      break;
    default:
      return refuse("not_a_verified_proof");
  }

  // The digest is worked out on first use. A body that is not JSON, or material too large to digest, means
  // the result is real but cannot back an attestation.
  const contentDigest = verifiedProofMaterialDigest(proof);
  if (contentDigest === undefined) return refuse("invalid_attestation_input");
  if (input.evidence !== undefined) {
    let supplied: string;
    try {
      supplied = recommendationEvidenceContentDigest(input.evidence);
    } catch {
      return refuse("invalid_attestation_input");
    }
    if (supplied !== contentDigest) return refuse("evidence_mismatch");
  }

  try {
    const attestation = createRecommendationEvidenceAttestation({
      subjectId: input.subjectId,
      sourceIds: input.sourceIds,
      kind: input.kind,
      claim: input.claim,
      mechanism: "protocol_signature",
      authority: "protocol_native",
      verifiedAt: verified.verifiedAt,
      verifierId: input.verifierId,
      contentDigest,
      ...(expiresAt === undefined ? {} : { expiresAt })
    });
    return Object.freeze({ issued: true as const, attestation });
  } catch {
    return refuse("invalid_attestation_input");
  }
}

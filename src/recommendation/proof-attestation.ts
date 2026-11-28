import {
  createRecommendationEvidenceAttestation,
  recommendationEvidenceContentDigest,
  type RecommendationEvidenceAttestation
} from "./evidence-attestation.js";
import type { RecommendationEvidenceKind } from "./evidence-verifier.js";
import { isRegisteredVerifiedProofResult } from "./proof-registry.js";

// Turns a verified proof into a signature-class evidence attestation. The only things accepted are
// the frozen results that verifyRecommendationHttpMessageSignature, verifyRecommendationObjectIntegrityProof
// and verifyRecommendationAtprotoRepoRecordProof returned with `verified: true` in this process. An
// object that merely looks like one, a failed result, or an origin-only fetch is refused, so nothing
// here can produce a signature-class attestation without a proof that actually checked out. The
// mechanism is `protocol_signature` and the authority `protocol_native`, as for label attestations.
// See docs/proof-verification.md.

export const RECOMMENDATION_PROOF_ATTESTATION_REFUSALS = [
  "not_a_verified_proof",
  "record_absent",
  "body_not_bound",
  "evidence_required",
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
   * What the evidence verifier hook will be handed. The digest binds this value, and the caller vouches
   * that it was derived from what the proof covered, since the library cannot see how it was derived.
   *
   * - Object integrity proofs and repo records: optional. Left out, the verified document (or the
   *   verified `{ did, collection, rkey, recordCid, record }`) is bound.
   * - HTTP message signatures: required, and the signature must have covered a body digest that matched
   *   the body. A signature over headers alone says nothing about the content.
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
 * What this does not say: that the key belongs to the identity you care about (the key resolver or DID
 * document you supplied decided that), or that the signed state is still current.
 */
export function createRecommendationProofAttestation(input: RecommendationProofAttestationInput): RecommendationProofAttestationResult {
  const proof = input?.proof as Record<string, unknown> | undefined;
  if (!isRegisteredVerifiedProofResult(proof) || (proof as Record<string, unknown>).verified !== true) return refuse("not_a_verified_proof");
  const verified = proof as Record<string, unknown>;

  let evidence: unknown = input.evidence;
  let expiresAt: string | undefined;
  switch (verified.proofType) {
    case "http_message_signature":
      if (verified.bodyBound !== true) return refuse("body_not_bound");
      if (evidence === undefined) return refuse("evidence_required");
      expiresAt = secondsToIso(verified.expires);
      break;
    case "object_integrity_proof":
      if (evidence === undefined) evidence = verified.document;
      expiresAt = typeof verified.expires === "string" ? verified.expires : undefined;
      break;
    case "atproto_repo_record":
      if (verified.status !== "present") return refuse("record_absent");
      if (evidence === undefined) {
        evidence = { did: verified.did, collection: verified.collection, rkey: verified.rkey, recordCid: verified.recordCid, record: verified.record };
      }
      break;
    default:
      return refuse("not_a_verified_proof");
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
      // Throws for anything that is not plain data, which is a refusal here.
      contentDigest: recommendationEvidenceContentDigest(evidence),
      ...(expiresAt === undefined ? {} : { expiresAt })
    });
    return Object.freeze({ issued: true as const, attestation });
  } catch {
    return refuse("invalid_attestation_input");
  }
}

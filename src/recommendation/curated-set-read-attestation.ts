import type { RecommendationCuratedAccountSet } from "./activitypub-curated-account-sets.js";
import type { RecommendationCandidateActionPlan } from "./candidate-action-plan.js";
import type { RecommendationCandidateLifecycleEvent } from "./candidate-lifecycle.js";
import { createRecommendationCuratedAccountSetMemberCandidateId } from "./curated-account-set-candidate-source.js";
import {
  MAX_RECOMMENDATION_EVIDENCE_ATTESTATIONS_PER_CALL,
  createRecommendationEvidenceAttestation,
  recommendationEvidenceAttestationSourceIds,
  recommendationEvidenceContentDigest,
  type RecommendationEvidenceAttestation
} from "./evidence-attestation.js";
import type { RecommendationEvidenceKind } from "./evidence-verifier.js";
import {
  isIssuedRecommendationOriginReadReceipt,
  recommendationOriginReadReceiptSnapshot,
  type RecommendationOriginReadReceipt,
  type RecommendationOriginReadSnapshot
} from "./origin-read-receipt.js";
import { assertValidRecommendationProfileSubjectId } from "./profile-store-persistence-key.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";

export interface RecommendationCuratedSetReadAttestationInput {
  /** A receipt from `readFresh` on a client that uses the library's public JSON transport. */
  receipt: RecommendationOriginReadReceipt;
  subjectId: string;
  /** Lifecycle events to attest, for example `report.events` from the change diff. */
  events?: readonly RecommendationCandidateLifecycleEvent[];
  /** A starter-pack plan whose member consent and curated-set provenance should be attested. */
  plan?: RecommendationCandidateActionPlan;
  /** The caller's clock (RFC 3339). A receipt dated after this is refused. */
  now: string;
}

type Member = RecommendationCuratedAccountSet["members"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rowsForCandidate(set: RecommendationCuratedAccountSet, candidateId: string): Member[] {
  return set.members.filter((member) => member.accountUri !== undefined && createRecommendationCuratedAccountSetMemberCandidateId(member.accountUri) === candidateId);
}

// True when the frozen read behind the receipt shows what the event says. Mirrors the rules the
// change diff uses to produce the event, read from the fresh side only.
function eventImplied(event: Record<string, unknown>, snapshot: RecommendationOriginReadSnapshot, setSourceId: string): boolean {
  const kind = event.kind;
  if (event.setSourceId !== setSourceId) return false;
  const observedAt = snapshot.outcome === "found" ? snapshot.set.observedAt : snapshot.observedAt;
  if (event.occurredAt !== observedAt) return false;
  if (kind === "set_deleted") return snapshot.outcome === "not_found";
  if (snapshot.outcome !== "found") return false;
  const set = snapshot.set;
  if (kind === "set_not_discoverable") return set.discoverable === false;
  if (kind === "set_sensitive") return set.sensitive === true;
  if (kind !== "member_consent_revoked" && kind !== "member_consent_rejected") return false;
  if (typeof event.candidateId !== "string") return false;
  const rows = rowsForCandidate(set, event.candidateId);
  if (kind === "member_consent_revoked") {
    return rows.some((row) => row.state === "revoked") || (rows.length === 0 && set.membershipComplete === true);
  }
  return rows.some((row) => row.state === "rejected");
}

function acceptedRows(set: RecommendationCuratedAccountSet, accountId: string, accountUri: string): boolean {
  const rows = set.members.filter((member) => member.accountId === accountId && member.accountUri === accountUri);
  // One bad row is enough to refuse, the same way the diff treats duplicates.
  return rows.some((row) => row.state === "accepted") && !rows.some((row) => row.state === "revoked" || row.state === "rejected");
}

function memberImplied(member: Record<string, unknown>, snapshot: RecommendationOriginReadSnapshot, setSourceId: string): boolean {
  if (snapshot.outcome !== "found") return false;
  if (member.consentState !== "accepted" || member.consentSetSourceId !== setSourceId || member.consentObservedAt !== snapshot.set.observedAt) return false;
  return typeof member.accountId === "string" && typeof member.accountUri === "string" && acceptedRows(snapshot.set, member.accountId, member.accountUri);
}

function provenanceImplied(entry: Record<string, unknown>, snapshot: RecommendationOriginReadSnapshot, setSourceId: string): boolean {
  if (snapshot.outcome !== "found") return false;
  if (entry.kind !== "curated_account_set" || entry.sourceId !== setSourceId || entry.observedAt !== snapshot.set.observedAt) return false;
  const itemId = entry.sourceItemId;
  if (typeof itemId !== "string") return false;
  const accepted = snapshot.set.members.filter((member) => member.accountUri !== undefined && acceptedRows(snapshot.set, member.accountId, member.accountUri));
  // The starter pack candidate carries the set's own id here. A member candidate carries its account id.
  return accepted.length > 0 && (itemId === snapshot.set.id || accepted.some((member) => member.accountId === itemId));
}

const CLAIMS: Record<string, string> = {
  set_deleted: "The set's own origin answered that the set no longer exists.",
  set_not_discoverable: "The set's own origin lists the set as not discoverable.",
  set_sensitive: "The set's own origin marks the set as sensitive.",
  member_consent_revoked: "The set's own origin shows this member as removed or revoked.",
  member_consent_rejected: "The set's own origin shows this member as rejected.",
  starter_pack_consent: "The set's own origin lists this member as accepted.",
  starter_pack_provenance: "The set's own origin lists this account as an accepted member."
};

/**
 * Turns one origin read receipt into attestations for the evidence that read actually shows. Pass
 * the result as `attestations` to `reportCandidateEvents`, `assessPlan` or `refresh`.
 *
 * An item gets an attestation only if the frozen copy of the read inside the receipt implies it:
 * a `set_deleted` event needs a not-found read, `set_sensitive` needs a sensitive set, and so on.
 * Member consent and curated-set provenance in a plan need an accepted member in the read, with the
 * same set source id and observation time. Everything else (an `account_moved` event, a fabricated
 * revocation for a member the read still lists as accepted, a consent binding with another time) gets
 * no attestation and is left for the lifecycle to refuse. That is not an error.
 *
 * Mechanism (`https_origin`), authority (`protocol_native`), time and verifier id come from the
 * receipt only. Throws `TypeError` for a receipt that was not issued by the library, a bad subject
 * id or clock, a receipt dated after `now`, or more items than one call may carry.
 */
export function deriveRecommendationCuratedSetReadAttestations(
  input: RecommendationCuratedSetReadAttestationInput
): readonly RecommendationEvidenceAttestation[] {
  if (!isRecord(input)) throw new TypeError("Invalid curated set read attestation input.");
  const receipt = input.receipt;
  const snapshot = recommendationOriginReadReceiptSnapshot(receipt);
  if (!isIssuedRecommendationOriginReadReceipt(receipt) || snapshot === undefined) throw new TypeError("The receipt was not issued by this library.");
  assertValidRecommendationProfileSubjectId(input.subjectId);
  const now = Date.parse(normalizeStrictRfc3339Timestamp(input.now, "Invalid curated set read attestation time."));
  if (Date.parse(receipt.verifiedAt) > now) throw new TypeError("The receipt is dated in the future.");
  if (input.events !== undefined && !Array.isArray(input.events)) throw new TypeError("Invalid curated set read attestation events.");
  const events: readonly unknown[] = input.events ?? [];
  let members: readonly unknown[] = [];
  let provenance: readonly unknown[] = [];
  if (input.plan !== undefined) {
    if (!isRecord(input.plan)) throw new TypeError("Invalid curated set read attestation plan.");
    if (input.plan.members !== undefined) {
      if (!Array.isArray(input.plan.members)) throw new TypeError("Invalid curated set read attestation plan.");
      members = input.plan.members;
    }
    // Provenance is only checked by the lifecycle when the plan has members, so only then is it attested.
    const entries = isRecord(input.plan.candidate) ? input.plan.candidate.provenance : undefined;
    if (members.length > 0 && Array.isArray(entries)) provenance = entries.filter((entry) => isRecord(entry) && entry.kind === "curated_account_set");
  }
  if (events.length + members.length + provenance.length > MAX_RECOMMENDATION_EVIDENCE_ATTESTATIONS_PER_CALL) {
    throw new TypeError("Too many items to attest in one call.");
  }

  const issued: RecommendationEvidenceAttestation[] = [];
  const attest = (kind: RecommendationEvidenceKind, item: unknown, claimKey: string): void => {
    issued.push(createRecommendationEvidenceAttestation({
      subjectId: input.subjectId,
      sourceIds: recommendationEvidenceAttestationSourceIds(kind, item),
      kind,
      claim: CLAIMS[claimKey],
      mechanism: "https_origin",
      authority: "protocol_native",
      verifiedAt: receipt.verifiedAt,
      verifierId: receipt.verifierId,
      contentDigest: recommendationEvidenceContentDigest(item)
    }));
  };
  for (const event of events) {
    if (isRecord(event) && eventImplied(event, snapshot, receipt.setSourceId)) attest("lifecycle_event", event, event.kind as string);
  }
  for (const member of members) {
    if (isRecord(member) && memberImplied(member, snapshot, receipt.setSourceId)) attest("starter_pack_consent", member, "starter_pack_consent");
  }
  for (const entry of provenance) {
    if (isRecord(entry) && provenanceImplied(entry, snapshot, receipt.setSourceId)) attest("starter_pack_provenance", entry, "starter_pack_provenance");
  }
  return Object.freeze(issued);
}

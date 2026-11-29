import {
  normalizeRecommendationCandidateLifecycleEvents,
  type RecommendationCandidateLifecycleEvent
} from "./candidate-lifecycle.js";
import {
  createRecommendationEvidenceAttestation,
  recommendationEvidenceAttestationSourceIds,
  recommendationEvidenceContentDigest,
  type RecommendationEvidenceAttestation
} from "./evidence-attestation.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";

export const RECOMMENDATION_APP_OBSERVED_ATTESTATION_REFUSALS = ["invalid_event", "invalid_attestation_input"] as const;
export type RecommendationAppObservedAttestationRefusal = typeof RECOMMENDATION_APP_OBSERVED_ATTESTATION_REFUSALS[number];

export type RecommendationAppObservedAttestationResult =
  | { readonly issued: true; readonly attestation: RecommendationEvidenceAttestation }
  | { readonly issued: false; readonly reason: RecommendationAppObservedAttestationRefusal };

export interface RecommendationAppObservedAttestationInput {
  subjectId: string;
  /** The lifecycle event the app generated itself, such as a user hiding a candidate. */
  event: RecommendationCandidateLifecycleEvent;
  /** When the app saw it (RFC 3339). Also the clock the event is normalized against. */
  observedAt: string;
  /** Short plain statement of what the app saw, for example "the user dismissed this account". */
  claim: string;
  verifierId: string;
}

const refuse = (reason: RecommendationAppObservedAttestationRefusal): RecommendationAppObservedAttestationResult =>
  Object.freeze({ issued: false as const, reason });

/**
 * Issues an `app_observed` attestation for one lifecycle event the application generated without
 * fetching anything from a provider.
 *
 * Nothing was checked against a provider or a signature here. The attestation only ties the event's
 * exact content (a digest of the normalized event, taken now) to a subject and a time, so it cannot be
 * moved to another subject or reused for different content. The `verifiedAt` field is set to `observedAt`
 * and here it means "observed at", not "verified at". The field name stays so the attestation shape is
 * the same for every mechanism. Authority is always `provider_probe`.
 *
 * A policy accepts it only when it asks for `minimumAttestation: "app_observed"` by name, and the
 * results then say `unverified` or `partial` with `appObservedItems`, never `verified`. An event that
 * fails normalization, or input that cannot be attested, comes back as a fixed refusal. This does not throw.
 */
export function createRecommendationAppObservedAttestation(input: RecommendationAppObservedAttestationInput): RecommendationAppObservedAttestationResult {
  try {
    const observedAt = normalizeStrictRfc3339Timestamp(input?.observedAt, "Invalid app observed time.");
    let event: RecommendationCandidateLifecycleEvent;
    try {
      const events = normalizeRecommendationCandidateLifecycleEvents([input.event], { now: observedAt });
      if (events.length !== 1) return refuse("invalid_event");
      event = events[0]!;
    } catch {
      return refuse("invalid_event");
    }
    const attestation = createRecommendationEvidenceAttestation({
      subjectId: input.subjectId,
      sourceIds: recommendationEvidenceAttestationSourceIds("lifecycle_event", event),
      kind: "lifecycle_event",
      claim: input.claim,
      mechanism: "app_observed",
      authority: "provider_probe",
      verifiedAt: observedAt,
      verifierId: input.verifierId,
      contentDigest: recommendationEvidenceContentDigest(event)
    });
    return Object.freeze({ issued: true as const, attestation });
  } catch {
    return refuse("invalid_attestation_input");
  }
}

import type { HybridScoreResult } from "../scoring/hybrid.js";
import {
  RECOMMENDATION_CANDIDATE_KINDS,
  RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS,
  RECOMMENDATION_CANDIDATE_VERIFICATION_STATES,
  type RecommendationCandidate,
  type RecommendationCandidateKind,
  type RecommendationCandidateProvenanceKind,
  type RecommendationCandidateVerificationState
} from "./candidate-domain.js";
import type { RecommendationCandidateEligibilityResult } from "./candidate-eligibility.js";
import type {
  RecommendationColdStartLanguageCompatibility,
  RecommendationColdStartMatchedProfileTarget,
  RecommendationColdStartGeneratedCandidate
} from "./cold-start-candidate-generation.js";
import { hasUnsafeControlCharacter } from "./control-characters.js";
import { RECOMMENDATION_SOURCE_TRUST_BOUNDARIES, type RecommendationSourceTrustBoundary } from "./source-adapter.js";

/**
 * A typed, bounded account of why a candidate was recommended. It sits next to the older
 * `RecommendationExplanation` (a generic summary plus score components) and does not replace it.
 *
 * What it carries: which of the user's profile targets matched, what kind of source the candidate came
 * from, whether the language matched, which score components were non-zero, and the candidate's
 * verification state. What it never carries: source IDs, source item IDs, source URLs, native IDs, URIs,
 * eligibility or moderation reasons, consent records, or anything from the profile beyond the keys of the
 * targets that matched. It is for the person the recommendation is shown to. Do not send it to a provider.
 */
export const RECOMMENDATION_STRUCTURED_EXPLANATION_SCHEMA_VERSION = "recommendation-structured-explanation.v1";

export const RECOMMENDATION_STRUCTURED_EXPLANATION_REASON_CODES = [
  "matched_canonical_interest",
  "matched_hashtag",
  "matched_keyword",
  "matched_entity",
  "language_compatible",
  "from_curated_collection",
  "directory_hint_only",
  "followed_by_followed_accounts"
] as const;

export type RecommendationStructuredExplanationReasonCode =
  typeof RECOMMENDATION_STRUCTURED_EXPLANATION_REASON_CODES[number];

export const RECOMMENDATION_STRUCTURED_EXPLANATION_SCORE_COMPONENTS = [
  "deterministic",
  "entity",
  "graph",
  "embedding",
  "bandit",
  "contextual",
  "session"
] as const;

export type RecommendationStructuredExplanationScoreComponent =
  typeof RECOMMENDATION_STRUCTURED_EXPLANATION_SCORE_COMPONENTS[number];

export interface RecommendationStructuredExplanationTarget {
  kind: RecommendationColdStartMatchedProfileTarget["kind"];
  key: string;
  weight: number;
}

export interface RecommendationStructuredExplanationSource {
  kind: RecommendationCandidateProvenanceKind;
  trustBoundary: RecommendationSourceTrustBoundary;
  /** Public curator label from the source. Untrusted text: show it as plain text only. */
  curator?: string;
}

export interface RecommendationStructuredExplanationScoreEntry {
  component: RecommendationStructuredExplanationScoreComponent;
  contribution: number;
}

export interface RecommendationStructuredExplanation {
  schemaVersion: typeof RECOMMENDATION_STRUCTURED_EXPLANATION_SCHEMA_VERSION;
  candidateId: string;
  /** The kind whose eligibility rules the candidate passed. Only eligible candidates are explained. */
  candidateKind: RecommendationCandidateKind;
  reasonCodes: readonly RecommendationStructuredExplanationReasonCode[];
  /** Profile targets the candidate matched, strongest first. */
  matchedTargets: readonly RecommendationStructuredExplanationTarget[];
  /** How many accounts the person follows that follow this one. Left out when unknown or zero. */
  followedByCount?: number;
  language: {
    compatibility: RecommendationColdStartLanguageCompatibility;
    matched: readonly string[];
  };
  /** Distinct source kinds, without source IDs or URLs. */
  sources: readonly RecommendationStructuredExplanationSource[];
  /** Non-zero score components, largest absolute contribution first. */
  scoreComponents: readonly RecommendationStructuredExplanationScoreEntry[];
  verification: {
    state: RecommendationCandidateVerificationState;
    authority?: string;
  };
}

export interface RecommendationStructuredExplanationInput {
  generated: Pick<RecommendationColdStartGeneratedCandidate, "candidate" | "match">;
  eligibility: Pick<RecommendationCandidateEligibilityResult, "candidate" | "eligible">;
  components: HybridScoreResult["components"];
}

export const MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_TARGETS = 16;
export const MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_SOURCES = 8;
const MAX_LANGUAGES = 16;
const MAX_TEXT_LENGTH = 512;
const MAX_CANDIDATE_ID_LENGTH = 128;

const TARGET_KINDS = new Set<string>(["canonical_interest", "hashtag", "keyword", "entity"]);
const LANGUAGE_COMPATIBILITY = new Set<string>(["not_requested", "unknown", "compatible", "incompatible"]);
const REASON_ORDER = new Map<string, number>(RECOMMENDATION_STRUCTURED_EXPLANATION_REASON_CODES.map((code, index) => [code, index]));
const COMPONENT_ORDER = new Map<string, number>(RECOMMENDATION_STRUCTURED_EXPLANATION_SCORE_COMPONENTS.map((name, index) => [name, index]));
const CANDIDATE_KINDS = new Set<string>(RECOMMENDATION_CANDIDATE_KINDS);
const PROVENANCE_KINDS = new Set<string>(RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS);
const VERIFICATION_STATES = new Set<string>(RECOMMENDATION_CANDIDATE_VERIFICATION_STATES);
const TRUST_BOUNDARIES = new Set<string>(RECOMMENDATION_SOURCE_TRUST_BOUNDARIES);
const CURATED_KINDS = new Set<string>(["curated_account_set", "starter_pack", "legacy_follow_pack"]);

const TOP_KEYS = new Set(["schemaVersion", "candidateId", "candidateKind", "reasonCodes", "matchedTargets", "followedByCount", "language", "sources", "scoreComponents", "verification"]);
const TARGET_KEYS = new Set(["kind", "key", "weight"]);
const LANGUAGE_KEYS = new Set(["compatibility", "matched"]);
const SOURCE_KEYS = new Set(["kind", "trustBoundary", "curator"]);
const SCORE_KEYS = new Set(["component", "contribution"]);
const VERIFICATION_KEYS = new Set(["state", "authority"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, message: string): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new TypeError(message);
}

function text(value: unknown, maximum: number, message: string): string {
  if (
    typeof value !== "string" || value.length === 0 || value !== value.trim() ||
    value.length > maximum || hasUnsafeControlCharacter(value)
  ) throw new TypeError(message);
  return value;
}

function finite(value: unknown, message: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(message);
  // Normalizes -0 so equal inputs always serialize the same way.
  return value === 0 ? 0 : value;
}

function list(value: unknown, maximum: number, message: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new TypeError(message);
  return value;
}

const INVALID = "Invalid recommendation structured explanation.";

/**
 * Checks an explanation and returns a frozen copy. Unknown keys, unknown enum values, oversized lists
 * and unsafe text are rejected, so a custom resolver cannot slip extra fields into served output.
 * `expectedCandidateId` binds the explanation to the candidate it is attached to.
 */
export function normalizeRecommendationStructuredExplanation(
  value: unknown,
  expectedCandidateId?: string
): RecommendationStructuredExplanation {
  if (!isRecord(value)) throw new TypeError(INVALID);
  exactKeys(value, TOP_KEYS, INVALID);
  if (value.schemaVersion !== RECOMMENDATION_STRUCTURED_EXPLANATION_SCHEMA_VERSION) throw new TypeError(INVALID);
  const candidateId = text(value.candidateId, MAX_CANDIDATE_ID_LENGTH, INVALID);
  if (expectedCandidateId !== undefined && candidateId !== expectedCandidateId) {
    throw new TypeError("Recommendation structured explanation is not bound to its candidate.");
  }
  if (typeof value.candidateKind !== "string" || !CANDIDATE_KINDS.has(value.candidateKind)) throw new TypeError(INVALID);

  const reasonCodes = list(value.reasonCodes, REASON_ORDER.size, INVALID).map((code) => {
    if (typeof code !== "string" || !REASON_ORDER.has(code)) throw new TypeError(INVALID);
    return code as RecommendationStructuredExplanationReasonCode;
  });
  if (new Set(reasonCodes).size !== reasonCodes.length) throw new TypeError(INVALID);

  const targets = list(value.matchedTargets, MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_TARGETS, INVALID).map((entry) => {
    if (!isRecord(entry)) throw new TypeError(INVALID);
    exactKeys(entry, TARGET_KEYS, INVALID);
    if (typeof entry.kind !== "string" || !TARGET_KINDS.has(entry.kind)) throw new TypeError(INVALID);
    return Object.freeze({
      kind: entry.kind as RecommendationStructuredExplanationTarget["kind"],
      key: text(entry.key, MAX_TEXT_LENGTH, INVALID),
      weight: finite(entry.weight, INVALID)
    });
  });

  const followedByCount = value.followedByCount;
  if (followedByCount !== undefined && (!Number.isSafeInteger(followedByCount) || (followedByCount as number) < 1)) {
    throw new TypeError(INVALID);
  }

  if (!isRecord(value.language)) throw new TypeError(INVALID);
  exactKeys(value.language, LANGUAGE_KEYS, INVALID);
  if (typeof value.language.compatibility !== "string" || !LANGUAGE_COMPATIBILITY.has(value.language.compatibility)) {
    throw new TypeError(INVALID);
  }
  const matchedLanguages = list(value.language.matched, MAX_LANGUAGES, INVALID).map((entry) => text(entry, 64, INVALID));

  const sources = list(value.sources, MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_SOURCES, INVALID).map((entry) => {
    if (!isRecord(entry)) throw new TypeError(INVALID);
    exactKeys(entry, SOURCE_KEYS, INVALID);
    if (typeof entry.kind !== "string" || !PROVENANCE_KINDS.has(entry.kind)) throw new TypeError(INVALID);
    if (typeof entry.trustBoundary !== "string" || !TRUST_BOUNDARIES.has(entry.trustBoundary)) throw new TypeError(INVALID);
    return Object.freeze({
      kind: entry.kind as RecommendationCandidateProvenanceKind,
      trustBoundary: entry.trustBoundary as RecommendationSourceTrustBoundary,
      ...(entry.curator === undefined ? {} : { curator: text(entry.curator, MAX_TEXT_LENGTH, INVALID) })
    });
  });

  const scoreComponents = list(value.scoreComponents, COMPONENT_ORDER.size, INVALID).map((entry) => {
    if (!isRecord(entry)) throw new TypeError(INVALID);
    exactKeys(entry, SCORE_KEYS, INVALID);
    if (typeof entry.component !== "string" || !COMPONENT_ORDER.has(entry.component)) throw new TypeError(INVALID);
    return Object.freeze({
      component: entry.component as RecommendationStructuredExplanationScoreComponent,
      contribution: finite(entry.contribution, INVALID)
    });
  });
  if (new Set(scoreComponents.map((entry) => entry.component)).size !== scoreComponents.length) throw new TypeError(INVALID);

  if (!isRecord(value.verification)) throw new TypeError(INVALID);
  exactKeys(value.verification, VERIFICATION_KEYS, INVALID);
  if (typeof value.verification.state !== "string" || !VERIFICATION_STATES.has(value.verification.state)) throw new TypeError(INVALID);
  const verification = Object.freeze({
    state: value.verification.state as RecommendationCandidateVerificationState,
    ...(value.verification.authority === undefined ? {} : { authority: text(value.verification.authority, MAX_TEXT_LENGTH, INVALID) })
  });

  return Object.freeze({
    schemaVersion: RECOMMENDATION_STRUCTURED_EXPLANATION_SCHEMA_VERSION,
    candidateId,
    candidateKind: value.candidateKind as RecommendationCandidateKind,
    reasonCodes: Object.freeze(reasonCodes),
    matchedTargets: Object.freeze(targets),
    ...(followedByCount === undefined ? {} : { followedByCount: followedByCount as number }),
    language: Object.freeze({
      compatibility: value.language.compatibility as RecommendationColdStartLanguageCompatibility,
      matched: Object.freeze(matchedLanguages)
    }),
    sources: Object.freeze(sources),
    scoreComponents: Object.freeze(scoreComponents),
    verification
  });
}

function sourceKey(source: RecommendationStructuredExplanationSource): string {
  return `${source.kind}\u0000${source.trustBoundary}\u0000${source.curator ?? ""}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Builds the explanation for a candidate that passed eligibility. The same input always gives the same
 * output: nothing here reads a clock, a random source or the order the provenance arrived in. An
 * ineligible or mismatched candidate throws instead of being explained.
 */
export function createRecommendationStructuredExplanation(
  input: RecommendationStructuredExplanationInput
): RecommendationStructuredExplanation {
  if (!isRecord(input) || !isRecord(input.generated) || !isRecord(input.eligibility) || !isRecord(input.components)) {
    throw new TypeError(INVALID);
  }
  const candidate: RecommendationCandidate = input.generated.candidate;
  const match = input.generated.match;
  if (!isRecord(candidate) || !isRecord(match)) throw new TypeError(INVALID);
  if (input.eligibility.eligible !== true || input.eligibility.candidate?.candidateId !== candidate.candidateId) {
    throw new TypeError("Recommendation structured explanation requires an eligible candidate bound to the same identity.");
  }

  const targets = [...match.matchedProfileTargets].sort((left, right) =>
    right.weight - left.weight || compareText(left.kind, right.kind) || compareText(left.key, right.key)
  ).slice(0, MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_TARGETS);

  const reasons = new Set<RecommendationStructuredExplanationReasonCode>();
  for (const target of match.matchedProfileTargets) {
    reasons.add(target.kind === "canonical_interest" ? "matched_canonical_interest"
      : target.kind === "hashtag" ? "matched_hashtag"
      : target.kind === "keyword" ? "matched_keyword"
      : "matched_entity");
  }
  if (match.languageCompatibility === "compatible") reasons.add("language_compatible");
  const provenance = Array.isArray(candidate.provenance) ? candidate.provenance : [];
  if (provenance.some((item) => CURATED_KINDS.has(item.kind))) reasons.add("from_curated_collection");
  if (provenance.length > 0 && provenance.every((item) => item.kind === "third_party_directory_hint")) {
    reasons.add("directory_hint_only");
  }
  const followedByCount = match.followedByCount ?? 0;
  if (followedByCount > 0) reasons.add("followed_by_followed_accounts");

  const distinctSources = new Map<string, RecommendationStructuredExplanationSource>();
  for (const item of provenance) {
    const source: RecommendationStructuredExplanationSource = {
      kind: item.kind,
      trustBoundary: item.trustBoundary,
      ...(item.curator === undefined ? {} : { curator: item.curator })
    };
    distinctSources.set(sourceKey(source), source);
  }
  const sources = [...distinctSources.values()].sort((left, right) =>
    compareText(left.kind, right.kind) || compareText(left.trustBoundary, right.trustBoundary) ||
    compareText(left.curator ?? "", right.curator ?? "")
  ).slice(0, MAX_RECOMMENDATION_STRUCTURED_EXPLANATION_SOURCES);

  const scoreComponents = RECOMMENDATION_STRUCTURED_EXPLANATION_SCORE_COMPONENTS
    .map((component) => ({ component, contribution: input.components[component] }))
    .filter((entry) => typeof entry.contribution === "number" && Number.isFinite(entry.contribution) && entry.contribution !== 0)
    .sort((left, right) =>
      Math.abs(right.contribution) - Math.abs(left.contribution) ||
      (COMPONENT_ORDER.get(left.component) ?? 0) - (COMPONENT_ORDER.get(right.component) ?? 0)
    );

  return normalizeRecommendationStructuredExplanation({
    schemaVersion: RECOMMENDATION_STRUCTURED_EXPLANATION_SCHEMA_VERSION,
    candidateId: candidate.candidateId,
    candidateKind: candidate.kind,
    reasonCodes: [...reasons].sort((left, right) => (REASON_ORDER.get(left) ?? 0) - (REASON_ORDER.get(right) ?? 0)),
    matchedTargets: targets.map((target) => ({ kind: target.kind, key: target.key, weight: target.weight })),
    ...(followedByCount === 0 ? {} : { followedByCount }),
    language: { compatibility: match.languageCompatibility, matched: [...match.matchedLanguages].sort().slice(0, MAX_LANGUAGES) },
    sources,
    scoreComponents,
    verification: {
      state: candidate.verification.state,
      ...(candidate.verification.authority === undefined ? {} : { authority: candidate.verification.authority })
    }
  });
}

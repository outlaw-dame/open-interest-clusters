import type { RecommendationExplanation } from "../local-preferences/explanations.js";
import type { RecommendationStructuredExplanation } from "../recommendation/structured-explanation.js";
import type { HybridScoreResult } from "../scoring/hybrid.js";

export interface CandidateServingRequest {
  requestId: string;
  candidates: readonly HybridScoreResult[];
  explanations?: ReadonlyMap<string, RecommendationExplanation>;
  /** Keyed by cluster ID. An entry whose `candidateId` differs from its key is ignored. */
  structuredExplanations?: ReadonlyMap<string, RecommendationStructuredExplanation>;
  limit?: number;
  minScore?: number;
  excludeClusterIds?: readonly string[];
}

export interface ServedCandidate {
  clusterId: string;
  score: number;
  rank: number;
  components: HybridScoreResult["components"];
  explanation?: RecommendationExplanation;
  structuredExplanation?: RecommendationStructuredExplanation;
}

export interface CandidateServingResponse {
  requestId: string;
  generatedAt: number;
  candidates: ServedCandidate[];
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
const MAX_CLUSTER_ID_LENGTH = 512;

function isValidClusterId(clusterId: string): boolean {
  return Boolean(clusterId) && clusterId.length <= MAX_CLUSTER_ID_LENGTH && !/[\u0000-\u001F\u007F]/u.test(clusterId);
}

function boundLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(Math.floor(limit ?? DEFAULT_LIMIT), MAX_LIMIT));
}

function normalizeScore(score: number): number | null {
  if (!Number.isFinite(score)) return null;
  return score;
}

export function serveCandidates(request: CandidateServingRequest): CandidateServingResponse {
  if (!request.requestId || /[\u0000-\u001F\u007F]/u.test(request.requestId)) {
    throw new Error("Invalid candidate serving request id");
  }

  const limit = boundLimit(request.limit);
  const minScore = Number.isFinite(request.minScore) ? request.minScore ?? Number.NEGATIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const excluded = new Set(request.excludeClusterIds ?? []);
  const seen = new Set<string>();
  const served: ServedCandidate[] = [];

  const sorted = [...request.candidates].sort((left, right) => right.score - left.score || left.clusterId.localeCompare(right.clusterId));

  for (const candidate of sorted) {
    if (served.length >= limit) break;
    if (!isValidClusterId(candidate.clusterId)) continue;
    if (excluded.has(candidate.clusterId)) continue;
    if (seen.has(candidate.clusterId)) continue;

    const score = normalizeScore(candidate.score);
    if (score === null || score < minScore) continue;

    const item: ServedCandidate = {
      clusterId: candidate.clusterId,
      score,
      rank: served.length + 1,
      components: candidate.components
    };

    const explanation = request.explanations?.get(candidate.clusterId);
    if (explanation) {
      item.explanation = explanation;
    }

    const structured = request.structuredExplanations?.get(candidate.clusterId);
    if (structured && structured.candidateId === candidate.clusterId) {
      item.structuredExplanation = structured;
    }

    seen.add(candidate.clusterId);
    served.push(item);
  }

  return {
    requestId: request.requestId,
    generatedAt: Date.now(),
    candidates: served
  };
}

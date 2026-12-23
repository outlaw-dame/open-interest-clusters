import type { ClusterEntityMatch } from "../entities/types.js";
import type { BanditArmState } from "./bandit.js";
import { getBanditObservationCount, getBanditPreference, scoreBanditState } from "./bandit.js";

export interface HybridScoreInput {
  deterministic?: Map<string, number>;
  entityMatches?: readonly ClusterEntityMatch[];
  graphBoost?: Map<string, number>;
  embeddingSimilarity?: Map<string, number>;
  banditStates?: Map<string, BanditArmState>;
  contextualBanditStates?: Map<string, BanditArmState>;
  sessionBanditStates?: Map<string, BanditArmState>;
  totalBanditObservations?: number;
}

export interface HybridScoreResult {
  clusterId: string;
  score: number;
  components: {
    deterministic: number;
    entity: number;
    graph: number;
    embedding: number;
    bandit: number;
    contextual: number;
    session: number;
  };
}

function sumObservations(states?: Map<string, BanditArmState>): number {
  if (!states) return 0;
  let total = 0;
  for (const s of states.values()) total += getBanditObservationCount(s);
  return total;
}

function getOrCreate(
  scores: Map<string, HybridScoreResult>,
  clusterId: string
): HybridScoreResult {
  const existing = scores.get(clusterId);
  if (existing) return existing;

  const created: HybridScoreResult = {
    clusterId,
    score: 0,
    components: {
      deterministic: 0,
      entity: 0,
      graph: 0,
      embedding: 0,
      bandit: 0,
      contextual: 0,
      session: 0
    }
  };

  scores.set(clusterId, created);
  return created;
}

/** The expected reward of an arm nothing is known about. */
const NEUTRAL_REWARD = 0.5;

/**
 * Keeps disliked arms below unseen ones, and unseen ones below liked ones. The exploration bonus is always
 * positive, so an arm people hide or ignore does not get it, and an unseen arm gets the neutral reward.
 */
function banditContribution(state: BanditArmState | undefined, totalObservations: number): number {
  if (state === undefined) return NEUTRAL_REWARD;
  const preference = getBanditPreference(state);
  return preference > 0 ? scoreBanditState(state, totalObservations) : NEUTRAL_REWARD + preference;
}

export function hybridScore(input: HybridScoreInput): HybridScoreResult[] {
  const scores = new Map<string, HybridScoreResult>();

  if (input.deterministic) {
    for (const [clusterId, score] of input.deterministic.entries()) {
      const existing = getOrCreate(scores, clusterId);
      existing.components.deterministic += score;
      existing.score += score;
    }
  }

  if (input.entityMatches) {
    for (const match of input.entityMatches) {
      const existing = getOrCreate(scores, match.clusterId);

      existing.components.entity += match.score;
      existing.score += match.score;
    }
  }

  if (input.graphBoost) {
    for (const [clusterId, boost] of input.graphBoost.entries()) {
      const existing = getOrCreate(scores, clusterId);
      existing.components.graph += boost;
      existing.score += boost;
    }
  }

  if (input.embeddingSimilarity) {
    for (const [clusterId, similarity] of input.embeddingSimilarity.entries()) {
      const boundedSimilarity = Math.max(-1, Math.min(similarity, 1));
      const weighted = boundedSimilarity * 0.35;

      const existing = getOrCreate(scores, clusterId);
      existing.components.embedding += weighted;
      existing.score += weighted;
    }
  }

  const totalObs = input.totalBanditObservations
    ?? sumObservations(input.banditStates)
    + sumObservations(input.contextualBanditStates)
    + sumObservations(input.sessionBanditStates);

  // Every arm needs a row before any is scored, so an arm seen in one map is compared in the others too.
  const banditMaps = [
    { states: input.banditStates, component: "bandit", weight: 1 },
    { states: input.contextualBanditStates, component: "contextual", weight: 0.7 },
    { states: input.sessionBanditStates, component: "session", weight: 0.5 }
  ] as const;
  for (const { states } of banditMaps) {
    for (const clusterId of states?.keys() ?? []) getOrCreate(scores, clusterId);
  }

  for (const { states, component, weight } of banditMaps) {
    if (!states || states.size === 0) continue;
    for (const result of scores.values()) {
      const score = banditContribution(states.get(result.clusterId), totalObs) * weight;
      result.components[component] += score;
      result.score += score;
    }
  }

  return Array.from(scores.values()).sort((a, b) => b.score - a.score);
}

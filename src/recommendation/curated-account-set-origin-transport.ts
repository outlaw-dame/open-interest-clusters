import { createPublicJsonFetcher, type PublicJsonFetchOptions } from "../fetch/public-json-fetcher.js";
import type {
  RecommendationCuratedAccountSetTransport,
  RecommendationCuratedAccountSetTransportRequest,
  RecommendationCuratedAccountSetTransportResponse
} from "./activitypub-curated-account-sets.js";

export interface RecommendationPublicJsonCuratedAccountSetTransportOptions {
  /**
   * Options for the library's own public JSON fetcher. `fetchImpl` here is the documented trusted
   * transport: the library vouches for the https origin, the redirect refusal and the body limits
   * its fetcher applies, but it cannot see below `fetchImpl`. Hand in a `fetchImpl` you trust
   * (for example one that checks the resolved address). There is no way to pass in a ready-made fetcher.
   */
  fetchOptions?: PublicJsonFetchOptions;
  /** Clock for the observation time. Defaults to the system clock. */
  now?: () => Date;
}

/** The shipped transport. Same as the caller-facing interface, except `get` always returns a promise. */
export interface RecommendationPublicJsonCuratedAccountSetTransport extends RecommendationCuratedAccountSetTransport {
  get(input: RecommendationCuratedAccountSetTransportRequest): Promise<RecommendationCuratedAccountSetTransportResponse>;
}

// Transports built by the function below, mapped to their clock. Only these count as origin bound.
// An object that looks the same, or a caller transport that wraps one of these, is not in the map,
// so a read through it never gets a receipt.
const ORIGIN_BOUND = new WeakMap<object, () => string>();

/** Internal. True only for transports built by `createRecommendationPublicJsonCuratedAccountSetTransport`. */
export function isRecommendationOriginBoundCuratedAccountSetTransport(value: unknown): boolean {
  return value !== null && typeof value === "object" && ORIGIN_BOUND.has(value);
}

/** Internal. The transport's clock as an RFC 3339 string, or undefined when the transport is not origin bound. */
export function recommendationOriginBoundTransportClock(value: unknown): (() => string) | undefined {
  return value !== null && typeof value === "object" ? ORIGIN_BOUND.get(value) : undefined;
}

/**
 * A curated-set transport for unauthenticated public reads, built on `createPublicJsonFetcher`:
 * https only, one declared origin per call, redirects refused, bounded body and JSON shape, no
 * credentials. The clients can tell this transport apart from one a caller wrote, and only reads
 * through it can produce an origin read receipt.
 *
 * It refuses any request that needs authentication with a `TypeError`. The observation time is taken
 * from the clock after the body has arrived.
 */
export function createRecommendationPublicJsonCuratedAccountSetTransport(
  options: RecommendationPublicJsonCuratedAccountSetTransportOptions = {}
): RecommendationPublicJsonCuratedAccountSetTransport {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Invalid public JSON curated account set transport options.");
  }
  if (options.now !== undefined && typeof options.now !== "function") {
    throw new TypeError("Invalid public JSON curated account set transport clock.");
  }
  const fetcher = createPublicJsonFetcher(options.fetchOptions);
  const clock = options.now ?? (() => new Date());
  function observedAt(): string {
    const date = clock();
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new TypeError("Invalid public JSON curated account set transport clock.");
    return date.toISOString();
  }
  const transport: RecommendationPublicJsonCuratedAccountSetTransport = Object.freeze({
    async get(input: RecommendationCuratedAccountSetTransportRequest): Promise<RecommendationCuratedAccountSetTransportResponse> {
      if (input === null || typeof input !== "object" || typeof input.url !== "string") {
        throw new TypeError("Invalid curated account set transport request.");
      }
      if (input.requiresAuthentication !== false) {
        throw new TypeError("The public JSON transport only makes unauthenticated reads.");
      }
      const origin = new URL(input.url).origin;
      const body = await fetcher(input.url, { origin, ...(input.signal === undefined ? {} : { signal: input.signal }) });
      return { body, observedAt: observedAt() };
    }
  });
  ORIGIN_BOUND.set(transport, observedAt);
  return transport;
}

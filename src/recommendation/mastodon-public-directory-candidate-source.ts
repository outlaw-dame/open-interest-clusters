import { normalizeHashtag } from "../normalization/hashtags.js";
import { createPublicJsonFetcher, normalizePublicHttpsOrigin, type PublicJsonFetcher, type PublicJsonFetchOptions } from "../fetch/public-json-fetcher.js";
import { sha256Hex } from "../runtime/hash.js";
import {
  createRecommendationCandidateId,
  normalizeRecommendationCandidate,
  type RecommendationCandidate,
  type RecommendationCandidateKind
} from "./candidate-domain.js";
import type {
  RecommendationCandidateSourceAdapter,
  RecommendationCandidateSourceAdapterQuery,
  RecommendationCandidateSourceAdapterReadResult
} from "./candidate-source-adapter.js";
import { hasUnsafeControlCharacter } from "./control-characters.js";

/**
 * Read-only candidate source backed by two public, unauthenticated Mastodon endpoints on one
 * instance the caller names:
 *
 * - `GET /api/v1/directory` for accounts that opted in to being discoverable (account candidates)
 * - `GET /api/v1/trends/tags` for the instance's trending hashtags (hashtag candidates)
 *
 * Neither request carries anything about the user. The query strings hold fixed values (`local=true`,
 * `order`, `limit`, `offset`), never an interest, a language or a profile field, which is why this
 * source needs no consent record for the data it sends. The only thing the instance learns is that
 * someone fetched its public directory, plus the usual network metadata. A topic-specific lookup
 * (the hashtag timeline, say) is deliberately not offered: putting a topic in the URL can disclose a
 * private interest, so it would have to go through the existing consent enforcement first.
 *
 * Everything it returns is an unverified hint. Nothing here checks a signature or proves who owns an
 * account, so the adapter declares `untrusted_hint` and never `returns_authority_verified_identity`.
 */

export const RECOMMENDATION_MASTODON_PUBLIC_DIRECTORY_ORDERS = ["active", "new"] as const;
export type RecommendationMastodonPublicDirectoryOrder = typeof RECOMMENDATION_MASTODON_PUBLIC_DIRECTORY_ORDERS[number];

export interface RecommendationMastodonPublicDirectoryCandidateSourceInput {
  id: string;
  /** Instance to read from, as a bare https origin such as `https://mastodon.example`. */
  instanceOrigin: string;
  /** Sort order the instance applies to its directory. Default `active`. */
  order?: RecommendationMastodonPublicDirectoryOrder;
  /** Transport. Defaults to a fetcher built from `fetchOptions`. */
  fetcher?: PublicJsonFetcher;
  fetchOptions?: PublicJsonFetchOptions;
  /** Clock for observation times. Defaults to the system clock. */
  now?: () => Date;
}

const MAX_ADAPTER_ID_LENGTH = 256;
const MAX_ACCOUNTS_PER_PAGE = 80;
const MAX_TAGS_PER_READ = 20;
const MAX_OFFSET = 1_000;
const MAX_DISPLAY_NAME_LENGTH = 200;
const DEFAULT_READ_LIMIT = 250;
const CURSOR_PATTERN = /^offset:(\d{1,4})$/u;
const USERNAME_PATTERN = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,62}[A-Za-z0-9_])?$/u;
const TAG_PATTERN = /^[\p{Letter}\p{Number}_]{1,100}$/u;
const ORDER_SET = new Set<string>(RECOMMENDATION_MASTODON_PUBLIC_DIRECTORY_ORDERS);
// Bidi controls can reorder text on screen, so a name that contains one is dropped.
const BIDI_CONTROL_PATTERN = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function adapterId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value !== value.trim() ||
    value.length > MAX_ADAPTER_ID_LENGTH ||
    hasUnsafeControlCharacter(value)
  ) {
    throw new TypeError("Invalid Mastodon public directory candidate source ID.");
  }
  return value;
}

/** Returns the URL only when it is https, credential-free and on the instance origin. */
function sameOriginHttpsUrl(value: unknown, origin: string): string | undefined {
  if (typeof value !== "string" || value.length > 2_048 || hasUnsafeControlCharacter(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== origin || url.username !== "" || url.password !== "") return undefined;
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Remote display names are text, never markup. Anything that looks like markup or trickery is dropped. */
function safeDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_DISPLAY_NAME_LENGTH ||
    hasUnsafeControlCharacter(trimmed) ||
    BIDI_CONTROL_PATTERN.test(trimmed) ||
    /[<>]/u.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function parseCursorOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const match = CURSOR_PATTERN.exec(cursor);
  const offset = match?.[1] === undefined ? Number.NaN : Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(offset) || offset > MAX_OFFSET) {
    throw new TypeError("Invalid Mastodon public directory cursor.");
  }
  return offset;
}

export function createRecommendationMastodonPublicDirectoryCandidateSourceAdapter(
  input: RecommendationMastodonPublicDirectoryCandidateSourceInput
): RecommendationCandidateSourceAdapter {
  if (input === null || typeof input !== "object") {
    throw new TypeError("Invalid Mastodon public directory candidate source input.");
  }
  const id = adapterId(input.id);
  const origin = normalizePublicHttpsOrigin(input.instanceOrigin);
  const host = new URL(origin).hostname;
  const order = input.order ?? "active";
  if (!ORDER_SET.has(order)) throw new TypeError("Invalid Mastodon public directory order.");
  if (input.fetcher !== undefined && typeof input.fetcher !== "function") {
    throw new TypeError("Invalid Mastodon public directory fetcher.");
  }
  const fetcher = input.fetcher ?? createPublicJsonFetcher(input.fetchOptions);
  const clock = input.now ?? (() => new Date());
  const directoryUrl = `${origin}/api/v1/directory`;
  const trendsUrl = `${origin}/api/v1/trends/tags`;
  const directorySourceId = `mastodon-directory:v1:${sha256Hex(directoryUrl)}`;
  const trendsSourceId = `mastodon-trends:v1:${sha256Hex(trendsUrl)}`;

  function observedAt(): string {
    const date = clock();
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new TypeError("Invalid Mastodon public directory clock.");
    return date.toISOString();
  }

  function accountCandidate(raw: unknown, at: string): RecommendationCandidate | undefined {
    if (!isRecord(raw)) return undefined;
    // Respect the account's own opt-outs and skip anything flagged as not a normal person account.
    if (
      raw.discoverable === false ||
      raw.noindex === true ||
      raw.suspended === true ||
      raw.limited === true ||
      raw.bot === true ||
      (raw.moved !== undefined && raw.moved !== null && raw.moved !== false)
    ) {
      return undefined;
    }
    // A directory request is for local accounts only, so an actor on another origin is a mismatch.
    const actorUri = sameOriginHttpsUrl(raw.uri, origin);
    if (actorUri === undefined) return undefined;
    if (raw.url !== undefined && sameOriginHttpsUrl(raw.url, origin) === undefined) return undefined;
    const username = typeof raw.username === "string" && USERNAME_PATTERN.test(raw.username) ? raw.username : undefined;
    if (username === undefined) return undefined;
    const displayName = safeDisplayName(raw.display_name) ?? `@${username}@${host}`;
    try {
      return normalizeRecommendationCandidate({
        candidateId: createRecommendationCandidateId({ kind: "account", protocol: "activitypub", nativeId: actorUri, provider: host }),
        kind: "account",
        protocol: "activitypub",
        nativeId: actorUri,
        provider: host,
        uri: actorUri,
        verification: { state: "unverified_hint" },
        availability: "unknown",
        observedAt: at,
        metadata: { displayName, canonicalInterestIds: [], tags: [], entityIds: [], languages: [] },
        provenance: [{
          kind: "instance_directory_metadata",
          sourceId: directorySourceId,
          sourceItemId: actorUri,
          sourceUrl: directoryUrl,
          observedAt: at,
          trustBoundary: "remote_provider"
        }]
      });
    } catch {
      return undefined;
    }
  }

  function hashtagCandidate(raw: unknown, at: string): RecommendationCandidate | undefined {
    if (!isRecord(raw) || typeof raw.name !== "string" || raw.name.length > 200) return undefined;
    const name = normalizeHashtag(raw.name);
    if (!TAG_PATTERN.test(name)) return undefined;
    const tagUrl = sameOriginHttpsUrl(raw.url, origin);
    try {
      return normalizeRecommendationCandidate({
        candidateId: createRecommendationCandidateId({ kind: "hashtag", protocol: "activitypub", nativeId: name, provider: host }),
        kind: "hashtag",
        protocol: "activitypub",
        nativeId: name,
        provider: host,
        ...(tagUrl === undefined ? {} : { uri: tagUrl }),
        verification: { state: "unverified_hint" },
        availability: "unknown",
        observedAt: at,
        metadata: { canonicalInterestIds: [], tags: [name], entityIds: [], languages: [] },
        provenance: [{
          kind: "public_trend",
          sourceId: trendsSourceId,
          sourceItemId: name,
          sourceUrl: trendsUrl,
          observedAt: at,
          trustBoundary: "remote_provider"
        }]
      });
    } catch {
      return undefined;
    }
  }

  function collect(
    rawItems: unknown,
    maximum: number,
    build: (raw: unknown) => RecommendationCandidate | undefined,
    seen: Set<string>
  ): RecommendationCandidate[] {
    // A server that ignores `limit` is misbehaving, so the whole page is refused, not trimmed.
    if (!Array.isArray(rawItems) || rawItems.length > maximum) {
      throw new TypeError("Mastodon public directory returned an unexpected response.");
    }
    const output: RecommendationCandidate[] = [];
    for (const raw of rawItems) {
      const candidate = build(raw);
      if (candidate === undefined || seen.has(candidate.candidateId)) continue;
      seen.add(candidate.candidateId);
      output.push(candidate);
    }
    return output;
  }

  const adapter: RecommendationCandidateSourceAdapter = {
    id,
    protocols: Object.freeze(["activitypub"] as const),
    candidateKinds: Object.freeze(["account", "hashtag"] as const),
    authority: "untrusted_hint",
    transport: "remote",
    privacy: Object.freeze({
      sourceVisibility: "public",
      accessBasis: "public_web",
      containsPrivateData: false,
      containsThirdPartyData: true,
      serverSideProcessing: true,
      providerPolicyAllowsProcessing: true
    }),
    capabilities: Object.freeze([
      "discover",
      "supports_pagination",
      "supports_abort",
      "returns_public_metadata",
      "returns_untrusted_hints"
    ] as const),
    async read(query: RecommendationCandidateSourceAdapterQuery): Promise<RecommendationCandidateSourceAdapterReadResult> {
      const kinds = new Set<RecommendationCandidateKind>(query.candidateKinds);
      const wantsAccounts = kinds.has("account");
      const wantsTags = kinds.has("hashtag");
      if (!wantsAccounts && !wantsTags) return Object.freeze({ candidates: Object.freeze([]) });
      const offset = parseCursorOffset(query.cursor);
      // Hashtags are a single page. A cursor only ever continues the account directory.
      if (query.cursor !== undefined && !wantsAccounts) {
        throw new TypeError("Invalid Mastodon public directory cursor.");
      }
      const limit = query.limit ?? DEFAULT_READ_LIMIT;
      const tagLimit = wantsTags && query.cursor === undefined
        ? Math.min(MAX_TAGS_PER_READ, wantsAccounts ? Math.floor(limit / 2) : limit)
        : 0;
      const accountLimit = wantsAccounts ? Math.min(MAX_ACCOUNTS_PER_PAGE, limit - tagLimit) : 0;
      const at = observedAt();
      const seen = new Set<string>();
      const candidates: RecommendationCandidate[] = [];
      let cursor: string | undefined;

      if (tagLimit > 0) {
        const url = new URL(trendsUrl);
        url.searchParams.set("limit", String(tagLimit));
        const body = await fetcher(url.toString(), { origin, ...(query.signal === undefined ? {} : { signal: query.signal }) });
        candidates.push(...collect(body, tagLimit, (raw) => hashtagCandidate(raw, at), seen));
      }
      if (accountLimit > 0) {
        const url = new URL(directoryUrl);
        url.searchParams.set("local", "true");
        url.searchParams.set("order", order);
        url.searchParams.set("limit", String(accountLimit));
        url.searchParams.set("offset", String(offset));
        const body = await fetcher(url.toString(), { origin, ...(query.signal === undefined ? {} : { signal: query.signal }) });
        const rawCount = Array.isArray(body) ? body.length : 0;
        candidates.push(...collect(body, accountLimit, (raw) => accountCandidate(raw, at), seen));
        // A full page means there may be more. A short page is the end of the directory.
        if (rawCount === accountLimit && offset + rawCount <= MAX_OFFSET) cursor = `offset:${offset + rawCount}`;
      }
      return Object.freeze({
        candidates: Object.freeze(candidates),
        ...(cursor === undefined ? {} : { cursor })
      });
    }
  };
  return Object.freeze(adapter);
}

import {
  PublicJsonFetchError,
  createPublicJsonFetcher,
  normalizePublicHttpsOrigin,
  type PublicJsonFetcher,
  type PublicJsonFetchErrorCode
} from "../fetch/public-json-fetcher.js";
import { MultikeyError, findDidDocumentMultikey, importAtprotoMultikey, type AtprotoKeyType } from "./atproto-multikey.js";

/**
 * Resolves `did:plc` and `did:web` identifiers to a DID document and checks the parts atproto relies
 * on: the document is for the DID that was asked for, it has one supported `#atproto` signing key and
 * an `#atproto_pds` endpoint. The result's `didDocument` can be passed straight to
 * `verifyRecommendationAtprotoRepo` and `verifyRecommendationAtprotoFirehoseFrame`.
 *
 * What this does not do:
 * - It does not cache. Every call fetches again, and the result says so.
 * - It does not verify the PLC operation log. A `did:plc` document is whatever the configured
 *   directory served, so the directory is trusted for availability and for choosing between forks
 *   (see the did:plc spec, "PLC Server Trust Model"). A `did:web` document is trusted as far as the
 *   domain's HTTPS is.
 * - It does not verify the handle. `claimedHandle` is only the first well-formed `at://` entry in
 *   `alsoKnownAs`; confirming it needs handle resolution in the other direction.
 * - It cannot see which IP address a hostname resolves to. DNS rebinding is only stopped if the
 *   injected `fetchImpl` checks addresses when it connects (the same limit as `createPublicJsonFetcher`).
 */

export const RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES = [
  "invalid_did",
  "unsupported_method",
  "did_web_refused",
  "fetch_failed",
  "malformed_document",
  "did_mismatch",
  "signing_key_missing",
  "signing_key_unsupported",
  "pds_missing",
  "pds_invalid"
] as const;

export type RecommendationAtprotoDidResolutionFailure = typeof RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES[number];

export type RecommendationAtprotoDidMethod = "plc" | "web";

export interface RecommendationAtprotoDidResolved {
  readonly resolved: true;
  readonly did: string;
  readonly method: RecommendationAtprotoDidMethod;
  /** The document exactly as served (parsed JSON, frozen). Its `id` equals `did`. */
  readonly didDocument: unknown;
  /** The `#atproto` signing key taken from this fetch. */
  readonly signingKey: { readonly publicKeyMultibase: string; readonly keyType: AtprotoKeyType };
  /** Origin of the account's PDS, from the first `#atproto_pds` service. Not contacted. */
  readonly pdsOrigin: string;
  /** First well-formed `at://` handle in `alsoKnownAs`, lower cased. Not verified. */
  readonly claimedHandle?: string;
  readonly handleVerified: false;
  /** When this fetch finished, RFC 3339 UTC, from the injected clock. */
  readonly fetchedAt: string;
  readonly sourceUrl: string;
  /** This module keeps nothing between calls. Re-resolve when freshness matters. */
  readonly caching: "none";
}

export interface RecommendationAtprotoDidResolutionFailureResult {
  readonly resolved: false;
  readonly reason: RecommendationAtprotoDidResolutionFailure;
  /** Set when `reason` is `fetch_failed`. */
  readonly fetchErrorCode?: PublicJsonFetchErrorCode;
  /** HTTP status when the server answered with an error, for example 404 or 410 (deactivated). */
  readonly status?: number;
}

export type RecommendationAtprotoDidResolutionResult =
  | RecommendationAtprotoDidResolved
  | RecommendationAtprotoDidResolutionFailureResult;

export type RecommendationAtprotoDidFetcherFactory = (
  origin: string,
  additionalContentTypes: readonly string[]
) => PublicJsonFetcher;

export interface RecommendationAtprotoDidResolverOptions {
  /** PLC directory origin. Default `https://plc.directory`. Must be a bare public https origin. */
  plcDirectoryOrigin?: string;
  /** Transport for the default fetcher factory. Ignored when `fetcherFactory` is given. */
  fetchImpl?: typeof fetch;
  /**
   * Builds the fetcher used for one origin. One fetcher is built per call, so nothing is shared
   * between origins. Default: `createPublicJsonFetcher` with `fetchImpl` and `maxDocumentBytes`.
   */
  fetcherFactory?: RecommendationAtprotoDidFetcherFactory;
  /** Largest document accepted by the default factory, in bytes. Default 256 KiB, at most 1 MiB. */
  maxDocumentBytes?: number;
  /** Allow `did:web:host:path:segments`. atproto itself only supports host-level `did:web`. Default false. */
  allowDidWebPaths?: boolean;
  /** Clock in ms since the epoch. Default `Date.now`. */
  now?: () => number;
}

export interface RecommendationAtprotoDidResolver {
  resolve(did: unknown, request?: { signal?: AbortSignal }): Promise<RecommendationAtprotoDidResolutionResult>;
}

const MAX_DID_LENGTH = 2_048;
const PLC_PATTERN = /^did:plc:[a-z2-7]{24}$/u;
const DID_SYNTAX_PATTERN = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._%-]$/u;
const WEB_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/u;
const MAX_WEB_PATH_SEGMENTS = 8;
const HANDLE_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const MAX_HANDLE_LENGTH = 253;
const MAX_ALSO_KNOWN_AS = 16;
const MAX_SERVICES = 32;
const DEFAULT_PLC_ORIGIN = "https://plc.directory";
const DEFAULT_MAX_DOCUMENT_BYTES = 262_144;
const MAX_DOCUMENT_BYTES = 1_048_576;
// PLC serves application/did+ld+json. did:web hosts serve plain JSON or one of the two DID media types.
const PLC_CONTENT_TYPES = ["application/did+ld+json"] as const;
const WEB_CONTENT_TYPES = ["application/did+ld+json", "application/did+json"] as const;

class Failure extends Error {
  constructor(
    readonly reason: RecommendationAtprotoDidResolutionFailure,
    readonly extra: { fetchErrorCode?: PublicJsonFetchErrorCode; status?: number } = {}
  ) {
    super(reason);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    // Iterative, because a caller-supplied fetcher can return JSON nested deeper than the stack allows.
    const stack: object[] = [value as object];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      if (Object.isFrozen(next)) continue;
      Object.freeze(next);
      for (const child of Object.values(next)) {
        if (child !== null && typeof child === "object") stack.push(child);
      }
    }
  }
  return value;
}

interface Target {
  method: RecommendationAtprotoDidMethod;
  origin: string;
  url: string;
}

function planPlc(did: string, plcOrigin: string): Target {
  return { method: "plc", origin: plcOrigin, url: `${plcOrigin}/${did}` };
}

function planWeb(did: string, allowPaths: boolean): Target {
  const [host, ...path] = did.slice("did:web:".length).split(":");
  // Percent signs cover the port and IPv6 forms; the fetcher only talks to a default-port public name.
  if (host === undefined || path.length > (allowPaths ? MAX_WEB_PATH_SEGMENTS : 0)) throw new Failure("did_web_refused");
  if (!/^[a-z0-9.-]{1,253}$/u.test(host)) throw new Failure("did_web_refused");
  if (!path.every((segment) => WEB_SEGMENT_PATTERN.test(segment) && segment !== "." && segment !== "..")) {
    throw new Failure("did_web_refused");
  }
  let origin: string;
  try {
    origin = normalizePublicHttpsOrigin(`https://${host}`);
  } catch {
    throw new Failure("did_web_refused");
  }
  // The URL parser may rewrite a host (numeric spellings, dot segments); only an unchanged host is accepted.
  if (new URL(origin).hostname !== host) throw new Failure("did_web_refused");
  const location = path.length === 0 ? "/.well-known/did.json" : `/${path.join("/")}/did.json`;
  return { method: "web", origin, url: `${origin}${location}` };
}

function firstServiceEndpoint(didDocument: Record<string, unknown>, did: string): string {
  const services = didDocument.service;
  if (!Array.isArray(services) || services.length === 0) throw new Failure("pds_missing");
  let found: Record<string, unknown> | undefined;
  for (const service of (services as unknown[]).slice(0, MAX_SERVICES)) {
    if (
      isRecord(service) &&
      (service.id === "#atproto_pds" || service.id === `${did}#atproto_pds`) &&
      service.type === "AtprotoPersonalDataServer"
    ) {
      found = service;
      break;
    }
  }
  if (found === undefined) throw new Failure("pds_missing");
  const endpoint = found.serviceEndpoint;
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2_048 || endpoint !== endpoint.trim()) {
    throw new Failure("pds_invalid");
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Failure("pds_invalid");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") {
    throw new Failure("pds_invalid");
  }
  try {
    // Same host rules as the fetcher (no IP literals, no internal names). A port is allowed here.
    normalizePublicHttpsOrigin(`https://${url.hostname}`);
  } catch {
    throw new Failure("pds_invalid");
  }
  return url.origin;
}

function claimedHandle(didDocument: Record<string, unknown>): string | undefined {
  const aliases = didDocument.alsoKnownAs;
  if (!Array.isArray(aliases)) return undefined;
  for (const alias of (aliases as unknown[]).slice(0, MAX_ALSO_KNOWN_AS)) {
    if (typeof alias !== "string" || !alias.startsWith("at://")) continue;
    const handle = alias.slice("at://".length).toLowerCase();
    if (handle.length <= MAX_HANDLE_LENGTH && HANDLE_PATTERN.test(handle)) return handle;
  }
  return undefined;
}

function checkDocument(did: string, document: unknown): {
  signingKey: RecommendationAtprotoDidResolved["signingKey"];
  pdsOrigin: string;
  handle: string | undefined;
} {
  if (!isRecord(document)) throw new Failure("malformed_document");
  if (document.id !== did) throw new Failure("did_mismatch");
  let publicKeyMultibase: unknown;
  let keyType: AtprotoKeyType;
  try {
    publicKeyMultibase = findDidDocumentMultikey(document, did, "#atproto");
    keyType = importAtprotoMultikey(publicKeyMultibase).curve.name;
  } catch (error) {
    const reason = error instanceof MultikeyError ? error.reason : "malformed_key";
    throw new Failure(reason === "key_not_found" || reason === "ambiguous_key" ? "signing_key_missing" : reason === "did_mismatch" ? "did_mismatch" : "signing_key_unsupported");
  }
  // atproto requires the controller field; findDidDocumentMultikey only checks it when present.
  const method = (document.verificationMethod as Array<Record<string, unknown>>).find(
    (m) => isRecord(m) && (m.id === "#atproto" || m.id === `${did}#atproto`)
  );
  if (method?.controller !== did) throw new Failure("signing_key_unsupported");
  return {
    signingKey: { publicKeyMultibase: publicKeyMultibase as string, keyType },
    pdsOrigin: firstServiceEndpoint(document, did),
    handle: claimedHandle(document)
  };
}

function boundedDocumentBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_DOCUMENT_BYTES;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_DOCUMENT_BYTES) {
    throw new TypeError("Invalid DID resolver document limit.");
  }
  return value;
}

export function createRecommendationAtprotoDidResolver(
  options: RecommendationAtprotoDidResolverOptions = {}
): RecommendationAtprotoDidResolver {
  const plcOrigin = normalizePublicHttpsOrigin(options.plcDirectoryOrigin ?? DEFAULT_PLC_ORIGIN);
  const maxBodyBytes = boundedDocumentBytes(options.maxDocumentBytes);
  const allowPaths = options.allowDidWebPaths === true;
  const now = options.now ?? Date.now;
  if (typeof now !== "function") throw new TypeError("Invalid DID resolver clock.");
  const factory: RecommendationAtprotoDidFetcherFactory = options.fetcherFactory ?? ((_origin, additionalContentTypes) =>
    createPublicJsonFetcher({
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      maxBodyBytes,
      additionalContentTypes
    }));
  if (typeof factory !== "function") throw new TypeError("Invalid DID resolver fetcher factory.");

  async function resolveOrThrow(didInput: unknown, signal: AbortSignal | undefined): Promise<RecommendationAtprotoDidResolved> {
    if (typeof didInput !== "string" || didInput.length === 0 || didInput.length > MAX_DID_LENGTH || !DID_SYNTAX_PATTERN.test(didInput)) {
      throw new Failure("invalid_did");
    }
    const did = didInput;
    let target: Target;
    if (did.startsWith("did:plc:")) {
      if (!PLC_PATTERN.test(did)) throw new Failure("invalid_did");
      target = planPlc(did, plcOrigin);
    } else if (did.startsWith("did:web:")) {
      target = planWeb(did, allowPaths);
    } else {
      throw new Failure("unsupported_method");
    }

    let document: unknown;
    try {
      const fetcher = factory(target.origin, target.method === "plc" ? PLC_CONTENT_TYPES : WEB_CONTENT_TYPES);
      document = await fetcher(target.url, { origin: target.origin, ...(signal === undefined ? {} : { signal }) });
    } catch (error) {
      if (error instanceof PublicJsonFetchError) {
        throw new Failure("fetch_failed", { fetchErrorCode: error.code, ...(error.status === undefined ? {} : { status: error.status }) });
      }
      throw new Failure("fetch_failed", { fetchErrorCode: "network_error" });
    }
    const checked = checkDocument(did, document);
    const fetchedAtMs = now();
    if (!Number.isFinite(fetchedAtMs)) throw new TypeError("Invalid DID resolver clock value.");
    return Object.freeze({
      resolved: true as const,
      did,
      method: target.method,
      didDocument: deepFreeze(document),
      signingKey: Object.freeze(checked.signingKey),
      pdsOrigin: checked.pdsOrigin,
      ...(checked.handle === undefined ? {} : { claimedHandle: checked.handle }),
      handleVerified: false as const,
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      sourceUrl: target.url,
      caching: "none" as const
    });
  }

  return {
    async resolve(did, request) {
      try {
        return await resolveOrThrow(did, request?.signal);
      } catch (error) {
        if (error instanceof Failure) {
          return Object.freeze({ resolved: false as const, reason: error.reason, ...error.extra });
        }
        throw error;
      }
    }
  };
}

export type RecommendationAtprotoReresolveOutcome<R> =
  | { readonly outcome: "resolution_failed"; readonly resolution: RecommendationAtprotoDidResolutionFailureResult }
  | {
      readonly outcome: "completed";
      readonly result: R;
      /** The resolution the returned `result` was computed from. */
      readonly resolution: RecommendationAtprotoDidResolved;
      /** True when the result comes from a second fetch after the first one failed. */
      readonly reresolved: boolean;
    };

/**
 * Resolves `did`, runs `verify` on the result, and if `shouldReresolve` says the failure may be a
 * rotated key (for example `reason === "signature_mismatch"`), fetches the document once more and
 * runs `verify` again. At most two fetches happen per call, and the second is skipped when
 * `shouldReresolve` is false. If the second fetch fails or serves the same signing key, the first
 * result is returned unchanged, because a second verification could not come out differently.
 *
 * Each retry costs the PLC directory or the account's web host a request, and anyone who can send
 * you a bad signature can trigger it. Rate limit per DID in the caller.
 */
export async function verifyWithRecommendationAtprotoDidReresolve<R>(input: {
  resolver: RecommendationAtprotoDidResolver;
  did: string;
  verify: (resolution: RecommendationAtprotoDidResolved) => R | Promise<R>;
  shouldReresolve: (result: R) => boolean;
  signal?: AbortSignal;
}): Promise<RecommendationAtprotoReresolveOutcome<R>> {
  // Read every field once, before the first await, so a getter or a mutated options object cannot
  // change the DID or the callbacks between the two passes.
  const { resolver, did, verify, shouldReresolve, signal } = input;
  const request = signal === undefined ? undefined : { signal };
  const first = await resolver.resolve(did, request);
  if (!first.resolved) return Object.freeze({ outcome: "resolution_failed" as const, resolution: first });
  const firstResult = await verify(first);
  if (!shouldReresolve(firstResult)) {
    return Object.freeze({ outcome: "completed" as const, result: firstResult, resolution: first, reresolved: false });
  }
  const second = await resolver.resolve(did, request);
  if (!second.resolved || second.signingKey.publicKeyMultibase === first.signingKey.publicKeyMultibase) {
    return Object.freeze({ outcome: "completed" as const, result: firstResult, resolution: first, reresolved: false });
  }
  const secondResult = await verify(second);
  return Object.freeze({ outcome: "completed" as const, result: secondResult, resolution: second, reresolved: true });
}

import { setTimeout as sleepTimer } from "node:timers/promises";

import { executeWithRetry } from "../utils/retry-policy.js";

/**
 * A small, read-only JSON fetcher for public provider endpoints.
 *
 * It only issues GET requests to one https origin the caller named up front. It never follows
 * redirects, never sends credentials or cookies, caps the body and the JSON shape, and retries only
 * the failures that are safe to retry for an idempotent GET. All network access goes through the
 * injected `fetchImpl`, so tests and hosts can swap in their own transport.
 *
 * Known limit: the library cannot see which IP address a hostname resolves to when it hands the URL
 * to `fetch`. A public-looking name that resolves to a private address (DNS rebinding) is only
 * stopped if the `fetchImpl` you pass in enforces that, for example with a connect-time address
 * check. The hostname rules here stop literal addresses and the usual internal names, nothing more.
 */

export type PublicJsonFetchErrorCode =
  | "invalid_url"
  | "blocked_redirect"
  | "http_status"
  | "wrong_content_type"
  | "body_too_large"
  | "invalid_json"
  | "json_too_complex"
  | "network_error"
  | "timeout"
  | "aborted"
  | "retry_after_too_long";

export class PublicJsonFetchError extends Error {
  readonly code: PublicJsonFetchErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(code: PublicJsonFetchErrorCode, message: string, details: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = "PublicJsonFetchError";
    this.code = code;
    if (details.status !== undefined) this.status = details.status;
    if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
  }
}

export interface PublicJsonFetchOptions {
  /** Transport. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Largest body accepted, in bytes. Default 1 MiB, at most 8 MiB. */
  maxBodyBytes?: number;
  /** Time allowed for one attempt, headers and body included. Default 10 s, at most 60 s. */
  timeoutMs?: number;
  /** Total tries including the first. Default 3, at most 5. */
  attempts?: number;
  /** First backoff step in ms. Default 250. */
  initialDelayMs?: number;
  /** Ceiling for one backoff step in ms. Default 4000. */
  maxDelayMs?: number;
  /** Longest Retry-After we will wait for. A longer one stops retrying. Default 15 s, at most 60 s. */
  maxRetryAfterMs?: number;
  /** Deepest nesting allowed in the parsed JSON. Default 12. */
  maxJsonDepth?: number;
  /** Most values allowed in the parsed JSON. Default 20,000. */
  maxJsonNodes?: number;
  /** Jitter source in [0, 1). Defaults to `Math.random`. */
  random?: () => number;
  /** Wait between attempts. Defaults to a timer that honours the abort signal. */
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  /** Clock used to read an HTTP-date Retry-After. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Opt-in extra media types accepted besides `application/json`, for example
   * `["application/did+ld+json"]` for a DID document. Each entry must be a lower case `type/subtype`
   * and is matched exactly against the response media type (parameters are checked as for
   * `application/json`). There is no wildcard. Up to 4 entries. The default is none.
   */
  additionalContentTypes?: readonly string[];
}

export interface PublicJsonFetchRequest {
  /** The one origin this call may talk to, for example `https://mastodon.example`. */
  origin: string;
  signal?: AbortSignal;
}

export type PublicJsonFetcher = (url: string, request: PublicJsonFetchRequest) => Promise<unknown>;

const MAX_URL_LENGTH = 2_048;
const MAX_HOST_LENGTH = 253;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/u;
// Names that only make sense inside a private network, or that never resolve on the public internet.
const INTERNAL_SUFFIXES = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "private",
  "corp",
  "lan",
  "home",
  "arpa",
  "onion",
  "invalid"
] as const;
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const JSON_CONTENT_TYPE = "application/json";
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;
const MAX_ADDITIONAL_CONTENT_TYPES = 4;

function invalidUrl(): PublicJsonFetchError {
  return new PublicJsonFetchError("invalid_url", "URL is not an allowed public https address.");
}

/**
 * Checks that a value is a bare public https origin (no path, query, credentials, port or IP
 * literal, and no internal-looking host) and returns it in canonical form.
 */
export function normalizePublicHttpsOrigin(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH || value !== value.trim()) {
    throw invalidUrl();
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidUrl();
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw invalidUrl();
  }
  assertPublicHostname(url.hostname);
  return url.origin;
}

function assertPublicHostname(hostname: string): void {
  // The URL parser has already folded octal, hex and decimal IPv4 spellings into dotted form, so a
  // numeric last label catches every IPv4 literal. Bracketed hosts are IPv6 literals.
  if (hostname.length === 0 || hostname.length > MAX_HOST_LENGTH || hostname.startsWith("[") || hostname.endsWith(".")) {
    throw invalidUrl();
  }
  const labels = hostname.split(".");
  const last = labels[labels.length - 1] ?? "";
  if (labels.length < 2 || NUMERIC_LABEL_PATTERN.test(last) || !labels.every((label) => LABEL_PATTERN.test(label))) {
    throw invalidUrl();
  }
  if (INTERNAL_SUFFIXES.includes(last as typeof INTERNAL_SUFFIXES[number])) throw invalidUrl();
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`Invalid public JSON fetch ${label}.`);
  }
  return value;
}

function isRetryable(error: unknown): boolean {
  return error instanceof PublicJsonFetchError && (
    error.code === "network_error" ||
    error.code === "timeout" ||
    (error.code === "http_status" && error.status !== undefined && RETRYABLE_STATUSES.has(error.status))
  );
}

function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d{1,7}$/u.test(value)) return Number.parseInt(value, 10) * 1_000;
  if (value.length > 64) return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

// Cancelling is best effort and never awaited: a body that will not close must not hold the call open.
function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function readBoundedBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared.trim()) && Number.parseInt(declared.trim(), 10) > maxBytes) {
    discardBody(response);
    throw new PublicJsonFetchError("body_too_large", "Response body is larger than the allowed size.");
  }
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new PublicJsonFetchError("body_too_large", "Response body is larger than the allowed size.");
      }
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function assertJsonShape(value: unknown, maxDepth: number, maxNodes: number): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    nodes += 1;
    if (nodes > maxNodes || current.depth > maxDepth) {
      throw new PublicJsonFetchError("json_too_complex", "Response JSON is nested too deeply or holds too many values.");
    }
    if (current.value !== null && typeof current.value === "object") {
      const children = Array.isArray(current.value) ? current.value : Object.values(current.value);
      for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
    }
  }
}

function normalizeAdditionalContentTypes(value: unknown): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > MAX_ADDITIONAL_CONTENT_TYPES) {
    throw new TypeError("Invalid public JSON fetch content types.");
  }
  const accepted = new Set<string>();
  for (const entry of value as unknown[]) {
    if (typeof entry !== "string" || !MEDIA_TYPE_PATTERN.test(entry)) {
      throw new TypeError("Invalid public JSON fetch content types.");
    }
    accepted.add(entry);
  }
  return accepted;
}

function hasJsonContentType(response: Response, accepted: ReadonlySet<string>): boolean {
  const header = response.headers.get("content-type");
  if (header === null) return false;
  const [mediaType, ...parameters] = header.split(";").map((part) => part.trim().toLowerCase());
  if (mediaType === undefined || (mediaType !== JSON_CONTENT_TYPE && !accepted.has(mediaType))) return false;
  return parameters.every((parameter) => !parameter.startsWith("charset=") || parameter === "charset=utf-8" || parameter === 'charset="utf-8"');
}

export function createPublicJsonFetcher(options: PublicJsonFetchOptions = {}): PublicJsonFetcher {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("Invalid public JSON fetch transport.");
  const maxBodyBytes = boundedInteger(options.maxBodyBytes, 1_048_576, 1, 8_388_608, "body limit");
  const timeoutMs = boundedInteger(options.timeoutMs, 10_000, 1, 60_000, "timeout");
  const attempts = boundedInteger(options.attempts, 3, 1, 5, "attempt count");
  const initialDelayMs = boundedInteger(options.initialDelayMs, 250, 1, 60_000, "initial delay");
  const maxDelayMs = boundedInteger(options.maxDelayMs, 4_000, initialDelayMs, 300_000, "maximum delay");
  const maxRetryAfterMs = boundedInteger(options.maxRetryAfterMs, 15_000, 0, 60_000, "Retry-After limit");
  const maxJsonDepth = boundedInteger(options.maxJsonDepth, 12, 1, 64, "JSON depth limit");
  const maxJsonNodes = boundedInteger(options.maxJsonNodes, 20_000, 1, 200_000, "JSON size limit");
  const extraContentTypes = normalizeAdditionalContentTypes(options.additionalContentTypes);
  const accept = extraContentTypes.size === 0 ? JSON_CONTENT_TYPE : [JSON_CONTENT_TYPE, ...extraContentTypes].join(", ");
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? (async (delayMs: number, signal?: AbortSignal) => {
    await sleepTimer(delayMs, undefined, signal === undefined ? undefined : { signal });
  });

  async function attemptOnce(url: string, origin: string, callerSignal: AbortSignal | undefined): Promise<unknown> {
    // A plain timer, not AbortSignal.timeout: that one is unref'd and would let a stalled call outlive the process.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error("timeout")), timeoutMs);
    const timeoutSignal = timeout.signal;
    const signal = callerSignal === undefined ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal]);
    try {
      const response = await raceAbort(
        Promise.resolve(fetchImpl(url, {
          method: "GET",
          headers: { Accept: accept },
          redirect: "manual",
          credentials: "omit",
          signal
        })),
        signal
      );
      if (response.status >= 300 && response.status < 400) {
        discardBody(response);
        throw new PublicJsonFetchError("blocked_redirect", "Redirects are not followed.", { status: response.status });
      }
      if (response.redirected || (response.url !== "" && new URL(response.url).origin !== origin)) {
        discardBody(response);
        throw new PublicJsonFetchError("blocked_redirect", "Response came from a different address than requested.");
      }
      if (!response.ok) {
        discardBody(response);
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now());
        throw new PublicJsonFetchError("http_status", `Provider answered with HTTP ${response.status}.`, {
          status: response.status,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs })
        });
      }
      if (!hasJsonContentType(response, extraContentTypes)) {
        discardBody(response);
        throw new PublicJsonFetchError("wrong_content_type", "Response is not application/json.");
      }
      const bytes = await readBoundedBody(response, maxBodyBytes, signal);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        throw new PublicJsonFetchError("invalid_json", "Response body is not valid UTF-8 JSON.");
      }
      assertJsonShape(parsed, maxJsonDepth, maxJsonNodes);
      return parsed;
    } catch (error) {
      if (error instanceof PublicJsonFetchError) throw error;
      if (callerSignal?.aborted === true) throw new PublicJsonFetchError("aborted", "Request was aborted.");
      if (timeoutSignal.aborted) throw new PublicJsonFetchError("timeout", "Request timed out.");
      throw new PublicJsonFetchError("network_error", "Request failed before a response arrived.");
    } finally {
      clearTimeout(timer);
    }
  }

  return async (url, request) => {
    const origin = normalizePublicHttpsOrigin(request?.origin);
    if (typeof url !== "string" || url.length > MAX_URL_LENGTH) throw invalidUrl();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw invalidUrl();
    }
    if (parsed.origin !== origin || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") throw invalidUrl();
    const callerSignal = request.signal;
    if (callerSignal?.aborted === true) throw new PublicJsonFetchError("aborted", "Request was aborted.");

    let pendingRetryAfterMs: number | undefined;
    return executeWithRetry(() => attemptOnce(parsed.toString(), origin, callerSignal), {
      attempts,
      initialDelayMs,
      maxDelayMs,
      jitterRatio: 0.5,
      random,
      ...(callerSignal === undefined ? {} : { signal: callerSignal }),
      shouldRetry: ({ error }) => {
        if (!isRetryable(error)) return false;
        const retryAfter = (error as PublicJsonFetchError).retryAfterMs;
        // A server that asks for a longer pause than we allow gets no more requests from us.
        return retryAfter === undefined || retryAfter <= maxRetryAfterMs;
      },
      onRetry: ({ error }) => {
        pendingRetryAfterMs = error instanceof PublicJsonFetchError ? error.retryAfterMs : undefined;
      },
      retrySleeper: async (delayMs, signal) => {
        const pause = Math.max(delayMs, pendingRetryAfterMs ?? 0);
        pendingRetryAfterMs = undefined;
        await wait(pause, signal);
      }
    }).catch((error: unknown) => {
      if (error instanceof PublicJsonFetchError) {
        if (isRetryable(error) && error.retryAfterMs !== undefined && error.retryAfterMs > maxRetryAfterMs) {
          throw new PublicJsonFetchError("retry_after_too_long", "Provider asked for a longer pause than allowed.", {
            ...(error.status === undefined ? {} : { status: error.status }),
            retryAfterMs: error.retryAfterMs
          });
        }
        throw error;
      }
      if (callerSignal?.aborted === true) throw new PublicJsonFetchError("aborted", "Request was aborted.");
      throw new PublicJsonFetchError("network_error", "Request failed.");
    });
  };
}

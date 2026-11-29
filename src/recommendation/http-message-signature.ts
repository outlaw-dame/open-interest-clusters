import { constants, createHash, createPublicKey, KeyObject, timingSafeEqual, verify } from "node:crypto";
import { nonceAccepted } from "./proof-nonce.js";
import { registerVerifiedProofResult } from "./proof-registry.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";
import {
  parseStructuredDictionary,
  serializeSfItem,
  serializeSfParameters,
  StructuredFieldError,
  type SfDictionaryMember,
  type SfItem,
  type SfParameter
} from "./http-structured-fields.js";

// Verifies an HTTP message signature (RFC 9421, or the draft-cavage-12 form Mastodon and most of the
// fediverse still send) against a key the caller supplies or resolves through an injected function.
// It uses only node:crypto. Nothing here makes a network request: fetching the actor document that
// holds the key, with SSRF limits, is the caller's job. A `verified: true` result means the signature
// is valid over the covered parts of this message under that key. It does not mean the key belongs to
// whoever the caller thinks it does; that is what the key resolver has to establish.
//
// Replay: a valid signature can be sent again. The freshness window narrows that, and `acceptNonce`
// lets a caller with a shared store refuse a nonce it has seen. Without one, replays inside the
// window are accepted. See docs/proof-verification.md.

export const RECOMMENDATION_HTTP_SIGNATURE_STANDARDS = ["rfc9421", "cavage"] as const;
export type RecommendationHttpSignatureStandard = typeof RECOMMENDATION_HTTP_SIGNATURE_STANDARDS[number];

/** Only asymmetric algorithms. HMAC, `none` and anything unlisted are refused. */
export const RECOMMENDATION_HTTP_SIGNATURE_ALGORITHMS = [
  "ed25519",
  "ecdsa-p256-sha256",
  "rsa-pss-sha512",
  "rsa-v1_5-sha256"
] as const;
export type RecommendationHttpSignatureAlgorithm = typeof RECOMMENDATION_HTTP_SIGNATURE_ALGORITHMS[number];

export const RECOMMENDATION_HTTP_SIGNATURE_FAILURES = [
  "invalid_input",
  "unsupported_standard",
  "no_signature",
  "ambiguous_signature",
  "malformed_signature",
  "duplicate_header",
  "unsupported_component",
  "component_unavailable",
  "missing_required_component",
  "unsupported_algorithm",
  "algorithm_mismatch",
  "key_resolution_failed",
  "key_not_found",
  "invalid_key",
  "weak_key",
  "missing_created",
  "future_created",
  "expired",
  "digest_mismatch",
  "body_not_bound",
  "missing_nonce",
  "replayed",
  "signature_mismatch"
] as const;
export type RecommendationHttpSignatureFailure = typeof RECOMMENDATION_HTTP_SIGNATURE_FAILURES[number];

export type RecommendationHttpSignatureMessage =
  | {
      kind: "request";
      /** Upper-case method token as received, for example `POST`. */
      method: string;
      /**
       * Absolute `http(s)` URL of the request. Build it from your own configured scheme and host plus the
       * raw path and query of the request line, never from the `Host` header alone.
       */
      url: string;
      /** Every header line as received, name and value, in order. Duplicates are kept so they can be refused. */
      headers: ReadonlyArray<readonly [string, string]>;
      /** Raw request body. Needed to check a covered digest. */
      body?: Uint8Array;
    }
  | {
      kind: "response";
      status: number;
      headers: ReadonlyArray<readonly [string, string]>;
      body?: Uint8Array;
    };

export interface RecommendationHttpSignatureResolvedKey {
  /** A public KeyObject, an SPKI PEM string or a public JWK. Private keys and shared secrets are refused. */
  key: KeyObject | string | Record<string, unknown>;
  /**
   * Required for RSA keys (PSS and PKCS#1 v1.5 share a key type). Optional for Ed25519 and P-256. If a
   * signature names an algorithm, it has to equal this one.
   */
  algorithm?: RecommendationHttpSignatureAlgorithm;
}

export interface RecommendationHttpSignatureKeyRequest {
  keyId: string;
  standard: RecommendationHttpSignatureStandard;
  /** The algorithm the signature claims, if it names one. Informational: it is not trusted. */
  claimedAlgorithm?: string;
}

export interface RecommendationHttpSignatureNonceInfo {
  keyId: string;
  nonce: string;
  /** Seconds since the epoch, when the signature carried one. */
  created?: number;
}

export interface RecommendationHttpSignaturePolicy {
  /** Caller's clock, RFC 3339. */
  now: string;
  /** Which formats this call will accept. Name only the ones your peers really use, to limit downgrade room. */
  standards: readonly RecommendationHttpSignatureStandard[];
  /**
   * Components that must be covered, per standard, in that standard's own names: `@method`,
   * `@target-uri`, `@authority`, `@path`, `@query`, `@query-param;name="x"`, `@status` and lower-case
   * header names for RFC 9421; `(request-target)`, `(created)`, `(expires)` and lower-case header names
   * for cavage. Must not be empty for any standard in `standards`: a signature that covers nothing
   * can be moved onto another message.
   */
  requiredComponents: Partial<Record<RecommendationHttpSignatureStandard, readonly string[]>>;
  /** Finds the key for a `keyId`. Return undefined when it is unknown. May be async. No network happens in here. */
  resolveKey(request: RecommendationHttpSignatureKeyRequest): RecommendationHttpSignatureResolvedKey | undefined | Promise<RecommendationHttpSignatureResolvedKey | undefined>;
  /** Defaults to all four asymmetric algorithms. */
  algorithms?: readonly RecommendationHttpSignatureAlgorithm[];
  /** Which signature label to use when `Signature-Input` has several. */
  label?: string;
  /** Oldest accepted signature, default 5 minutes, at most 24 hours. */
  maxAgeMs?: number;
  /** Tolerated clock difference, default 60 seconds, at most 5 minutes. */
  clockSkewMs?: number;
  /** RFC 9421 only. Default true. A signature with no `created` cannot be checked for age. */
  requireCreated?: boolean;
  requireNonce?: boolean;
  /**
   * Called after the signature has verified, never before, so unsigned input cannot fill a store. Return
   * false for a nonce already seen. A throw counts as a refusal. Supplying this implies `requireNonce`:
   * a signature with no nonce is refused as `missing_nonce`, since it could never be checked for replay.
   * Cavage signatures carry no nonce, so this refuses every one of them. Use a separate policy for
   * peers that sign that way.
   */
  acceptNonce?(info: RecommendationHttpSignatureNonceInfo): boolean | Promise<boolean>;
  /**
   * Refuse unless the signature covers a body digest and the supplied body matches it. Turn this on for
   * anything where the content, not just the headers, is what is being trusted.
   */
  requireBodyDigest?: boolean;
  /** Smallest RSA modulus in bits. Default 2048. The floor is 1024, for old test vectors only. */
  minRsaModulusBits?: number;
}

export interface RecommendationHttpSignatureVerified {
  readonly verified: true;
  readonly proofType: "http_message_signature";
  readonly standard: RecommendationHttpSignatureStandard;
  readonly keyId: string;
  readonly algorithm: RecommendationHttpSignatureAlgorithm;
  readonly label?: string;
  /** Seconds since the epoch, when the signature carried `created`. */
  readonly created?: number;
  /** Seconds since the epoch. */
  readonly expires?: number;
  readonly nonce?: string;
  readonly coveredComponents: readonly string[];
  /** True only when a covered body digest matched the body that was supplied. */
  readonly bodyBound: boolean;
  /** `sha256:` and 64 hex digits over the exact signature base that verified: the covered values and the signature parameters. */
  readonly signatureBaseSha256: string;
  /** `sha256:` and 64 hex digits over the body that was checked against a covered digest. Present exactly when `bodyBound` is true. */
  readonly bodySha256?: string;
  /** The `now` this verification used, RFC 3339. */
  readonly verifiedAt: string;
}

export type RecommendationHttpSignatureResult =
  | RecommendationHttpSignatureVerified
  | { readonly verified: false; readonly reason: RecommendationHttpSignatureFailure };

const MAX_HEADERS = 256;
const MAX_HEADER_VALUE_CHARS = 8_192;
const MAX_URL_CHARS = 8_192;
const MAX_KEY_ID_CHARS = 2_048;
const MAX_NONCE_CHARS = 256;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// A Uint8Array subclass can override `length` and `byteLength`, so the size check reads the real byte
// count through the %TypedArray% getter, which no subclass can replace.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")?.get as (this: Uint8Array) => number;
const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const MAX_MAX_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_CLOCK_SKEW_MS = 60_000;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const DEFAULT_MIN_RSA_BITS = 2_048;
const FLOOR_MIN_RSA_BITS = 1_024;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/u;
const METHOD = /^[A-Za-z]{1,32}$/u;
const URL_PARTS = /^(https?):\/\/([^/?#@\\\s]+)(\/[^?#\s]*)?(\?[^#\s]*)?$/u;
const AUTHORITY = /^[a-z0-9.\-_~%!$&'()*+,;=:[\]]+$/u;
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const SIGNATURE_PARAM_KEYS = new Set(["created", "expires", "keyid", "alg", "nonce", "tag"]);
const DERIVED_COMPONENTS = new Set([
  "@method", "@target-uri", "@authority", "@scheme", "@request-target", "@path", "@query", "@query-param", "@status"
]);

class Refusal extends Error {
  constructor(readonly reason: RecommendationHttpSignatureFailure) {
    super(reason);
  }
}

function refuse(reason: RecommendationHttpSignatureFailure): never {
  throw new Refusal(reason);
}

// ---------------------------------------------------------------------------------------------
// Message normalization

interface NormalizedMessage {
  kind: "request" | "response";
  method: string;
  scheme: string;
  authority: string;
  path: string;
  /** Raw query without the leading "?", or undefined when the URL has none. */
  query: string | undefined;
  targetUri: string;
  status: string;
  headers: Map<string, string[]>;
  body: Uint8Array | undefined;
}

function normalizeAuthority(scheme: string, raw: string): string {
  const lower = raw.toLowerCase();
  if (!AUTHORITY.test(lower)) refuse("invalid_input");
  const defaultPort = scheme === "https" ? ":443" : ":80";
  return lower.endsWith(defaultPort) ? lower.slice(0, -defaultPort.length) : lower;
}

function normalizeMessage(message: unknown): NormalizedMessage {
  if (message === null || typeof message !== "object") refuse("invalid_input");
  const m = message as Record<string, unknown>;
  const rawHeaders = m.headers;
  if (!Array.isArray(rawHeaders) || rawHeaders.length > MAX_HEADERS) refuse("invalid_input");
  const headers = new Map<string, string[]>();
  for (const entry of rawHeaders as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) refuse("invalid_input");
    const [name, value] = entry as [unknown, unknown];
    if (typeof name !== "string" || typeof value !== "string" || !HEADER_NAME.test(name) || value.length > MAX_HEADER_VALUE_CHARS || !HEADER_VALUE.test(value)) {
      refuse("invalid_input");
    }
    const lower = name.toLowerCase();
    const list = headers.get(lower);
    const trimmed = value.replace(/^[ \t]+|[ \t]+$/gu, "");
    if (list === undefined) headers.set(lower, [trimmed]);
    else list.push(trimmed);
  }
  let body: Uint8Array | undefined;
  if (m.body !== undefined) {
    if (!(m.body instanceof Uint8Array) || typedArrayByteLength.call(m.body) > MAX_BODY_BYTES) refuse("invalid_input");
    // Copy now. The digest check and the attestation both work from these bytes, so the caller reusing
    // or overwriting its buffer later (a pooled read buffer, say) cannot change what was verified.
    body = new Uint8Array(m.body);
  }
  if (m.kind === "response") {
    if (typeof m.status !== "number" || !Number.isInteger(m.status) || m.status < 100 || m.status > 599) refuse("invalid_input");
    return { kind: "response", method: "", scheme: "", authority: "", path: "", query: undefined, targetUri: "", status: String(m.status), headers, body };
  }
  if (m.kind !== "request") refuse("invalid_input");
  if (typeof m.method !== "string" || !METHOD.test(m.method) || typeof m.url !== "string" || m.url.length > MAX_URL_CHARS) refuse("invalid_input");
  const parts = URL_PARTS.exec(m.url as string);
  if (parts === null) refuse("invalid_input");
  const [, scheme, authority, path, query] = parts as unknown as [string, string, string, string | undefined, string | undefined];
  return {
    kind: "request",
    method: m.method as string,
    scheme,
    authority: normalizeAuthority(scheme, authority),
    path: path === undefined || path === "" ? "/" : path,
    query: query === undefined ? undefined : query.slice(1),
    targetUri: m.url as string,
    status: "",
    headers,
    body
  };
}

/** The one value of a header, or a refusal if it is absent or appears more than once. */
function singleHeader(message: NormalizedMessage, name: string): string {
  const values = message.headers.get(name);
  if (values === undefined) return refuse("component_unavailable");
  if (values.length !== 1) return refuse("duplicate_header");
  return values[0] as string;
}

function assertNoDuplicate(message: NormalizedMessage, name: string): void {
  const values = message.headers.get(name);
  if (values !== undefined && values.length > 1) refuse("duplicate_header");
}

// ---------------------------------------------------------------------------------------------
// Component values

function percentEncodeUnreserved(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-._~]/u.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function formDecode(input: string): Uint8Array {
  const out: number[] = [];
  const bytes = Buffer.from(input, "utf8");
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] as number;
    if (b === 0x2b) out.push(0x20);
    else if (b === 0x25) {
      const hex = bytes.subarray(i + 1, i + 3).toString("latin1");
      if (!/^[0-9A-Fa-f]{2}$/u.test(hex)) refuse("component_unavailable");
      out.push(Number.parseInt(hex, 16));
      i += 2;
    } else out.push(b);
  }
  return Uint8Array.from(out);
}

function queryParamValue(message: NormalizedMessage, name: string): string {
  if (message.query === undefined) return refuse("component_unavailable");
  const wanted = Buffer.from(formDecode(name));
  let found: string | undefined;
  for (const pair of message.query.split("&")) {
    const at = pair.indexOf("=");
    const rawName = at < 0 ? pair : pair.slice(0, at);
    const rawValue = at < 0 ? "" : pair.slice(at + 1);
    if (Buffer.from(formDecode(rawName)).equals(wanted)) {
      // Two parameters with one name make the component ambiguous.
      if (found !== undefined) refuse("component_unavailable");
      found = percentEncodeUnreserved(formDecode(rawValue));
    }
  }
  return found ?? refuse("component_unavailable");
}

function componentValue(message: NormalizedMessage, item: SfItem): string {
  if (item.value.kind !== "string") refuse("unsupported_component");
  const id = item.value.value;
  if (id !== id.toLowerCase()) refuse("unsupported_component");
  if (id.startsWith("@")) {
    if (!DERIVED_COMPONENTS.has(id) || id === "@signature-params") refuse("unsupported_component");
    const paramsOk = id === "@query-param"
      ? item.params.length === 1 && item.params[0]?.key === "name" && item.params[0].value.kind === "string"
      : item.params.length === 0;
    if (!paramsOk) refuse("unsupported_component");
    if (message.kind === "response") {
      if (id !== "@status") refuse("component_unavailable");
      return message.status;
    }
    switch (id) {
      case "@method": return message.method;
      case "@target-uri": return message.targetUri;
      case "@authority": return message.authority;
      case "@scheme": return message.scheme;
      case "@request-target": return message.query === undefined ? message.path : `${message.path}?${message.query}`;
      case "@path": return message.path;
      case "@query": return `?${message.query ?? ""}`;
      case "@query-param": return queryParamValue(message, (item.params[0]?.value as { value: string }).value);
      default: return refuse("component_unavailable");
    }
  }
  // Header fields: no `sf`, `key`, `bs`, `tr` or `req` variants.
  if (item.params.length !== 0 || !HEADER_NAME.test(id)) refuse("unsupported_component");
  return singleHeader(message, id);
}

// ---------------------------------------------------------------------------------------------
// Digests

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function sha(algorithm: "sha256" | "sha512", body: Uint8Array): Uint8Array {
  return new Uint8Array(createHash(algorithm).update(body).digest());
}

function sha256Label(data: Uint8Array): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

/** Checks a Content-Digest (RFC 9530) value against the body. Every known algorithm present must match. */
function checkContentDigest(value: string, body: Uint8Array): void {
  let members: SfDictionaryMember[];
  try {
    members = parseStructuredDictionary(value);
  } catch {
    return refuse("digest_mismatch");
  }
  let known = 0;
  for (const member of members) {
    const algorithm = member.key === "sha-256" ? "sha256" : member.key === "sha-512" ? "sha512" : undefined;
    if (algorithm === undefined) continue;
    if (member.value.kind !== "bytes") refuse("digest_mismatch");
    known += 1;
    if (!constantTimeEqual(member.value.kind === "bytes" ? member.value.value : new Uint8Array(), sha(algorithm, body))) refuse("digest_mismatch");
  }
  if (known === 0) refuse("digest_mismatch");
}

/** Checks a cavage `Digest` value (`SHA-256=<base64>`). Every known algorithm present must match. */
function checkLegacyDigest(value: string, body: Uint8Array): void {
  let known = 0;
  for (const part of value.split(",")) {
    const text = part.trim();
    const at = text.indexOf("=");
    if (at < 1) refuse("digest_mismatch");
    const name = text.slice(0, at).toLowerCase();
    const encoded = text.slice(at + 1);
    const algorithm = name === "sha-256" ? "sha256" : name === "sha-512" ? "sha512" : undefined;
    if (algorithm === undefined) continue;
    if (!BASE64.test(encoded) || encoded.length % 4 !== 0) refuse("digest_mismatch");
    known += 1;
    if (!constantTimeEqual(new Uint8Array(Buffer.from(encoded, "base64")), sha(algorithm, body))) refuse("digest_mismatch");
  }
  if (known === 0) refuse("digest_mismatch");
}

// ---------------------------------------------------------------------------------------------
// Keys and signature primitives

function algorithmFor(key: KeyObject): RecommendationHttpSignatureAlgorithm | "rsa" {
  if (key.asymmetricKeyType === "ed25519") return "ed25519";
  if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") return "ecdsa-p256-sha256";
  if (key.asymmetricKeyType === "rsa") return "rsa";
  return refuse("invalid_key");
}

function toPublicKey(input: unknown): KeyObject {
  try {
    if (typeof input === "string") {
      // createPublicKey would quietly derive a public key from a private PEM. Refuse those outright.
      if (input.length > 16_384 || !/^\s*-----BEGIN PUBLIC KEY-----/u.test(input)) return refuse("invalid_key");
      return createPublicKey(input);
    }
    if (input instanceof KeyObject) {
      if (input.type !== "public") return refuse("invalid_key");
      return input;
    }
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const jwk = input as Record<string, unknown>;
      // A JWK with a private member is a private key. Do not accept it.
      if ("d" in jwk || "p" in jwk || "q" in jwk || "k" in jwk) return refuse("invalid_key");
      return createPublicKey({ key: jwk as never, format: "jwk" });
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return refuse("invalid_key");
  }
  return refuse("invalid_key");
}

interface PreparedKey {
  key: KeyObject;
  algorithm: RecommendationHttpSignatureAlgorithm;
}

function prepareKey(resolved: RecommendationHttpSignatureResolvedKey, allowed: ReadonlySet<string>, minRsaBits: number): PreparedKey {
  if (resolved === null || typeof resolved !== "object") refuse("invalid_key");
  const key = toPublicKey(resolved.key);
  const inferred = algorithmFor(key);
  let algorithm: RecommendationHttpSignatureAlgorithm;
  if (inferred === "rsa") {
    if (resolved.algorithm !== "rsa-pss-sha512" && resolved.algorithm !== "rsa-v1_5-sha256") refuse("algorithm_mismatch");
    algorithm = resolved.algorithm as RecommendationHttpSignatureAlgorithm;
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < minRsaBits) refuse("weak_key");
  } else {
    if (resolved.algorithm !== undefined && resolved.algorithm !== inferred) refuse("algorithm_mismatch");
    algorithm = inferred;
  }
  if (!allowed.has(algorithm)) refuse("unsupported_algorithm");
  return { key, algorithm };
}

function verifyPrimitive(prepared: PreparedKey, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    switch (prepared.algorithm) {
      case "ed25519":
        return signature.length === 64 && verify(null, data, prepared.key, signature);
      case "ecdsa-p256-sha256":
        return signature.length === 64 && verify("sha256", data, { key: prepared.key, dsaEncoding: "ieee-p1363" }, signature);
      case "rsa-pss-sha512":
        return verify("sha512", data, { key: prepared.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 }, signature);
      case "rsa-v1_5-sha256":
        return verify("sha256", data, { key: prepared.key, padding: constants.RSA_PKCS1_PADDING }, signature);
    }
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Policy

interface NormalizedPolicy {
  nowMs: number;
  nowIso: string;
  standards: ReadonlySet<RecommendationHttpSignatureStandard>;
  required: Partial<Record<RecommendationHttpSignatureStandard, readonly string[]>>;
  algorithms: ReadonlySet<string>;
  label: string | undefined;
  maxAgeMs: number;
  skewMs: number;
  requireCreated: boolean;
  minRsaBits: number;
}

function normalizePolicy(policy: RecommendationHttpSignaturePolicy): NormalizedPolicy {
  if (policy === null || typeof policy !== "object" || typeof policy.resolveKey !== "function") refuse("invalid_input");
  let nowIso: string;
  try {
    nowIso = normalizeStrictRfc3339Timestamp(policy.now, "Invalid clock.");
  } catch {
    return refuse("invalid_input");
  }
  if (!Array.isArray(policy.standards) || policy.standards.length === 0) refuse("invalid_input");
  const standards = new Set<RecommendationHttpSignatureStandard>();
  for (const s of policy.standards) {
    if (s !== "rfc9421" && s !== "cavage") refuse("invalid_input");
    standards.add(s);
  }
  const required: Partial<Record<RecommendationHttpSignatureStandard, readonly string[]>> = {};
  for (const s of standards) {
    const list = policy.requiredComponents?.[s];
    if (!Array.isArray(list) || list.length === 0 || list.length > 32 || list.some((c) => typeof c !== "string" || c.length === 0 || c.length > 256)) refuse("invalid_input");
    required[s] = list;
  }
  const algorithms = policy.algorithms ?? RECOMMENDATION_HTTP_SIGNATURE_ALGORITHMS;
  if (!Array.isArray(algorithms) || algorithms.length === 0 || algorithms.some((a) => !(RECOMMENDATION_HTTP_SIGNATURE_ALGORITHMS as readonly string[]).includes(a))) refuse("invalid_input");
  const maxAgeMs = policy.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const skewMs = policy.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
  const minRsaBits = policy.minRsaModulusBits ?? DEFAULT_MIN_RSA_BITS;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > MAX_MAX_AGE_MS) refuse("invalid_input");
  if (!Number.isSafeInteger(skewMs) || skewMs < 0 || skewMs > MAX_CLOCK_SKEW_MS) refuse("invalid_input");
  if (!Number.isSafeInteger(minRsaBits) || minRsaBits < FLOOR_MIN_RSA_BITS || minRsaBits > 16_384) refuse("invalid_input");
  if (policy.acceptNonce !== undefined && typeof policy.acceptNonce !== "function") refuse("invalid_input");
  if (policy.label !== undefined && (typeof policy.label !== "string" || policy.label.length > 64)) refuse("invalid_input");
  return {
    nowMs: Date.parse(nowIso), nowIso, standards, required, algorithms: new Set(algorithms),
    label: policy.label, maxAgeMs, skewMs, requireCreated: policy.requireCreated ?? true, minRsaBits
  };
}

function checkKeyId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_ID_CHARS || /[\u0000-\u001f\u007f]/u.test(value)) refuse("malformed_signature");
  return value as string;
}

/**
 * A `created` or `expires` value in seconds. Only plain digits are accepted, and the value has to stay a
 * safe integer once turned into milliseconds. Anything else (a sign, a fraction, an exponent, blanks,
 * text) is refused, because `parseInt` turns junk into NaN and NaN makes every age comparison false.
 */
function epochSeconds(value: number | string): number {
  if (typeof value === "string" && !/^[0-9]{1,15}$/u.test(value)) return refuse("malformed_signature");
  const seconds = typeof value === "string" ? Number.parseInt(value, 10) : value;
  if (!Number.isSafeInteger(seconds) || seconds < 0 || !Number.isSafeInteger(seconds * 1000)) return refuse("malformed_signature");
  return seconds;
}

function checkFreshness(policy: NormalizedPolicy, createdSec: number | undefined, expiresSec: number | undefined, fallbackMs: number | undefined): void {
  const createdMs = createdSec === undefined ? fallbackMs : createdSec * 1000;
  if (createdMs === undefined) refuse("missing_created");
  // createdSec, expiresSec and fallbackMs are all finite safe integers by now (epochSeconds, or a date
  // that was checked with Number.isFinite), so the comparisons below cannot see a NaN.
  if ((createdMs as number) > policy.nowMs + policy.skewMs) refuse("future_created");
  if (policy.nowMs - (createdMs as number) > policy.maxAgeMs + policy.skewMs) refuse("expired");
  if (expiresSec !== undefined && expiresSec * 1000 <= policy.nowMs - policy.skewMs) refuse("expired");
}

function assertRequired(covered: readonly string[], required: readonly string[]): void {
  const have = new Set(covered);
  for (const need of required) if (!have.has(need)) refuse("missing_required_component");
}

// ---------------------------------------------------------------------------------------------
// RFC 9421

function intParam(params: readonly SfParameter[], key: string): number | undefined {
  const p = params.find((x) => x.key === key);
  if (p === undefined) return undefined;
  if (p.value.kind !== "integer") return refuse("malformed_signature");
  return epochSeconds(p.value.value);
}

function stringParam(params: readonly SfParameter[], key: string, max: number): string | undefined {
  const p = params.find((x) => x.key === key);
  if (p === undefined) return undefined;
  if (p.value.kind !== "string" || p.value.value.length === 0 || p.value.value.length > max || /[\u0000-\u001f\u007f]/u.test(p.value.value)) return refuse("malformed_signature");
  return p.value.value;
}

interface Candidate {
  standard: RecommendationHttpSignatureStandard;
  keyId: string;
  claimedAlgorithm: string | undefined;
  signature: Uint8Array;
  base: Uint8Array;
  covered: string[];
  created: number | undefined;
  expires: number | undefined;
  nonce: string | undefined;
  label: string | undefined;
  /** Used for freshness when there is no `created`. */
  dateMs: number | undefined;
  /** Set only when a covered digest header was compared with the supplied body and matched. */
  bodySha256: string | undefined;
}

function buildRfc9421(message: NormalizedMessage, policy: NormalizedPolicy): Candidate {
  assertNoDuplicate(message, "signature");
  assertNoDuplicate(message, "signature-input");
  const inputHeader = singleHeader(message, "signature-input");
  const signatureHeader = message.headers.has("signature") ? singleHeader(message, "signature") : refuse("no_signature");
  let inputs: SfDictionaryMember[];
  let signatures: SfDictionaryMember[];
  try {
    inputs = parseStructuredDictionary(inputHeader);
    signatures = parseStructuredDictionary(signatureHeader);
  } catch (error) {
    if (error instanceof StructuredFieldError) return refuse("malformed_signature");
    throw error;
  }
  let chosen: SfDictionaryMember | undefined;
  if (policy.label !== undefined) {
    chosen = inputs.find((m) => m.key === policy.label);
    if (chosen === undefined) refuse("no_signature");
  } else {
    if (inputs.length !== 1) refuse("ambiguous_signature");
    chosen = inputs[0];
  }
  const member = chosen as SfDictionaryMember;
  if (member.value.kind !== "inner_list") refuse("malformed_signature");
  const list = member.value;
  const sig = signatures.find((s) => s.key === member.key);
  if (sig === undefined || sig.value.kind !== "bytes" || sig.value.params.length !== 0) refuse("malformed_signature");

  for (const p of list.params) if (!SIGNATURE_PARAM_KEYS.has(p.key)) refuse("malformed_signature");
  const created = intParam(list.params, "created");
  const expires = intParam(list.params, "expires");
  const keyId = checkKeyId(stringParam(list.params, "keyid", MAX_KEY_ID_CHARS));
  const claimedAlgorithm = stringParam(list.params, "alg", 64);
  const nonce = stringParam(list.params, "nonce", MAX_NONCE_CHARS);
  stringParam(list.params, "tag", 256);

  const lines: string[] = [];
  const covered: string[] = [];
  for (const item of list.items) {
    const serialized = serializeSfItem(item);
    // Names as the policy writes them: `content-digest`, `@method`, `@query-param;name="Pet"`.
    const plain = `${(item.value as { value: string }).value}${serializeSfParameters(item.params)}`;
    if (covered.includes(plain)) refuse("malformed_signature");
    const value = componentValue(message, item);
    covered.push(plain);
    lines.push(`${serialized}: ${value}`);
  }
  if (covered.length === 0) refuse("missing_required_component");
  // Re-serialized from the parsed form, so odd spacing in the received header cannot change the base.
  const paramsText = `(${list.items.map(serializeSfItem).join(" ")})${serializeSfParameters(list.params)}`;
  lines.push(`"@signature-params": ${paramsText}`);

  let bodySha256: string | undefined;
  if (covered.includes("content-digest")) {
    if (message.body !== undefined) {
      checkContentDigest(singleHeader(message, "content-digest"), message.body);
      bodySha256 = sha256Label(message.body);
    }
  }
  return {
    standard: "rfc9421", keyId, claimedAlgorithm, signature: sig.value.value,
    base: new Uint8Array(Buffer.from(lines.join("\n"), "utf8")),
    covered,
    created, expires, nonce, label: member.key, dateMs: undefined, bodySha256
  };
}

// ---------------------------------------------------------------------------------------------
// draft-cavage-http-signatures-12

interface CavageParams {
  keyId?: string;
  algorithm?: string;
  created?: string;
  expires?: string;
  headers?: string;
  signature?: string;
}

function parseCavageParams(text: string): CavageParams {
  if (text.length === 0 || text.length > MAX_HEADER_VALUE_CHARS) refuse("malformed_signature");
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let pos = 0;
  const skipWs = (): void => { while (text[pos] === " " || text[pos] === "\t") pos += 1; };
  for (let count = 0; ; count += 1) {
    if (count > 16) refuse("malformed_signature");
    skipWs();
    const start = pos;
    while (pos < text.length && /[A-Za-z]/u.test(text[pos] as string)) pos += 1;
    const key = text.slice(start, pos);
    if (key.length === 0 || text[pos] !== "=") refuse("malformed_signature");
    pos += 1;
    let value: string;
    if (text[pos] === '"') {
      pos += 1;
      const end = text.indexOf('"', pos);
      // Cavage strings have no escape syntax. A backslash is refused, not interpreted.
      if (end < 0) refuse("malformed_signature");
      value = text.slice(pos, end);
      if (value.includes("\\")) refuse("malformed_signature");
      pos = end + 1;
    } else {
      const s = pos;
      while (pos < text.length && /[0-9]/u.test(text[pos] as string)) pos += 1;
      value = text.slice(s, pos);
      if (value.length === 0 || value.length > 15) refuse("malformed_signature");
    }
    if (key in out) refuse("malformed_signature");
    if (!["keyId", "algorithm", "created", "expires", "headers", "signature"].includes(key)) refuse("malformed_signature");
    out[key] = value;
    skipWs();
    if (pos >= text.length) break;
    if (text[pos] !== ",") refuse("malformed_signature");
    pos += 1;
  }
  return out as CavageParams;
}

function buildCavage(message: NormalizedMessage): Candidate {
  if (message.kind !== "request") refuse("unsupported_standard");
  assertNoDuplicate(message, "signature");
  const header = message.headers.has("signature") ? singleHeader(message, "signature") : refuse("no_signature");
  const params = parseCavageParams(header);
  const keyId = checkKeyId(params.keyId);
  if (params.signature === undefined || !BASE64.test(params.signature) || params.signature.length % 4 !== 0 || params.signature.length > 4_096) refuse("malformed_signature");
  if (params.algorithm === undefined || params.algorithm.length > 64) refuse("unsupported_algorithm");
  const names = (params.headers ?? "date").split(" ");
  if (names.length === 0 || names.length > 32 || names.some((n) => n.length === 0 || n !== n.toLowerCase())) refuse("malformed_signature");
  if (new Set(names).size !== names.length) refuse("malformed_signature");

  // `created` and `expires` are only trustworthy when the signature covers them as pseudo-headers.
  // Otherwise they sit outside the signed bytes and anyone could edit them.
  const created = params.created !== undefined && names.includes("(created)") ? epochSeconds(params.created) : undefined;
  const expires = params.expires !== undefined && names.includes("(expires)") ? epochSeconds(params.expires) : undefined;
  const lines: string[] = [];
  let dateMs: number | undefined;
  let bodySha256: string | undefined;
  for (const name of names) {
    if (name === "(request-target)") {
      lines.push(`(request-target): ${message.method.toLowerCase()} ${message.query === undefined ? message.path : `${message.path}?${message.query}`}`);
    } else if (name === "(created)") {
      if (created === undefined) refuse("component_unavailable");
      lines.push(`(created): ${params.created}`);
    } else if (name === "(expires)") {
      if (expires === undefined) refuse("component_unavailable");
      lines.push(`(expires): ${params.expires}`);
    } else if (name.startsWith("(") || !HEADER_NAME.test(name)) {
      refuse("unsupported_component");
    } else {
      const value = singleHeader(message, name);
      lines.push(`${name}: ${value}`);
      if (name === "date" && IMF_FIXDATE.test(value)) {
        const ms = Date.parse(value);
        if (Number.isFinite(ms) && new Date(ms).toUTCString() === value) dateMs = ms;
      }
      if (name === "digest" && message.body !== undefined) {
        checkLegacyDigest(value, message.body);
        bodySha256 = sha256Label(message.body);
      }
    }
  }
  return {
    standard: "cavage", keyId, claimedAlgorithm: params.algorithm,
    signature: new Uint8Array(Buffer.from(params.signature, "base64")),
    base: new Uint8Array(Buffer.from(lines.join("\n"), "utf8")),
    covered: names, created, expires, nonce: undefined, label: undefined, dateMs, bodySha256
  };
}

// ---------------------------------------------------------------------------------------------

function claimedAlgorithmAgrees(candidate: Candidate, algorithm: RecommendationHttpSignatureAlgorithm): void {
  const claimed = candidate.claimedAlgorithm;
  if (candidate.standard === "cavage") {
    // `hs2019` leaves the choice to the key. The others name one algorithm and the key has to agree.
    if (claimed === "hs2019") return;
    if (claimed === "rsa-sha256" && algorithm === "rsa-v1_5-sha256") return;
    // rsa-sha1, hmac-sha256, ecdsa-sha256, none and the rest are not accepted.
    return refuse(claimed === "rsa-sha256" ? "algorithm_mismatch" : "unsupported_algorithm");
  }
  if (claimed !== undefined && claimed !== algorithm) refuse("algorithm_mismatch");
}

/**
 * Verifies one HTTP message signature. Resolves with a frozen result and never rejects: every
 * failure, including a throw from the key resolver, comes back as a fixed `reason`. Only an RFC 9421
 * `Signature-Input`/`Signature` pair or a cavage `Signature` header is read, and when `Signature-Input`
 * is present the cavage header is ignored, so one message cannot be tried under both standards.
 */
export async function verifyRecommendationHttpMessageSignature(
  message: RecommendationHttpSignatureMessage,
  policy: RecommendationHttpSignaturePolicy
): Promise<RecommendationHttpSignatureResult> {
  try {
    const p = normalizePolicy(policy);
    const m = normalizeMessage(message);
    const standard: RecommendationHttpSignatureStandard = m.headers.has("signature-input") ? "rfc9421" : "cavage";
    if (!p.standards.has(standard)) refuse("unsupported_standard");
    const candidate = standard === "rfc9421" ? buildRfc9421(m, p) : buildCavage(m);

    assertRequired(candidate.covered, p.required[standard] as readonly string[]);
    if (standard === "rfc9421") {
      if (candidate.created === undefined && p.requireCreated) refuse("missing_created");
      if (candidate.created !== undefined || candidate.expires !== undefined) checkFreshness(p, candidate.created, candidate.expires, undefined);
    } else {
      checkFreshness(p, candidate.created, candidate.expires, candidate.dateMs);
    }
    if (policy.requireBodyDigest === true && candidate.bodySha256 === undefined) refuse("body_not_bound");
    // A replay store only helps when there is a nonce to put in it. If the caller gave us one, a
    // signature without a nonce is refused, otherwise it would skip the store and replay freely.
    if ((policy.requireNonce === true || policy.acceptNonce !== undefined) && candidate.nonce === undefined) refuse("missing_nonce");

    let resolved: RecommendationHttpSignatureResolvedKey | undefined;
    try {
      resolved = await policy.resolveKey({
        keyId: candidate.keyId,
        standard,
        ...(candidate.claimedAlgorithm === undefined ? {} : { claimedAlgorithm: candidate.claimedAlgorithm })
      });
    } catch {
      return refuseResult("key_resolution_failed");
    }
    if (resolved === undefined) refuse("key_not_found");
    const prepared = prepareKey(resolved as RecommendationHttpSignatureResolvedKey, p.algorithms, p.minRsaBits);
    claimedAlgorithmAgrees(candidate, prepared.algorithm);

    if (!verifyPrimitive(prepared, candidate.base, candidate.signature)) refuse("signature_mismatch");

    if (candidate.nonce !== undefined && policy.acceptNonce !== undefined) {
      const fresh = await nonceAccepted(policy.acceptNonce, {
        keyId: candidate.keyId,
        nonce: candidate.nonce,
        ...(candidate.created === undefined ? {} : { created: candidate.created })
      });
      if (!fresh) refuse("replayed");
    }

    const signatureBaseSha256 = sha256Label(candidate.base);
    const result = Object.freeze({
      verified: true as const,
      proofType: "http_message_signature" as const,
      standard,
      keyId: candidate.keyId,
      algorithm: prepared.algorithm,
      ...(candidate.label === undefined ? {} : { label: candidate.label }),
      ...(candidate.created === undefined ? {} : { created: candidate.created }),
      ...(candidate.expires === undefined ? {} : { expires: candidate.expires }),
      ...(candidate.nonce === undefined ? {} : { nonce: candidate.nonce }),
      coveredComponents: Object.freeze([...candidate.covered]),
      bodyBound: candidate.bodySha256 !== undefined,
      signatureBaseSha256,
      ...(candidate.bodySha256 === undefined ? {} : { bodySha256: candidate.bodySha256 }),
      verifiedAt: p.nowIso
    });
    // What an attestation can later vouch for is the body that matched the covered digest, read as JSON.
    // `m.body` is the private copy made in normalizeMessage, the same bytes that were hashed above. It is
    // kept (up to 8 MiB) for as long as the result is reachable, and only parsed if someone attests.
    const checkedBody = candidate.bodySha256 === undefined ? undefined : m.body;
    return registerVerifiedProofResult(result, () => {
      if (checkedBody === undefined) throw new TypeError("No body was bound.");
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(checkedBody));
    });
  } catch (error) {
    return refuseResult(error instanceof Refusal ? error.reason : "invalid_input");
  }
}

function refuseResult(reason: RecommendationHttpSignatureFailure): RecommendationHttpSignatureResult {
  return Object.freeze({ verified: false as const, reason });
}

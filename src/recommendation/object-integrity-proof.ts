import { createHash, verify } from "node:crypto";
import { decodeBase58, importEd25519Multikey } from "./atproto-multikey.js";
import { nonceAccepted } from "./proof-nonce.js";
import { registerVerifiedProofResult } from "./proof-registry.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";

// Verifies a W3C Data Integrity proof made with the `eddsa-jcs-2022` cryptosuite, which is what
// FEP-8b32 (ActivityPub object integrity proofs) recommends. node:crypto only. The key comes from an
// injected resolver: this module never fetches an actor or DID document. Fetching one safely (no
// SSRF, bounded size, redirect policy) and deciding that the key really belongs to the actor are the
// caller's job. Other cryptosuites, proof sets and proof chains are refused, not skipped.
// See docs/proof-verification.md.

export const RECOMMENDATION_OBJECT_INTEGRITY_PROOF_FAILURES = [
  "invalid_input",
  "malformed_document",
  "no_proof",
  "multiple_proofs",
  "malformed_proof",
  "unsupported_cryptosuite",
  "unsupported_proof_field",
  "wrong_proof_purpose",
  "context_mismatch",
  "key_resolution_failed",
  "key_not_found",
  "invalid_key",
  "controller_mismatch",
  "purpose_not_authorized",
  "future_created",
  "proof_too_old",
  "proof_expired",
  "domain_mismatch",
  "challenge_mismatch",
  "missing_nonce",
  "replayed",
  "signature_mismatch"
] as const;
export type RecommendationObjectIntegrityProofFailure = typeof RECOMMENDATION_OBJECT_INTEGRITY_PROOF_FAILURES[number];

export interface RecommendationObjectProofKey {
  /** A `z6Mk...` Ed25519 multikey. */
  publicKeyMultibase: string;
  /** Who the verification method belongs to, as stated by the document it was read from. */
  controller: string;
  /** The verification relationships that document lists the method under, for example `["assertionMethod"]`. */
  relationships: readonly string[];
}

export interface RecommendationObjectProofNonceInfo {
  verificationMethod: string;
  nonce: string;
}

export interface RecommendationObjectIntegrityProofInput {
  /** The secured document, as plain JSON data with a `proof` member. */
  document: unknown;
  /** Caller's clock, RFC 3339. */
  now: string;
  /**
   * The identity the object claims to come from (for FEP-8b32, the owner of the object). The key's
   * controller has to equal it. Without this check anyone could sign an object with their own key and
   * point `verificationMethod` at it.
   */
  expectedController: string;
  /** Finds the key behind a verification method URL or DID URL. No network access should happen inside the verifier's trust. */
  resolveVerificationMethod(verificationMethod: string): RecommendationObjectProofKey | undefined | Promise<RecommendationObjectProofKey | undefined>;
  /** Default `assertionMethod`, which FEP-8b32 requires. */
  proofPurpose?: string;
  /** Refuse a proof whose `created` is older than this. Off by default: signed objects are meant to be checkable later. */
  maxAgeMs?: number;
  /** Default 60 seconds, at most 5 minutes. */
  clockSkewMs?: number;
  /**
   * The `domain` this verification is for, for example the origin of the service that asked for the
   * proof. A proof signed for one domain must not verify for another, so the check fails closed in
   * both directions: a proof that carries a `domain` is refused when this is not given, a given
   * value must equal the proof's exactly, and a proof with no `domain` is refused when one is expected.
   * Refusals are `domain_mismatch`.
   */
  expectedDomain?: string;
  /** The `challenge` this verification issued. Same rules as `expectedDomain`; refusals are `challenge_mismatch`. */
  expectedChallenge?: string;
  /** Refuse a proof with no `nonce` (`missing_nonce`). */
  requireNonce?: boolean;
  /**
   * Called after the signature has verified, never before, so unsigned input cannot fill a store. Return
   * false for a nonce already seen (`replayed`). A throw counts as a refusal. Supplying this implies
   * `requireNonce`, as for HTTP message signatures. Without it a nonce is signed and reported on the
   * result but nothing stops the same proof from being presented again.
   */
  acceptNonce?(info: RecommendationObjectProofNonceInfo): boolean | Promise<boolean>;
}

export interface RecommendationObjectIntegrityProofVerified {
  readonly verified: true;
  readonly proofType: "object_integrity_proof";
  readonly cryptosuite: "eddsa-jcs-2022";
  readonly verificationMethod: string;
  readonly controller: string;
  readonly proofPurpose: string;
  readonly created?: string;
  readonly expires?: string;
  /** The signed `domain`, `challenge` and `nonce`, when the proof had them. A `domain` or `challenge` here has already been matched against the caller's expectation. */
  readonly domain?: string;
  readonly challenge?: string;
  readonly nonce?: string;
  /** The document that was signed: the input without `proof` and with the proof's `@context`, deep-frozen. */
  readonly document: unknown;
  /** The `now` this verification used, RFC 3339. */
  readonly verifiedAt: string;
}

export type RecommendationObjectIntegrityProofResult =
  | RecommendationObjectIntegrityProofVerified
  | { readonly verified: false; readonly reason: RecommendationObjectIntegrityProofFailure };

const MAX_DEPTH = 32;
const MAX_NODES = 100_000;
const MAX_CANONICAL_BYTES = 1_048_576;
const MAX_VM_CHARS = 2_048;
const MAX_PROOF_VALUE_CHARS = 100;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const DEFAULT_CLOCK_SKEW_MS = 60_000;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const PROOF_FIELDS = new Set([
  "@context", "id", "type", "cryptosuite", "verificationMethod", "proofPurpose", "proofValue",
  "created", "expires", "domain", "challenge", "nonce"
]);

class Refusal extends Error {
  constructor(readonly reason: RecommendationObjectIntegrityProofFailure) {
    super(reason);
  }
}

function refuse(reason: RecommendationObjectIntegrityProofFailure): never {
  throw new Refusal(reason);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * RFC 8785 JSON Canonicalization for plain JSON data. Throws on anything that is not I-JSON: lone
 * surrogates, non-finite numbers, undefined, accessors, class instances, sparse arrays, or input
 * deeper than 32 levels, wider than 100,000 values or larger than 1 MiB once serialized. Keys sort by
 * UTF-16 code unit as the RFC requires, numbers use the ECMAScript form JSON.stringify gives.
 */
export function canonicalizeJson(value: unknown): string {
  const budget = { nodes: 0 };
  const text = canonicalizeNode(value, 0, budget);
  if (Buffer.byteLength(text, "utf8") > MAX_CANONICAL_BYTES) throw new TypeError("Document is too large.");
  return text;
}

function canonicalizeString(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new TypeError("Document holds invalid Unicode.");
  return JSON.stringify(value);
}

function canonicalizeNode(value: unknown, depth: number, budget: { nodes: number }): string {
  if (depth > MAX_DEPTH || (budget.nodes += 1) > MAX_NODES) throw new TypeError("Document is too deep or too large.");
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return canonicalizeString(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Document holds a number JSON cannot carry.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined || !("value" in descriptor)) throw new TypeError("Document holds a sparse array or accessor.");
      parts.push(canonicalizeNode(descriptor.value, depth + 1, budget));
    }
    return `[${parts.join(",")}]`;
  }
  if (isPlainRecord(value)) {
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) throw new TypeError("Document holds an accessor property.");
      parts.push(`${canonicalizeString(key)}:${canonicalizeNode(descriptor.value, depth + 1, budget)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError("Document holds a value that is not plain JSON.");
}

// Plain assignment would turn an own "__proto__" key into a prototype change. defineProperty keeps it data.
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function deepFreezeClone(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(deepFreezeClone));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) Object.defineProperty(out, key, { value: deepFreezeClone(value[key]), enumerable: true, writable: false, configurable: false });
    return Object.freeze(out);
  }
  return value;
}

function contextList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function timestamp(value: unknown, reason: RecommendationObjectIntegrityProofFailure): number {
  try {
    return Date.parse(normalizeStrictRfc3339Timestamp(value, "Invalid timestamp."));
  } catch {
    return refuse(reason);
  }
}

function checkedText(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || CONTROL.test(value)) return refuse("malformed_proof");
  return value;
}

// A caller's expected domain or challenge. Absent stays absent, anything else has to be usable text.
function expectation(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_VM_CHARS || CONTROL.test(value)) return refuse("invalid_input");
  return value;
}

// A proof's own `domain`, `challenge` or `nonce`: absent, or one bounded string. Arrays and other types are not compared, so they are refused.
function signedText(value: unknown): string | undefined {
  return value === undefined ? undefined : checkedText(value, MAX_VM_CHARS);
}

/**
 * Verifies the one `eddsa-jcs-2022` Data Integrity proof on a document. Resolves with a frozen result
 * and never rejects: every failure, including a throw from the resolver, is a fixed `reason`. A
 * `verified: true` result says the document is unchanged since the holder of that key signed it, and
 * that the key's controller is the identity you expected. It does not say the object is true, new, or
 * not since deleted, and it does not tell you the key is current.
 */
export async function verifyRecommendationObjectIntegrityProof(
  input: RecommendationObjectIntegrityProofInput
): Promise<RecommendationObjectIntegrityProofResult> {
  try {
    if (input === null || typeof input !== "object" || typeof input.resolveVerificationMethod !== "function") refuse("invalid_input");
    let nowIso: string;
    try {
      nowIso = normalizeStrictRfc3339Timestamp(input.now, "Invalid clock.");
    } catch {
      return refuseResult("invalid_input");
    }
    const nowMs = Date.parse(nowIso);
    const expectedController = typeof input.expectedController === "string" && input.expectedController.length > 0 && input.expectedController.length <= MAX_VM_CHARS && !CONTROL.test(input.expectedController)
      ? input.expectedController
      : refuse("invalid_input");
    const purpose = input.proofPurpose ?? "assertionMethod";
    if (typeof purpose !== "string" || purpose.length === 0 || purpose.length > 64 || CONTROL.test(purpose)) refuse("invalid_input");
    const skewMs = input.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
    if (!Number.isSafeInteger(skewMs) || skewMs < 0 || skewMs > MAX_CLOCK_SKEW_MS) refuse("invalid_input");
    if (input.maxAgeMs !== undefined && (!Number.isSafeInteger(input.maxAgeMs) || input.maxAgeMs < 1)) refuse("invalid_input");
    const expectedDomain = expectation(input.expectedDomain);
    const expectedChallenge = expectation(input.expectedChallenge);
    if (input.acceptNonce !== undefined && typeof input.acceptNonce !== "function") refuse("invalid_input");

    // Work from a private copy. Canonicalizing first rejects getters and non-JSON values, and parsing the
    // result gives data that the caller (or the resolver, while this awaits) cannot change underneath us.
    let secured: Record<string, unknown>;
    try {
      const copy: unknown = JSON.parse(canonicalizeJson(input.document));
      if (!isPlainRecord(copy)) return refuseResult("malformed_document");
      secured = copy;
    } catch {
      return refuseResult("malformed_document");
    }
    if (!("proof" in secured)) refuse("no_proof");
    const proof = secured.proof;
    // Proof sets and chains are a different verification algorithm. Refuse them instead of checking one member.
    if (Array.isArray(proof)) refuse("multiple_proofs");
    if (!isPlainRecord(proof)) refuse("malformed_proof");
    const p = proof as Record<string, unknown>;
    for (const key of Object.keys(p)) if (!PROOF_FIELDS.has(key)) refuse("unsupported_proof_field");

    if (p.type !== "DataIntegrityProof") refuse("malformed_proof");
    if (p.cryptosuite !== "eddsa-jcs-2022") refuse("unsupported_cryptosuite");
    const verificationMethod = checkedText(p.verificationMethod, MAX_VM_CHARS);
    if (!/^(?:https?:\/\/|did:)/u.test(verificationMethod)) refuse("malformed_proof");
    if (p.proofPurpose !== purpose) refuse("wrong_proof_purpose");
    const proofValue = checkedText(p.proofValue, MAX_PROOF_VALUE_CHARS);
    if (!proofValue.startsWith("z")) refuse("malformed_proof");
    let signature: Uint8Array;
    try {
      signature = decodeBase58(proofValue.slice(1));
    } catch {
      return refuseResult("malformed_proof");
    }
    if (signature.length !== 64) refuse("malformed_proof");

    // Domain and challenge scope a proof to one audience and one request. Both are signed, so a proof
    // made for somewhere else is genuine and would verify here unless it is compared with what this
    // caller expects. Anything that cannot be compared is refused instead of passed.
    const domain = signedText(p.domain);
    const challenge = signedText(p.challenge);
    const nonce = signedText(p.nonce);
    if (domain !== expectedDomain) refuse("domain_mismatch");
    if (challenge !== expectedChallenge) refuse("challenge_mismatch");
    if ((input.requireNonce === true || input.acceptNonce !== undefined) && nonce === undefined) refuse("missing_nonce");

    let createdMs: number | undefined;
    if (p.created !== undefined) createdMs = timestamp(p.created, "malformed_proof");
    let expiresMs: number | undefined;
    if (p.expires !== undefined) expiresMs = timestamp(p.expires, "malformed_proof");
    if (createdMs !== undefined) {
      if (createdMs > nowMs + skewMs) refuse("future_created");
      if (input.maxAgeMs !== undefined && nowMs - createdMs > input.maxAgeMs + skewMs) refuse("proof_too_old");
    } else if (input.maxAgeMs !== undefined) {
      // An age limit that cannot be checked is a refusal, not a pass.
      refuse("proof_too_old");
    }
    if (expiresMs !== undefined && expiresMs <= nowMs - skewMs) refuse("proof_expired");

    // Step per the cryptosuite: unsecured document is the input without `proof`, and with the
    // proof's @context if it has one, which the secured document's context has to start with.
    const unsecured: Record<string, unknown> = {};
    for (const key of Object.keys(secured)) if (key !== "proof") setOwn(unsecured, key, secured[key]);
    if ("@context" in p) {
      const docContext = contextList(secured["@context"]);
      const proofContext = contextList(p["@context"]);
      if (!("@context" in secured) || proofContext.length > docContext.length) refuse("context_mismatch");
      for (let i = 0; i < proofContext.length; i += 1) {
        if (canonicalizeJson(docContext[i]) !== canonicalizeJson(proofContext[i])) refuse("context_mismatch");
      }
      setOwn(unsecured, "@context", p["@context"]);
    }

    const proofConfig: Record<string, unknown> = {};
    for (const key of Object.keys(p)) if (key !== "proofValue") setOwn(proofConfig, key, p[key]);
    let hashData: Buffer;
    try {
      hashData = Buffer.concat([
        createHash("sha256").update(canonicalizeJson(proofConfig), "utf8").digest(),
        createHash("sha256").update(canonicalizeJson(unsecured), "utf8").digest()
      ]);
    } catch {
      return refuseResult("malformed_document");
    }

    let resolved: RecommendationObjectProofKey | undefined;
    try {
      resolved = await input.resolveVerificationMethod(verificationMethod);
    } catch {
      return refuseResult("key_resolution_failed");
    }
    if (resolved === undefined) refuse("key_not_found");
    const key = resolved as RecommendationObjectProofKey;
    if (key === null || typeof key !== "object" || typeof key.controller !== "string" || !Array.isArray(key.relationships)) refuse("invalid_key");
    if (key.controller !== expectedController) refuse("controller_mismatch");
    if (!key.relationships.includes(purpose)) refuse("purpose_not_authorized");
    let publicKey;
    try {
      publicKey = importEd25519Multikey(key.publicKeyMultibase);
    } catch {
      return refuseResult("invalid_key");
    }
    let valid = false;
    try {
      valid = verify(null, hashData, publicKey, signature);
    } catch {
      valid = false;
    }
    if (!valid) refuse("signature_mismatch");

    if (nonce !== undefined && input.acceptNonce !== undefined) {
      if (!(await nonceAccepted(input.acceptNonce, { verificationMethod, nonce }))) refuse("replayed");
    }

    const signedDocument = deepFreezeClone(unsecured);
    return registerVerifiedProofResult(Object.freeze({
      verified: true as const,
      proofType: "object_integrity_proof" as const,
      cryptosuite: "eddsa-jcs-2022" as const,
      verificationMethod,
      controller: key.controller,
      proofPurpose: purpose,
      ...(typeof p.created === "string" ? { created: p.created } : {}),
      ...(typeof p.expires === "string" ? { expires: p.expires } : {}),
      ...(domain === undefined ? {} : { domain }),
      ...(challenge === undefined ? {} : { challenge }),
      ...(nonce === undefined ? {} : { nonce }),
      document: signedDocument,
      verifiedAt: nowIso
    }), () => signedDocument);
  } catch (error) {
    return refuseResult(error instanceof Refusal ? error.reason : "invalid_input");
  }
}

function refuseResult(reason: RecommendationObjectIntegrityProofFailure): RecommendationObjectIntegrityProofResult {
  return Object.freeze({ verified: false as const, reason });
}

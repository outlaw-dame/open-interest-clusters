// A small, injectable crypto surface for code that must run on more than one platform.
//
// What lives here: the types a provider implements, the error it throws, and `guardCryptoProvider`,
// which wraps any provider so that a throw, a wrong-shaped answer or an unsupported algorithm comes out
// as a refusal and never as an accidental "valid". This file imports nothing from the platform, so a
// bundler for a browser has nothing to resolve. The Node and WebCrypto providers are in sibling files.

export type CryptoHashAlgorithm = "sha-256" | "sha-384" | "sha-512";
export type CryptoEcdsaCurve = "p256" | "p384" | "secp256k1";

/**
 * A signature scheme, spelled out so a provider never has to guess. ECDSA signatures are the fixed-width
 * `r || s` form (IEEE P1363, what JWS and HTTP signatures use), not ASN.1 DER.
 */
export type CryptoSignatureAlgorithm =
  | { readonly name: "ed25519" }
  | { readonly name: "ecdsa"; readonly curve: CryptoEcdsaCurve; readonly hash: CryptoHashAlgorithm }
  | { readonly name: "rsa-pkcs1-v1_5"; readonly hash: CryptoHashAlgorithm }
  | { readonly name: "rsa-pss"; readonly hash: CryptoHashAlgorithm; readonly saltLength: number };

/** A public key to import. Private keys are never accepted, in any format. */
export type CryptoPublicKeyInput =
  | { readonly format: "pem"; readonly pem: string }
  | { readonly format: "spki"; readonly der: Uint8Array }
  | { readonly format: "jwk"; readonly jwk: Readonly<Record<string, unknown>> }
  /** A key object the provider's own platform made (a Node `KeyObject`, a `CryptoKey`). Offered only if `isNativeKey` said yes. */
  | { readonly format: "native"; readonly key: unknown };

/** What a provider tells the caller about an imported key. The key material itself stays inside the provider. */
export interface CryptoPublicKey {
  readonly type: "ed25519" | "ec" | "rsa";
  readonly curve?: CryptoEcdsaCurve;
  readonly modulusBits?: number;
}

export type CryptoMaybePromise<T> = T | PromiseLike<T>;

export interface CryptoProvider {
  /** A short label for diagnostics. Never put key material or input in it. */
  readonly id: string;
  /** Whether this provider can verify the scheme. A claim about the provider, checked again when the key is imported. */
  supportsSignature(algorithm: CryptoSignatureAlgorithm): boolean;
  digest(algorithm: CryptoHashAlgorithm, data: Uint8Array): CryptoMaybePromise<Uint8Array>;
  /** Throws a `CryptoProviderError` for a key that is malformed, private, or of a type the provider cannot use. */
  importPublicKey(input: CryptoPublicKeyInput): CryptoMaybePromise<CryptoPublicKey>;
  /** Resolves true only for a valid signature. Anything else, including a thrown error, means no. */
  verifySignature(algorithm: CryptoSignatureAlgorithm, key: CryptoPublicKey, data: Uint8Array, signature: Uint8Array): CryptoMaybePromise<boolean>;
  /** Cryptographically secure random bytes. */
  randomBytes(length: number): Uint8Array;
  /** Equality that does not stop at the first differing byte. Only called with equal lengths. */
  timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  /** Optional. True for the platform's own key objects, so they can be passed as `{ format: "native" }`. */
  isNativeKey?(value: unknown): boolean;
}

export type CryptoProviderErrorCode = "unsupported" | "invalid_key" | "invalid_input" | "provider_failure" | "unavailable" | "timeout";

const ERROR_MESSAGES: Record<CryptoProviderErrorCode, string> = {
  unsupported: "The crypto provider does not support this operation.",
  invalid_key: "The public key could not be used.",
  invalid_input: "The crypto provider was given invalid input.",
  provider_failure: "The crypto provider failed.",
  unavailable: "No crypto provider is available on this platform.",
  timeout: "The crypto provider did not answer in time."
};

/** Fixed messages only: neither keys, data nor the underlying platform error text are ever copied in. */
export class CryptoProviderError extends Error {
  readonly code: CryptoProviderErrorCode;
  constructor(code: CryptoProviderErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "CryptoProviderError";
    this.code = code;
  }
}

const HASH_BYTES: Readonly<Record<CryptoHashAlgorithm, number>> = { "sha-256": 32, "sha-384": 48, "sha-512": 64 };
const CURVES: readonly CryptoEcdsaCurve[] = ["p256", "p384", "secp256k1"];
const MAX_SALT_LENGTH = 1024;
const MAX_KEY_BYTES = 16_384;
const MAX_JWK_MEMBERS = 32;
const MAX_JWK_STRING = 8_192;
const MAX_JWK_ARRAY = 16;
const MAX_RANDOM_BYTES = 65_536;
const MIN_RSA_BITS = 256;
const MAX_RSA_BITS = 16_384;
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k", "oth"] as const;
const PUBLIC_PEM_HEADER = /^\s*-----BEGIN PUBLIC KEY-----/u;

function isHash(value: unknown): value is CryptoHashAlgorithm {
  return typeof value === "string" && Object.hasOwn(HASH_BYTES, value);
}

/** Returns a frozen copy of a well-formed algorithm, or undefined. Used so a provider never sees a caller's mutable object. */
export function normalizeCryptoSignatureAlgorithm(value: unknown): CryptoSignatureAlgorithm | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  switch (v.name) {
    case "ed25519":
      return Object.freeze({ name: "ed25519" as const });
    case "ecdsa":
      return CURVES.includes(v.curve as CryptoEcdsaCurve) && isHash(v.hash)
        ? Object.freeze({ name: "ecdsa" as const, curve: v.curve as CryptoEcdsaCurve, hash: v.hash })
        : undefined;
    case "rsa-pkcs1-v1_5":
      return isHash(v.hash) ? Object.freeze({ name: "rsa-pkcs1-v1_5" as const, hash: v.hash }) : undefined;
    case "rsa-pss":
      return isHash(v.hash) && Number.isSafeInteger(v.saltLength) && (v.saltLength as number) >= 0 && (v.saltLength as number) <= MAX_SALT_LENGTH
        ? Object.freeze({ name: "rsa-pss" as const, hash: v.hash, saltLength: v.saltLength as number })
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The DER bytes of a PEM that is exactly one `PUBLIC KEY` block: nothing before it but blanks, nothing
 * after it but blanks, only base64 inside. A second block, a private key or trailing text is refused, so
 * every provider reads the same text as the same key (OpenSSL alone would skip what follows the first block).
 */
export function decodePublicKeyPem(pem: string): Uint8Array {
  const match = /^\s*-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----\s*$/u.exec(pem);
  if (match === null) throw new CryptoProviderError("invalid_key");
  const body = (match[1] as string).replace(/\s+/gu, "");
  if (body.length === 0 || body.length % 4 !== 0) throw new CryptoProviderError("invalid_key");
  try {
    return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    throw new CryptoProviderError("invalid_key");
  }
}

/** A short array of short strings, copied as it is read. Holes and anything else are refused: `every` would skip a hole, an index loop does not. */
function copyStringList(list: readonly unknown[]): string[] {
  // Read once: a Proxy can answer a different length on every read.
  const length = list.length;
  if (length > MAX_JWK_ARRAY) throw new CryptoProviderError("invalid_key");
  const out: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const item = list[index];
    if (typeof item !== "string" || item.length > MAX_JWK_STRING) throw new CryptoProviderError("invalid_key");
    out.push(item);
  }
  return out;
}

/** Copies and checks a key input. Throws `invalid_key` for anything that is not plainly a public key. */
export function snapshotCryptoPublicKeyInput(input: unknown): CryptoPublicKeyInput {
  if (input === null || typeof input !== "object") throw new CryptoProviderError("invalid_key");
  const v = input as Record<string, unknown>;
  switch (v.format) {
    case "pem":
      if (typeof v.pem !== "string" || v.pem.length > MAX_KEY_BYTES || !PUBLIC_PEM_HEADER.test(v.pem)) throw new CryptoProviderError("invalid_key");
      return Object.freeze({ format: "pem" as const, pem: v.pem });
    case "spki":
      if (!(v.der instanceof Uint8Array) || v.der.length === 0 || v.der.length > MAX_KEY_BYTES) throw new CryptoProviderError("invalid_key");
      return Object.freeze({ format: "spki" as const, der: v.der.slice() });
    case "jwk": {
      const source = v.jwk;
      if (source === null || typeof source !== "object" || Array.isArray(source)) throw new CryptoProviderError("invalid_key");
      // A JWK with any private or secret member is not a public key, whatever else it says.
      for (const member of PRIVATE_JWK_MEMBERS) if (member in (source as object)) throw new CryptoProviderError("invalid_key");
      const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const entries = Object.entries(source as Record<string, unknown>);
      if (entries.length > MAX_JWK_MEMBERS) throw new CryptoProviderError("invalid_key");
      for (const [name, member] of entries) {
        if (typeof member === "string") {
          if (member.length > MAX_JWK_STRING) throw new CryptoProviderError("invalid_key");
          copy[name] = member;
        } else if (typeof member === "boolean" || (typeof member === "number" && Number.isFinite(member))) {
          copy[name] = member;
        } else if (Array.isArray(member)) {
          copy[name] = copyStringList(member);
        } else {
          throw new CryptoProviderError("invalid_key");
        }
      }
      return Object.freeze({ format: "jwk" as const, jwk: Object.freeze({ ...copy }) });
    }
    case "native":
      return Object.freeze({ format: "native" as const, key: v.key });
    default:
      throw new CryptoProviderError("invalid_key");
  }
}

function describedKey(value: unknown): CryptoPublicKey | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (v.type === "ed25519") return Object.freeze({ type: "ed25519" as const });
  if (v.type === "ec") {
    return CURVES.includes(v.curve as CryptoEcdsaCurve) ? Object.freeze({ type: "ec" as const, curve: v.curve as CryptoEcdsaCurve }) : undefined;
  }
  if (v.type === "rsa") {
    const bits = v.modulusBits;
    return Number.isSafeInteger(bits) && (bits as number) >= MIN_RSA_BITS && (bits as number) <= MAX_RSA_BITS
      ? Object.freeze({ type: "rsa" as const, modulusBits: bits as number })
      : undefined;
  }
  return undefined;
}

function keyMatchesAlgorithm(key: CryptoPublicKey, algorithm: CryptoSignatureAlgorithm): boolean {
  switch (algorithm.name) {
    case "ed25519": return key.type === "ed25519";
    case "ecdsa": return key.type === "ec" && key.curve === algorithm.curve;
    default: return key.type === "rsa";
  }
}

const guarded = new WeakSet<object>();

/**
 * Wraps a provider so the caller can rely on it. Method references and the id are captured now, so
 * changing the provider object later has no effect. Inputs are copied before the provider sees them and
 * before any await. A provider that throws, answers with the wrong shape or length, or hands back a key
 * it did not import is turned into a refusal: `verifySignature` returns false, the others throw a
 * `CryptoProviderError`. Wrapping an already guarded provider returns it unchanged.
 */
export function guardCryptoProvider(provider: CryptoProvider): CryptoProvider {
  if (provider === null || typeof provider !== "object") throw new CryptoProviderError("invalid_input");
  if (guarded.has(provider)) return provider;
  const p = provider as unknown as Record<string, unknown>;
  for (const method of ["supportsSignature", "digest", "importPublicKey", "verifySignature", "randomBytes", "timingSafeEqual"]) {
    if (typeof p[method] !== "function") throw new CryptoProviderError("invalid_input");
  }
  const raw = provider;
  const supports = raw.supportsSignature.bind(raw);
  const digest = raw.digest.bind(raw);
  const importKey = raw.importPublicKey.bind(raw);
  const verify = raw.verifySignature.bind(raw);
  const random = raw.randomBytes.bind(raw);
  const equal = raw.timingSafeEqual.bind(raw);
  const native = typeof raw.isNativeKey === "function" ? raw.isNativeKey.bind(raw) : undefined;
  const id = typeof raw.id === "string" ? raw.id.slice(0, 64) : "unnamed";
  // Maps the key description handed to callers back to what the provider returned, so only keys this
  // provider imported can be verified with.
  const issued = new WeakMap<object, CryptoPublicKey>();

  const supportsSafely = (algorithm: CryptoSignatureAlgorithm): boolean => {
    try {
      return supports(algorithm) === true;
    } catch {
      return false;
    }
  };

  const wrapper: CryptoProvider = {
    id,
    supportsSignature(algorithm) {
      const normalized = normalizeCryptoSignatureAlgorithm(algorithm);
      return normalized !== undefined && supportsSafely(normalized);
    },
    async digest(algorithm, data) {
      if (!isHash(algorithm) || !(data instanceof Uint8Array)) throw new CryptoProviderError("invalid_input");
      const input = data.slice();
      let out: unknown;
      try {
        out = await digest(algorithm, input);
      } catch {
        throw new CryptoProviderError("provider_failure");
      }
      if (!(out instanceof Uint8Array) || out.length !== HASH_BYTES[algorithm]) throw new CryptoProviderError("provider_failure");
      return out.slice();
    },
    async importPublicKey(input) {
      const snapshot = snapshotCryptoPublicKeyInput(input);
      if (snapshot.format === "native" && (native === undefined || !safeNative(native, snapshot.key))) throw new CryptoProviderError("invalid_key");
      let imported: unknown;
      try {
        imported = await importKey(snapshot);
      } catch (error) {
        throw new CryptoProviderError(error instanceof CryptoProviderError && error.code !== "provider_failure" && error.code !== "invalid_input" ? error.code : "invalid_key");
      }
      const description = describedKey(imported);
      if (description === undefined) throw new CryptoProviderError("provider_failure");
      issued.set(description, imported as CryptoPublicKey);
      return description;
    },
    async verifySignature(algorithm, key, data, signature) {
      const normalized = normalizeCryptoSignatureAlgorithm(algorithm);
      if (normalized === undefined || key === null || typeof key !== "object" || !(data instanceof Uint8Array) || !(signature instanceof Uint8Array)) return false;
      const inner = issued.get(key);
      if (inner === undefined || !keyMatchesAlgorithm(key, normalized) || !supportsSafely(normalized)) return false;
      const dataCopy = data.slice();
      const signatureCopy = signature.slice();
      try {
        return (await verify(normalized, inner, dataCopy, signatureCopy)) === true;
      } catch {
        return false;
      }
    },
    randomBytes(length) {
      if (!Number.isSafeInteger(length) || length < 1 || length > MAX_RANDOM_BYTES) throw new CryptoProviderError("invalid_input");
      let out: unknown;
      try {
        out = random(length);
      } catch {
        throw new CryptoProviderError("provider_failure");
      }
      // A provider that returns nothing, the wrong amount, or a run of zeros long enough that chance cannot explain it is broken.
      if (!(out instanceof Uint8Array) || out.length !== length || (length >= 16 && out.every((byte) => byte === 0))) throw new CryptoProviderError("provider_failure");
      return out.slice();
    },
    timingSafeEqual(a, b) {
      if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
      try {
        return equal(a.slice(), b.slice()) === true;
      } catch {
        return false;
      }
    },
    isNativeKey(value) {
      return native !== undefined && safeNative(native, value);
    }
  };
  guarded.add(wrapper);
  return Object.freeze(wrapper);
}

function safeNative(native: (value: unknown) => boolean, value: unknown): boolean {
  try {
    return native(value) === true;
  } catch {
    return false;
  }
}

/** How long one provider call may take before it is given up on, unless the caller says otherwise. Hashing and verifying take milliseconds; this leaves room for a provider that crosses a process or the network. */
export const DEFAULT_CRYPTO_TIMEOUT_MS = 10_000;
/** The longest a caller may ask for. */
export const MAX_CRYPTO_TIMEOUT_MS = 60_000;

/**
 * Runs one provider call and gives up on it after `timeoutMs`. A call that never settles, or settles
 * late, cannot move the caller on: the result of a late call is dropped, and so is its error. The timer
 * is cleared as soon as the call settles, so nothing is left running.
 */
function settleWithin<T>(run: () => CryptoMaybePromise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      finished = true;
      reject(new CryptoProviderError("timeout"));
    }, timeoutMs);
    const settle = (action: () => void): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      action();
    };
    try {
      Promise.resolve(run()).then((value) => settle(() => resolve(value)), (error: unknown) => settle(() => reject(error)));
    } catch (error) {
      settle(() => reject(error));
    }
  });
}

/**
 * Wraps a provider (pass one that `guardCryptoProvider` returned) so that `digest`, `importPublicKey` and
 * `verifySignature` reject with `CryptoProviderError("timeout")` when they take longer than `timeoutMs`.
 * It cannot stop the work, because a provider gives no way to cancel it. It only stops waiting, and
 * whatever the provider returns afterwards is thrown away. A provider that loops forever without ever
 * yielding cannot be interrupted from JavaScript, and no timeout helps with that.
 */
export function withCryptoTimeout(provider: CryptoProvider, timeoutMs: number): CryptoProvider {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CRYPTO_TIMEOUT_MS) throw new CryptoProviderError("invalid_input");
  const bounded: CryptoProvider = {
    id: provider.id,
    supportsSignature: (algorithm) => provider.supportsSignature(algorithm),
    digest: (algorithm, data) => settleWithin(() => provider.digest(algorithm, data), timeoutMs),
    importPublicKey: (input) => settleWithin(() => provider.importPublicKey(input), timeoutMs),
    verifySignature: (algorithm, key, data, signature) => settleWithin(() => provider.verifySignature(algorithm, key, data, signature), timeoutMs),
    randomBytes: (length) => provider.randomBytes(length),
    timingSafeEqual: (a, b) => provider.timingSafeEqual(a, b),
    ...(provider.isNativeKey === undefined ? {} : { isNativeKey: (value: unknown) => (provider.isNativeKey as (value: unknown) => boolean)(value) })
  };
  return Object.freeze(bounded);
}

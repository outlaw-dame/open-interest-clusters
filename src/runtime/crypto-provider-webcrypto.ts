import { timingSafeEqualBytes } from "./sync-crypto.js";
import {
  CryptoProviderError,
  decodePublicKeyPem,
  guardCryptoProvider,
  type CryptoEcdsaCurve,
  type CryptoHashAlgorithm,
  type CryptoProvider,
  type CryptoPublicKey,
  type CryptoPublicKeyInput,
  type CryptoSignatureAlgorithm
} from "./crypto-provider.js";

// A provider on the Web Crypto API (`crypto.subtle`), for browsers, workers, Deno, Bun and Node 20+.
// It reads nothing from the platform at import time and has no module imports besides this package's own.
//
// Not covered, because Web Crypto has no such primitive: secp256k1. The provider says so in
// `supportsSignature`. A secp256k1 key is still described when imported (so the caller sees the same key
// type as from the Node provider), but it can never verify anything here.
// Ed25519 depends on the runtime. Current Node, Deno and Bun have it; for browsers see docs/crypto-provider.md.

const HASH_NAMES: Record<CryptoHashAlgorithm, string> = { "sha-256": "SHA-256", "sha-384": "SHA-384", "sha-512": "SHA-512" };
const NAMED_CURVES: Partial<Record<CryptoEcdsaCurve, string>> = { p256: "P-256", p384: "P-384" };
const JWK_CURVES: Readonly<Record<string, CryptoEcdsaCurve>> = { "P-256": "p256", "P-384": "p384", secp256k1: "secp256k1" };

export interface WebCryptoProviderOptions {
  /** The Web Crypto object to use. Defaults to `globalThis.crypto`. */
  crypto?: Crypto;
}

// --- A small DER reader, only as much as an SPKI public key needs ---------------------------------

interface Tlv { tag: number; start: number; end: number }

function readTlv(bytes: Uint8Array, offset: number): Tlv {
  if (offset + 2 > bytes.length) throw new CryptoProviderError("invalid_key");
  const tag = bytes[offset] as number;
  let length = bytes[offset + 1] as number;
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 3 || start + count > bytes.length) throw new CryptoProviderError("invalid_key");
    // DER wants the shortest form: no long form for a length under 128, no leading zero in the length bytes.
    // Node refuses anything else, so this keeps both providers reading the same bytes as the same key.
    if (bytes[start] === 0) throw new CryptoProviderError("invalid_key");
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + (bytes[start + i] as number);
    if (length < 0x80) throw new CryptoProviderError("invalid_key");
    start += count;
  }
  const end = start + length;
  if (end > bytes.length) throw new CryptoProviderError("invalid_key");
  return { tag, start, end };
}

function bytesEqual(bytes: Uint8Array, start: number, end: number, expected: readonly number[]): boolean {
  return end - start === expected.length && expected.every((value, index) => bytes[start + index] === value);
}

const OID_ED25519 = [0x2b, 0x65, 0x70];
const OID_EC_PUBLIC_KEY = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_P256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_P384 = [0x2b, 0x81, 0x04, 0x00, 0x22];
const OID_SECP256K1 = [0x2b, 0x81, 0x04, 0x00, 0x0a];
const OID_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

function bitLength(bytes: Uint8Array, start: number, end: number): number {
  let from = start;
  while (from < end && bytes[from] === 0) from += 1;
  if (from === end) return 0;
  return (end - from - 1) * 8 + (32 - Math.clz32(bytes[from] as number));
}

/** Reads the key type out of an SubjectPublicKeyInfo. Anything that is not exactly a public key of a known type is refused. */
function describeSpki(der: Uint8Array): CryptoPublicKey {
  const outer = readTlv(der, 0);
  if (outer.tag !== 0x30 || outer.end !== der.length) throw new CryptoProviderError("invalid_key");
  const algorithm = readTlv(der, outer.start);
  if (algorithm.tag !== 0x30) throw new CryptoProviderError("invalid_key");
  const oid = readTlv(der, algorithm.start);
  if (oid.tag !== 0x06) throw new CryptoProviderError("invalid_key");
  const bits = readTlv(der, algorithm.end);
  if (bits.tag !== 0x03 || bits.end !== outer.end || bits.end - bits.start < 2 || der[bits.start] !== 0) throw new CryptoProviderError("invalid_key");

  if (bytesEqual(der, oid.start, oid.end, OID_ED25519)) {
    if (oid.end !== algorithm.end) throw new CryptoProviderError("invalid_key");
    return { type: "ed25519" };
  }
  if (bytesEqual(der, oid.start, oid.end, OID_EC_PUBLIC_KEY)) {
    const curve = readTlv(der, oid.end);
    if (curve.tag !== 0x06 || curve.end !== algorithm.end) throw new CryptoProviderError("invalid_key");
    if (bytesEqual(der, curve.start, curve.end, OID_P256)) return { type: "ec", curve: "p256" };
    if (bytesEqual(der, curve.start, curve.end, OID_P384)) return { type: "ec", curve: "p384" };
    if (bytesEqual(der, curve.start, curve.end, OID_SECP256K1)) return { type: "ec", curve: "secp256k1" };
    throw new CryptoProviderError("invalid_key");
  }
  if (bytesEqual(der, oid.start, oid.end, OID_RSA)) {
    const params = readTlv(der, oid.end);
    if (params.tag !== 0x05 || params.end !== algorithm.end) throw new CryptoProviderError("invalid_key");
    const key = readTlv(der, bits.start + 1);
    if (key.tag !== 0x30 || key.end !== bits.end) throw new CryptoProviderError("invalid_key");
    const modulus = readTlv(der, key.start);
    if (modulus.tag !== 0x02) throw new CryptoProviderError("invalid_key");
    return { type: "rsa", modulusBits: bitLength(der, modulus.start, modulus.end) };
  }
  throw new CryptoProviderError("invalid_key");
}

function base64UrlBitLength(value: unknown): number {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new CryptoProviderError("invalid_key");
  const text = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const raw = atob(text.padEnd(Math.ceil(text.length / 4) * 4, "="));
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  return bitLength(bytes, 0, bytes.length);
}

function describeJwk(jwk: Readonly<Record<string, unknown>>): CryptoPublicKey {
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return { type: "ed25519" };
  if (jwk.kty === "EC") {
    const curve = typeof jwk.crv === "string" ? JWK_CURVES[jwk.crv] : undefined;
    if (curve !== undefined) return { type: "ec", curve };
  }
  if (jwk.kty === "RSA") return { type: "rsa", modulusBits: base64UrlBitLength(jwk.n) };
  throw new CryptoProviderError("invalid_key");
}

// --- The provider ---------------------------------------------------------------------------------

interface Material {
  format: "spki" | "jwk";
  der?: Uint8Array;
  jwk?: Record<string, unknown>;
  info: CryptoPublicKey;
  /** CryptoKeys by the exact import parameters, so each is built once. */
  imported: Map<string, Promise<CryptoKey>>;
}

function importParams(info: CryptoPublicKey, hash: CryptoHashAlgorithm, scheme: "rsa-pkcs1-v1_5" | "rsa-pss" | "other"): { key: string; algorithm: Record<string, unknown> } {
  if (info.type === "ed25519") return { key: "ed25519", algorithm: { name: "Ed25519" } };
  if (info.type === "ec") return { key: `ecdsa-${info.curve}`, algorithm: { name: "ECDSA", namedCurve: NAMED_CURVES[info.curve as CryptoEcdsaCurve] } };
  const name = scheme === "rsa-pss" ? "RSA-PSS" : "RSASSA-PKCS1-v1_5";
  return { key: `${name}-${hash}`, algorithm: { name, hash: HASH_NAMES[hash] } };
}

function buildWebCryptoProvider(webCrypto: Crypto): CryptoProvider {
  const subtle = webCrypto.subtle;
  const materials = new WeakMap<object, Material>();

  const cryptoKeyFor = (material: Material, algorithm: Record<string, unknown>, cacheKey: string): Promise<CryptoKey> => {
    let pending = material.imported.get(cacheKey);
    if (pending === undefined) {
      const source = material.format === "spki"
        ? subtle.importKey("spki", (material.der as Uint8Array).slice() as BufferSource, algorithm as never, false, ["verify"])
        // `alg`, `use`, `key_ops` and `ext` are advisory and can disagree with the scheme the caller chose, so they are dropped.
        : subtle.importKey("jwk", stripAdvisory(material.jwk as Record<string, unknown>) as JsonWebKey, algorithm as never, false, ["verify"]);
      pending = source;
      material.imported.set(cacheKey, pending);
      // A failed import must not be cached forever.
      pending.catch(() => material.imported.delete(cacheKey));
    }
    return pending;
  };

  return {
    id: "webcrypto",
    supportsSignature(algorithm: CryptoSignatureAlgorithm): boolean {
      if (typeof subtle?.verify !== "function") return false;
      return algorithm.name !== "ecdsa" || algorithm.curve !== "secp256k1";
    },
    async digest(algorithm, data) {
      return new Uint8Array(await subtle.digest(HASH_NAMES[algorithm], data as BufferSource));
    },
    async importPublicKey(input: CryptoPublicKeyInput) {
      let material: Material;
      if (input.format === "native") throw new CryptoProviderError("invalid_key");
      if (input.format === "jwk") {
        material = { format: "jwk", jwk: { ...input.jwk }, info: describeJwk(input.jwk), imported: new Map() };
      } else {
        const der = input.format === "pem" ? decodePublicKeyPem(input.pem) : input.der.slice();
        material = { format: "spki", der, info: describeSpki(der), imported: new Map() };
      }
      const { info } = material;
      const handle: CryptoPublicKey = { ...info };
      // Web Crypto cannot read this curve at all, so there is nothing to import. Only the description is returned.
      const readable = !(info.type === "ec" && info.curve === "secp256k1");
      // Import once with the natural parameters, so a bad point or a runtime without the algorithm is
      // reported here and not as a bad signature later.
      if (readable) {
        const natural = importParams(info, "sha-256", "rsa-pkcs1-v1_5");
        try {
          await cryptoKeyFor(material, natural.algorithm, natural.key);
        } catch (error) {
          const name = (error as { name?: unknown } | null)?.name;
          throw new CryptoProviderError(name === "NotSupportedError" ? "unsupported" : "invalid_key");
        }
      }
      materials.set(handle, material);
      return handle;
    },
    async verifySignature(algorithm, key, data, signature) {
      const material = materials.get(key);
      if (material === undefined) return false;
      const scheme = algorithm.name === "rsa-pss" || algorithm.name === "rsa-pkcs1-v1_5" ? algorithm.name : "other";
      const hash = algorithm.name === "ed25519" ? "sha-256" : algorithm.hash;
      const params = importParams(material.info, hash, scheme);
      const cryptoKey = await cryptoKeyFor(material, params.algorithm, params.key);
      switch (algorithm.name) {
        case "ed25519":
          return subtle.verify("Ed25519", cryptoKey, signature as BufferSource, data as BufferSource);
        case "ecdsa":
          return subtle.verify({ name: "ECDSA", hash: HASH_NAMES[algorithm.hash] }, cryptoKey, signature as BufferSource, data as BufferSource);
        case "rsa-pkcs1-v1_5":
          return subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signature as BufferSource, data as BufferSource);
        case "rsa-pss":
          return subtle.verify({ name: "RSA-PSS", saltLength: algorithm.saltLength }, cryptoKey, signature as BufferSource, data as BufferSource);
      }
    },
    randomBytes(length) {
      const out = new Uint8Array(length);
      // getRandomValues caps one call at 65536 bytes, which is also the cap the guard enforces.
      webCrypto.getRandomValues(out);
      return out;
    },
    timingSafeEqual: timingSafeEqualBytes
  };
}

function stripAdvisory(jwk: Record<string, unknown>): Record<string, unknown> {
  const { alg: _alg, use: _use, key_ops: _ops, ext: _ext, ...rest } = jwk;
  return rest;
}

/**
 * A provider on `crypto.subtle`. Throws `CryptoProviderError("unavailable")` when the platform has no
 * Web Crypto. Which algorithms run is up to the runtime: see docs/crypto-provider.md for what was checked.
 */
export function createWebCryptoProvider(options: WebCryptoProviderOptions = {}): CryptoProvider {
  const webCrypto = options.crypto ?? (globalThis as { crypto?: Crypto }).crypto;
  if (webCrypto === undefined || typeof webCrypto.subtle?.verify !== "function" || typeof webCrypto.getRandomValues !== "function") {
    throw new CryptoProviderError("unavailable");
  }
  return guardCryptoProvider(buildWebCryptoProvider(webCrypto));
}

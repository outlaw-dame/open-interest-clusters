import { createPublicKey, type KeyObject } from "node:crypto";

// Internal helpers shared by the ATProto label, repo proof and Data Integrity verifiers. Not exported
// from the package entrypoint. Only compressed secp256k1 and P-256 points are accepted for ATProto
// keys, matching atproto, and only raw Ed25519 keys for Data Integrity (eddsa-jcs-2022).

export type MultikeyFailure =
  | "malformed_key"
  | "unsupported_key_type"
  | "did_mismatch"
  | "key_not_found"
  | "ambiguous_key";

export class MultikeyError extends Error {
  constructor(readonly reason: MultikeyFailure) {
    super(reason);
  }
}

export type AtprotoKeyType = "secp256k1" | "p256";

export interface AtprotoCurve {
  name: AtprotoKeyType;
  jwkCurve: "secp256k1" | "P-256";
  prefix: readonly [number, number];
  p: bigint;
  a: bigint;
  b: bigint;
  n: bigint;
}

export const ATPROTO_CURVES: readonly AtprotoCurve[] = [
  {
    name: "secp256k1",
    jwkCurve: "secp256k1",
    prefix: [0xe7, 0x01],
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn,
    a: 0n,
    b: 7n,
    n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  },
  {
    name: "p256",
    jwkCurve: "P-256",
    prefix: [0x80, 0x24],
    p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
    a: 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn,
    b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
    n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
  }
];

export const MAX_MULTIKEY_CHARS = 128;
const MAX_VERIFICATION_METHODS = 64;
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58btc without the multibase prefix. The caller bounds the input length. */
export function decodeBase58(input: string): Uint8Array {
  let value = 0n;
  for (const char of input) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) throw new MultikeyError("malformed_key");
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; value > 0n; value >>= 8n) bytes.unshift(Number(value & 0xffn));
  let zeros = 0;
  while (zeros < input.length && input[zeros] === "1") zeros += 1;
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...bytes]);
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  for (let e = exponent; e > 0n; e >>= 1n) {
    if ((e & 1n) === 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
  }
  return result;
}

function toBase64Url(value: bigint): string {
  return Buffer.from(value.toString(16).padStart(64, "0"), "hex").toString("base64url");
}

function decodeMultibaseKey(multibase: unknown): Uint8Array {
  if (typeof multibase !== "string" || multibase.length > MAX_MULTIKEY_CHARS || !multibase.startsWith("z")) {
    throw new MultikeyError("malformed_key");
  }
  return decodeBase58(multibase.slice(1));
}

export function importAtprotoMultikey(multibase: unknown): { key: KeyObject; curve: AtprotoCurve } {
  const raw = decodeMultibaseKey(multibase);
  const curve = ATPROTO_CURVES.find((c) => raw[0] === c.prefix[0] && raw[1] === c.prefix[1]);
  if (curve === undefined) throw new MultikeyError("unsupported_key_type");
  const point = raw.subarray(2);
  if (point.length !== 33 || (point[0] !== 0x02 && point[0] !== 0x03)) throw new MultikeyError("malformed_key");

  const x = BigInt(`0x${Buffer.from(point.subarray(1)).toString("hex")}`);
  if (x >= curve.p) throw new MultikeyError("malformed_key");
  const ySquared = (x ** 3n + curve.a * x + curve.b) % curve.p;
  let y = modPow(ySquared, (curve.p + 1n) / 4n, curve.p);
  if ((y * y) % curve.p !== ySquared) throw new MultikeyError("malformed_key");
  if ((y & 1n) !== BigInt((point[0] as number) & 1)) y = curve.p - y;

  try {
    const key = createPublicKey({
      key: { kty: "EC", crv: curve.jwkCurve, x: toBase64Url(x), y: toBase64Url(y) },
      format: "jwk"
    });
    return { key, curve };
  } catch {
    throw new MultikeyError("malformed_key");
  }
}

/** A `z6Mk...` Ed25519 multikey: multicodec 0xed 0x01 followed by the 32 byte public key. */
export function importEd25519Multikey(multibase: unknown): KeyObject {
  const raw = decodeMultibaseKey(multibase);
  if (raw[0] !== 0xed || raw[1] !== 0x01) throw new MultikeyError("unsupported_key_type");
  if (raw.length !== 34) throw new MultikeyError("malformed_key");
  try {
    return createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw.subarray(2)).toString("base64url") },
      format: "jwk"
    });
  } catch {
    throw new MultikeyError("malformed_key");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Finds the one Multikey method whose id is `fragment` or `<did><fragment>` in a DID document and
 * returns its `publicKeyMultibase`. A document for another DID, a missing or duplicated method, and a
 * method of another type all fail closed.
 */
export function findDidDocumentMultikey(didDocument: unknown, did: string, fragment: string): unknown {
  if (!isRecord(didDocument) || didDocument.id !== did) throw new MultikeyError("did_mismatch");
  const methods = didDocument.verificationMethod;
  if (!Array.isArray(methods) || methods.length > MAX_VERIFICATION_METHODS) throw new MultikeyError("key_not_found");
  const matches = (methods as unknown[]).filter(
    (m) => isRecord(m) && (m.id === fragment || m.id === `${did}${fragment}`)
  ) as Array<Record<string, unknown>>;
  if (matches.length === 0) throw new MultikeyError("key_not_found");
  if (matches.length > 1) throw new MultikeyError("ambiguous_key");
  const method = matches[0] as Record<string, unknown>;
  if (method.type !== "Multikey") throw new MultikeyError("unsupported_key_type");
  if (method.controller !== undefined && method.controller !== did) throw new MultikeyError("malformed_key");
  return method.publicKeyMultibase;
}

import { bytesToHex, sha256Bytes } from "./hash.js";
import { isUint8Array } from "./uint8-array.js";

export { bytesToHex };

// Synchronous helpers for code that has to stay synchronous: content digests, candidate ids, CID
// hashing. This file has no static import of a platform module, so a bundler for a browser or a
// worker has nothing to resolve. Hashing uses Node's native SHA-256 when the runtime hands it over
// through `process.getBuiltinModule` (Node 20.16+, 22.3+) and the plain JavaScript SHA-256 from
// ./hash.ts everywhere else. Both give the same bytes, and a test compares them.

interface NativeHash {
  update(data: Uint8Array): NativeHash;
  digest(): Uint8Array;
}

type NativeCreateHash = (algorithm: "sha256") => NativeHash;

function findNativeCreateHash(): NativeCreateHash | undefined {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    if (typeof proc?.getBuiltinModule !== "function") return undefined;
    const mod = proc.getBuiltinModule("node:crypto") as { createHash?: unknown } | undefined;
    return typeof mod?.createHash === "function" ? (mod.createHash as NativeCreateHash) : undefined;
  } catch {
    return undefined;
  }
}

let nativeCreateHash: NativeCreateHash | undefined | null = null;

/** SHA-256 of `data` as a fresh 32 byte `Uint8Array`. Accepts text, which is hashed as UTF-8. Any other input than a `Uint8Array` or a string throws a `TypeError`. */
export function sha256Sync(data: Uint8Array | string): Uint8Array {
  // Checked here, before the native hash, which would also take a DataView or a Uint16Array and hash their
  // raw bytes. Without this the same call would be refused on one platform and answered on another.
  if (typeof data !== "string" && !isUint8Array(data)) throw new TypeError("sha256Sync expects a Uint8Array or a string.");
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  if (nativeCreateHash === null) nativeCreateHash = findNativeCreateHash();
  if (nativeCreateHash !== undefined) {
    try {
      return new Uint8Array(nativeCreateHash("sha256").update(bytes).digest());
    } catch {
      // Fall through to the JavaScript implementation rather than fail a hash we can still compute.
    }
  }
  return sha256Bytes(bytes);
}

export function sha256HexSync(data: Uint8Array | string): string {
  return bytesToHex(sha256Sync(data));
}

/** Constant time for equal lengths. Unequal lengths return false at once, as `crypto.timingSafeEqual` would refuse them. */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= (a[index] as number) ^ (b[index] as number);
  return diff === 0;
}

/** A random version 4 UUID from the platform CSPRNG. Throws if the platform has none, rather than fall back to `Math.random`. */
export function randomUuid(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof webCrypto?.randomUUID !== "function") throw new Error("No secure random source is available.");
  return webCrypto.randomUUID();
}

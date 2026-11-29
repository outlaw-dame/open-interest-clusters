import { createHash } from "node:crypto";

// Internal. A small strict DAG-CBOR codec plus CID and CAR v1 readers, bounded for untrusted input.
// It exists for ATProto repo proofs (see atproto-repo-proof.ts) and covers the ATProto data model
// only: no floats, no undefined, no indefinite lengths, no tags other than 42 (CID), map keys that
// are text sorted length-first then bytewise, integers in their shortest form, and nothing after the
// last item. Anything else is refused. Not exported from the package entrypoint.

export class DagCborError extends Error {
  constructor(readonly reason: "malformed_cbor" | "malformed_cid" | "malformed_car" | "car_too_large" | "too_many_blocks" | "block_hash_mismatch") {
    super(reason);
  }
}

function fail(reason: DagCborError["reason"]): never {
  throw new DagCborError(reason);
}

export const CODEC_DAG_CBOR = 0x71;
export const CODEC_RAW = 0x55;
const HASH_SHA2_256 = 0x12;
const CID_BYTES = 36;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A CIDv1 with a sha2-256 multihash and the dag-cbor or raw codec, the only kind ATProto repos use. */
export class RepoCid {
  constructor(readonly bytes: Uint8Array) {
    if (bytes.length !== CID_BYTES) fail("malformed_cid");
  }

  get codec(): number {
    return this.bytes[1] as number;
  }

  get digest(): Uint8Array {
    return this.bytes.subarray(4);
  }

  toString(): string {
    let bits = 0;
    let value = 0;
    let out = "";
    for (const byte of this.bytes) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        out += BASE32[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
      value &= (1 << bits) - 1;
    }
    if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
    return `b${out}`;
  }
}

/** Reads a CID from raw bytes, as in a CAR section or after the 0x00 prefix of a tag 42. Returns it and the offset after it. */
export function readCid(bytes: Uint8Array, offset: number): { cid: RepoCid; end: number } {
  // version 1, codec, hash code 0x12, length 0x20: all of these fit one byte, so the varints are one byte each.
  if (offset + CID_BYTES > bytes.length) fail("malformed_cid");
  const head = bytes.subarray(offset, offset + 4);
  if (head[0] !== 0x01 || (head[1] !== CODEC_DAG_CBOR && head[1] !== CODEC_RAW) || head[2] !== HASH_SHA2_256 || head[3] !== 0x20) fail("malformed_cid");
  return { cid: new RepoCid(bytes.slice(offset, offset + CID_BYTES)), end: offset + CID_BYTES };
}

export function sha256Cid(data: Uint8Array, codec: number): RepoCid {
  const out = new Uint8Array(CID_BYTES);
  out.set([0x01, codec, HASH_SHA2_256, 0x20]);
  out.set(createHash("sha256").update(data).digest(), 4);
  return new RepoCid(out);
}

// ---------------------------------------------------------------------------------------------

export interface DagCborLimits {
  maxDepth: number;
  maxNodes: number;
}

export const DEFAULT_DAG_CBOR_LIMITS: DagCborLimits = Object.freeze({ maxDepth: 32, maxNodes: 50_000 });

export type DagCborValue = null | boolean | number | string | Uint8Array | RepoCid | DagCborValue[] | { [key: string]: DagCborValue };

const decoderText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i += 1) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  return 0;
}

class Decoder {
  pos = 0;
  nodes = 0;
  constructor(readonly bytes: Uint8Array, readonly limits: DagCborLimits) {}

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.bytes.length) fail("malformed_cbor");
  }

  private head(): { major: number; value: number } {
    this.need(1);
    const first = this.bytes[this.pos++] as number;
    const major = first >> 5;
    const info = first & 31;
    if (info < 24) return { major, value: info };
    if (info > 27) return fail("malformed_cbor");
    const width = 1 << (info - 24);
    this.need(width);
    let value = 0n;
    for (let i = 0; i < width; i += 1) value = (value << 8n) | BigInt(this.bytes[this.pos++] as number);
    // Shortest form only.
    const minimum = info === 24 ? 24n : info === 25 ? 0x100n : info === 26 ? 0x10000n : 0x100000000n;
    if (value < minimum || value > BigInt(Number.MAX_SAFE_INTEGER)) fail("malformed_cbor");
    return { major, value: Number(value) };
  }

  value(depth: number): DagCborValue {
    if (depth > this.limits.maxDepth || (this.nodes += 1) > this.limits.maxNodes) fail("malformed_cbor");
    const { major, value } = this.head();
    switch (major) {
      case 0: return value;
      case 1: return -1 - value;
      case 2: {
        this.need(value);
        const out = this.bytes.slice(this.pos, this.pos + value);
        this.pos += value;
        return out;
      }
      case 3: {
        this.need(value);
        let text: string;
        try {
          text = decoderText.decode(this.bytes.subarray(this.pos, this.pos + value));
        } catch {
          return fail("malformed_cbor");
        }
        this.pos += value;
        return text;
      }
      case 4: {
        // Each item takes at least one byte, so a length beyond what is left cannot be real.
        this.need(value);
        const out: DagCborValue[] = [];
        for (let i = 0; i < value; i += 1) out.push(this.value(depth + 1));
        return out;
      }
      case 5: {
        this.need(value * 2);
        const out = Object.create(null) as { [key: string]: DagCborValue };
        let previous: Uint8Array | undefined;
        for (let i = 0; i < value; i += 1) {
          const keyHead = this.head();
          if (keyHead.major !== 3) fail("malformed_cbor");
          this.need(keyHead.value);
          const raw = this.bytes.subarray(this.pos, this.pos + keyHead.value);
          let key: string;
          try {
            key = decoderText.decode(raw);
          } catch {
            return fail("malformed_cbor");
          }
          this.pos += keyHead.value;
          if (previous !== undefined && compareBytes(previous, raw) >= 0) fail("malformed_cbor");
          previous = raw;
          if ((this.nodes += 1) > this.limits.maxNodes) fail("malformed_cbor");
          Object.defineProperty(out, key, { value: this.value(depth + 1), enumerable: true, writable: true, configurable: true });
        }
        return out;
      }
      case 6: {
        if (value !== 42) fail("malformed_cbor");
        const inner = this.head();
        if (inner.major !== 2 || inner.value !== CID_BYTES + 1) fail("malformed_cbor");
        this.need(inner.value);
        if (this.bytes[this.pos] !== 0x00) fail("malformed_cbor");
        const { cid } = readCid(this.bytes, this.pos + 1);
        this.pos += inner.value;
        return cid;
      }
      default: {
        // major 7: only false, true and null. No floats, no undefined, no break.
        if (value === 20) return false;
        if (value === 21) return true;
        if (value === 22) return null;
        return fail("malformed_cbor");
      }
    }
  }
}

/**
 * Decodes the first DAG-CBOR value in `bytes` and says where it ends, for streams that put two items
 * back to back. The limits apply to this one item. Throws DagCborError.
 */
export function decodeDagCborPrefix(bytes: Uint8Array, limits: DagCborLimits = DEFAULT_DAG_CBOR_LIMITS): { value: DagCborValue; end: number } {
  const decoder = new Decoder(bytes, limits);
  const value = decoder.value(0);
  return { value, end: decoder.pos };
}

/** Decodes exactly one DAG-CBOR value that fills `bytes`. Throws DagCborError. */
export function decodeDagCbor(bytes: Uint8Array, limits: DagCborLimits = DEFAULT_DAG_CBOR_LIMITS): DagCborValue {
  const { value, end } = decodeDagCborPrefix(bytes, limits);
  if (end !== bytes.length) fail("malformed_cbor");
  return value;
}

// ---------------------------------------------------------------------------------------------

function head(major: number, value: number): number[] {
  const type = major << 5;
  if (value < 24) return [type | value];
  if (value < 0x100) return [type | 24, value];
  if (value < 0x10000) return [type | 25, value >>> 8, value & 0xff];
  if (value < 0x100000000) return [type | 26, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
  const big = BigInt(value);
  const out = [type | 27];
  for (let shift = 56n; shift >= 0n; shift -= 8n) out.push(Number((big >> shift) & 0xffn));
  return out;
}

const encoderText = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Encodes a value in canonical DAG-CBOR. Throws TypeError for anything outside the supported data model. */
export function encodeDagCbor(value: DagCborValue): Uint8Array {
  if (value === null) return Uint8Array.of(0xf6);
  if (value === true) return Uint8Array.of(0xf5);
  if (value === false) return Uint8Array.of(0xf4);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("Only safe integers can be encoded.");
    return Uint8Array.from(value >= 0 ? head(0, value) : head(1, -1 - value));
  }
  if (typeof value === "string") {
    const bytes = encoderText.encode(value);
    return concat([Uint8Array.from(head(3, bytes.length)), bytes]);
  }
  if (value instanceof Uint8Array) return concat([Uint8Array.from(head(2, value.length)), value]);
  if (value instanceof RepoCid) return concat([Uint8Array.of(0xd8, 0x2a), Uint8Array.from(head(2, CID_BYTES + 1)), Uint8Array.of(0x00), value.bytes]);
  if (Array.isArray(value)) return concat([Uint8Array.from(head(4, value.length)), ...value.map(encodeDagCbor)]);
  if (typeof value === "object") {
    const entries = Object.keys(value).map((key) => ({ key: encoderText.encode(key), name: key }));
    entries.sort((a, b) => compareBytes(a.key, b.key));
    const parts: Uint8Array[] = [Uint8Array.from(head(5, entries.length))];
    for (const entry of entries) {
      parts.push(Uint8Array.from(head(3, entry.key.length)), entry.key, encodeDagCbor((value as { [key: string]: DagCborValue })[entry.name] as DagCborValue));
    }
    return concat(parts);
  }
  throw new TypeError("Unsupported value.");
}

// ---------------------------------------------------------------------------------------------

export interface CarLimits {
  maxCarBytes: number;
  maxBlocks: number;
  maxBlockBytes: number;
}

export const DEFAULT_CAR_LIMITS: CarLimits = Object.freeze({ maxCarBytes: 1_048_576, maxBlocks: 256, maxBlockBytes: 262_144 });
export const HARD_CAR_LIMITS: CarLimits = Object.freeze({ maxCarBytes: 8 * 1_048_576, maxBlocks: 4_096, maxBlockBytes: 1_048_576 });

export interface ParsedCar {
  root: RepoCid;
  /** Block bytes keyed by CID string. Every block's sha-256 has been checked against its CID. */
  blocks: ReadonlyMap<string, Uint8Array>;
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; end: number } {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= bytes.length || shift > 28) return fail("malformed_car");
    const byte = bytes[pos++] as number;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      // Reject padded encodings such as 0x80 0x00.
      if (byte === 0 && pos - offset > 1) fail("malformed_car");
      return { value, end: pos };
    }
    shift += 7;
  }
}

export interface CarIndex {
  root: RepoCid;
  /** Where each block's data sits inside the bytes that were read, keyed by CID string. */
  ranges: ReadonlyMap<string, { start: number; end: number }>;
  /** Sections whose CID had already appeared. The hash check makes their bytes identical to the first one's. */
  duplicateBlocks: number;
}

/**
 * Reads a CARv1 file with exactly one root and records where each block lies without copying any of
 * them. Every block is hashed and compared with its CID, and the file, block count and block size
 * limits are enforced as it is read. Throws DagCborError. Callers that go on to read the ranges
 * should do so from a private copy of the bytes.
 */
export function indexCar(bytes: Uint8Array, limits: CarLimits): CarIndex {
  if (bytes.length > limits.maxCarBytes) fail("car_too_large");
  const header = readVarint(bytes, 0);
  if (header.value === 0 || header.value > 1_024 || header.end + header.value > bytes.length) fail("malformed_car");
  let decoded: DagCborValue;
  try {
    decoded = decodeDagCbor(bytes.subarray(header.end, header.end + header.value));
  } catch {
    return fail("malformed_car");
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded) || decoded instanceof Uint8Array || decoded instanceof RepoCid) fail("malformed_car");
  const map = decoded as { [key: string]: DagCborValue };
  const keys = Object.keys(map);
  const roots = map.roots;
  if (keys.length !== 2 || map.version !== 1 || !Array.isArray(roots) || roots.length !== 1 || !(roots[0] instanceof RepoCid)) fail("malformed_car");
  const root = (roots as DagCborValue[])[0] as RepoCid;

  const ranges = new Map<string, { start: number; end: number }>();
  let count = 0;
  let duplicateBlocks = 0;
  let offset = header.end + header.value;
  while (offset < bytes.length) {
    const section = readVarint(bytes, offset);
    if (section.value < CID_BYTES || section.value > CID_BYTES + limits.maxBlockBytes || section.end + section.value > bytes.length) fail("malformed_car");
    if ((count += 1) > limits.maxBlocks) fail("too_many_blocks");
    let cid: RepoCid;
    try {
      cid = readCid(bytes, section.end).cid;
    } catch {
      return fail("malformed_car");
    }
    const start = section.end + CID_BYTES;
    const end = section.end + section.value;
    if (!createHash("sha256").update(bytes.subarray(start, end)).digest().equals(Buffer.from(cid.digest))) fail("block_hash_mismatch");
    const key = cid.toString();
    if (ranges.has(key)) duplicateBlocks += 1;
    else ranges.set(key, { start, end });
    offset = end;
  }
  return { root, ranges, duplicateBlocks };
}

/** Like indexCar, but copies each distinct block out of `bytes`. */
export function readCar(bytes: Uint8Array, limits: CarLimits): ParsedCar {
  const { root, ranges } = indexCar(bytes, limits);
  const blocks = new Map<string, Uint8Array>();
  for (const [key, { start, end }] of ranges) blocks.set(key, bytes.slice(start, end));
  return { root, blocks };
}

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  CODEC_DAG_CBOR,
  RepoCid,
  encodeDagCbor,
  sha256Cid,
  type DagCborValue
} from "../../src/recommendation/atproto-dag-cbor.js";
import { atprotoMstKeyHeight } from "../../src/recommendation/atproto-repo-proof.js";

// Builders for synthetic ATProto repos: keys, signed commits, MST nodes and CAR files made with the
// codec under test. They show how bad structure is handled, not that the codec agrees with the
// official one (the real vectors do that).

export const BASE32_SORT = "234567abcdefghijklmnopqrstuvwxyz";
export const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  while (value > 0n) {
    out = ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export const ORDERS = {
  secp256k1: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  p256: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
} as const;

export function multikeyOf(publicKey: KeyObject, curve: "secp256k1" | "p256"): string {
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const point = Buffer.concat([Buffer.from([(y[y.length - 1] as number) & 1 ? 0x03 : 0x02]), x]);
  const prefix = curve === "secp256k1" ? [0xe7, 0x01] : [0x80, 0x24];
  return `z${base58(Buffer.concat([Buffer.from(prefix), point]))}`;
}

export function withKey(did: string, multibase: string) {
  return { id: did, verificationMethod: [{ id: `${did}#atproto`, type: "Multikey", controller: did, publicKeyMultibase: multibase }] };
}

export function lowS(privateKey: KeyObject, data: Uint8Array, curve: "secp256k1" | "p256", wantHigh = false): Uint8Array {
  const raw = sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const n = ORDERS[curve];
  const s = BigInt(`0x${raw.subarray(32).toString("hex")}`);
  const flip = wantHigh ? s <= n / 2n : s > n / 2n;
  if (!flip) return new Uint8Array(raw);
  return new Uint8Array(Buffer.concat([raw.subarray(0, 32), Buffer.from((n - s).toString(16).padStart(64, "0"), "hex")]));
}

export function tid(ms: number): string {
  let value = (BigInt(ms) * 1000n) << 10n;
  let out = "";
  for (let i = 0; i < 13; i += 1) {
    out = BASE32_SORT[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

export const DID = "did:plc:syntheticrepoaccount0000";
export const COLLECTION = "app.example.thing";

export function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}

export interface Blk { cid: RepoCid; data: Uint8Array }
export function blk(value: DagCborValue): Blk {
  const data = encodeDagCbor(value);
  return { cid: sha256Cid(data, CODEC_DAG_CBOR), data };
}
export function rawBlk(data: Uint8Array): Blk {
  return { cid: sha256Cid(data, CODEC_DAG_CBOR), data };
}
export function car(root: RepoCid, blocks: Blk[], roots: RepoCid[] = [root]): Uint8Array {
  const header = encodeDagCbor({ roots, version: 1 });
  const parts: number[] = [...varint(header.length), ...header];
  for (const b of blocks) parts.push(...varint(36 + b.data.length), ...b.cid.bytes, ...b.data);
  return Uint8Array.from(parts);
}

/** A rkey of the given MST height, searched deterministically. */
export function keyWithHeight(height: number, after: string, before: string): string {
  for (let i = 0; i < 100_000; i += 1) {
    const rkey = `k${i.toString(36).padStart(5, "0")}`;
    if (rkey > after && rkey < before && atprotoMstKeyHeight(`${COLLECTION}/${rkey}`) === height) return rkey;
  }
  throw new Error("no key found");
}

export interface Tree {
  keys: { low: string; mid: string; high1: string; high2: string };
  records: Map<string, Blk>;
  blocks: Blk[];
  root: Blk;
  leafLeft: Blk;
  leafRight: Blk;
}

export function commonPrefix(a: Uint8Array, b: Uint8Array): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

/** Layer 1 root holding `mid`, with a layer 0 node on each side. */
export function buildTree(): Tree {
  const mid = keyWithHeight(1, "k00000", "kzzzzz");
  const low = keyWithHeight(0, "k00000", mid);
  const high1 = keyWithHeight(0, mid, "kzzzzz");
  const high2 = keyWithHeight(0, high1, "kzzzzz");
  const records = new Map<string, Blk>();
  for (const rkey of [low, mid, high1, high2]) records.set(rkey, blk({ $type: COLLECTION, rkey, n: records.size }));
  const full = (rkey: string) => new TextEncoder().encode(`${COLLECTION}/${rkey}`);
  const leafLeft = blk({ l: null, e: [{ k: full(low), p: 0, t: null, v: (records.get(low) as Blk).cid }] });
  const shared = commonPrefix(full(high1), full(high2));
  const leafRight = blk({
    l: null,
    e: [
      { k: full(high1), p: 0, t: null, v: (records.get(high1) as Blk).cid },
      { k: full(high2).subarray(shared), p: shared, t: null, v: (records.get(high2) as Blk).cid }
    ]
  });
  const root = blk({ l: leafLeft.cid, e: [{ k: full(mid), p: 0, t: leafRight.cid, v: (records.get(mid) as Blk).cid }] });
  return { keys: { low, mid, high1, high2 }, records, blocks: [root, leafLeft, leafRight, ...records.values()], root, leafLeft, leafRight };
}

export interface Signer { privateKey: KeyObject; didDocument: unknown; curve: "secp256k1" | "p256" }
export function signer(curve: "secp256k1" | "p256" = "secp256k1"): Signer {
  const pair = generateKeyPairSync("ec", { namedCurve: curve === "secp256k1" ? "secp256k1" : "prime256v1" });
  return { privateKey: pair.privateKey, didDocument: withKey(DID, multikeyOf(pair.publicKey, curve)), curve };
}

export function commit(s: Signer, dataCid: RepoCid, overrides: Record<string, DagCborValue | undefined> = {}, sigOptions: { high?: boolean; sigBytes?: Uint8Array } = {}): Blk {
  const unsigned: Record<string, DagCborValue> = { did: DID, version: 3, data: dataCid, rev: tid(Date.parse("2026-11-01T00:00:00Z")), prev: null };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete unsigned[k];
    else unsigned[k] = v;
  }
  const sig = sigOptions.sigBytes ?? lowS(s.privateKey, encodeDagCbor(unsigned), s.curve, sigOptions.high === true);
  return blk({ ...unsigned, sig });
}


export interface BuiltRepo {
  /** CID of the MST root node, the `data` field of a commit. */
  rootCid: RepoCid;
  /** The MST node blocks, root first. */
  nodes: Blk[];
  /** The record blocks the builder made. Empty when the caller supplied only record CIDs. */
  records: Map<string, Blk>;
}

const textBytes = (text: string) => new TextEncoder().encode(text);

/**
 * A canonical MST for `paths` (sorted, deduplicated here), with a record `{ $type, path }` for each:
 * keys sit on the layer their hash says, children are exactly one layer down, and empty nodes fill any
 * gap so no link skips a layer. This follows the repository spec, not the code under test.
 */
export function buildMst(paths: string[], recordFor: (path: string) => Blk | RepoCid = (path) => blk({ $type: COLLECTION, path })): BuiltRepo {
  const sorted = [...new Set(paths)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const records = new Map<string, Blk>();
  const values = new Map<string, RepoCid>();
  for (const path of sorted) {
    const made = recordFor(path);
    if (made instanceof RepoCid) values.set(path, made);
    else {
      records.set(path, made);
      values.set(path, made.cid);
    }
  }
  const heights = new Map(sorted.map((p) => [p, atprotoMstKeyHeight(p)]));
  const nodes: Blk[] = [];

  const build = (keys: string[], layer: number): RepoCid | null => {
    if (keys.length === 0) return null;
    if (!keys.some((k) => heights.get(k) === layer)) {
      const below = build(keys, layer - 1);
      const empty = blk({ l: below, e: [] });
      nodes.push(empty);
      return empty.cid;
    }
    const groups: string[][] = [[]];
    const own: string[] = [];
    for (const key of keys) {
      if (heights.get(key) === layer) {
        own.push(key);
        groups.push([]);
      } else (groups[groups.length - 1] as string[]).push(key);
    }
    const entries: DagCborValue[] = [];
    let previous = new Uint8Array();
    own.forEach((key, i) => {
      const full = textBytes(key);
      const shared = commonPrefix(previous, full);
      entries.push({ k: full.subarray(shared), p: shared, t: build(groups[i + 1] as string[], layer - 1), v: values.get(key) as RepoCid });
      previous = full;
    });
    const left = build(groups[0] as string[], layer - 1);
    const node = blk({ l: left, e: entries });
    nodes.push(node);
    return node.cid;
  };

  if (sorted.length === 0) {
    const empty = blk({ l: null, e: [] });
    return { rootCid: empty.cid, nodes: [empty], records };
  }
  const top = Math.max(...sorted.map((p) => heights.get(p) as number));
  const rootCid = build(sorted, top) as RepoCid;
  // Children are pushed before their parents, so the root is last. Put it first, like the real exports.
  const root = nodes.find((n) => n.cid.toString() === rootCid.toString()) as Blk;
  return { rootCid, nodes: [root, ...nodes.filter((n) => n !== root)], records };
}

/** A signed `getRepo`-style CAR for `paths`, in the preferred block order: commit, nodes, then records. */
export function buildRepoCar(s: Signer, paths: string[], overrides: Record<string, DagCborValue | undefined> = {}) {
  const repo = buildMst(paths);
  const signed = commit(s, repo.rootCid, overrides);
  const bytes = car(signed.cid, [signed, ...repo.nodes, ...repo.records.values()]);
  return { bytes, repo, commit: signed };
}

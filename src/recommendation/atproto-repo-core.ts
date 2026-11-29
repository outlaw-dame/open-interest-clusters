import { verify } from "node:crypto";
import { sha256Sync } from "../runtime/sync-crypto.js";
import {
  CODEC_DAG_CBOR,
  DagCborError,
  RepoCid,
  decodeDagCbor,
  encodeDagCbor,
  type DagCborValue
} from "./atproto-dag-cbor.js";
import { MultikeyError, findDidDocumentMultikey, importAtprotoMultikey, type AtprotoKeyType } from "./atproto-multikey.js";

// Internal. The parts of ATProto repo verification that the single record verifier
// (atproto-repo-proof.ts) and the whole repo verifier (atproto-repo-verification.ts) both need:
// the commit object and its signature, the MST node format and key heights, TIDs, and the JSON form of
// a record. Not exported from the package entrypoint.

/** The reasons the shared helpers can refuse with. Both verifiers' failure lists include all of them. */
export type RepoCoreFailure =
  | "car_too_large"
  | "too_many_blocks"
  | "malformed_car"
  | "block_hash_mismatch"
  | "malformed_commit"
  | "unsupported_commit_version"
  | "commit_did_mismatch"
  | "did_mismatch"
  | "key_not_found"
  | "ambiguous_key"
  | "malformed_key"
  | "unsupported_key_type"
  | "malformed_signature"
  | "high_s_signature"
  | "signature_mismatch"
  | "future_commit"
  | "stale_commit"
  | "malformed_tree"
  | "malformed_record";

export class Refusal<R extends string = string> extends Error {
  constructor(readonly reason: R) {
    super(reason);
  }
}

export function refuse<R extends string>(reason: R): never {
  throw new Refusal(reason);
}

/** The reason a Refusal carries if it is one of `allowed`, otherwise undefined. */
export function refusalReason<R extends string>(error: unknown, allowed: readonly R[]): R | undefined {
  return error instanceof Refusal && (allowed as readonly string[]).includes(error.reason) ? (error.reason as R) : undefined;
}

export const DID_PATTERN = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/u;
export const NSID_PATTERN = /^[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?){2,}$/u;
export const RKEY_PATTERN = /^[A-Za-z0-9._:~-]{1,512}$/u;
export const TID_PATTERN = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u;
const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";
const MAX_FUTURE_COMMIT_MS = 5 * 60_000;
const COMMIT_KEYS = ["data", "did", "prev", "rev", "sig", "version"];
const NODE_KEYS = ["e", "l"];
const ENTRY_KEYS = ["k", "p", "t", "v"];

export function isMap(value: unknown): value is { [key: string]: DagCborValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array) && !(value instanceof RepoCid);
}

function hasExactKeys(map: { [key: string]: DagCborValue }, keys: readonly string[]): boolean {
  const own = Object.keys(map).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
}

export function decodeBlock<R extends string>(bytes: Uint8Array, reason: R): DagCborValue {
  try {
    return decodeDagCbor(bytes);
  } catch {
    return refuse(reason);
  }
}

/** The failure a CAR reader error stands for. */
export function carFailure(error: unknown): "car_too_large" | "too_many_blocks" | "block_hash_mismatch" | "malformed_car" {
  if (error instanceof DagCborError && (error.reason === "car_too_large" || error.reason === "too_many_blocks" || error.reason === "block_hash_mismatch")) return error.reason;
  return "malformed_car";
}

/** Number of leading zero 2-bit pairs in sha-256(key). This is the layer an MST key lives on. */
export function atprotoMstKeyHeight(key: string): number {
  const digest = sha256Sync(key);
  let height = 0;
  for (const byte of digest) {
    for (let shift = 6; shift >= 0; shift -= 2) {
      if (((byte >> shift) & 3) !== 0) return height;
      height += 1;
    }
  }
  return height;
}

export function compareKeys(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/** The time in milliseconds a TID encodes, or undefined if it is not a well-formed TID. */
export function tidTimeMs(rev: string): number | undefined {
  if (!TID_PATTERN.test(rev)) return undefined;
  let value = 0n;
  for (const char of rev) value = (value << 5n) | BigInt(TID_ALPHABET.indexOf(char));
  return Number((value >> 10n) / 1000n);
}

export interface MstEntry {
  key: Uint8Array;
  value: RepoCid;
  right: RepoCid | null;
}

export interface MstNode {
  left: RepoCid | null;
  entries: MstEntry[];
}

/**
 * Decodes one MST node block: exact field set, prefix-compressed keys rebuilt and strictly increasing
 * within the node. A node with more than `maxEntries` entries is refused with `tooLarge`.
 */
export function readMstNode<R extends string = "malformed_tree">(bytes: Uint8Array, maxEntries: number, tooLarge: R = "malformed_tree" as R): MstNode {
  const node = decodeBlock(bytes, "malformed_tree");
  if (!isMap(node) || !hasExactKeys(node, NODE_KEYS)) refuse("malformed_tree");
  const map = node as { [key: string]: DagCborValue };
  const left = map.l;
  const raw = map.e;
  if (!(left === null || left instanceof RepoCid) || !Array.isArray(raw)) refuse("malformed_tree");
  if ((raw as DagCborValue[]).length > maxEntries) refuse(tooLarge);
  const entries: MstEntry[] = [];
  let previous: Uint8Array = new Uint8Array();
  for (const item of raw as DagCborValue[]) {
    if (!isMap(item) || !hasExactKeys(item, ENTRY_KEYS)) refuse("malformed_tree");
    const e = item as { [key: string]: DagCborValue };
    const prefix = e.p;
    const suffix = e.k;
    if (typeof prefix !== "number" || prefix < 0 || !(suffix instanceof Uint8Array) || !(e.v instanceof RepoCid) || !(e.t === null || e.t instanceof RepoCid)) refuse("malformed_tree");
    // An entry cannot share more than the key before it, and the first one has no key before it, so its prefix is 0.
    if (prefix > previous.length) refuse("malformed_tree");
    const key = new Uint8Array(prefix + (suffix as Uint8Array).length);
    key.set(previous.subarray(0, prefix as number));
    key.set(suffix as Uint8Array, prefix as number);
    if (key.length > 1_024 || (entries.length > 0 && compareKeys(previous, key) >= 0)) refuse("malformed_tree");
    entries.push({ key, value: e.v as RepoCid, right: e.t as RepoCid | null });
    previous = key;
  }
  return { left: left as RepoCid | null, entries };
}

export interface RepoPath {
  path: string;
  collection: string;
  rkey: string;
}

/** `collection/rkey` with a valid NSID and record key, or a refusal. A second slash lands in the rkey, which the pattern refuses. */
export function parseRepoPathText<R extends string = "invalid_record_path">(path: string, reason: R = "invalid_record_path" as R): RepoPath {
  const slash = path.indexOf("/");
  if (slash < 0) return refuse(reason);
  const collection = path.slice(0, slash);
  const rkey = path.slice(slash + 1);
  if (collection.length > 317 || !NSID_PATTERN.test(collection) || !RKEY_PATTERN.test(rkey) || rkey === "." || rkey === "..") return refuse(reason);
  return { path, collection, rkey };
}

const pathDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Like parseRepoPathText, for an MST key that is still bytes. */
export function parseRepoPath(key: Uint8Array): RepoPath {
  let path: string;
  try {
    path = pathDecoder.decode(key);
  } catch {
    return refuse("invalid_record_path");
  }
  return parseRepoPathText(path);
}

/** The JSON form of a decoded record (`$link`, `$bytes`), deep-frozen. A map using those names as keys is refused. */
export function toJson(value: DagCborValue): unknown {
  if (value instanceof RepoCid) return Object.freeze({ $link: value.toString() });
  if (value instanceof Uint8Array) return Object.freeze({ $bytes: Buffer.from(value).toString("base64").replace(/=+$/u, "") });
  if (Array.isArray(value)) return Object.freeze(value.map(toJson));
  if (value !== null && typeof value === "object") {
    // A map with one of these keys would print the same as a CID or a byte string, so it is refused
    // rather than rendered. The ATProto data model does not allow them in records either.
    if (Object.hasOwn(value, "$link") || Object.hasOwn(value, "$bytes")) return refuse("malformed_record");
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, { value: toJson((value as { [k: string]: DagCborValue })[key] as DagCborValue), enumerable: true, writable: false, configurable: false });
    }
    return Object.freeze(out);
  }
  return value;
}

export interface ValidatedCommit {
  data: RepoCid;
  rev: string;
  sig: Uint8Array;
  /** The commit without `sig`, re-encoded, which is what the signature covers. */
  unsigned: Uint8Array;
}

export function validateCommit(raw: DagCborValue, did: string): ValidatedCommit {
  if (!isMap(raw) || !hasExactKeys(raw, COMMIT_KEYS)) return refuse("malformed_commit");
  const commit = raw as { [key: string]: DagCborValue };
  if (commit.version !== 3) refuse(typeof commit.version === "number" ? "unsupported_commit_version" : "malformed_commit");
  if (typeof commit.did !== "string") refuse("malformed_commit");
  if (commit.did !== did) refuse("commit_did_mismatch");
  if (!(commit.data instanceof RepoCid) || commit.data.codec !== CODEC_DAG_CBOR) refuse("malformed_commit");
  if (!(commit.prev === null || commit.prev instanceof RepoCid)) refuse("malformed_commit");
  if (typeof commit.rev !== "string" || !TID_PATTERN.test(commit.rev)) refuse("malformed_commit");
  if (!(commit.sig instanceof Uint8Array) || commit.sig.length !== 64) refuse("malformed_signature");
  const unsignedMap: { [key: string]: DagCborValue } = {};
  for (const key of Object.keys(commit)) {
    if (key !== "sig") Object.defineProperty(unsignedMap, key, { value: commit[key], enumerable: true, writable: true, configurable: true });
  }
  return { data: commit.data as RepoCid, rev: commit.rev as string, sig: commit.sig as Uint8Array, unsigned: encodeDagCbor(unsignedMap) };
}

/**
 * Checks the commit signature against the DID document's `#atproto` key and returns the key's curve.
 * atproto signatures are low-S for both curves, which makes each signature the only valid encoding.
 */
export function verifyCommitSignature(didDocument: unknown, did: string, commit: ValidatedCommit): AtprotoKeyType {
  let imported;
  try {
    imported = importAtprotoMultikey(findDidDocumentMultikey(didDocument, did, "#atproto"));
  } catch (error) {
    return refuse(error instanceof MultikeyError ? error.reason : "malformed_key");
  }
  const s = BigInt(`0x${Buffer.from(commit.sig.subarray(32)).toString("hex")}`);
  if (s > imported.curve.n / 2n) refuse("high_s_signature");
  let valid = false;
  try {
    valid = verify("sha256", commit.unsigned, { key: imported.key, dsaEncoding: "ieee-p1363" }, commit.sig);
  } catch {
    valid = false;
  }
  if (!valid) refuse("signature_mismatch");
  return imported.curve.name;
}

/** Only after the signature: a commit dated in the future by more than a few minutes is not honest. Returns the commit time. */
export function checkRevTime(rev: string, nowMs: number, maxCommitAgeMs: number | undefined): number {
  const revMs = tidTimeMs(rev) as number;
  if (revMs > nowMs + MAX_FUTURE_COMMIT_MS) refuse("future_commit");
  if (maxCommitAgeMs !== undefined && nowMs - revMs > maxCommitAgeMs) refuse("stale_commit");
  return revMs;
}

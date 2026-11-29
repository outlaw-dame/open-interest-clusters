import { createHash, verify } from "node:crypto";
import {
  CODEC_DAG_CBOR,
  DagCborError,
  DEFAULT_CAR_LIMITS,
  HARD_CAR_LIMITS,
  RepoCid,
  decodeDagCbor,
  encodeDagCbor,
  readCar,
  type CarLimits,
  type DagCborValue
} from "./atproto-dag-cbor.js";
import { MultikeyError, findDidDocumentMultikey, importAtprotoMultikey, type AtprotoKeyType } from "./atproto-multikey.js";
import { registerVerifiedProofResult } from "./proof-registry.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";

// Checks that a record is (or is not) in an ATProto repo, from one CAR file of the kind
// `com.atproto.sync.getRecord` returns: the signed commit, the Merkle Search Tree nodes on the path
// to the record, and the record block. Everything is checked from the bytes up: each block's sha-256
// against its CID, the commit's signature against the account's `#atproto` key, and the path through
// the tree against the commit's data CID. node:crypto only, no @atproto/repo, no multiformats.
//
// What a positive result means: the holder of the account's signing key signed a repo state whose
// tree holds this record. It does not mean that state is current (a deleted record still verifies
// against an older commit), and the DID document that supplied the key is the caller's to resolve
// and trust. See docs/proof-verification.md for what this does not cover.

export const RECOMMENDATION_ATPROTO_REPO_PROOF_FAILURES = [
  "invalid_input",
  "car_too_large",
  "too_many_blocks",
  "malformed_car",
  "block_hash_mismatch",
  "commit_missing",
  "malformed_commit",
  "unsupported_commit_version",
  "commit_did_mismatch",
  "did_mismatch",
  "key_not_found",
  "ambiguous_key",
  "malformed_key",
  "unsupported_key_type",
  "malformed_signature",
  "high_s_signature",
  "signature_mismatch",
  "future_commit",
  "stale_commit",
  "incomplete_proof",
  "malformed_tree",
  "malformed_record"
] as const;
export type RecommendationAtprotoRepoProofFailure = typeof RECOMMENDATION_ATPROTO_REPO_PROOF_FAILURES[number];

export interface RecommendationAtprotoRepoProofInput {
  /** The CAR bytes exactly as received. */
  car: Uint8Array;
  /** The account's DID. The commit has to be for this DID. */
  did: string;
  collection: string;
  rkey: string;
  /** The account's current DID document, resolved by the caller. Its `#atproto` key signs the commit. */
  didDocument: unknown;
  /** Caller's clock, RFC 3339. */
  now: string;
  /**
   * Refuse a commit made longer ago than this many milliseconds before `now` (`stale_commit`). Off by
   * default, because a repo that has not changed lately is still a valid repo: its latest commit can
   * be years old. Set it when the answer has to reflect recent state, and note that it bounds the
   * commit's own timestamp, so a proof built from an old commit is refused even when the record
   * itself was never touched since.
   */
  maxCommitAgeMs?: number;
  /** Tighter limits than the defaults (1 MiB, 256 blocks, 256 KiB per block). They cannot be raised past 8 MiB, 4096 blocks and 1 MiB. */
  limits?: Partial<CarLimits>;
}

export interface RecommendationAtprotoRepoProofVerified {
  readonly verified: true;
  readonly proofType: "atproto_repo_record";
  readonly did: string;
  readonly collection: string;
  readonly rkey: string;
  readonly commitCid: string;
  readonly rev: string;
  /** When the commit says it was made, RFC 3339, from the TID in `rev`. */
  readonly revTime: string;
  readonly keyType: AtprotoKeyType;
  /** `present`: the record is in the signed tree. `absent`: the signed tree provably has no such record. */
  readonly status: "present" | "absent";
  readonly recordCid?: string;
  /** The record in the ATProto JSON form (`$link` and `$bytes`), deep-frozen. Only when present. */
  readonly record?: unknown;
  /** The `now` this verification used, RFC 3339. */
  readonly verifiedAt: string;
}

export type RecommendationAtprotoRepoProofResult =
  | RecommendationAtprotoRepoProofVerified
  | { readonly verified: false; readonly reason: RecommendationAtprotoRepoProofFailure };

const DID_PATTERN = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/u;
const NSID_PATTERN = /^[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?){2,}$/u;
const RKEY_PATTERN = /^[A-Za-z0-9._:~-]{1,512}$/u;
const TREE_KEY_PATTERN = /^[A-Za-z0-9._:~/-]{3,1024}$/u;
const TID_PATTERN = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u;
const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";
const MAX_FUTURE_COMMIT_MS = 5 * 60_000;
const MAX_TREE_DEPTH = 130;
const COMMIT_KEYS = ["data", "did", "prev", "rev", "sig", "version"];
const NODE_KEYS = ["e", "l"];
const ENTRY_KEYS = ["k", "p", "t", "v"];

class Refusal extends Error {
  constructor(readonly reason: RecommendationAtprotoRepoProofFailure) {
    super(reason);
  }
}

function refuse(reason: RecommendationAtprotoRepoProofFailure): never {
  throw new Refusal(reason);
}

function isMap(value: unknown): value is { [key: string]: DagCborValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array) && !(value instanceof RepoCid);
}

function hasExactKeys(map: { [key: string]: DagCborValue }, keys: readonly string[]): boolean {
  const own = Object.keys(map).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
}

function decodeBlock(bytes: Uint8Array, reason: RecommendationAtprotoRepoProofFailure): DagCborValue {
  try {
    return decodeDagCbor(bytes);
  } catch {
    return refuse(reason);
  }
}

/** Number of leading zero 2-bit pairs in sha-256(key). This is the layer an MST key lives on. */
export function atprotoMstKeyHeight(key: string): number {
  const digest = createHash("sha256").update(key, "utf8").digest();
  let height = 0;
  for (const byte of digest) {
    for (let shift = 6; shift >= 0; shift -= 2) {
      if (((byte >> shift) & 3) !== 0) return height;
      height += 1;
    }
  }
  return height;
}

function compareKeys(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/** The time in milliseconds a TID encodes, or undefined if it is not a well-formed TID. */
function tidTimeMs(rev: string): number | undefined {
  if (!TID_PATTERN.test(rev)) return undefined;
  let value = 0n;
  for (const char of rev) value = (value << 5n) | BigInt(TID_ALPHABET.indexOf(char));
  return Number((value >> 10n) / 1000n);
}

interface MstEntry {
  key: Uint8Array;
  value: RepoCid;
  right: RepoCid | null;
}

interface MstNode {
  left: RepoCid | null;
  entries: MstEntry[];
}

function readNode(bytes: Uint8Array): MstNode {
  const node = decodeBlock(bytes, "malformed_tree");
  if (!isMap(node) || !hasExactKeys(node, NODE_KEYS)) refuse("malformed_tree");
  const map = node as { [key: string]: DagCborValue };
  const left = map.l;
  const raw = map.e;
  if (!(left === null || left instanceof RepoCid) || !Array.isArray(raw) || raw.length > 4_096) refuse("malformed_tree");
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

/** Walks from the root toward `target` using only the blocks the CAR carries. */
function walkTree(root: RepoCid, target: string, blocks: ReadonlyMap<string, Uint8Array>): RepoCid | null {
  const targetBytes = new TextEncoder().encode(target);
  let cid = root;
  let expectedLayer: number | undefined;
  for (let depth = 0; depth <= MAX_TREE_DEPTH; depth += 1) {
    const block = blocks.get(cid.toString());
    if (block === undefined) refuse("incomplete_proof");
    const node = readNode(block as Uint8Array);

    let layer = expectedLayer;
    if (node.entries.length > 0) {
      const heights = node.entries.map((entry) => {
        const text = Buffer.from(entry.key).toString("utf8");
        if (!TREE_KEY_PATTERN.test(text) || !text.includes("/")) refuse("malformed_tree");
        return atprotoMstKeyHeight(text);
      });
      const first = heights[0] as number;
      // Every key in one node sits on the same layer, and a child is exactly one layer below its parent.
      if (heights.some((h) => h !== first) || (layer !== undefined && layer !== first)) refuse("malformed_tree");
      layer = first;
    } else if (layer === undefined) {
      // A root with no entries is an empty tree if it has no left child. With one, its layer cannot be known.
      if (node.left === null) return null;
      refuse("malformed_tree");
    }

    let next: RepoCid | null = node.left;
    for (const entry of node.entries) {
      const order = compareKeys(targetBytes, entry.key);
      if (order === 0) return entry.value;
      if (order < 0) break;
      next = entry.right;
    }
    if (next === null) return null;
    if ((layer as number) === 0) refuse("malformed_tree");
    expectedLayer = (layer as number) - 1;
    cid = next;
  }
  return refuse("malformed_tree");
}

function toJson(value: DagCborValue): unknown {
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

function normalizeLimits(limits: Partial<CarLimits> | undefined): CarLimits {
  const out = { ...DEFAULT_CAR_LIMITS };
  if (limits === undefined) return out;
  for (const key of ["maxCarBytes", "maxBlocks", "maxBlockBytes"] as const) {
    const value = limits[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > HARD_CAR_LIMITS[key]) refuse("invalid_input");
    out[key] = value;
  }
  return out;
}

function validateCommit(raw: DagCborValue, did: string): { data: RepoCid; rev: string; sig: Uint8Array; unsigned: Uint8Array } {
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
 * Verifies a `getRecord`-style CAR for one record. Resolves with a frozen result and never rejects:
 * every failure is a fixed `reason`. A signature, key and tree that all check out with the record
 * missing is a verified `absent` result, which is a statement the account's key signed about its own
 * repo at that commit.
 */
export function verifyRecommendationAtprotoRepoRecordProof(input: RecommendationAtprotoRepoProofInput): RecommendationAtprotoRepoProofResult {
  try {
    if (input === null || typeof input !== "object") refuse("invalid_input");
    // Read each field once. Everything below, and the result, uses these copies, so a getter or a
    // later write to `input` cannot make the checked values differ from the ones reported or attested.
    const { car: carBytes, did, collection, rkey, didDocument, maxCommitAgeMs } = input;
    if (!(carBytes instanceof Uint8Array)) refuse("invalid_input");
    if (typeof did !== "string" || did.length > 2_048 || !DID_PATTERN.test(did)) refuse("invalid_input");
    if (typeof collection !== "string" || collection.length > 317 || !NSID_PATTERN.test(collection)) refuse("invalid_input");
    if (typeof rkey !== "string" || !RKEY_PATTERN.test(rkey) || rkey === "." || rkey === "..") refuse("invalid_input");
    let nowIso: string;
    try {
      nowIso = normalizeStrictRfc3339Timestamp(input.now, "Invalid clock.");
    } catch {
      return refuseResult("invalid_input");
    }
    const nowMs = Date.parse(nowIso);
    const limits = normalizeLimits(input.limits);
    if (maxCommitAgeMs !== undefined && (!Number.isSafeInteger(maxCommitAgeMs) || maxCommitAgeMs < 1)) refuse("invalid_input");

    let car;
    try {
      car = readCar(carBytes as Uint8Array, limits);
    } catch (error) {
      return refuseResult(error instanceof DagCborError ? (error.reason === "malformed_cbor" || error.reason === "malformed_cid" ? "malformed_car" : error.reason) : "malformed_car");
    }
    const commitBlock = car.blocks.get(car.root.toString());
    if (commitBlock === undefined) refuse("commit_missing");
    const { data, rev, sig, unsigned } = validateCommit(decodeBlock(commitBlock as Uint8Array, "malformed_commit"), did);

    let imported;
    try {
      imported = importAtprotoMultikey(findDidDocumentMultikey(didDocument, did, "#atproto"));
    } catch (error) {
      return refuseResult(error instanceof MultikeyError ? error.reason : "malformed_key");
    }
    // atproto signatures are low-S for both curves, which makes each signature the only valid encoding.
    const s = BigInt(`0x${Buffer.from(sig.subarray(32)).toString("hex")}`);
    if (s > imported.curve.n / 2n) refuse("high_s_signature");
    let valid = false;
    try {
      valid = verify("sha256", unsigned, { key: imported.key, dsaEncoding: "ieee-p1363" }, sig);
    } catch {
      valid = false;
    }
    if (!valid) refuse("signature_mismatch");

    // Only after the signature: a commit dated in the future by more than a few minutes is not honest.
    const revMs = tidTimeMs(rev) as number;
    if (revMs > nowMs + MAX_FUTURE_COMMIT_MS) refuse("future_commit");
    if (maxCommitAgeMs !== undefined && nowMs - revMs > maxCommitAgeMs) refuse("stale_commit");

    const target = `${collection}/${rkey}`;
    const found = walkTree(data, target, car.blocks);

    let record: unknown;
    if (found !== null) {
      // Records are DAG-CBOR. A raw-codec CID in the tree is not a record, even if the hash matches.
      if (found.codec !== CODEC_DAG_CBOR) refuse("malformed_record");
      const block = car.blocks.get(found.toString());
      if (block === undefined) refuse("incomplete_proof");
      const decoded = decodeBlock(block as Uint8Array, "malformed_record");
      if (!isMap(decoded)) refuse("malformed_record");
      record = toJson(decoded);
    }

    const recordCid = found === null ? undefined : found.toString();
    const commitCid = car.root.toString();
    // The attested material is made now from the strings and the frozen record captured above. It holds
    // nothing from `input`, so the CAR bytes and DID document are not kept alive by the result.
    const material = Object.freeze({ did, collection, rkey, commitCid, recordCid, record });
    return registerVerifiedProofResult(Object.freeze({
      verified: true as const,
      proofType: "atproto_repo_record" as const,
      did,
      collection,
      rkey,
      commitCid,
      rev,
      revTime: new Date(revMs).toISOString(),
      keyType: imported.curve.name,
      status: found === null ? ("absent" as const) : ("present" as const),
      ...(recordCid === undefined ? {} : { recordCid, record }),
      verifiedAt: nowIso
    }), () => material);
  } catch (error) {
    return refuseResult(error instanceof Refusal ? error.reason : "invalid_input");
  }
}

function refuseResult(reason: RecommendationAtprotoRepoProofFailure): RecommendationAtprotoRepoProofResult {
  return Object.freeze({ verified: false as const, reason });
}

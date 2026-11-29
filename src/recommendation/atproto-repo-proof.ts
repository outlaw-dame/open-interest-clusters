import {
  CODEC_DAG_CBOR,
  DEFAULT_CAR_LIMITS,
  HARD_CAR_LIMITS,
  RepoCid,
  readCar,
  type CarLimits
} from "./atproto-dag-cbor.js";
import type { AtprotoKeyType } from "./atproto-multikey.js";
import {
  atprotoMstKeyHeight,
  DID_PATTERN,
  NSID_PATTERN,
  RKEY_PATTERN,
  carFailure,
  checkRevTime,
  compareKeys,
  decodeBlock,
  isMap,
  readMstNode,
  refuse,
  refusalReason,
  toJson,
  validateCommit,
  verifyCommitSignature
} from "./atproto-repo-core.js";
import { registerVerifiedProofResult } from "./proof-registry.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";

export { atprotoMstKeyHeight };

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

const TREE_KEY_PATTERN = /^[A-Za-z0-9._:~/-]{3,1024}$/u;
const MAX_TREE_DEPTH = 130;
const MAX_ENTRIES_PER_NODE = 4_096;

/** Walks from the root toward `target` using only the blocks the CAR carries. */
function walkTree(root: RepoCid, target: string, blocks: ReadonlyMap<string, Uint8Array>): RepoCid | null {
  const targetBytes = new TextEncoder().encode(target);
  let cid = root;
  let expectedLayer: number | undefined;
  for (let depth = 0; depth <= MAX_TREE_DEPTH; depth += 1) {
    const block = blocks.get(cid.toString());
    if (block === undefined) refuse("incomplete_proof");
    const node = readMstNode(block as Uint8Array, MAX_ENTRIES_PER_NODE);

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
      return refuseResult(carFailure(error));
    }
    const commitBlock = car.blocks.get(car.root.toString());
    if (commitBlock === undefined) refuse("commit_missing");
    const commit = validateCommit(decodeBlock(commitBlock as Uint8Array, "malformed_commit"), did);
    const keyType = verifyCommitSignature(didDocument, did, commit);
    const { data, rev } = commit;
    const revMs = checkRevTime(rev, nowMs, maxCommitAgeMs);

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
      keyType,
      status: found === null ? ("absent" as const) : ("present" as const),
      ...(recordCid === undefined ? {} : { recordCid, record }),
      verifiedAt: nowIso
    }), () => material);
  } catch (error) {
    return refuseResult(refusalReason(error, RECOMMENDATION_ATPROTO_REPO_PROOF_FAILURES) ?? "invalid_input");
  }
}

function refuseResult(reason: RecommendationAtprotoRepoProofFailure): RecommendationAtprotoRepoProofResult {
  return Object.freeze({ verified: false as const, reason });
}

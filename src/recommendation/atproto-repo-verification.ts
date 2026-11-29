import { createHash } from "node:crypto";
import { CODEC_DAG_CBOR, DEFAULT_CAR_LIMITS, RepoCid, decodeDagCbor, indexCar, type CarLimits } from "./atproto-dag-cbor.js";
import type { AtprotoKeyType } from "./atproto-multikey.js";
import {
  DID_PATTERN,
  atprotoMstKeyHeight,
  carFailure,
  checkRevTime,
  compareKeys,
  decodeBlock,
  isMap,
  parseRepoPath,
  readMstNode,
  refuse,
  refusalReason,
  toJson,
  validateCommit,
  verifyCommitSignature,
  type RepoPath
} from "./atproto-repo-core.js";
import { registerVerifiedProofResult } from "./proof-registry.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";
import { typedArrayByteLength } from "../utils/typed-array-length.js";

// Checks a whole ATProto repo, from the CAR file `com.atproto.sync.getRepo` returns. Everything is
// checked from the bytes up: every block's sha-256 against its CID, the commit's signature against
// the account's `#atproto` key, and then the entire Merkle Search Tree from the commit's data CID,
// with every record block present and decodable. node:crypto only, no @atproto/repo, no multiformats.
// Spec text this follows: atproto.com/specs/repository (MST structure, commit objects, CAR files).
//
// What a positive result means: the holder of the account's signing key signed a repo state, and the
// CAR holds exactly the tree that state commits to, with every record in it. It does not mean the
// state is current (set `maxCommitAgeMs` if that matters), and the DID document that supplied the key
// is the caller's to resolve and trust. A single signed commit says nothing about earlier commits.
//
// Blocks in the CAR that nothing in the tree points to are not part of the repo. The spec says to
// ignore them, so they are skipped and counted, never listed as records. `rejectUnreferencedBlocks`
// turns them into a refusal for callers that expect a clean export. Duplicate blocks are allowed, as
// the spec asks, and cost nothing here beyond the block count they use up.

export const RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES = [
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
  "malformed_tree",
  "mst_too_deep",
  "node_too_large",
  "depth_mismatch",
  "key_order",
  "shared_node",
  "invalid_record_path",
  "too_many_records",
  "incomplete_repo",
  "malformed_record",
  "unreferenced_blocks"
] as const;
export type RecommendationAtprotoRepoVerificationFailure = typeof RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES[number];

export interface RecommendationAtprotoRepoLimits extends CarLimits {
  /** Records in the tree. */
  maxRecords: number;
  /** Levels of MST nodes from the root down. A key's depth is at most 128, so 130 never refuses an honest tree. */
  maxMstDepth: number;
  /** Entries in one MST node. Honest nodes hold a handful, so a large count is a sign of mined keys. */
  maxEntriesPerNode: number;
}

export const DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS: RecommendationAtprotoRepoLimits = Object.freeze({
  maxCarBytes: 32 * 1_048_576,
  maxBlocks: 200_000,
  maxBlockBytes: DEFAULT_CAR_LIMITS.maxBlockBytes,
  maxRecords: 100_000,
  maxMstDepth: 32,
  maxEntriesPerNode: 256
});

export const HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS: RecommendationAtprotoRepoLimits = Object.freeze({
  maxCarBytes: 256 * 1_048_576,
  maxBlocks: 1_000_000,
  maxBlockBytes: 1_048_576,
  maxRecords: 1_000_000,
  maxMstDepth: 130,
  maxEntriesPerNode: 4_096
});

export interface RecommendationAtprotoRepoVerificationInput {
  /** The CAR bytes exactly as received. They are copied before anything is read. */
  car: Uint8Array;
  /** The account's DID. The commit has to be for this DID. */
  did: string;
  /** The account's current DID document, resolved by the caller. Its `#atproto` key signs the commit. */
  didDocument: unknown;
  /** Caller's clock, RFC 3339. */
  now: string;
  /** Refuse a commit made longer ago than this many milliseconds before `now` (`stale_commit`). Off by default. */
  maxCommitAgeMs?: number;
  /** Tighter limits than the defaults. None can be raised past the HARD_ values. */
  limits?: Partial<RecommendationAtprotoRepoLimits>;
  /** Refuse (`unreferenced_blocks`) a CAR that carries blocks the tree does not use. Off by default, since the spec says to ignore them. */
  rejectUnreferencedBlocks?: boolean;
}

export interface RecommendationAtprotoRepoRecord {
  /** `collection/rkey`. */
  readonly path: string;
  readonly collection: string;
  readonly rkey: string;
  readonly cid: string;
  /** The record in the ATProto JSON form (`$link` and `$bytes`), deep-frozen. */
  readonly record: unknown;
}

export interface RecommendationAtprotoRepoVerified {
  readonly verified: true;
  readonly proofType: "atproto_repo";
  readonly did: string;
  readonly commitCid: string;
  readonly dataCid: string;
  readonly rev: string;
  /** When the commit says it was made, RFC 3339, from the TID in `rev`. */
  readonly revTime: string;
  readonly keyType: AtprotoKeyType;
  readonly recordCount: number;
  readonly nodeCount: number;
  /** Distinct blocks in the CAR that the commit, the tree and the records do not use. */
  readonly unreferencedBlocks: number;
  /** sha-256 over every `path`, `cid` pair in key order, as hex. The same value the attested material carries. */
  readonly recordsDigest: string;
  /** The `now` this verification used, RFC 3339. */
  readonly verifiedAt: string;
  /**
   * The verified records in key order. Each call returns a new iterator that decodes one record at a
   * time from a private copy of the CAR, which the result keeps (up to `maxCarBytes`) for this purpose.
   * Nothing else is held per record beyond its path and CID.
   */
  records(): IterableIterator<RecommendationAtprotoRepoRecord>;
}

export type RecommendationAtprotoRepoVerificationResult =
  | RecommendationAtprotoRepoVerified
  | { readonly verified: false; readonly reason: RecommendationAtprotoRepoVerificationFailure };

type Failure = RecommendationAtprotoRepoVerificationFailure;

const LIMIT_KEYS = ["maxCarBytes", "maxBlocks", "maxBlockBytes", "maxRecords", "maxMstDepth", "maxEntriesPerNode"] as const;

function normalizeLimits(limits: unknown): RecommendationAtprotoRepoLimits {
  const out = { ...DEFAULT_RECOMMENDATION_ATPROTO_REPO_LIMITS };
  if (limits === undefined) return out;
  if (limits === null || typeof limits !== "object") return refuse("invalid_input");
  for (const key of LIMIT_KEYS) {
    const value = (limits as Partial<RecommendationAtprotoRepoLimits>)[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > HARD_RECOMMENDATION_ATPROTO_REPO_LIMITS[key]) return refuse("invalid_input");
    out[key] = value;
  }
  return out;
}

interface Located extends RepoPath {
  cid: string;
}

/**
 * Verifies a `getRepo` CAR. Synchronous, never throws, and resolves every failure to a fixed
 * `reason`. All caller-owned values (each input field once, the CAR bytes as a copy, each limit once)
 * are captured before any of them is used, so a getter, a subclass or a later write by the caller
 * cannot make the verified state differ from the reported one.
 */
export function verifyRecommendationAtprotoRepo(input: RecommendationAtprotoRepoVerificationInput): RecommendationAtprotoRepoVerificationResult {
  try {
    if (input === null || typeof input !== "object") refuse("invalid_input");
    const { car: carInput, did, didDocument, now, maxCommitAgeMs, limits: limitsInput, rejectUnreferencedBlocks } = input;
    if (!(carInput instanceof Uint8Array)) refuse("invalid_input");
    if (typeof did !== "string" || did.length > 2_048 || !DID_PATTERN.test(did)) refuse("invalid_input");
    if (maxCommitAgeMs !== undefined && (!Number.isSafeInteger(maxCommitAgeMs) || maxCommitAgeMs < 1)) refuse("invalid_input");
    if (rejectUnreferencedBlocks !== undefined && typeof rejectUnreferencedBlocks !== "boolean") refuse("invalid_input");
    let nowIso: string;
    try {
      nowIso = normalizeStrictRfc3339Timestamp(now, "Invalid clock.");
    } catch {
      return refuseResult("invalid_input");
    }
    const nowMs = Date.parse(nowIso);
    const limits = normalizeLimits(limitsInput);

    // The size comes from the real byte count, not `length`, so an oversized buffer is refused before it
    // is copied. The CAR reader checks the copy's own length again.
    if (typedArrayByteLength.call(carInput as Uint8Array) > limits.maxCarBytes) refuse("car_too_large");
    const bytes = new Uint8Array(carInput as Uint8Array);

    let index;
    try {
      index = indexCar(bytes, limits);
    } catch (error) {
      return refuseResult(carFailure(error));
    }
    const blockOf = (cid: RepoCid, missing: Failure): Uint8Array => {
      const range = index.ranges.get(cid.toString());
      if (range === undefined) return refuse(missing);
      return bytes.subarray(range.start, range.end);
    };

    if (index.root.codec !== CODEC_DAG_CBOR) refuse("malformed_commit");
    const rootRange = index.ranges.get(index.root.toString());
    if (rootRange === undefined) refuse("commit_missing");
    const commit = validateCommit(decodeBlock(bytes.subarray((rootRange as { start: number }).start, (rootRange as { end: number }).end), "malformed_commit"), did);
    const keyType = verifyCommitSignature(didDocument, did, commit);
    const revMs = checkRevTime(commit.rev, nowMs, maxCommitAgeMs);

    // The tree. A node is checked as it is visited, in key order: its blocks are present and hashed (the
    // CAR reader did that), its keys are valid repo paths in strictly increasing order across the whole
    // tree, every key's height matches the layer it sits on, and each child is exactly one layer down.
    const referenced = new Set<string>([index.root.toString()]);
    const nodes = new Set<string>();
    const located: Located[] = [];
    const digest = createHash("sha256");
    let last: Uint8Array | undefined;

    const visitRecord = (path: string, collection: string, rkey: string, cid: RepoCid): void => {
      if (located.length >= limits.maxRecords) refuse("too_many_records");
      // Records are DAG-CBOR. A raw-codec CID in the tree is not a record, even if the hash matches.
      if (cid.codec !== CODEC_DAG_CBOR) refuse("malformed_record");
      const decoded = decodeBlock(blockOf(cid, "incomplete_repo"), "malformed_record");
      if (!isMap(decoded)) refuse("malformed_record");
      toJson(decoded);
      const text = cid.toString();
      referenced.add(text);
      located.push({ path, collection, rkey, cid: text });
      digest.update(`${path}\n${text}\n`);
    };

    const walk = (cid: RepoCid, expectedLayer: number | undefined, depth: number): void => {
      if (depth >= limits.maxMstDepth) refuse("mst_too_deep");
      if (cid.codec !== CODEC_DAG_CBOR) refuse("malformed_tree");
      const id = cid.toString();
      // Keys only ever increase, so no subtree can appear twice. Reuse is a loop or a padded tree.
      if (nodes.has(id)) refuse("shared_node");
      nodes.add(id);
      referenced.add(id);
      const node = readMstNode(blockOf(cid, "incomplete_repo"), limits.maxEntriesPerNode, "node_too_large");

      const parsed = node.entries.map((entry) => parseRepoPath(entry.key));
      let layer = expectedLayer;
      if (parsed.length > 0) {
        const first = atprotoMstKeyHeight((parsed[0] as RepoPath).path);
        // Every key in a node sits on the same layer, and a child is exactly one layer below its parent.
        if (parsed.some((p) => atprotoMstKeyHeight(p.path) !== first) || (layer !== undefined && layer !== first)) refuse("depth_mismatch");
        layer = first;
      } else if (layer === undefined) {
        // A root with no entries is an empty repo when it has no left child. With a left child the root is an
        // empty node above other nodes, which a valid tree never has, so that case is refused below.
        if (node.left === null) return;
        refuse("malformed_tree");
      } else if (node.left === null) {
        // Below the top, an empty node is only allowed as a link in a chain that ends at entries.
        refuse("malformed_tree");
      }

      const hasChild = node.left !== null || node.entries.some((entry) => entry.right !== null);
      if (hasChild && (layer as number) === 0) refuse("depth_mismatch");
      const childLayer = (layer as number) - 1;
      if (node.left !== null) walk(node.left, childLayer, depth + 1);
      node.entries.forEach((entry, i) => {
        if (last !== undefined && compareKeys(last, entry.key) >= 0) refuse("key_order");
        last = entry.key;
        const p = parsed[i] as RepoPath;
        visitRecord(p.path, p.collection, p.rkey, entry.value);
        if (entry.right !== null) walk(entry.right, childLayer, depth + 1);
      });
    };
    walk(commit.data, undefined, 0);

    const unreferencedBlocks = index.ranges.size - referenced.size;
    if (unreferencedBlocks > 0 && rejectUnreferencedBlocks === true) refuse("unreferenced_blocks");

    const commitCid = index.root.toString();
    const dataCid = commit.data.toString();
    const recordsDigest = digest.digest("hex");
    const rows = Object.freeze(located.map((l) => Object.freeze(l)));
    const ranges = index.ranges;
    // The material is made now from strings captured above. It holds nothing from `input`, and not the CAR.
    const material = Object.freeze({ did, commitCid, dataCid, rev: commit.rev, recordCount: rows.length, recordsDigest });

    // Each block was decoded and converted once during verification, so this cannot fail.
    const recordOf = (row: Located): unknown => {
      const range = ranges.get(row.cid) as { start: number; end: number };
      return toJson(decodeDagCbor(bytes.subarray(range.start, range.end)));
    };

    function* records(): Generator<RecommendationAtprotoRepoRecord, void, undefined> {
      for (const row of rows) {
        yield Object.freeze({ path: row.path, collection: row.collection, rkey: row.rkey, cid: row.cid, record: recordOf(row) });
      }
    }

    // What an attestation for one record binds: where it is, which commit and revision vouch for it, and
    // the record itself, decoded here from the private CAR copy. The whole repo is not part of it.
    const rev = commit.rev;
    // Built on the first call, so repos that are never attested pay nothing, and later calls are a lookup.
    let byPath: Map<string, Located> | undefined;
    const select = (path: string): unknown => {
      byPath ??= new Map(rows.map((candidate) => [candidate.path, candidate]));
      const row = byPath.get(path);
      if (row === undefined) return undefined;
      return Object.freeze({ proofType: "atproto_repo" as const, did, path: row.path, recordCid: row.cid, rev, commitCid, record: recordOf(row) });
    };

    return registerVerifiedProofResult(Object.freeze({
      verified: true as const,
      proofType: "atproto_repo" as const,
      did,
      commitCid,
      dataCid,
      rev: commit.rev,
      revTime: new Date(revMs).toISOString(),
      keyType,
      recordCount: rows.length,
      nodeCount: nodes.size,
      unreferencedBlocks,
      recordsDigest,
      verifiedAt: nowIso,
      records
    }), () => material, select);
  } catch (error) {
    return refuseResult(refusalReason(error, RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES) ?? "invalid_input");
  }
}

function refuseResult(reason: Failure): RecommendationAtprotoRepoVerificationResult {
  return Object.freeze({ verified: false as const, reason });
}

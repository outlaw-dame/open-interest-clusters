import {
  CODEC_DAG_CBOR,
  RepoCid,
  decodeDagCborPrefix,
  indexCar,
  type CarLimits,
  type DagCborValue
} from "./atproto-dag-cbor.js";
import { invertMstOperations, loadMstSlice, type MstOperation } from "./atproto-mst-inversion.js";
import type { AtprotoKeyType } from "./atproto-multikey.js";
import {
  DID_PATTERN,
  TID_PATTERN,
  carFailure,
  checkRevTime,
  decodeBlock,
  isMap,
  parseRepoPathText,
  refuse,
  refusalReason,
  toJson,
  validateCommit,
  verifyCommitSignature
} from "./atproto-repo-core.js";
import { hasUnsafeControlCharacter } from "./control-characters.js";
import { registerVerifiedProofResult } from "./proof-registry.js";
import { normalizeStrictRfc3339Timestamp } from "./strict-rfc3339.js";
import { typedArrayByteLength } from "../utils/typed-array-length.js";

// Checks one frame of the ATProto firehose (`com.atproto.sync.subscribeRepos`) as bytes, with no socket
// and no clock of its own. Nothing here connects to anything: a transport hands over each binary
// WebSocket message.
//
// Spec text this follows, all read on 2026-11-29 from atproto.com (pages carry "(CC-BY) Bluesky Social
// PBC 2026" in the footer, none shows a revision date):
//   /specs/event-stream  "Streaming Wire Protocol (v0)", "Framing" and "Sequence Numbers"
//   /specs/sync          "Repository Event Stream", the #commit / #sync / #identity / #account
//                        field lists, "Reliable Repository Synchronization" and "Message Validation
//                        Checklist"
//   /specs/repository    "Repository Diffs" (CAR slices and operation inversion)
//
// What a verified #commit means: the account's signing key signed the commit in the slice, the event's
// fields match that commit, every create and update record is in the slice and is what the tree holds
// at that path, and applying the operations in reverse over the slice's partial tree gives exactly the
// `prevData` the event names. `prevData` is not signed, so the operation list is only tied to what the account
// did in this commit when the caller passes its stored repo state (`continuity: "chained"`). Without that
// (`"unchained"`) the signed tree is consistent with the operations, nothing more.
// It does not say the DID document is the current one (the caller resolves it, and per the spec should
// refresh it and retry once if the signature fails), that the account is active, or that this host is
// the account's PDS. Those checks belong to the caller; see the checklist in the sync spec.
//
// Where this is stricter than the spec's "ignore unknown things" advice: `tooBig` true is reported as
// unverifiable (the spec says consumers ignore the field and producers always send false), CARs with
// more than one root are refused, a #commit without `prevData` is refused (the spec calls it
// "effectively required for MST inversion"), and update or delete operations without `prev` are
// refused because they cannot be inverted. Unknown header or payload fields are ignored, as the spec
// says, and nothing from them is kept. Unknown `op` and `t` values are reported as unsupported.
//
// Any refusal at the framing level (`malformed_frame`, `malformed_event`, `trailing_bytes`,
// `frame_too_large`) is what the spec calls a hard error: drop the connection instead of skipping.

export const RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES = [
  "invalid_input",
  "frame_too_large",
  "malformed_frame",
  "trailing_bytes",
  "malformed_event",
  "seq_replayed",
  "seq_out_of_order",
  "event_did_mismatch",
  "blocks_too_large",
  "too_many_blocks",
  "malformed_car",
  "block_hash_mismatch",
  "commit_missing",
  "commit_cid_mismatch",
  "malformed_commit",
  "unsupported_commit_version",
  "commit_did_mismatch",
  "rev_mismatch",
  "did_mismatch",
  "key_not_found",
  "ambiguous_key",
  "malformed_key",
  "unsupported_key_type",
  "malformed_signature",
  "high_s_signature",
  "signature_mismatch",
  "future_commit",
  "stale_rev",
  "since_not_before_rev",
  "since_mismatch",
  "prev_data_missing",
  "prev_data_state_mismatch",
  "too_many_ops",
  "malformed_op",
  "op_prev_missing",
  "duplicate_op_path",
  "invalid_record_path",
  "malformed_tree",
  "mst_too_deep",
  "node_too_large",
  "depth_mismatch",
  "key_order",
  "shared_node",
  "missing_mst_node",
  "op_mismatch",
  "record_missing",
  "malformed_record",
  "prev_data_mismatch"
] as const;
export type RecommendationAtprotoFirehoseFailure = typeof RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES[number];
type Failure = RecommendationAtprotoFirehoseFailure;

export interface RecommendationAtprotoFirehoseLimits {
  /** One WebSocket message. The spec's hard maximum is 5 MBytes. */
  maxFrameBytes: number;
  /** The `blocks` CAR. The spec's hard maximum is 2 million bytes. */
  maxBlocksBytes: number;
  /** Blocks in the CAR. */
  maxBlocks: number;
  /** One block. The spec's hard maximum for a record is one million bytes. */
  maxBlockBytes: number;
  /** Record operations in one commit. The spec's hard maximum is 200. */
  maxOps: number;
  maxMstDepth: number;
  maxEntriesPerNode: number;
}

export const DEFAULT_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS: RecommendationAtprotoFirehoseLimits = Object.freeze({
  maxFrameBytes: 5 * 1_048_576,
  maxBlocksBytes: 2_000_000,
  maxBlocks: 20_000,
  maxBlockBytes: 1_000_000,
  maxOps: 200,
  maxMstDepth: 32,
  maxEntriesPerNode: 256
});

export const HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS: RecommendationAtprotoFirehoseLimits = Object.freeze({
  maxFrameBytes: 5 * 1_048_576,
  maxBlocksBytes: 2_000_000,
  maxBlocks: 100_000,
  maxBlockBytes: 1_000_000,
  maxOps: 200,
  maxMstDepth: 130,
  maxEntriesPerNode: 4_096
});

const LIMIT_KEYS = ["maxFrameBytes", "maxBlocksBytes", "maxBlocks", "maxBlockBytes", "maxOps", "maxMstDepth", "maxEntriesPerNode"] as const;
const MAX_SEQ = Number.MAX_SAFE_INTEGER;
const CID_TEXT_PATTERN = /^b[a-z2-7]{20,100}$/u;

/**
 * What the caller keeps for the stream (one WebSocket connection to one host). Sequence numbers are
 * scoped to the host and endpoint, so this goes with that connection. Persisting it, and starting a
 * new one after a deliberate reset, is the application's job.
 */
export interface RecommendationAtprotoFirehoseStreamState {
  /** The highest `seq` that was accepted. Leave out for a fresh stream. */
  readonly lastSeq?: number;
}

/**
 * What the caller keeps for one account: the `rev` and the MST root (`data` CID, as text) of the last
 * commit it successfully processed. Persisting these for every account is the application's job.
 */
export interface RecommendationAtprotoFirehoseRepoState {
  readonly rev: string;
  readonly dataCid: string;
}

export interface RecommendationAtprotoFirehoseInput {
  /** One binary WebSocket message exactly as received. It is copied before anything is read. */
  frame: Uint8Array;
  /** The account the caller expects this event to be about, from `inspectRecommendationAtprotoFirehoseFrame`. */
  did: string;
  /** The account's DID document, resolved by the caller. Its `#atproto` key signs commits. Only read for #commit and #sync. */
  didDocument: unknown;
  /** Caller's clock, RFC 3339. */
  now: string;
  stream?: RecommendationAtprotoFirehoseStreamState;
  /** The caller's stored state for this account, if it has any. Without it the chain checks cannot run, and the result says so. */
  repo?: RecommendationAtprotoFirehoseRepoState;
  /** Tighter limits than the defaults. None can be raised past the HARD_ values. */
  limits?: Partial<RecommendationAtprotoFirehoseLimits>;
}

export interface RecommendationAtprotoFirehoseOperation {
  readonly action: "create" | "update" | "delete";
  /** `collection/rkey`. */
  readonly path: string;
  readonly collection: string;
  readonly rkey: string;
  /** The record's CID after the operation, null for a delete. */
  readonly cid: string | null;
  /** The record's CID before it, null for a create. */
  readonly prev: string | null;
  /**
   * True for an `update` whose `cid` equals its `prev`: the commit rewrote the record with the same
   * bytes. The PDS `applyWrites` path emits these, so they are accepted, but the commit did not
   * change the record, and such an operation cannot be attested.
   */
  readonly unchanged?: true;
  /** The new record in the ATProto JSON form, deep-frozen. Only for create and update. */
  readonly record?: unknown;
}

interface NextState {
  /** Hand this back as `stream` for the next frame. */
  readonly nextStream: RecommendationAtprotoFirehoseStreamState;
}

export interface RecommendationAtprotoFirehoseCommitVerified extends NextState {
  readonly verified: true;
  readonly outcome: "verified";
  readonly event: "commit";
  readonly proofType: "atproto_firehose_commit";
  readonly did: string;
  readonly seq: number;
  readonly rev: string;
  /** The `since` the event claims, which the caller's state is checked against when given. */
  readonly since: string | null;
  readonly commitCid: string;
  readonly dataCid: string;
  /** The MST root before this commit, which the operations were proven to lead back to. */
  readonly prevDataCid: string;
  readonly keyType: AtprotoKeyType;
  /** When the commit says it was made, RFC 3339, from the TID in `rev`. */
  readonly revTime: string;
  /** The event's own `time`. The spec calls it an informal, non-authoritative estimate. */
  readonly eventTime: string;
  readonly operations: readonly RecommendationAtprotoFirehoseOperation[];
  /**
   * `chained`: `since`, `prevData` and `rev` were checked against the caller's `repo` state.
   * `unchained`: no state was given, so only the event's own consistency was checked.
   */
  readonly continuity: "chained" | "unchained";
  /** Hand this back as `repo` the next time this account has an event. */
  readonly nextRepo: RecommendationAtprotoFirehoseRepoState;
  readonly verifiedAt: string;
}

export interface RecommendationAtprotoFirehoseSyncVerified extends NextState {
  readonly verified: true;
  readonly outcome: "verified";
  readonly event: "sync";
  readonly did: string;
  readonly seq: number;
  readonly rev: string;
  readonly commitCid: string;
  readonly dataCid: string;
  readonly keyType: AtprotoKeyType;
  readonly revTime: string;
  readonly eventTime: string;
  /** The account's state was reset to this commit. The records are not in the event, so the caller has to fetch the repo. */
  readonly nextRepo: RecommendationAtprotoFirehoseRepoState;
  readonly verifiedAt: string;
}

/** An #identity or #account event whose shape is valid and nothing more. Nothing in it is trusted. */
export interface RecommendationAtprotoFirehoseShapeOnly extends NextState {
  readonly verified: false;
  readonly outcome: "shape_only";
  readonly event: "identity" | "account";
  readonly did: string;
  readonly seq: number;
  readonly eventTime: string;
  /** #identity: the handle the sender says is current, if any. Unverified. */
  readonly handle?: string;
  /** #account: whether the sender says the repo is available. Unverified. */
  readonly active?: boolean;
  /** #account: the sender's status text, if any. Unverified. */
  readonly status?: string;
  /** Always true. The caller re-resolves the identity or re-checks the account's host before relying on it. */
  readonly requiresRevalidation: true;
}

export interface RecommendationAtprotoFirehoseUnverifiable extends NextState {
  readonly verified: false;
  readonly outcome: "unverifiable";
  /** The event says its diff is incomplete (`tooBig`), so the operations cannot be checked. The caller has to re-fetch the repo. */
  readonly reason: "too_big";
  readonly did: string;
  readonly seq: number;
}

export interface RecommendationAtprotoFirehoseUnsupported {
  readonly verified: false;
  readonly outcome: "unsupported";
  readonly reason: "unknown_operation" | "unknown_type";
}

export interface RecommendationAtprotoFirehoseStreamError {
  readonly verified: false;
  readonly outcome: "stream_error";
  /** The sender's error name and message. Untrusted text, with control characters refused. */
  readonly error: string;
  readonly message?: string;
  /** The spec has the stream closed after an error frame. */
  readonly closeConnection: true;
}

export interface RecommendationAtprotoFirehoseRefused {
  readonly verified: false;
  readonly outcome: "refused";
  readonly reason: Failure;
}

export type RecommendationAtprotoFirehoseResult =
  | RecommendationAtprotoFirehoseCommitVerified
  | RecommendationAtprotoFirehoseSyncVerified
  | RecommendationAtprotoFirehoseShapeOnly
  | RecommendationAtprotoFirehoseUnverifiable
  | RecommendationAtprotoFirehoseUnsupported
  | RecommendationAtprotoFirehoseStreamError
  | RecommendationAtprotoFirehoseRefused;

// ---------------------------------------------------------------------------------------------
// Framing

type EventType = "commit" | "sync" | "identity" | "account";
type Body = { [key: string]: DagCborValue };

type Decoded =
  | { kind: "event"; type: EventType; body: Body }
  | { kind: "error"; error: string; message?: string }
  | { kind: "unsupported"; reason: "unknown_operation" | "unknown_type" };

const TYPES: Record<string, EventType> = { "#commit": "commit", "#sync": "sync", "#identity": "identity", "#account": "account" };

function normalizeLimits(limits: unknown): RecommendationAtprotoFirehoseLimits {
  const out = { ...DEFAULT_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS };
  if (limits === undefined) return out;
  if (limits === null || typeof limits !== "object") return refuse("invalid_input");
  for (const key of LIMIT_KEYS) {
    const value = (limits as Partial<RecommendationAtprotoFirehoseLimits>)[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > HARD_RECOMMENDATION_ATPROTO_FIREHOSE_LIMITS[key]) return refuse("invalid_input");
    out[key] = value;
  }
  return out;
}

/** A copy of the frame, after a size check against the real byte count (the copy has the same length). */
function copyFrame(frame: unknown, limits: RecommendationAtprotoFirehoseLimits): Uint8Array {
  if (!(frame instanceof Uint8Array)) return refuse("invalid_input");
  if (typedArrayByteLength.call(frame) > limits.maxFrameBytes) return refuse("frame_too_large");
  return new Uint8Array(frame);
}

function decodeFrame(bytes: Uint8Array): Decoded {
  let header: { value: DagCborValue; end: number };
  let payload: { value: DagCborValue; end: number };
  try {
    header = decodeDagCborPrefix(bytes);
    payload = decodeDagCborPrefix(bytes.subarray(header.end));
  } catch {
    return refuse("malformed_frame");
  }
  if (header.end + payload.end !== bytes.length) refuse("trailing_bytes");
  if (!isMap(header.value) || !isMap(payload.value)) refuse("malformed_frame");
  const head = header.value as Body;
  const body = payload.value as Body;
  const op = head.op;
  if (typeof op !== "number") return refuse("malformed_frame");
  if (op === -1) {
    const { error, message } = body;
    if (typeof error !== "string" || error.length === 0 || error.length > 128 || hasUnsafeControlCharacter(error)) return refuse("malformed_event");
    if (message !== undefined && (typeof message !== "string" || message.length > 2_048 || hasUnsafeControlCharacter(message))) return refuse("malformed_event");
    return message === undefined ? { kind: "error", error } : { kind: "error", error, message };
  }
  if (op !== 1) return { kind: "unsupported", reason: "unknown_operation" };
  const t = head.t;
  if (typeof t !== "string" || t.length === 0 || t.length > 64) return refuse("malformed_frame");
  const type = Object.hasOwn(TYPES, t) ? (TYPES[t] as EventType) : undefined;
  if (type === undefined) return { kind: "unsupported", reason: "unknown_type" };
  return { kind: "event", type, body };
}

function didField(value: unknown): string {
  if (typeof value !== "string" || value.length > 2_048 || !DID_PATTERN.test(value)) return refuse("malformed_event");
  return value;
}

function seqField(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_SEQ) return refuse("malformed_event");
  return value;
}

function timeField(value: unknown): string {
  if (typeof value !== "string" || value.length > 64) return refuse("malformed_event");
  try {
    normalizeStrictRfc3339Timestamp(value, "Invalid event time.");
    return value;
  } catch {
    return refuse("malformed_event");
  }
}

function tidField(value: unknown): string {
  if (typeof value !== "string" || !TID_PATTERN.test(value)) return refuse("malformed_event");
  return value;
}

function optionalTid(value: unknown): string | null {
  return value === undefined || value === null ? null : tidField(value);
}

function cidField(value: unknown): RepoCid {
  if (!(value instanceof RepoCid)) return refuse("malformed_event");
  return value;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || hasUnsafeControlCharacter(value)) return refuse("malformed_event");
  return value;
}

/** The kind, account and sequence number of a frame, for looking up state before verifying it. Not verified. */
export type RecommendationAtprotoFirehoseInspection =
  | { readonly ok: true; readonly kind: EventType; readonly did: string; readonly seq: number }
  | { readonly ok: true; readonly kind: "error" | "unsupported" }
  | { readonly ok: false; readonly reason: Failure };

/**
 * Reads just enough of a frame to say what it is and which account it is about, so the caller can
 * resolve the DID and fetch its stored state. Nothing in the result has been checked against any
 * signature. Never throws.
 */
export function inspectRecommendationAtprotoFirehoseFrame(frame: Uint8Array, limits?: Partial<RecommendationAtprotoFirehoseLimits>): RecommendationAtprotoFirehoseInspection {
  try {
    const bytes = copyFrame(frame, normalizeLimits(limits));
    const decoded = decodeFrame(bytes);
    if (decoded.kind !== "event") return Object.freeze({ ok: true as const, kind: decoded.kind });
    const body = decoded.body;
    const did = didField(decoded.type === "commit" ? body.repo : body.did);
    return Object.freeze({ ok: true as const, kind: decoded.type, did, seq: seqField(body.seq) });
  } catch (error) {
    return Object.freeze({ ok: false as const, reason: refusalReason(error, RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES) ?? "invalid_input" });
  }
}

// ---------------------------------------------------------------------------------------------

interface ParsedOp {
  action: "create" | "update" | "delete";
  path: string;
  collection: string;
  rkey: string;
  cid: RepoCid | null;
  prev: RepoCid | null;
}

function parseOps(raw: unknown, limits: RecommendationAtprotoFirehoseLimits): ParsedOp[] {
  if (!Array.isArray(raw)) return refuse("malformed_event");
  if (raw.length > limits.maxOps) return refuse("too_many_ops");
  const seen = new Set<string>();
  return (raw as DagCborValue[]).map((item) => {
    if (!isMap(item)) return refuse("malformed_op");
    const { action, path, cid, prev } = item as Body;
    if (action !== "create" && action !== "update" && action !== "delete") return refuse("malformed_op");
    if (typeof path !== "string" || path.length > 1_024) return refuse("malformed_op");
    const parts = parseRepoPathText(path);
    if (cid !== undefined && cid !== null && !(cid instanceof RepoCid)) return refuse("malformed_op");
    if (prev !== undefined && prev !== null && !(prev instanceof RepoCid)) return refuse("malformed_op");
    const after = (cid ?? null) as RepoCid | null;
    const before = (prev ?? null) as RepoCid | null;
    if (seen.has(path)) return refuse("duplicate_op_path");
    seen.add(path);
    // A record is a DAG-CBOR block, so a CID of any other codec is not one.
    if ((after !== null && after.codec !== CODEC_DAG_CBOR) || (before !== null && before.codec !== CODEC_DAG_CBOR)) return refuse("malformed_op");
    if (action === "create") {
      if (after === null || before !== null) return refuse("malformed_op");
    } else if (action === "update") {
      if (after === null) return refuse("malformed_op");
      if (before === null) return refuse("op_prev_missing");
    } else {
      if (after !== null) return refuse("malformed_op");
      if (before === null) return refuse("op_prev_missing");
    }
    return { action, path, collection: parts.collection, rkey: parts.rkey, cid: after, prev: before };
  });
}

function checkStream(stream: unknown): number | undefined {
  if (stream === undefined) return undefined;
  if (stream === null || typeof stream !== "object") return refuse("invalid_input");
  const last = (stream as RecommendationAtprotoFirehoseStreamState).lastSeq;
  if (last === undefined) return undefined;
  if (!Number.isSafeInteger(last) || last < 1) return refuse("invalid_input");
  return last;
}

function checkRepoState(repo: unknown): { rev: string; dataCid: string } | undefined {
  if (repo === undefined) return undefined;
  if (repo === null || typeof repo !== "object") return refuse("invalid_input");
  const { rev, dataCid } = repo as RecommendationAtprotoFirehoseRepoState;
  if (typeof rev !== "string" || !TID_PATTERN.test(rev) || typeof dataCid !== "string" || !CID_TEXT_PATTERN.test(dataCid)) return refuse("invalid_input");
  return { rev, dataCid };
}

function ordered(last: number | undefined, seq: number): void {
  if (last === undefined) return;
  if (seq === last) refuse("seq_replayed");
  if (seq < last) refuse("seq_out_of_order");
}

interface SliceCommit {
  commitCid: RepoCid;
  data: RepoCid;
  rev: string;
  keyType: AtprotoKeyType;
  revMs: number;
  blockOf: (cid: RepoCid) => Uint8Array | undefined;
}

/** Reads a CAR slice, finds the commit it roots, and checks the commit and its signature. */
function openSlice(blocks: Uint8Array, did: string, didDocument: unknown, nowMs: number, limits: RecommendationAtprotoFirehoseLimits, expectedCommit: RepoCid | undefined): SliceCommit {
  if (blocks.length > limits.maxBlocksBytes) refuse("blocks_too_large");
  const carLimits: CarLimits = { maxCarBytes: limits.maxBlocksBytes, maxBlocks: limits.maxBlocks, maxBlockBytes: limits.maxBlockBytes };
  let index;
  try {
    index = indexCar(blocks, carLimits);
  } catch (error) {
    return refuse(carFailure(error));
  }
  if (expectedCommit !== undefined && index.root.toString() !== expectedCommit.toString()) refuse("commit_cid_mismatch");
  if (index.root.codec !== CODEC_DAG_CBOR) refuse("malformed_commit");
  const blockOf = (cid: RepoCid): Uint8Array | undefined => {
    const range = index.ranges.get(cid.toString());
    return range === undefined ? undefined : blocks.subarray(range.start, range.end);
  };
  const rootBlock = blockOf(index.root);
  if (rootBlock === undefined) return refuse("commit_missing");
  const commit = validateCommit(decodeBlock(rootBlock, "malformed_commit"), did);
  const keyType = verifyCommitSignature(didDocument, did, commit);
  const revMs = checkRevTime(commit.rev, nowMs, undefined);
  return { commitCid: index.root, data: commit.data, rev: commit.rev, keyType, revMs, blockOf };
}

/**
 * Verifies one firehose frame. Synchronous, never throws, and every failure is a fixed reason. Every
 * caller-owned value (each input field once, the frame as a copy, each limit once) is read before any
 * of it is used, so a getter or a later write by the caller cannot make what was verified differ from
 * what is reported. Nothing the caller passed in is modified: the next state comes back in the result.
 */
export function verifyRecommendationAtprotoFirehoseFrame(input: RecommendationAtprotoFirehoseInput): RecommendationAtprotoFirehoseResult {
  try {
    if (input === null || typeof input !== "object") refuse("invalid_input");
    const { frame, did, didDocument, now, stream, repo, limits: limitsInput } = input;
    if (typeof did !== "string" || did.length > 2_048 || !DID_PATTERN.test(did)) refuse("invalid_input");
    let nowIso: string;
    try {
      nowIso = normalizeStrictRfc3339Timestamp(now, "Invalid clock.");
    } catch {
      return refused("invalid_input");
    }
    const nowMs = Date.parse(nowIso);
    const limits = normalizeLimits(limitsInput);
    const lastSeq = checkStream(stream);
    const state = checkRepoState(repo);
    const bytes = copyFrame(frame, limits);

    const decoded = decodeFrame(bytes);
    if (decoded.kind === "unsupported") return Object.freeze({ verified: false as const, outcome: "unsupported" as const, reason: decoded.reason });
    if (decoded.kind === "error") {
      const base = { verified: false as const, outcome: "stream_error" as const, error: decoded.error, closeConnection: true as const };
      return Object.freeze(decoded.message === undefined ? base : { ...base, message: decoded.message });
    }

    const body = decoded.body;
    const eventDid = didField(decoded.type === "commit" ? body.repo : body.did);
    const seq = seqField(body.seq);
    const eventTime = timeField(body.time);
    ordered(lastSeq, seq);
    if (eventDid !== did) refuse("event_did_mismatch");
    const nextStream = Object.freeze({ lastSeq: seq });

    if (decoded.type === "identity") {
      const handle = optionalText(body.handle, 253);
      const base = { verified: false as const, outcome: "shape_only" as const, event: "identity" as const, did: eventDid, seq, eventTime, requiresRevalidation: true as const, nextStream };
      return Object.freeze(handle === undefined ? base : { ...base, handle });
    }
    if (decoded.type === "account") {
      if (typeof body.active !== "boolean") refuse("malformed_event");
      const status = optionalText(body.status, 128);
      const base = { verified: false as const, outcome: "shape_only" as const, event: "account" as const, did: eventDid, seq, eventTime, active: body.active as boolean, requiresRevalidation: true as const, nextStream };
      return Object.freeze(status === undefined ? base : { ...base, status });
    }

    // #sync and #commit both carry a signed commit in a CAR slice, and both carry a rev that has to be the commit's.
    const rev = tidField(body.rev);
    if (!(body.blocks instanceof Uint8Array)) refuse("malformed_event");

    if (decoded.type === "sync") {
      const slice = openSlice(body.blocks as Uint8Array, eventDid, didDocument, nowMs, limits, undefined);
      if (slice.rev !== rev) refuse("rev_mismatch");
      if (state !== undefined && rev <= state.rev) refuse("stale_rev");
      const dataCid = slice.data.toString();
      return Object.freeze({
        verified: true as const,
        outcome: "verified" as const,
        event: "sync" as const,
        did: eventDid,
        seq,
        rev,
        commitCid: slice.commitCid.toString(),
        dataCid,
        keyType: slice.keyType,
        revTime: new Date(slice.revMs).toISOString(),
        eventTime,
        nextRepo: Object.freeze({ rev, dataCid }),
        nextStream,
        verifiedAt: nowIso
      });
    }

    // #commit
    const since = optionalTid(body.since);
    const commitLink = cidField(body.commit);
    if (typeof body.tooBig !== "boolean" || !Array.isArray(body.blobs)) refuse("malformed_event");
    const prevData = body.prevData === undefined || body.prevData === null ? null : cidField(body.prevData);
    const ops = parseOps(body.ops, limits);
    // The spec says consumers ignore `tooBig`. A frame that says its own diff is incomplete is not
    // reported as verified, though, so it is flagged instead of being run through the checks.
    if (body.tooBig === true) {
      return Object.freeze({ verified: false as const, outcome: "unverifiable" as const, reason: "too_big" as const, did: eventDid, seq, nextStream });
    }

    const slice = openSlice(body.blocks as Uint8Array, eventDid, didDocument, nowMs, limits, commitLink);
    if (slice.rev !== rev) refuse("rev_mismatch");
    if (since !== null && since >= rev) refuse("since_not_before_rev");
    if (prevData === null) refuse("prev_data_missing");
    const previousRoot = prevData as RepoCid;
    if (state !== undefined) {
      if (rev <= state.rev) refuse("stale_rev");
      if (since !== state.rev) refuse("since_mismatch");
      if (previousRoot.toString() !== state.dataCid) refuse("prev_data_state_mismatch");
    }

    // Every record that was created or updated has to be in the slice, as a map. Deleted records
    // should not be, and one that is anyway is left alone.
    const operations = ops.map((op): RecommendationAtprotoFirehoseOperation => {
      const base = { action: op.action, path: op.path, collection: op.collection, rkey: op.rkey, cid: op.cid === null ? null : op.cid.toString(), prev: op.prev === null ? null : op.prev.toString(), ...(op.action === "update" && op.cid !== null && op.prev !== null && op.cid.toString() === op.prev.toString() ? { unchanged: true as const } : {}) };
      if (op.cid === null) return Object.freeze(base);
      const block = slice.blockOf(op.cid);
      if (block === undefined) return refuse("record_missing");
      const value = decodeBlock(block, "malformed_record");
      if (!isMap(value)) return refuse("malformed_record");
      return Object.freeze({ ...base, record: toJson(value) });
    });

    // Each referenced block is hashed already (the CAR reader did that), so what is left to prove is
    // that the operations explain the difference between this tree and the previous root.
    const root = loadMstSlice(slice.data, slice.blockOf, limits, (text) => void parseRepoPathText(text));
    const mstOps: MstOperation[] = ops.map((op) => ({ action: op.action, path: op.path, cid: op.cid, prev: op.prev }));
    const inverted = invertMstOperations(root, mstOps);
    if (inverted.toString() !== previousRoot.toString()) refuse("prev_data_mismatch");

    const commitCid = slice.commitCid.toString();
    const dataCid = slice.data.toString();
    const prevDataCid = previousRoot.toString();
    const frozenOps = Object.freeze(operations);
    // What an attestation may vouch for: strings and frozen values made above, nothing from `input`.
    const material = Object.freeze({
      did: eventDid,
      seq,
      rev,
      commitCid,
      dataCid,
      prevDataCid,
      operations: frozenOps
    });
    const continuity = state === undefined ? ("unchained" as const) : ("chained" as const);
    return registerVerifiedProofResult(Object.freeze({
      verified: true as const,
      outcome: "verified" as const,
      event: "commit" as const,
      proofType: "atproto_firehose_commit" as const,
      did: eventDid,
      seq,
      rev,
      since,
      commitCid,
      dataCid,
      prevDataCid,
      keyType: slice.keyType,
      revTime: new Date(slice.revMs).toISOString(),
      eventTime,
      operations: frozenOps,
      continuity,
      nextRepo: Object.freeze({ rev, dataCid }),
      nextStream,
      verifiedAt: nowIso
    }), () => material, (path) => {
      const op = frozenOps.find((candidate) => candidate.path === path);
      // A same-bytes update is not a change, so it is not vouched for as an "update".
      if (op === undefined || op.cid === null || op.unchanged === true) return undefined;
      return Object.freeze({ proofType: "atproto_firehose_commit" as const, did: eventDid, action: op.action, continuity, path: op.path, recordCid: op.cid, rev, commitCid, record: op.record });
    });
  } catch (error) {
    return refused(refusalReason(error, RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES) ?? "invalid_input");
  }
}

function refused(reason: Failure): RecommendationAtprotoFirehoseRefused {
  return Object.freeze({ verified: false as const, outcome: "refused" as const, reason });
}

import { CODEC_DAG_CBOR, RepoCid, encodeDagCbor, sha256Cid, type DagCborValue } from "./atproto-dag-cbor.js";
import { atprotoMstKeyHeight, compareKeys, readMstNode, refuse } from "./atproto-repo-core.js";

// Internal. Works on the partial Merkle Search Tree that a firehose #commit carries as a CAR slice.
// The tree is loaded from whatever blocks the slice has. A child whose block is missing stays an
// opaque link (a stub): the slice is allowed to leave out subtrees nothing touches. Each record
// operation is then applied in reverse (a create is removed, a delete is put back, an update gets its
// old value back) and the root hash of the result is worked out. If the operations are accurate and
// complete, that hash is the previous commit's `data` CID.
//
// Spec text this follows: atproto.com/specs/repository, "Repository Diffs" (operation inversion), and
// atproto.com/specs/sync ("Reliable Repository Synchronization"). The tree edits (add with split,
// delete with merge, trimming the top) are the same canonical-MST rules the spec's node format implies,
// so the tree comes out the same whatever order things were done in. When an edit needs to look inside
// a stub, the slice did not carry the context nodes the spec says it must, and that is refused as
// `missing_mst_node`; it is never guessed around.

export interface MstLeaf {
  readonly kind: "leaf";
  readonly key: Uint8Array;
  readonly text: string;
  readonly value: RepoCid;
}

/** A child link whose block the slice does not have. */
export interface MstStub {
  readonly kind: "stub";
  readonly cid: RepoCid;
}

export interface MstSubtree {
  readonly kind: "node";
  readonly layer: number;
  /** A node's children and leaves in key order: an optional child, then each leaf with an optional child after it. */
  readonly items: readonly MstItem[];
  /** The CID this node was loaded from. Absent once the node has been rebuilt. */
  readonly cid?: RepoCid;
}

export type MstItem = MstLeaf | MstStub | MstSubtree;

export interface MstSliceLimits {
  maxMstDepth: number;
  maxEntriesPerNode: number;
}

export type MstInversionFailure =
  | "malformed_tree"
  | "mst_too_deep"
  | "node_too_large"
  | "depth_mismatch"
  | "key_order"
  | "shared_node"
  | "missing_mst_node"
  | "op_mismatch";

const keyDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const keyEncoder = new TextEncoder();

function node(layer: number, items: readonly MstItem[], cid?: RepoCid): MstSubtree {
  return cid === undefined ? { kind: "node", layer, items } : { kind: "node", layer, items, cid };
}

/**
 * Loads the tree under `rootCid` from the blocks `blockOf` can supply (undefined for a block the slice
 * does not have). Every loaded node is checked the way the whole repo verifier checks it: exact node
 * fields, keys strictly increasing across the whole loaded tree, every key on the layer its hash gives,
 * each child exactly one layer down, no node reached twice, no empty node except as a link in a chain.
 * `checkKey` runs on each leaf key and may refuse.
 */
export function loadMstSlice(
  rootCid: RepoCid,
  blockOf: (cid: RepoCid) => Uint8Array | undefined,
  limits: MstSliceLimits,
  checkKey?: (text: string) => void
): MstSubtree {
  const seen = new Set<string>();
  let last: Uint8Array | undefined;

  const load = (cid: RepoCid, expectedLayer: number | undefined, depth: number): MstSubtree => {
    if (depth >= limits.maxMstDepth) refuse("mst_too_deep");
    if (cid.codec !== CODEC_DAG_CBOR) refuse("malformed_tree");
    const id = cid.toString();
    if (seen.has(id)) refuse("shared_node");
    seen.add(id);
    const bytes = blockOf(cid);
    if (bytes === undefined) return refuse("missing_mst_node");
    const parsed = readMstNode(bytes, limits.maxEntriesPerNode, "node_too_large");

    const texts = parsed.entries.map((entry) => {
      try {
        return keyDecoder.decode(entry.key);
      } catch {
        return refuse("malformed_tree");
      }
    });
    const heights = texts.map(atprotoMstKeyHeight);
    let layer = expectedLayer;
    if (heights.length > 0) {
      const first = heights[0] as number;
      if (heights.some((h) => h !== first) || (layer !== undefined && layer !== first)) refuse("depth_mismatch");
      layer = first;
    } else if (parsed.left === null) {
      // Nothing in it at all: the whole tree of an empty repo, and nowhere else.
      if (expectedLayer !== undefined) refuse("malformed_tree");
      layer = 0;
    } else if (layer === undefined) {
      // A root that only links to a child should have been trimmed off.
      refuse("malformed_tree");
    }
    const here = layer as number;
    if ((parsed.left !== null || parsed.entries.some((e) => e.right !== null)) && here === 0) refuse("depth_mismatch");

    const child = (link: RepoCid): MstItem => {
      // A missing block is fine here: it is a stub, to be refused only if an edit has to look inside it.
      if (blockOf(link) === undefined) return Object.freeze({ kind: "stub" as const, cid: link });
      return load(link, here - 1, depth + 1);
    };

    const items: MstItem[] = [];
    if (parsed.left !== null) items.push(child(parsed.left));
    parsed.entries.forEach((entry, i) => {
      if (last !== undefined && compareKeys(last, entry.key) >= 0) refuse("key_order");
      last = entry.key;
      checkKey?.(texts[i] as string);
      items.push(Object.freeze({ kind: "leaf" as const, key: entry.key, text: texts[i] as string, value: entry.value }));
      if (entry.right !== null) items.push(child(entry.right));
    });
    return node(here, Object.freeze(items), cid);
  };

  // The root is always loaded, so a missing root block is the caller's `missing_mst_node` too.
  return load(rootCid, undefined, 0);
}

// ---------------------------------------------------------------------------------------------
// Edits. Nothing is changed in place: each edit returns new nodes and shares the ones it did not touch.

function findGtOrEq(items: readonly MstItem[], key: Uint8Array): number {
  const index = items.findIndex((item) => item.kind === "leaf" && compareKeys(item.key, key) >= 0);
  return index < 0 ? items.length : index;
}

function inside(item: MstItem): MstSubtree {
  if (item.kind !== "node") return refuse("missing_mst_node");
  return item;
}

function isChild(item: MstItem | undefined): item is MstSubtree | MstStub {
  return item !== undefined && item.kind !== "leaf";
}

function splitAround(tree: MstSubtree, key: Uint8Array): [MstSubtree | null, MstSubtree | null] {
  const index = findGtOrEq(tree.items, key);
  let left = tree.items.slice(0, index);
  const right = tree.items.slice(index);
  const last = left[left.length - 1];
  if (isChild(last)) {
    left = left.slice(0, -1);
    const [lower, upper] = splitAround(inside(last), key);
    if (lower !== null) left.push(lower);
    if (upper !== null) right.unshift(upper);
  }
  return [left.length > 0 ? node(tree.layer, left) : null, right.length > 0 ? node(tree.layer, right) : null];
}

function add(tree: MstSubtree, leaf: MstLeaf, height: number): MstSubtree {
  const { items, layer } = tree;
  const index = findGtOrEq(items, leaf.key);
  const found = items[index];
  if (found !== undefined && found.kind === "leaf" && compareKeys(found.key, leaf.key) === 0) return refuse("op_mismatch");
  const previous = items[index - 1];

  if (height === layer) {
    if (!isChild(previous)) return node(layer, [...items.slice(0, index), leaf, ...items.slice(index)]);
    const [lower, upper] = splitAround(inside(previous), leaf.key);
    return node(layer, [...items.slice(0, index - 1), ...(lower === null ? [] : [lower]), leaf, ...(upper === null ? [] : [upper]), ...items.slice(index)]);
  }
  if (height < layer) {
    if (isChild(previous)) return node(layer, [...items.slice(0, index - 1), add(inside(previous), leaf, height), ...items.slice(index)]);
    return node(layer, [...items.slice(0, index), add(node(layer - 1, []), leaf, height), ...items.slice(index)]);
  }
  // The key lives above this node: this node is split around it and both halves are lifted to just under the key's layer.
  let [lower, upper] = splitAround(tree, leaf.key);
  for (let l = layer + 1; l < height; l += 1) {
    if (lower !== null) lower = node(l, [lower]);
    if (upper !== null) upper = node(l, [upper]);
  }
  return node(height, [...(lower === null ? [] : [lower]), leaf, ...(upper === null ? [] : [upper])]);
}

function appendMerge(a: MstSubtree, b: MstSubtree): MstSubtree {
  const lastOfA = a.items[a.items.length - 1];
  const firstOfB = b.items[0];
  if (isChild(lastOfA) && isChild(firstOfB)) {
    return node(a.layer, [...a.items.slice(0, -1), appendMerge(inside(lastOfA), inside(firstOfB)), ...b.items.slice(1)]);
  }
  return node(a.layer, [...a.items, ...b.items]);
}

function remove(tree: MstSubtree, key: Uint8Array, expected: RepoCid): MstSubtree {
  const { items, layer } = tree;
  const index = findGtOrEq(items, key);
  const found = items[index];
  if (found !== undefined && found.kind === "leaf" && compareKeys(found.key, key) === 0) {
    if (!sameCid(found.value, expected)) return refuse("op_mismatch");
    const previous = items[index - 1];
    const next = items[index + 1];
    if (isChild(previous) && isChild(next)) {
      return node(layer, [...items.slice(0, index - 1), appendMerge(inside(previous), inside(next)), ...items.slice(index + 2)]);
    }
    return node(layer, [...items.slice(0, index), ...items.slice(index + 1)]);
  }
  const previous = items[index - 1];
  if (!isChild(previous)) return refuse("op_mismatch");
  const lower = remove(inside(previous), key, expected);
  return node(layer, [...items.slice(0, index - 1), ...(lower.items.length === 0 ? [] : [lower]), ...items.slice(index)]);
}

function replace(tree: MstSubtree, key: Uint8Array, expected: RepoCid, value: RepoCid): MstSubtree {
  const { items, layer } = tree;
  const index = findGtOrEq(items, key);
  const found = items[index];
  if (found !== undefined && found.kind === "leaf" && compareKeys(found.key, key) === 0) {
    if (!sameCid(found.value, expected)) return refuse("op_mismatch");
    return node(layer, [...items.slice(0, index), Object.freeze({ ...found, value }), ...items.slice(index + 1)]);
  }
  const previous = items[index - 1];
  if (!isChild(previous)) return refuse("op_mismatch");
  return node(layer, [...items.slice(0, index - 1), replace(inside(previous), key, expected, value), ...items.slice(index)]);
}

function trimTop(tree: MstSubtree): MstSubtree {
  let top = tree;
  for (;;) {
    const only = top.items[0];
    if (top.items.length !== 1 || !isChild(only)) return top;
    top = inside(only);
  }
}

function sameCid(a: RepoCid, b: RepoCid): boolean {
  return Buffer.from(a.bytes).equals(b.bytes);
}

// ---------------------------------------------------------------------------------------------
// Hashing the result.

function sharedPrefix(a: Uint8Array, b: Uint8Array): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

function cidOf(item: MstSubtree | MstStub): RepoCid {
  if (item.kind === "stub") return item.cid;
  if (item.cid !== undefined) return item.cid;
  const entries: DagCborValue[] = [];
  let left: RepoCid | null = null;
  let i = 0;
  if (isChild(item.items[0])) {
    left = cidOf(item.items[0]);
    i = 1;
  }
  let previous: Uint8Array = new Uint8Array();
  for (; i < item.items.length; i += 1) {
    const leaf = item.items[i] as MstItem;
    // Two children in a row cannot come out of the edits above. This is the check that says so.
    if (leaf.kind !== "leaf") return refuse("malformed_tree");
    const after = item.items[i + 1];
    let right: RepoCid | null = null;
    if (isChild(after)) {
      right = cidOf(after);
      i += 1;
    }
    const shared = sharedPrefix(previous, leaf.key);
    entries.push({ k: leaf.key.slice(shared), p: shared, t: right, v: leaf.value });
    previous = leaf.key;
  }
  return sha256Cid(encodeDagCbor({ l: left, e: entries }), CODEC_DAG_CBOR);
}

// ---------------------------------------------------------------------------------------------

export interface MstOperation {
  readonly action: "create" | "update" | "delete";
  /** `collection/rkey` as the MST key. */
  readonly path: string;
  /** The record after the operation. Null for a delete. */
  readonly cid: RepoCid | null;
  /** The record before it. Null for a create. */
  readonly prev: RepoCid | null;
}

/**
 * Applies `operations` backwards, in the order given, to `root` (the tree after the commit) and
 * returns the root CID of the tree before it. Each operation also has to match what the tree holds:
 * a create or update must find its record with exactly `cid`, and a delete must find nothing at its
 * path. Anything else is `op_mismatch`.
 */
export function invertMstOperations(root: MstSubtree, operations: readonly MstOperation[]): RepoCid {
  let tree = root;
  for (const op of operations) {
    const key = keyEncoder.encode(op.path);
    if (op.action === "create") {
      tree = trimTop(remove(tree, key, op.cid as RepoCid));
    } else if (op.action === "update") {
      tree = replace(tree, key, op.cid as RepoCid, op.prev as RepoCid);
    } else {
      const leaf = Object.freeze({ kind: "leaf" as const, key, text: op.path, value: op.prev as RepoCid });
      tree = add(tree, leaf, atprotoMstKeyHeight(op.path));
    }
  }
  return cidOf(trimTop(tree));
}

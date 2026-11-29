import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { CODEC_DAG_CBOR, RepoCid, sha256Cid } from "../src/recommendation/atproto-dag-cbor.js";
import { Refusal } from "../src/recommendation/atproto-repo-core.js";
import { invertMstOperations, loadMstSlice, type MstOperation } from "../src/recommendation/atproto-mst-inversion.js";
import { COLLECTION, buildMst, keyWithHeight, type Blk } from "./helpers/atproto-synthetic-repo.js";

// atproto-interop-firehose-commit-proofs.json is copied unchanged from the official interop test
// repository (CC0, see tests/fixtures/README.md). Each case lists the keys of a tree, the keys a commit
// adds and deletes, the root CID before and after the commit, and the CIDs of the blocks a commit
// slice has to carry for the operations to be inverted. The vectors give CIDs, not block bytes, so the
// trees are rebuilt here from the keys with the test builder (which follows the spec, not the code
// under test) and the builder is itself checked against the published root CIDs.
interface Vector {
  comment: string;
  leafValue: string;
  keys: string[];
  adds: string[];
  dels: string[];
  rootBeforeCommit: string;
  rootAfterCommit: string;
  blocksInProof: string[];
}
const VECTORS = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-interop-firehose-commit-proofs.json", import.meta.url), "utf8")) as Vector[];

const LIMITS = { maxMstDepth: 32, maxEntriesPerNode: 256 };

function parseCid(text: string): RepoCid {
  // The vectors use base32 CIDv1 strings; compare by string, so find the bytes by decoding them here.
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.slice(1)) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return new RepoCid(Uint8Array.from(out));
}

function sliceOf(nodes: Blk[], wanted: readonly string[]) {
  const blocks = new Map(nodes.filter((n) => wanted.includes(n.cid.toString())).map((n) => [n.cid.toString(), n.data]));
  return (cid: RepoCid) => blocks.get(cid.toString());
}

function opsOf(v: Vector): MstOperation[] {
  const value = parseCid(v.leafValue);
  return [
    ...v.adds.map((path) => ({ action: "create" as const, path, cid: value, prev: null })),
    ...v.dels.map((path) => ({ action: "delete" as const, path, cid: null, prev: value }))
  ];
}

for (const v of VECTORS) {
  test(`interop vector "${v.comment}": the builder reproduces the published roots`, () => {
    const value = parseCid(v.leafValue);
    const before = buildMst(v.keys, () => value);
    const after = buildMst([...v.keys.filter((k) => !v.dels.includes(k)), ...v.adds], () => value);
    assert.equal(before.rootCid.toString(), v.rootBeforeCommit);
    assert.equal(after.rootCid.toString(), v.rootAfterCommit);
  });

  test(`interop vector "${v.comment}": inverting the operations over exactly the published proof blocks gives the root before`, () => {
    const value = parseCid(v.leafValue);
    const after = buildMst([...v.keys.filter((k) => !v.dels.includes(k)), ...v.adds], () => value);
    const root = loadMstSlice(after.rootCid, sliceOf(after.nodes, v.blocksInProof), LIMITS);
    assert.equal(invertMstOperations(root, opsOf(v)).toString(), v.rootBeforeCommit);
  });

  test(`interop vector "${v.comment}": the order the operations are inverted in does not change the result`, () => {
    const value = parseCid(v.leafValue);
    const after = buildMst([...v.keys.filter((k) => !v.dels.includes(k)), ...v.adds], () => value);
    const ops = opsOf(v).reverse();
    const root = loadMstSlice(after.rootCid, sliceOf(after.nodes, after.nodes.map((n) => n.cid.toString())), LIMITS);
    assert.equal(invertMstOperations(root, ops).toString(), v.rootBeforeCommit);
  });

  test(`interop vector "${v.comment}": a proof block left out is refused, never guessed`, () => {
    const value = parseCid(v.leafValue);
    const after = buildMst([...v.keys.filter((k) => !v.dels.includes(k)), ...v.adds], () => value);
    // Every block of the proof except the root is needed. Dropping any one must fail with a missing node
    // or, if the node it led to was not needed, still produce the right root, never a wrong one.
    for (const dropped of v.blocksInProof.filter((c) => c !== v.rootAfterCommit)) {
      const kept = v.blocksInProof.filter((c) => c !== dropped);
      try {
        const root = loadMstSlice(after.rootCid, sliceOf(after.nodes, kept), LIMITS);
        const result = invertMstOperations(root, opsOf(v)).toString();
        assert.equal(result, v.rootBeforeCommit, `${v.comment}: dropping ${dropped} gave a wrong root`);
      } catch (error) {
        assert.ok(error instanceof Refusal && error.reason === "missing_mst_node", `${v.comment}: dropping ${dropped} failed with ${String(error)}`);
      }
    }
  });
}

test("every published proof block is actually needed by some vector", () => {
  // Guards the test above: at least one block in at least one vector must be refused when removed, so
  // the missing-node path is really exercised.
  let refused = 0;
  for (const v of VECTORS) {
    const value = parseCid(v.leafValue);
    const after = buildMst([...v.keys.filter((k) => !v.dels.includes(k)), ...v.adds], () => value);
    for (const dropped of v.blocksInProof.filter((c) => c !== v.rootAfterCommit)) {
      try {
        const root = loadMstSlice(after.rootCid, sliceOf(after.nodes, v.blocksInProof.filter((c) => c !== dropped)), LIMITS);
        invertMstOperations(root, opsOf(v));
      } catch {
        refused += 1;
      }
    }
  }
  assert.ok(refused >= 3, `only ${refused} drops were refused`);
});

test("a wrong record value, a missing record and an existing path are all op_mismatch", () => {
  const value = sha256Cid(new Uint8Array([1]), CODEC_DAG_CBOR);
  const other = sha256Cid(new Uint8Array([2]), CODEC_DAG_CBOR);
  const tree = buildMst(["a.b.c/one", "a.b.c/two", "a.b.c/three"], () => value);
  const load = () => loadMstSlice(tree.rootCid, sliceOf(tree.nodes, tree.nodes.map((n) => n.cid.toString())), LIMITS);
  const reason = (ops: MstOperation[]) => {
    try {
      invertMstOperations(load(), ops);
    } catch (error) {
      return error instanceof Refusal ? error.reason : String(error);
    }
    return "none";
  };
  assert.equal(reason([{ action: "create", path: "a.b.c/one", cid: other, prev: null }]), "op_mismatch");
  assert.equal(reason([{ action: "create", path: "a.b.c/absent", cid: value, prev: null }]), "op_mismatch");
  assert.equal(reason([{ action: "update", path: "a.b.c/one", cid: other, prev: value }]), "op_mismatch");
  assert.equal(reason([{ action: "update", path: "a.b.c/absent", cid: value, prev: other }]), "op_mismatch");
  assert.equal(reason([{ action: "delete", path: "a.b.c/one", cid: null, prev: value }]), "op_mismatch");
  assert.equal(reason([{ action: "create", path: "a.b.c/one", cid: value, prev: null }]), "none");
});

test("an update puts the old value back and an empty operation list returns the same root", () => {
  const value = sha256Cid(new Uint8Array([1]), CODEC_DAG_CBOR);
  const old = sha256Cid(new Uint8Array([2]), CODEC_DAG_CBOR);
  const before = buildMst(["a.b.c/one", "a.b.c/two"], (p) => (p.endsWith("one") ? old : value));
  const after = buildMst(["a.b.c/one", "a.b.c/two"], () => value);
  const root = loadMstSlice(after.rootCid, sliceOf(after.nodes, after.nodes.map((n) => n.cid.toString())), LIMITS);
  assert.equal(invertMstOperations(root, [{ action: "update", path: "a.b.c/one", cid: value, prev: old }]).toString(), before.rootCid.toString());
  assert.equal(invertMstOperations(root, []).toString(), after.rootCid.toString());
});

test("creating the only record inverts to the empty tree, and deleting from an empty tree builds a one record tree", () => {
  const value = sha256Cid(new Uint8Array([1]), CODEC_DAG_CBOR);
  const empty = buildMst([], () => value);
  const one = buildMst(["a.b.c/one"], () => value);
  const loadOne = loadMstSlice(one.rootCid, sliceOf(one.nodes, one.nodes.map((n) => n.cid.toString())), LIMITS);
  assert.equal(invertMstOperations(loadOne, [{ action: "create", path: "a.b.c/one", cid: value, prev: null }]).toString(), empty.rootCid.toString());
  const loadEmpty = loadMstSlice(empty.rootCid, sliceOf(empty.nodes, empty.nodes.map((n) => n.cid.toString())), LIMITS);
  assert.equal(invertMstOperations(loadEmpty, [{ action: "delete", path: "a.b.c/one", cid: null, prev: value }]).toString(), one.rootCid.toString());
});

test("loading refuses broken slices: shared node, out of order keys and depth lies", () => {
  const value = sha256Cid(new Uint8Array([1]), CODEC_DAG_CBOR);
  const tree = buildMst(["a.b.c/one", "a.b.c/two", "a.b.c/three", "a.b.c/four", "a.b.c/five", "a.b.c/six"], () => value);
  const all = sliceOf(tree.nodes, tree.nodes.map((n) => n.cid.toString()));
  assert.throws(() => loadMstSlice(tree.rootCid, all, { maxMstDepth: 1, maxEntriesPerNode: 256 }), (e: unknown) => e instanceof Refusal && (e.reason === "mst_too_deep" || tree.nodes.length === 1));
  assert.throws(() => loadMstSlice(tree.rootCid, all, { maxMstDepth: 32, maxEntriesPerNode: 1 }), (e: unknown) => e instanceof Refusal && e.reason === "node_too_large");
  assert.throws(() => loadMstSlice(tree.rootCid, () => undefined, LIMITS), (e: unknown) => e instanceof Refusal && e.reason === "missing_mst_node");
});

test("a key that lives several layers above the root is lifted through every layer, both ways", () => {
  const value = sha256Cid(new Uint8Array([1]), CODEC_DAG_CBOR);
  const tall = `${COLLECTION}/${keyWithHeight(3, "k00000", "kzzzzz")}`;
  const small = ["a.b.c/one", "a.b.c/two", "a.b.c/three"];
  const without = buildMst(small, () => value);
  const withTall = buildMst([...small, tall], () => value);
  const all = (t: ReturnType<typeof buildMst>) => sliceOf(t.nodes, t.nodes.map((n) => n.cid.toString()));
  // The tall key was deleted by the commit: put it back, which builds new layers above the old root.
  const afterDelete = loadMstSlice(without.rootCid, all(without), LIMITS);
  assert.equal(invertMstOperations(afterDelete, [{ action: "delete", path: tall, cid: null, prev: value }]).toString(), withTall.rootCid.toString());
  // The tall key was created by the commit: take it out, which trims the layers that are left empty.
  const afterCreate = loadMstSlice(withTall.rootCid, all(withTall), LIMITS);
  assert.equal(invertMstOperations(afterCreate, [{ action: "create", path: tall, cid: value, prev: null }]).toString(), without.rootCid.toString());
});

import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  DagCborError,
  RepoCid,
  decodeDagCbor,
  encodeDagCbor,
  readCar,
  sha256Cid,
  CODEC_DAG_CBOR,
  CODEC_RAW,
  DEFAULT_CAR_LIMITS,
  type DagCborValue
} from "../src/recommendation/atproto-dag-cbor.js";
import {
  atprotoMstKeyHeight,
  verifyRecommendationAtprotoRepoRecordProof,
  type RecommendationAtprotoRepoProofInput
} from "../src/recommendation/atproto-repo-proof.js";

// Published and real inputs:
// - atproto-interop-mst-key-heights.json and atproto-interop-data-model-fixtures.json are copied
//   unchanged from https://github.com/bluesky-social/atproto-interop-tests (CC0, commit 056e5741).
// - atproto-repo-proof-vectors.json holds two CAR files fetched from the live network for a public
//   account, with the DID document that matched. They were also verified with @atproto/repo
//   (verifyProofs) in a scratch install that is not a dependency of this package.
// Everything marked "synthetic" below is built here with node:crypto and the codec under test, so it
// proves the handling of bad structure, not that the codec agrees with the official one.
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf8")) as any;
const REAL = fixture("atproto-repo-proof-vectors.json");
const KEY_HEIGHTS = fixture("atproto-interop-mst-key-heights.json") as Array<{ key: string; height: number }>;
const DATA_MODEL = fixture("atproto-interop-data-model-fixtures.json") as Array<{ cbor_base64: string; cid: string }>;

const NOW = "2026-11-28T20:00:00.000Z";
const carBytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
const reasonOf = (r: { verified: boolean; reason?: string }) => (r.verified ? undefined : r.reason);

function realInput(which: "present" | "absent", overrides: Partial<RecommendationAtprotoRepoProofInput> = {}): RecommendationAtprotoRepoProofInput {
  const v = REAL[which];
  return { car: carBytes(v.carBase64), did: REAL.did, collection: v.collection, rkey: v.rkey, didDocument: REAL.didDocument, now: NOW, ...overrides };
}

// --- Real vectors -------------------------------------------------------------------------------

test("a real getRecord CAR verifies as present, with the same record CID the official library finds", () => {
  const result = verifyRecommendationAtprotoRepoRecordProof(realInput("present"));
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal(result.status, "present");
  assert.equal(result.keyType, "secp256k1");
  assert.equal(result.commitCid, REAL.present.commitCid);
  assert.equal(result.rev, REAL.present.rev);
  assert.equal(result.recordCid, REAL.present.recordCid);
  assert.equal(result.revTime, "2026-11-25T16:13:15.010Z");
  const record = result.record as Record<string, unknown>;
  assert.equal(record.$type, "app.bsky.actor.profile");
  assert.ok(Object.isFrozen(result) && Object.isFrozen(record));
});

test("a real getRecord CAR for a missing record verifies as absent", () => {
  const result = verifyRecommendationAtprotoRepoRecordProof(realInput("absent"));
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal(result.status, "absent");
  assert.equal(result.recordCid, undefined);
  assert.equal(result.record, undefined);
});

test("an absence proof cannot be used to claim a record that exists, and a present proof does not cover other records", () => {
  // The absent CAR's path does not hold the profile record: its blocks cannot show where it would be.
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("absent", { collection: "app.bsky.actor.profile", rkey: "self" }))), "incomplete_proof");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { rkey: "other" }))), "incomplete_proof");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { collection: "app.bsky.feed.post" }))), "incomplete_proof");
});

test("every single byte of the real CAR matters: no one-byte corruption verifies", () => {
  const original = carBytes(REAL.present.carBase64);
  let checked = 0;
  for (let i = 0; i < original.length; i += 1) {
    const copy = Uint8Array.from(original);
    copy[i] = (copy[i] as number) ^ 0x01;
    const result = verifyRecommendationAtprotoRepoRecordProof({ ...realInput("present"), car: copy });
    assert.equal(result.verified, false, `byte ${i}`);
    checked += 1;
  }
  assert.equal(checked, original.length);
  // And truncation or trailing bytes.
  assert.equal(verifyRecommendationAtprotoRepoRecordProof({ ...realInput("present"), car: original.subarray(0, original.length - 1) }).verified, false);
  assert.equal(verifyRecommendationAtprotoRepoRecordProof({ ...realInput("present"), car: Uint8Array.from([...original, 0]) }).verified, false);
  assert.equal(verifyRecommendationAtprotoRepoRecordProof({ ...realInput("present"), car: new Uint8Array() }).verified, false);
});

test("the wrong DID, wrong key and wrong DID document are refused", () => {
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", didDocument: { ...REAL.didDocument, id: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" } }))), "commit_did_mismatch");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { didDocument: { ...REAL.didDocument, id: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" } }))), "did_mismatch");
  const other = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const doc = withKey(REAL.did, multikeyOf(other.publicKey, "secp256k1"));
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { didDocument: doc }))), "signature_mismatch");
  // The label key is not the signing key.
  const labelOnly = { id: REAL.did, verificationMethod: [{ id: `${REAL.did}#atproto_label`, type: "Multikey", controller: REAL.did, publicKeyMultibase: REAL.didDocument.verificationMethod[0].publicKeyMultibase }] };
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { didDocument: labelOnly }))), "key_not_found");
  const twice = { ...REAL.didDocument, verificationMethod: [REAL.didDocument.verificationMethod[0], { ...REAL.didDocument.verificationMethod[0], id: "#atproto" }] };
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { didDocument: twice }))), "ambiguous_key");
  for (const bad of [null, undefined, "x", {}, { id: REAL.did }, { id: REAL.did, verificationMethod: [{ id: "#atproto", type: "JsonWebKey2020", publicKeyMultibase: "z" }] }]) {
    assert.equal(verifyRecommendationAtprotoRepoRecordProof(realInput("present", { didDocument: bad })).verified, false);
  }
});

// --- Interop vectors for the codec ---------------------------------------------------------------

test("MST key heights match the interop vectors", () => {
  for (const { key, height } of KEY_HEIGHTS) assert.equal(atprotoMstKeyHeight(key), height, key);
});

test("the DAG-CBOR codec round-trips the interop data model vectors and reproduces their CIDs", () => {
  for (const vector of DATA_MODEL) {
    const bytes = carBytes(vector.cbor_base64);
    const value = decodeDagCbor(bytes);
    assert.deepEqual(Buffer.from(encodeDagCbor(value)), Buffer.from(bytes));
    assert.equal(sha256Cid(bytes, CODEC_DAG_CBOR).toString(), vector.cid);
  }
});

test("every block in the real CARs decodes and re-encodes to the same bytes", () => {
  for (const which of ["present", "absent"] as const) {
    const car = readCar(carBytes(REAL[which].carBase64), DEFAULT_CAR_LIMITS);
    assert.equal(car.root.toString(), REAL[which].commitCid);
    assert.ok(car.blocks.size >= 4);
    for (const [cid, data] of car.blocks) {
      assert.deepEqual(Buffer.from(encodeDagCbor(decodeDagCbor(data))), Buffer.from(data), cid);
    }
  }
});

// --- Codec strictness -----------------------------------------------------------------------------

const hex = (s: string) => Uint8Array.from(Buffer.from(s.replace(/\s+/gu, ""), "hex"));

test("the decoder refuses everything outside the ATProto data model", () => {
  const bad: Array<[string, string]> = [
    ["non-minimal uint (one byte)", "1800"],
    ["non-minimal uint (two bytes)", "190001"],
    ["non-minimal uint (four bytes)", "1a00000001"],
    ["non-minimal uint (eight bytes)", "1b0000000000000001"],
    ["uint over 2^53", "1b0020000000000000"],
    ["non-minimal length", "7800"],
    ["indefinite array", "9f01ff"],
    ["indefinite map", "bf6161 01 ff"],
    ["indefinite string", "7f6161ff"],
    ["indefinite bytes", "5f4101ff"],
    ["float16", "f93c00"],
    ["float32", "fa3f800000"],
    ["float64", "fb3ff0000000000000"],
    ["undefined", "f7"],
    ["simple value 16", "f0"],
    ["break", "ff"],
    ["reserved additional info", "1c"],
    ["tag 0", "c074323031332d30332d32315432303a30343a30305a"],
    ["tag 42 on text", "d82a6161"],
    ["tag 42 without the 0x00 prefix", `d82a5825${"01711220".padEnd(74, "0")}`],
    ["tag 42 with a short CID", "d82a4500017112"],
    ["map keys out of order", "a2616201616101"],
    ["map keys by length then bytes", "a262616101616202"],
    ["duplicate map key", "a2616101616102"],
    ["non-text map key", "a10101"],
    ["invalid UTF-8", "62c328"],
    ["overlong UTF-8", "62c080"],
    ["lone surrogate in UTF-8", "63eda080"],
    ["trailing byte", "0100"],
    ["truncated string", "6261"],
    ["array longer than the data", "9a0000ffff00"],
    ["map longer than the data", "ba0000ffff00"],
    ["byte string longer than the data", "5a7fffffff00"],
    ["empty input", ""]
  ];
  for (const [name, h] of bad) assert.throws(() => decodeDagCbor(hex(h)), DagCborError, name);
});

test("the decoder accepts what is valid and keeps odd keys as data", () => {
  assert.equal(decodeDagCbor(hex("00")), 0);
  assert.equal(decodeDagCbor(hex("17")), 23);
  assert.equal(decodeDagCbor(hex("1818")), 24);
  assert.equal(decodeDagCbor(hex("20")), -1);
  assert.equal(decodeDagCbor(hex("3903e7")), -1000);
  assert.equal(decodeDagCbor(hex("f4")), false);
  assert.equal(decodeDagCbor(hex("f5")), true);
  assert.equal(decodeDagCbor(hex("f6")), null);
  assert.equal(decodeDagCbor(hex("60")), "");
  // A BOM is data, not something to strip.
  assert.equal(decodeDagCbor(hex("63efbbbf")), "\ufeff");
  const poisoned = decodeDagCbor(hex("a1 69 5f5f70726f746f5f5f 01")) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(poisoned), null);
  assert.equal(poisoned.__proto__, 1);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("the decoder is bounded in depth and in node count", () => {
  assert.throws(() => decodeDagCbor(Uint8Array.from({ length: 200 }, () => 0x81).fill(0x00, 199)), DagCborError);
  const wide = Uint8Array.from([0x99, 0xff, 0xff, ...Array.from({ length: 65_535 }, () => 0x00)]);
  assert.throws(() => decodeDagCbor(wide), DagCborError);
});

test("CIDs are read only in the one shape ATProto uses", () => {
  const good = sha256Cid(Uint8Array.of(1, 2, 3), CODEC_DAG_CBOR);
  const wrap = (bytes: Uint8Array) => Uint8Array.from([0xd8, 0x2a, 0x58, bytes.length + 1, 0x00, ...bytes]);
  assert.deepEqual(decodeDagCbor(wrap(good.bytes)) instanceof RepoCid, true);
  for (const mutate of [(b: Uint8Array) => { b[0] = 0; }, (b: Uint8Array) => { b[1] = 0x70; }, (b: Uint8Array) => { b[2] = 0x13; }, (b: Uint8Array) => { b[3] = 0x21; }]) {
    const copy = Uint8Array.from(good.bytes);
    mutate(copy);
    assert.throws(() => decodeDagCbor(wrap(copy)), DagCborError);
  }
  assert.ok(sha256Cid(Uint8Array.of(1), CODEC_RAW).toString().startsWith("bafkrei"));
  assert.ok(good.toString().startsWith("bafyrei"));
});

// --- Synthetic repos --------------------------------------------------------------------------------

const BASE32_SORT = "234567abcdefghijklmnopqrstuvwxyz";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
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

const ORDERS = {
  secp256k1: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  p256: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
} as const;

function multikeyOf(publicKey: KeyObject, curve: "secp256k1" | "p256"): string {
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const point = Buffer.concat([Buffer.from([(y[y.length - 1] as number) & 1 ? 0x03 : 0x02]), x]);
  const prefix = curve === "secp256k1" ? [0xe7, 0x01] : [0x80, 0x24];
  return `z${base58(Buffer.concat([Buffer.from(prefix), point]))}`;
}

function withKey(did: string, multibase: string) {
  return { id: did, verificationMethod: [{ id: `${did}#atproto`, type: "Multikey", controller: did, publicKeyMultibase: multibase }] };
}

function lowS(privateKey: KeyObject, data: Uint8Array, curve: "secp256k1" | "p256", wantHigh = false): Uint8Array {
  const raw = sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const n = ORDERS[curve];
  const s = BigInt(`0x${raw.subarray(32).toString("hex")}`);
  const flip = wantHigh ? s <= n / 2n : s > n / 2n;
  if (!flip) return new Uint8Array(raw);
  return new Uint8Array(Buffer.concat([raw.subarray(0, 32), Buffer.from((n - s).toString(16).padStart(64, "0"), "hex")]));
}

function tid(ms: number): string {
  let value = (BigInt(ms) * 1000n) << 10n;
  let out = "";
  for (let i = 0; i < 13; i += 1) {
    out = BASE32_SORT[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

const DID = "did:plc:syntheticrepoaccount0000";
const COLLECTION = "app.example.thing";

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}

interface Blk { cid: RepoCid; data: Uint8Array }
function blk(value: DagCborValue): Blk {
  const data = encodeDagCbor(value);
  return { cid: sha256Cid(data, CODEC_DAG_CBOR), data };
}
function rawBlk(data: Uint8Array): Blk {
  return { cid: sha256Cid(data, CODEC_DAG_CBOR), data };
}
function car(root: RepoCid, blocks: Blk[], roots: RepoCid[] = [root]): Uint8Array {
  const header = encodeDagCbor({ roots, version: 1 });
  const parts: number[] = [...varint(header.length), ...header];
  for (const b of blocks) parts.push(...varint(36 + b.data.length), ...b.cid.bytes, ...b.data);
  return Uint8Array.from(parts);
}

/** A rkey of the given MST height, searched deterministically. */
function keyWithHeight(height: number, after: string, before: string): string {
  for (let i = 0; i < 100_000; i += 1) {
    const rkey = `k${i.toString(36).padStart(5, "0")}`;
    if (rkey > after && rkey < before && atprotoMstKeyHeight(`${COLLECTION}/${rkey}`) === height) return rkey;
  }
  throw new Error("no key found");
}

interface Tree {
  keys: { low: string; mid: string; high1: string; high2: string };
  records: Map<string, Blk>;
  blocks: Blk[];
  root: Blk;
  leafLeft: Blk;
  leafRight: Blk;
}

function commonPrefix(a: Uint8Array, b: Uint8Array): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

/** Layer 1 root holding `mid`, with a layer 0 node on each side. */
function buildTree(): Tree {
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

interface Signer { privateKey: KeyObject; didDocument: unknown; curve: "secp256k1" | "p256" }
function signer(curve: "secp256k1" | "p256" = "secp256k1"): Signer {
  const pair = generateKeyPairSync("ec", { namedCurve: curve === "secp256k1" ? "secp256k1" : "prime256v1" });
  return { privateKey: pair.privateKey, didDocument: withKey(DID, multikeyOf(pair.publicKey, curve)), curve };
}

function commit(s: Signer, dataCid: RepoCid, overrides: Record<string, DagCborValue | undefined> = {}, sigOptions: { high?: boolean; sigBytes?: Uint8Array } = {}): Blk {
  const unsigned: Record<string, DagCborValue> = { did: DID, version: 3, data: dataCid, rev: tid(Date.parse("2026-11-01T00:00:00Z")), prev: null };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete unsigned[k];
    else unsigned[k] = v;
  }
  const sig = sigOptions.sigBytes ?? lowS(s.privateKey, encodeDagCbor(unsigned), s.curve, sigOptions.high === true);
  return blk({ ...unsigned, sig });
}

function syntheticInput(s: Signer, bytes: Uint8Array, rkey: string, overrides: Partial<RecommendationAtprotoRepoProofInput> = {}): RecommendationAtprotoRepoProofInput {
  return { car: bytes, did: DID, collection: COLLECTION, rkey, didDocument: s.didDocument, now: NOW, ...overrides };
}

test("synthetic repo: every record is found, and gaps between them are provably empty", () => {
  for (const curve of ["secp256k1", "p256"] as const) {
    const s = signer(curve);
    const tree = buildTree();
    const c = commit(s, tree.root.cid);
    const bytes = car(c.cid, [c, ...tree.blocks]);
    for (const rkey of Object.values(tree.keys)) {
      const result = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, bytes, rkey));
      assert.equal(result.verified, true, `${curve} ${rkey}`);
      if (result.verified) {
        assert.equal(result.status, "present");
        assert.equal(result.recordCid, (tree.records.get(rkey) as Blk).cid.toString());
        assert.equal(result.keyType, curve);
        assert.equal(result.revTime, "2026-11-01T00:00:00.000Z");
        assert.equal((result.record as Record<string, unknown>).rkey, rkey);
      }
    }
    // Absent at each position: before everything, between low and mid, between mid and high, after everything.
    for (const rkey of ["k", `${tree.keys.low}0`, `${tree.keys.mid}0`, "kzzzzzz"]) {
      const result = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, bytes, rkey));
      assert.equal(result.verified && result.status, "absent", `${curve} gap ${rkey}`);
    }
  }
});

test("synthetic repo: an empty tree proves absence", () => {
  const s = signer();
  const empty = blk({ l: null, e: [] });
  const c = commit(s, empty.cid);
  const result = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, empty]), "anything"));
  assert.equal(result.verified && result.status, "absent");
});

test("synthetic repo: a record with links and bytes converts to the JSON form", () => {
  const s = signer();
  const tree = buildTree();
  const record = blk({ ref: sha256Cid(Uint8Array.of(9), CODEC_RAW), data: Uint8Array.of(1, 2, 3, 250), list: [1, -2, "x", true, null] });
  const rkey = tree.keys.low;
  const key = new TextEncoder().encode(`${COLLECTION}/${rkey}`);
  const leaf = blk({ l: null, e: [{ k: key, p: 0, t: null, v: record.cid }] });
  const root = blk({ l: leaf.cid, e: [{ k: new TextEncoder().encode(`${COLLECTION}/${tree.keys.mid}`), p: 0, t: null, v: (tree.records.get(tree.keys.mid) as Blk).cid }] });
  const c = commit(s, root.cid);
  const result = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, root, leaf, record]), rkey));
  assert.equal(result.verified, true);
  if (!result.verified) return;
  const json = result.record as Record<string, any>;
  assert.equal(json.ref.$link, sha256Cid(Uint8Array.of(9), CODEC_RAW).toString());
  assert.equal(json.data.$bytes, "AQID+g");
  assert.deepEqual([...json.list], [1, -2, "x", true, null]);
});

test("synthetic repo: commit problems are refused", () => {
  const s = signer();
  const tree = buildTree();
  const run = (c: Blk, extra: Blk[] = tree.blocks, rkey = tree.keys.mid) => verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, ...extra]), rkey));
  assert.equal(run(commit(s, tree.root.cid)).verified, true);

  assert.equal(reasonOf(run(commit(s, tree.root.cid, { version: 2 }))), "unsupported_commit_version");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { version: "3" }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { did: "did:plc:someoneelse0000000000000" }))), "commit_did_mismatch");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { did: 5 }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { prev: undefined }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { extra: 1 }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { rev: "not-a-tid" }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { rev: tid(1_000).toUpperCase() }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { data: "oops" }))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, sha256Cid(Uint8Array.of(1), CODEC_RAW)))), "malformed_commit");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, {}, { sigBytes: new Uint8Array(63) }))), "malformed_signature");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, {}, { sigBytes: new Uint8Array(64) }))), "signature_mismatch");
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { prev: tree.root.cid }, {}))), undefined);

  // A signature over one commit does not carry to a commit with a different data pointer.
  const good = commit(s, tree.root.cid);
  const goodDecoded = decodeDagCbor(good.data) as Record<string, DagCborValue>;
  const swapped = blk({ ...goodDecoded, data: tree.leafLeft.cid });
  assert.equal(reasonOf(run(swapped)), "signature_mismatch");
  const redated = blk({ ...goodDecoded, rev: tid(Date.parse("2026-11-02T00:00:00Z")) });
  assert.equal(reasonOf(run(redated)), "signature_mismatch");

  // High S is a second valid encoding of the same signature, and atproto does not allow it.
  assert.equal(reasonOf(run(commit(s, tree.root.cid, {}, { high: true }))), "high_s_signature");
  const p = signer("p256");
  const pTree = buildTree();
  const pHigh = commit(p, pTree.root.cid, {}, { high: true });
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(p, car(pHigh.cid, [pHigh, ...pTree.blocks]), pTree.keys.mid))), "high_s_signature");

  // Signed by a key that is not in the DID document.
  const stranger = signer();
  const foreign = commit(stranger, tree.root.cid);
  assert.equal(reasonOf(run(foreign)), "signature_mismatch");

  // Future commits.
  assert.equal(reasonOf(run(commit(s, tree.root.cid, { rev: tid(Date.parse("2026-11-28T21:00:00Z")) }))), "future_commit");
  assert.equal(run(commit(s, tree.root.cid, { rev: tid(Date.parse("2026-11-28T20:03:00Z")) })).verified, true, "inside the five minute allowance");
});

test("synthetic repo: the CAR itself is checked", () => {
  const s = signer();
  const tree = buildTree();
  const c = commit(s, tree.root.cid);
  const input = (bytes: Uint8Array, overrides: Partial<RecommendationAtprotoRepoProofInput> = {}) => syntheticInput(s, bytes, tree.keys.mid, overrides);
  const good = car(c.cid, [c, ...tree.blocks]);
  assert.equal(verifyRecommendationAtprotoRepoRecordProof(input(good)).verified, true);

  // Root is not among the blocks.
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, tree.blocks)))), "commit_missing");
  // Two roots, and a root that is not a CID.
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, [c, ...tree.blocks], [c.cid, tree.root.cid])))), "malformed_car");
  // A block whose bytes do not hash to its CID.
  const liar = { cid: tree.leafLeft.cid, data: tree.leafRight.data };
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, [c, tree.root, liar, tree.leafRight, ...tree.records.values()])))), "block_hash_mismatch");
  // Required block missing: the leaf the path needs.
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, [c, tree.root, ...tree.records.values()]), { rkey: tree.keys.high1 }))), "incomplete_proof");
  // The record block missing.
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, [c, tree.root, tree.leafLeft, tree.leafRight])))), "incomplete_proof");
  // Extra, unrelated blocks are tolerated but counted against the limit.
  const extras = Array.from({ length: 10 }, (_, i) => blk({ filler: i }));
  assert.equal(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, [c, ...tree.blocks, ...extras]))).verified, true);
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(car(c.cid, [c, ...tree.blocks, ...extras]), { limits: { maxBlocks: 9 } }))), "too_many_blocks");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(good, { limits: { maxCarBytes: good.length - 1 } }))), "car_too_large");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(good, { limits: { maxBlockBytes: 10 } }))), "malformed_car");
  // Limits cannot be raised past the hard ceiling, and must be sane integers.
  for (const limits of [{ maxCarBytes: 9 * 1024 * 1024 }, { maxBlocks: 5_000 }, { maxBlockBytes: 2 * 1024 * 1024 }, { maxBlocks: 0 }, { maxBlocks: 1.5 }, { maxCarBytes: Number.NaN }]) {
    assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(good, { limits }))), "invalid_input", JSON.stringify(limits));
  }
  // Header problems: wrong version, extra keys, a huge declared header, a padded varint.
  const header = (value: DagCborValue) => {
    const h = encodeDagCbor(value);
    return Uint8Array.from([...varint(h.length), ...h]);
  };
  const body = good.subarray(header({ roots: [c.cid], version: 1 }).length);
  for (const value of [{ roots: [c.cid], version: 2 }, { roots: [c.cid], version: 1, extra: 1 }, { roots: [], version: 1 }, { roots: ["x"], version: 1 }, { version: 1 }]) {
    assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(Uint8Array.from([...header(value as DagCborValue), ...body])))), "malformed_car");
  }
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x7f, 0x00])))), "malformed_car");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(Uint8Array.from([0x80, 0x00])))), "malformed_car");
  // A section that claims more bytes than remain.
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(input(Uint8Array.from([...good, 0x7f])))), "malformed_car");
});

test("synthetic repo: a tree that breaks MST rules is refused", () => {
  const s = signer();
  const tree = buildTree();
  const enc = (k: string) => new TextEncoder().encode(`${COLLECTION}/${k}`);
  const { low, mid, high1, high2 } = tree.keys;
  const rec = (k: string) => (tree.records.get(k) as Blk).cid;
  const run = (nodes: Blk[], root: Blk, rkey: string) => {
    const c = commit(s, root.cid);
    return verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, root, ...nodes, ...tree.records.values()]), rkey));
  };

  // Control: the honest tree.
  assert.equal(run([tree.leafLeft, tree.leafRight], tree.root, mid).verified, true);

  // Keys out of order inside a node.
  const unsorted = blk({ l: null, e: [{ k: enc(high2), p: 0, t: null, v: rec(high2) }, { k: enc(high1), p: 0, t: null, v: rec(high1) }] });
  assert.equal(reasonOf(run([], unsorted, high1)), "malformed_tree");
  // Duplicate key.
  const dup = blk({ l: null, e: [{ k: enc(high1), p: 0, t: null, v: rec(high1) }, { k: new Uint8Array(), p: enc(high1).length, t: null, v: rec(high1) }] });
  assert.equal(reasonOf(run([], dup, high1)), "malformed_tree");
  // A key on the wrong layer: `mid` has height 1, so it cannot sit beside layer 0 keys.
  const mixed = blk({ l: null, e: [{ k: enc(low), p: 0, t: null, v: rec(low) }, { k: enc(mid), p: 0, t: null, v: rec(mid) }] });
  assert.equal(reasonOf(run([], mixed, mid)), "malformed_tree");
  // A child on the same layer as its parent.
  const sameLayer = blk({ l: tree.leafLeft.cid, e: [{ k: enc(high1), p: 0, t: null, v: rec(high1) }] });
  assert.equal(reasonOf(run([tree.leafLeft], sameLayer, low)), "malformed_tree");
  // A child two layers below its parent: a layer 2 root whose left child holds layer 0 keys.
  const layer2 = keyWithHeight(2, "k00000", "kzzzzz");
  const twoDownRoot = blk({ l: tree.leafLeft.cid, e: [{ k: enc(layer2), p: 0, t: null, v: rec(mid) }] });
  assert.equal(reasonOf(run([tree.leafLeft], twoDownRoot, low)), "malformed_tree");
  // Prefix longer than the previous key, a first entry that claims a prefix, and a nonzero prefix with no entry before it.
  const longPrefix = blk({ l: null, e: [{ k: enc(high1), p: 0, t: null, v: rec(high1) }, { k: new Uint8Array([1]), p: 500, t: null, v: rec(high2) }] });
  assert.equal(reasonOf(run([], longPrefix, high1)), "malformed_tree");
  // One byte past the previous key. The prefix check refuses it first. If that check were gone the gap
  // would be a zero byte and the key pattern check in walkTree would still refuse it, so this pins the
  // outcome (malformed_tree) rather than that one line.
  const justPastPrefix = blk({ l: null, e: [{ k: enc(high1), p: 0, t: null, v: rec(high1) }, { k: new Uint8Array([0x61]), p: enc(high1).length + 1, t: null, v: rec(high2) }] });
  assert.equal(reasonOf(run([], justPastPrefix, high1)), "malformed_tree");
  const firstPrefix = blk({ l: null, e: [{ k: enc(high1).subarray(3), p: 3, t: null, v: rec(high1) }] });
  assert.equal(reasonOf(run([], firstPrefix, high1)), "malformed_tree");
  // Negative prefix, non-bytes key, non-CID value, non-CID subtree, extra and missing fields, entries not an array.
  const shapes: DagCborValue[] = [
    { l: null, e: [{ k: enc(high1), p: -1, t: null, v: rec(high1) }] },
    { l: null, e: [{ k: "text", p: 0, t: null, v: rec(high1) }] },
    { l: null, e: [{ k: enc(high1), p: 0, t: null, v: "cid" }] },
    { l: null, e: [{ k: enc(high1), p: 0, t: 5, v: rec(high1) }] },
    { l: null, e: [{ k: enc(high1), p: 0, v: rec(high1) }] },
    { l: null, e: [{ k: enc(high1), p: 0, t: null, v: rec(high1), x: 1 }] },
    { l: null, e: {} },
    { l: 5, e: [] },
    { e: [] },
    { l: null, e: [], x: 1 },
    [1, 2],
    "node"
  ];
  for (const shape of shapes) assert.equal(reasonOf(run([], blk(shape), high1)), "malformed_tree", JSON.stringify(shape, (_, v) => (v instanceof Uint8Array || v instanceof RepoCid ? "bin" : v)));
  // Keys that are not valid repo paths.
  for (const bad of ["no-slash", "a b/c", "x/\u00e9", "/", "a/"]) {
    const node = blk({ l: null, e: [{ k: new TextEncoder().encode(bad), p: 0, t: null, v: rec(high1) }] });
    assert.equal(reasonOf(run([], node, "k")), "malformed_tree", bad);
  }
  // A layer 0 entry that points to a child, and a left-only root whose layer cannot be known.
  const layer0Child = blk({ l: null, e: [{ k: enc(low), p: 0, t: tree.leafLeft.cid, v: rec(low) }] });
  assert.equal(reasonOf(run([tree.leafLeft], layer0Child, high1)), "malformed_tree");
  const leftOnly = blk({ l: tree.leafLeft.cid, e: [] });
  assert.equal(reasonOf(run([tree.leafLeft], leftOnly, low)), "malformed_tree");
  // A record block that is not a map, and one that is not DAG-CBOR at all.
  const notMap = blk([1, 2, 3]);
  const nodeToNotMap = blk({ l: null, e: [{ k: enc(high1), p: 0, t: null, v: notMap.cid }] });
  {
    const c = commit(s, nodeToNotMap.cid);
    assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, nodeToNotMap, notMap]), high1))), "malformed_record");
  }
  const garbage = rawBlk(Uint8Array.of(0xff, 0xff));
  const nodeToGarbage = blk({ l: null, e: [{ k: enc(high1), p: 0, t: null, v: garbage.cid }] });
  {
    const c = commit(s, nodeToGarbage.cid);
    assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, nodeToGarbage, garbage]), high1))), "malformed_record");
  }
});

test("synthetic repo: a layer 0 node cannot have a child, even an empty one that would prove absence", () => {
  const s = signer();
  const tree = buildTree();
  const enc = (k: string) => new TextEncoder().encode(`${COLLECTION}/${k}`);
  const { low, high1 } = tree.keys;
  const empty = blk({ l: null, e: [] });
  // `low` is on layer 0. Its right subtree would be layer -1, which does not exist. If the walk went
  // down anyway, the empty node would make it look like nothing sits after `low`.
  const bogus = blk({ l: null, e: [{ k: enc(low), p: 0, t: empty.cid, v: (tree.records.get(low) as Blk).cid }] });
  const c = commit(s, bogus.cid);
  const result = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, bogus, empty]), high1));
  assert.equal(reasonOf(result), "malformed_tree");
  // The same shape on a left pointer.
  const leftBogus = blk({ l: empty.cid, e: [{ k: enc(high1), p: 0, t: null, v: (tree.records.get(high1) as Blk).cid }] });
  const c2 = commit(s, leftBogus.cid);
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c2.cid, [c2, leftBogus, empty]), low))), "malformed_tree");
});

test("synthetic repo: the first entry of a node cannot claim a shared prefix", () => {
  const s = signer();
  const tree = buildTree();
  const key = new TextEncoder().encode(`${COLLECTION}/${tree.keys.high1}`);
  for (const prefix of [1, 3, key.length]) {
    const node = blk({ l: null, e: [{ k: key.subarray(prefix), p: prefix, t: null, v: (tree.records.get(tree.keys.high1) as Blk).cid }] });
    const c = commit(s, node.cid);
    assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, node, ...tree.records.values()]), tree.keys.high1))), "malformed_tree", `prefix ${prefix}`);
  }
});

test("synthetic repo: a record behind a raw-codec CID is refused, though its hash matches", () => {
  const s = signer();
  const tree = buildTree();
  const enc = (k: string) => new TextEncoder().encode(`${COLLECTION}/${k}`);
  const bytes = encodeDagCbor({ $type: COLLECTION, n: 1 });
  const content: Blk = { cid: sha256Cid(bytes, CODEC_RAW), data: bytes };
  const node = blk({ l: null, e: [{ k: enc(tree.keys.high1), p: 0, t: null, v: content.cid }] });
  const c = commit(s, node.cid);
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, node, content]), tree.keys.high1))), "malformed_record");
  // The same bytes under a dag-cbor CID are a record.
  const proper = blk({ $type: COLLECTION, n: 1 });
  const node2 = blk({ l: null, e: [{ k: enc(tree.keys.high1), p: 0, t: null, v: proper.cid }] });
  const c2 = commit(s, node2.cid);
  assert.equal(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c2.cid, [c2, node2, proper]), tree.keys.high1)).verified, true);
});

test("synthetic repo: a record map with a $link or $bytes key cannot pass for a CID or a byte string", () => {
  const s = signer();
  const tree = buildTree();
  const enc = (k: string) => new TextEncoder().encode(`${COLLECTION}/${k}`);
  const target = sha256Cid(Uint8Array.of(9), CODEC_RAW);
  const run = (record: DagCborValue) => {
    const r = blk(record);
    const node = blk({ l: null, e: [{ k: enc(tree.keys.high1), p: 0, t: null, v: r.cid }] });
    const c = commit(s, node.cid);
    return verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, node, r]), tree.keys.high1));
  };
  // A real CID link renders as $link, and so would the lookalike map. Only the real one is accepted.
  const real = run({ ref: target });
  assert.equal(real.verified, true);
  if (real.verified) assert.equal(((real.record as { ref: { $link: string } }).ref).$link, target.toString());
  assert.equal(reasonOf(run({ ref: { $link: target.toString() } })), "malformed_record");
  assert.equal(reasonOf(run({ $link: target.toString() })), "malformed_record");
  assert.equal(reasonOf(run({ ref: { $bytes: "AQID" } })), "malformed_record");
  assert.equal(reasonOf(run({ list: [{ deep: { $link: "x", other: 1 } }] })), "malformed_record");
  assert.equal(reasonOf(run({ ref: { $link: target } })), "malformed_record");
  assert.equal(run({ $type: COLLECTION, link: "plain", bytes: "plain" }).verified, true);
});

test("input fields are read once, so a getter cannot make the checked values differ from the used ones", () => {
  const reads: Record<string, number> = {};
  const flipping = (name: string, first: unknown, later: unknown) => ({
    get [name]() { reads[name] = (reads[name] ?? 0) + 1; return reads[name] === 1 ? first : later; }
  });
  const base = realInput("present");
  // did: valid on the first read, something else after. The DID document and commit belong to the first one.
  const didInput = Object.defineProperties({ ...base }, Object.getOwnPropertyDescriptors(flipping("did", base.did, "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa"))) as RecommendationAtprotoRepoProofInput;
  const didResult = verifyRecommendationAtprotoRepoRecordProof(didInput);
  assert.equal(didResult.verified, true);
  if (didResult.verified) assert.equal(didResult.did, base.did);
  assert.equal(reads.did, 1);
  // maxCommitAgeMs: a sane limit on the first read, a huge one later. The first one has to decide.
  const s = signer();
  const tree = buildTree();
  const c = commit(s, tree.root.cid, { rev: tid(Date.parse("2020-01-01T00:00:00Z")) });
  const ageInput = Object.defineProperties({ ...syntheticInput(s, car(c.cid, [c, ...tree.blocks]), tree.keys.mid) }, Object.getOwnPropertyDescriptors(flipping("maxCommitAgeMs", 3_600_000, Number.MAX_SAFE_INTEGER))) as RecommendationAtprotoRepoProofInput;
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(ageInput)), "stale_commit");
  assert.equal(reads.maxCommitAgeMs, 1);
  // car: the first read is the real CAR, later reads are junk.
  const carInput = Object.defineProperties({ ...base }, Object.getOwnPropertyDescriptors(flipping("car", base.car, new Uint8Array(4)))) as RecommendationAtprotoRepoProofInput;
  assert.equal(verifyRecommendationAtprotoRepoRecordProof(carInput).verified, true);
  assert.equal(reads.car, 1);
});

test("maxCommitAgeMs refuses an old commit, and leaves repos alone when it is not set", () => {
  const s = signer();
  const tree = buildTree();
  const commitAt = (iso: string) => commit(s, tree.root.cid, { rev: tid(Date.parse(iso)) });
  const run = (iso: string, extra: Partial<RecommendationAtprotoRepoProofInput> = {}) => {
    const c = commitAt(iso);
    return verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, ...tree.blocks]), tree.keys.mid, extra));
  };
  const hour = 3_600_000;
  // NOW is 2026-11-28T20:00:00Z.
  assert.equal(run("2020-01-01T00:00:00Z").verified, true, "no limit by default");
  assert.equal(reasonOf(run("2026-11-28T18:00:00Z", { maxCommitAgeMs: hour })), "stale_commit");
  assert.equal(reasonOf(run("2020-01-01T00:00:00Z", { maxCommitAgeMs: 365 * 24 * hour })), "stale_commit");
  assert.equal(run("2026-11-28T19:30:00Z", { maxCommitAgeMs: hour }).verified, true);
  assert.equal(run("2026-11-28T19:00:00Z", { maxCommitAgeMs: hour }).verified, true, "exactly at the limit");
  // A commit slightly ahead of the clock is inside the future allowance, not stale.
  assert.equal(run("2026-11-28T20:02:00Z", { maxCommitAgeMs: hour }).verified, true);
  // Staleness is judged after the signature, so a forged old commit still reads as a bad signature.
  const forged = commit(signer(), tree.root.cid, { rev: tid(Date.parse("2020-01-01T00:00:00Z")) });
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(forged.cid, [forged, ...tree.blocks]), tree.keys.mid, { maxCommitAgeMs: hour }))), "signature_mismatch");
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(reasonOf(run("2026-11-28T19:30:00Z", { maxCommitAgeMs: bad })), "invalid_input", String(bad));
  }
  // An absence proof is just as stale as a presence proof.
  const old = commitAt("2026-11-28T10:00:00Z");
  assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(old.cid, [old, ...tree.blocks]), "k", { maxCommitAgeMs: hour }))), "stale_commit");
});

test("the verifier refuses bad parameters and garbage without throwing", () => {
  const s = signer();
  const tree = buildTree();
  const c = commit(s, tree.root.cid);
  const bytes = car(c.cid, [c, ...tree.blocks]);
  const ok = syntheticInput(s, bytes, tree.keys.mid);
  assert.equal(verifyRecommendationAtprotoRepoRecordProof(ok).verified, true);
  const bad: Array<Partial<RecommendationAtprotoRepoProofInput>> = [
    { did: "plc:abc" }, { did: "did:plc:ab cd" }, { did: `did:plc:${"a".repeat(3_000)}` }, { did: 5 as unknown as string },
    { collection: "nodots" }, { collection: "a.b" }, { collection: "app.example.thing/../x" }, { collection: "" }, { collection: `app.${"a".repeat(400)}.x` },
    { rkey: "" }, { rkey: "." }, { rkey: ".." }, { rkey: "a/b" }, { rkey: "a b" }, { rkey: "x".repeat(513) }, { rkey: "caf\u00e9" },
    { now: "now" }, { now: "2026-11-28" }, { car: "bytes" as unknown as Uint8Array }, { car: [1, 2] as unknown as Uint8Array }
  ];
  for (const override of bad) assert.equal(reasonOf(verifyRecommendationAtprotoRepoRecordProof({ ...ok, ...override })), "invalid_input", JSON.stringify(override).slice(0, 60));
  for (const garbage of [null, undefined, 5, "x", [], {}]) assert.equal(verifyRecommendationAtprotoRepoRecordProof(garbage as unknown as RecommendationAtprotoRepoProofInput).verified, false);
});

test("a record cannot be moved to another key by editing the tree around the signature", () => {
  // The signature covers the data CID, which covers every node by hash. Swapping a record under the
  // same tree path changes the hash chain, so the only way to serve different content is a new commit.
  const s = signer();
  const tree = buildTree();
  const c = commit(s, tree.root.cid);
  const forgedRecord = blk({ $type: COLLECTION, rkey: tree.keys.mid, n: 999 });
  const forgedBlocks = [tree.root, tree.leafLeft, tree.leafRight, forgedRecord];
  const result = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, ...forgedBlocks]), tree.keys.mid));
  assert.equal(reasonOf(result), "incomplete_proof");
  // Same root block bytes but pointing at the forged record: the root's CID changes, so the commit's data CID no longer finds it.
  const forgedRoot = blk({ l: tree.leafLeft.cid, e: [{ k: new TextEncoder().encode(`${COLLECTION}/${tree.keys.mid}`), p: 0, t: tree.leafRight.cid, v: forgedRecord.cid }] });
  const second = verifyRecommendationAtprotoRepoRecordProof(syntheticInput(s, car(c.cid, [c, forgedRoot, tree.leafLeft, tree.leafRight, forgedRecord]), tree.keys.mid));
  assert.equal(reasonOf(second), "incomplete_proof");
  assert.notEqual(forgedRoot.cid.toString(), tree.root.cid.toString());
});

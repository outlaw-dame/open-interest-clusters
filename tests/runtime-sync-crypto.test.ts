import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import vm from "node:vm";

import { sha256Bytes } from "../src/runtime/hash.js";
import { bytesToHex, randomUuid, sha256HexSync, sha256Sync, timingSafeEqualBytes } from "../src/runtime/sync-crypto.js";
import { recommendationEvidenceContentDigest } from "../src/recommendation/evidence-attestation.js";
import { hashEmbeddingText } from "../src/embedding/refresh.js";

const enc = new TextEncoder();

// FIPS 180-4 example messages (the "abc", the 448-bit and the one-million-'a' vectors).
const KNOWN: ReadonlyArray<readonly [string, string]> = [
  ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
  ["abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"],
  ["a".repeat(1_000_000), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"]
];

test("sha256Bytes matches the FIPS 180-4 known answers", () => {
  for (const [input, hex] of KNOWN) assert.equal(bytesToHex(sha256Bytes(enc.encode(input))), hex);
});

test("sha256Bytes agrees with node:crypto around every padding boundary", () => {
  for (const length of [0, 1, 54, 55, 56, 57, 62, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 4097]) {
    const data = new Uint8Array(length).map((_, index) => (index * 31 + length) & 0xff);
    assert.equal(bytesToHex(sha256Bytes(data)), createHash("sha256").update(data).digest("hex"), `length ${length}`);
  }
});

test("sha256Bytes does not modify its input and returns a fresh array", () => {
  const data = enc.encode("abc");
  const copy = data.slice();
  const first = sha256Bytes(data);
  first[0] = (first[0] as number) ^ 0xff;
  assert.deepEqual(data, copy);
  assert.equal(bytesToHex(sha256Bytes(data)), KNOWN[1]?.[1]);
});

test("a Uint8Array from another realm is bytes, and sha256Bytes and sha256Sync accept and refuse the same things", () => {
  const foreign = vm.runInNewContext("new Uint8Array([97, 98, 99])") as Uint8Array;
  assert.equal(foreign instanceof Uint8Array, false, "the fixture really is from another realm");
  assert.equal(bytesToHex(sha256Bytes(foreign)), KNOWN[1]?.[1]);
  assert.equal(bytesToHex(sha256Sync(foreign)), KNOWN[1]?.[1]);
  const foreignBuffer = vm.runInNewContext("Buffer.from('abc')", { Buffer }) as Uint8Array;
  assert.equal(bytesToHex(sha256Bytes(foreignBuffer)), KNOWN[1]?.[1]);

  const refused: unknown[] = [
    new Uint16Array([97, 98, 99]), new Uint8ClampedArray([97, 98, 99]), new Int8Array([97, 98, 99]), new DataView(new ArrayBuffer(3)),
    new ArrayBuffer(3), [97, 98, 99], { length: 3 }, null, undefined, 3,
    vm.runInNewContext("new Uint8ClampedArray(3)"), vm.runInNewContext("new Uint16Array(3)"),
    // A view of another type cannot pass by claiming to be a Uint8Array.
    Object.defineProperty(new Uint16Array(3), Symbol.toStringTag, { value: "Uint8Array" }),
    { [Symbol.toStringTag]: "Uint8Array", length: 3 }
  ];
  for (const input of refused) {
    assert.throws(() => sha256Bytes(input as Uint8Array), TypeError);
    assert.throws(() => sha256Sync(input as Uint8Array), TypeError);
  }
});

test("sha256Bytes takes bytes and nothing else: no string, array, array-like or other typed array is hashed as zeros", () => {
  const notBytes: unknown[] = ["abc", [97, 98, 99], { length: 3 }, new Uint16Array([97, 98, 99]), new Uint8ClampedArray([97, 98, 99]), new DataView(new ArrayBuffer(3)), new ArrayBuffer(3), null, undefined, 3];
  for (const input of notBytes) {
    assert.throws(() => sha256Bytes(input as Uint8Array), (error: unknown) => error instanceof TypeError && error.message === "sha256Bytes expects a Uint8Array.");
  }
  // A Node Buffer is a Uint8Array, and so is a view that does not start at the beginning of its buffer.
  assert.equal(bytesToHex(sha256Bytes(Buffer.from("abc"))), KNOWN[1]?.[1]);
  const shifted = new Uint8Array(enc.encode("xxabcyy").buffer, 2, 3);
  assert.equal(bytesToHex(sha256Bytes(shifted)), KNOWN[1]?.[1]);
});

test("sha256Sync gives the same bytes as the portable implementation, for bytes and text", () => {
  for (const [input] of KNOWN.slice(0, 3)) {
    assert.deepEqual(sha256Sync(input), sha256Bytes(enc.encode(input)));
    assert.deepEqual(sha256Sync(enc.encode(input)), sha256Bytes(enc.encode(input)));
  }
});

test("sha256Sync hashes text as UTF-8 the way node:crypto does, including a lone surrogate", () => {
  for (const text of ["emoji 🧠", "\ud800 lone high", "lone low \udc00", "é\u0000"]) {
    assert.equal(sha256HexSync(text), createHash("sha256").update(text, "utf8").digest("hex"));
  }
});

test("sha256Sync still works when no native hash can be found", async () => {
  const proc = (globalThis as { process: { getBuiltinModule?: unknown } }).process;
  const original = proc.getBuiltinModule;
  // The lookup is cached per module instance, so load a fresh copy of the module with the hook hidden.
  proc.getBuiltinModule = undefined;
  try {
    const fresh = await import(`../src/runtime/sync-crypto.js?no-native=${Date.now()}`) as typeof import("../src/runtime/sync-crypto.js");
    assert.equal(fresh.sha256HexSync("abc"), KNOWN[1]?.[1]);
    assert.equal(fresh.sha256HexSync("\ud800"), createHash("sha256").update("\ud800", "utf8").digest("hex"));
  } finally {
    proc.getBuiltinModule = original;
  }
});

test("timingSafeEqualBytes compares by value and refuses unequal lengths", () => {
  assert.equal(timingSafeEqualBytes(enc.encode("abc"), enc.encode("abc")), true);
  assert.equal(timingSafeEqualBytes(enc.encode("abc"), enc.encode("abd")), false);
  assert.equal(timingSafeEqualBytes(enc.encode("abc"), enc.encode("abcd")), false);
  assert.equal(timingSafeEqualBytes(new Uint8Array(), new Uint8Array()), true);
});

test("randomUuid returns distinct version 4 UUIDs", () => {
  const a = randomUuid();
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.notEqual(a, randomUuid());
});

test("migrated digests keep their exact historical values", () => {
  assert.equal(hashEmbeddingText("abc"), KNOWN[1]?.[1]);
  assert.equal(recommendationEvidenceContentDigest({ a: 1 }), `sha256:${createHash("sha256").update('{"a":1}', "utf8").digest("hex")}`);
});

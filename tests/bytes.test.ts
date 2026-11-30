import test from "node:test";
import assert from "node:assert/strict";

import { base64ToBytes, bytesEqual, bytesToBase64, utf8Bytes } from "../src/runtime/bytes.js";

// Deterministic generator so failures are reproducible.
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function bufferBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

test("bytesToBase64 matches Buffer for every length up to 70 and for large input", () => {
  const next = lcg(1);
  for (let length = 0; length <= 70; length += 1) {
    const bytes = Uint8Array.from({ length }, () => next() & 0xff);
    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
  }
  const big = Uint8Array.from({ length: 1_000_003 }, () => next() & 0xff);
  assert.equal(bytesToBase64(big), Buffer.from(big).toString("base64"));
  assert.equal(bytesToBase64(new Uint8Array()), "");
});

test("base64ToBytes matches Buffer on padding variants, alphabets and junk", () => {
  const cases = [
    "", "A", "AB", "ABC", "ABCD", "AB==", "ABC=", "A===", "====", "AB=C", "AB==CD", "AA==AA==",
    "AB==\n", " AB CD ", "AB\nCD\r\nEF", "ab+/", "ab-_", "-_-_", "A\u00e9BCD", "\u0000AB", "AB!CD", "AB*C",
    "QUJD", "QUJDRA", "QUJDRA=", "QUJDRA==", "QUJDRA===", "Zm9vYg==", "Zm9vYg", "Zg=", "Zh==", "Zi=="
  ];
  for (const text of cases) assert.deepEqual(base64ToBytes(text), bufferBase64(text), JSON.stringify(text));
});

test("base64ToBytes matches Buffer on random strings from a mixed alphabet", () => {
  const next = lcg(7);
  const pool = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_=  \n\u00ff\u2603!";
  for (let round = 0; round < 3000; round += 1) {
    const length = next() % 40;
    let text = "";
    for (let i = 0; i < length; i += 1) text += pool[next() % pool.length];
    assert.deepEqual(base64ToBytes(text), bufferBase64(text), JSON.stringify(text));
  }
});

test("base64ToBytes round trips what bytesToBase64 writes", () => {
  const next = lcg(3);
  for (let length = 0; length < 100; length += 1) {
    const bytes = Uint8Array.from({ length }, () => next() & 0xff);
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  }
});

test("utf8Bytes matches Buffer including lone surrogates and astral characters", () => {
  for (const text of ["", "plain", "caf\u00e9", "\u2603", "\u{1f600}", "a\ud800b", "\udc00", "\ud83d", "x\ud83d\ude00y", "\u0000"]) {
    assert.deepEqual(utf8Bytes(text), new Uint8Array(Buffer.from(text, "utf8")), JSON.stringify(text));
    assert.equal(utf8Bytes(text).length, Buffer.byteLength(text, "utf8"));
  }
});

test("bytesEqual compares contents and length", () => {
  assert.equal(bytesEqual(new Uint8Array(), new Uint8Array()), true);
  assert.equal(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2)), true);
  assert.equal(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), false);
  assert.equal(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2, 0)), false);
  assert.equal(bytesEqual(Uint8Array.of(1), Uint8Array.of()), false);
});

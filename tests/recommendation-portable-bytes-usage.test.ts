import test from "node:test";
import assert from "node:assert/strict";

import { parseStructuredDictionary, serializeSfItem, StructuredFieldError } from "../src/recommendation/http-structured-fields.js";
import { recommendationEvidenceContentDigest } from "../src/recommendation/evidence-attestation.js";
import { sha256HexSync } from "../src/runtime/sync-crypto.js";

// These pin behavior that used to depend on Buffer, so the portable byte helpers cannot drift from it.

test("structured field byte sequences decode canonical base64 and refuse everything else", () => {
  const parsed = parseStructuredDictionary("sig=:AQID:");
  assert.deepEqual(parsed[0]?.value.kind === "bytes" ? parsed[0].value.value : undefined, Uint8Array.of(1, 2, 3));
  const empty = parseStructuredDictionary("sig=::");
  assert.deepEqual(empty[0]?.value.kind === "bytes" ? empty[0].value.value : undefined, new Uint8Array());
  // Unpadded, non-canonical trailing bits, wrong alphabet, stray padding, and whitespace all fail.
  for (const body of ["AQI", "AR==", "AQI=A", "AQ-_", "A===", "AQ ID", "AQI\n", "=AQI"]) {
    assert.throws(() => parseStructuredDictionary(`sig=:${body}:`), StructuredFieldError, body);
  }
});

test("structured field byte items serialize as padded base64", () => {
  for (const bytes of [new Uint8Array(), Uint8Array.of(255), Uint8Array.of(255, 254), Uint8Array.of(0, 1, 2, 3)]) {
    const text = serializeSfItem({ value: { kind: "bytes", value: bytes }, params: [] });
    assert.equal(text, `:${Buffer.from(bytes).toString("base64")}:`);
  }
});

test("evidence digests of byte values and multibyte strings keep their previous value", () => {
  const bytes = Uint8Array.of(0, 1, 250, 251, 252);
  assert.equal(
    recommendationEvidenceContentDigest({ b: bytes }),
    `sha256:${sha256HexSync(`{"b":bytes(${JSON.stringify(Buffer.from(bytes).toString("base64"))})}`)}`
  );
  // 1 MiB limit is measured in UTF-8 bytes, so multibyte text hits it before the character count does.
  const tooBig = "\u2603".repeat(400_000);
  assert.throws(() => recommendationEvidenceContentDigest({ s: tooBig }), TypeError);
  assert.doesNotThrow(() => recommendationEvidenceContentDigest({ s: "a".repeat(1_000_000) }));
});

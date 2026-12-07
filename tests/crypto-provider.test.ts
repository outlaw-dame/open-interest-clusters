import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  CryptoProviderError,
  guardCryptoProvider,
  snapshotCryptoPublicKeyInput,
  withCryptoTimeout,
  type CryptoProvider,
  type CryptoPublicKey,
  type CryptoSignatureAlgorithm
} from "../src/runtime/crypto-provider.js";
import { createNodeCryptoProvider } from "../src/runtime/crypto-provider-node.js";
import { createWebCryptoProvider } from "../src/runtime/crypto-provider-webcrypto.js";
import { resolveDefaultCryptoProvider } from "../src/runtime/crypto-provider-default.js";
import { importAtprotoMultikey } from "../src/recommendation/atproto-multikey.js";
import { KEYS, SIGNED_LABELS } from "./atproto-label-vectors.js";

// Known answers, with where they come from:
//  - SHA-2 "abc" and "": FIPS 180-4 / NIST CAVP example values.
//  - Ed25519: RFC 8032 section 7.1, TEST 1, 2 and 3 (read from the RFC text on 2026-11-29).
//  - ECDSA P-256 / SHA-256 and P-384 / SHA-384, message "sample": RFC 6979 appendix A.2.5 and A.2.6.
//  - RSA PKCS#1 v1.5 / SHA-256: draft-cavage-http-signatures-12 appendix C.1, from tests/fixtures/http-signature-vectors.json.
//  - secp256k1 and P-256 over ATProto labels: signed by @atproto/crypto, see tests/atproto-label-vectors.ts.

const enc = new TextEncoder();
const hex = (value: string): Uint8Array => Uint8Array.from((value.replace(/\s+/gu, "").match(/../gu) ?? []).map((pair) => Number.parseInt(pair, 16)));
const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const nodeProvider = await createNodeCryptoProvider();
const webProvider = createWebCryptoProvider();
const PROVIDERS: ReadonlyArray<readonly [string, CryptoProvider]> = [["node", nodeProvider], ["webcrypto", webProvider]];

const ED25519: CryptoSignatureAlgorithm = { name: "ed25519" };
const P256: CryptoSignatureAlgorithm = { name: "ecdsa", curve: "p256", hash: "sha-256" };
const P384: CryptoSignatureAlgorithm = { name: "ecdsa", curve: "p384", hash: "sha-384" };
const K1: CryptoSignatureAlgorithm = { name: "ecdsa", curve: "secp256k1", hash: "sha-256" };
const RSA_V15: CryptoSignatureAlgorithm = { name: "rsa-pkcs1-v1_5", hash: "sha-256" };

interface Vector {
  name: string;
  algorithm: CryptoSignatureAlgorithm;
  jwk?: Record<string, string>;
  spki?: Uint8Array;
  pem?: string;
  data: Uint8Array;
  signature: Uint8Array;
}

const ED_SPKI_PREFIX = hex("302a300506032b6570032100");
const edVector = (name: string, publicKey: string, message: string, signature: string): Vector => ({
  name,
  algorithm: ED25519,
  jwk: { kty: "OKP", crv: "Ed25519", x: b64url(hex(publicKey)) },
  spki: Uint8Array.from([...ED_SPKI_PREFIX, ...hex(publicKey)]),
  data: hex(message),
  signature: hex(signature)
});

const fixtures = JSON.parse(readFileSync(new URL("../../tests/fixtures/http-signature-vectors.json", import.meta.url), "utf8")) as {
  cavage: { publicKeyPem: string; default: string };
};

const VECTORS: Vector[] = [
  edVector("RFC 8032 test 1 (empty message)", "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
  edVector("RFC 8032 test 2", "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
  edVector("RFC 8032 test 3", "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
    "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
  {
    name: "RFC 6979 A.2.5 P-256 / SHA-256",
    algorithm: P256,
    jwk: {
      kty: "EC", crv: "P-256",
      x: b64url(hex("60FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB6")),
      y: b64url(hex("7903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299"))
    },
    data: enc.encode("sample"),
    signature: hex("EFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716" + "F7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8")
  },
  {
    name: "RFC 6979 A.2.6 P-384 / SHA-384",
    algorithm: P384,
    jwk: {
      kty: "EC", crv: "P-384",
      x: b64url(hex("EC3A4E415B4E19A4568618029F427FA5DA9A8BC4AE92E02E06AAE5286B300C64DEF8F0EA9055866064A254515480BC13")),
      y: b64url(hex("8015D9B72D7D57244EA8EF9AC0C621896708A59367F9DFB9F54CA84B3F1C9DB1288B231C3AE0D4FE7344FD2533264720"))
    },
    data: enc.encode("sample"),
    signature: hex("94EDBB92A5ECB8AAD4736E56C691916B3F88140666CE9FA73D64C4EA95AD133C81A648152E44ACF96E36DD1E80FABE46" + "99EF4AEB15F178CEA1FE40DB2603138F130E740A19624526203B6351D0A3A94FA329C145786E679E7B82C71A38628AC8")
  },
  {
    name: "draft-cavage C.1 RSA PKCS#1 v1.5 / SHA-256 (1024 bit key)",
    algorithm: RSA_V15,
    pem: fixtures.cavage.publicKeyPem,
    data: enc.encode("date: Sun, 05 Jan 2014 21:31:40 GMT"),
    signature: Uint8Array.from(Buffer.from(fixtures.cavage.default, "base64"))
  }
];

function inputFor(vector: Vector, form: "jwk" | "spki" | "pem") {
  if (form === "jwk" && vector.jwk !== undefined) return { format: "jwk" as const, jwk: vector.jwk };
  if (form === "spki" && vector.spki !== undefined) return { format: "spki" as const, der: vector.spki };
  if (form === "pem" && vector.pem !== undefined) return { format: "pem" as const, pem: vector.pem };
  return undefined;
}

// Provider methods may return a PromiseLike, which assert.rejects does not take directly.
const rejects = (block: unknown, ...rest: [unknown?, string?]): Promise<void> => (assert.rejects as (b: Promise<unknown>, ...r: unknown[]) => Promise<void>)(Promise.resolve(block), ...rest);

const invalidKey = (error: unknown): boolean => error instanceof CryptoProviderError && error.code === "invalid_key";

const flip = (bytes: Uint8Array): Uint8Array => { const copy = bytes.slice(); copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 1; return copy; };

// --- hashing ------------------------------------------------------------------------------------

test("every provider matches the SHA-2 known answers", async () => {
  const kat: Array<["sha-256" | "sha-384" | "sha-512", string, string]> = [
    ["sha-256", "", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["sha-256", "abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["sha-384", "abc", "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"],
    ["sha-512", "abc", "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"]
  ];
  for (const [name, provider] of PROVIDERS) {
    for (const [algorithm, input, expected] of kat) assert.equal(toHex(await provider.digest(algorithm, enc.encode(input))), expected, `${name} ${algorithm}`);
  }
});

// --- signatures: known answers and negatives on every provider ------------------------------------

for (const vector of VECTORS) {
  for (const [name, provider] of PROVIDERS) {
    for (const form of ["jwk", "spki", "pem"] as const) {
      const input = inputFor(vector, form);
      if (input === undefined) continue;
      test(`${name}: ${vector.name} verifies from ${form}, and the usual tampering does not`, async () => {
        const key = await provider.importPublicKey(input);
        assert.equal(provider.supportsSignature(vector.algorithm), true);
        assert.equal(await provider.verifySignature(vector.algorithm, key, vector.data, vector.signature), true);
        assert.equal(await provider.verifySignature(vector.algorithm, key, flip(vector.data.length === 0 ? Uint8Array.of(0) : vector.data), vector.signature), false, "changed message");
        assert.equal(await provider.verifySignature(vector.algorithm, key, vector.data, flip(vector.signature)), false, "changed signature");
        assert.equal(await provider.verifySignature(vector.algorithm, key, vector.data, vector.signature.slice(0, -1)), false, "short signature");
        assert.equal(await provider.verifySignature(vector.algorithm, key, vector.data, new Uint8Array()), false, "empty signature");
        assert.equal(await provider.verifySignature(vector.algorithm, key, vector.data, new Uint8Array(vector.signature.length)), false, "all-zero signature");
      });
    }
  }
}

test("both providers report the same key description for the same key", async () => {
  for (const vector of VECTORS) {
    const input = inputFor(vector, vector.jwk !== undefined ? "jwk" : "pem");
    assert.ok(input);
    const [a, b] = await Promise.all([nodeProvider.importPublicKey(input), webProvider.importPublicKey(input)]);
    assert.deepEqual({ ...a }, { ...b }, vector.name);
  }
  const rsa = await nodeProvider.importPublicKey({ format: "pem", pem: fixtures.cavage.publicKeyPem });
  assert.equal(rsa.modulusBits, 1024);
});

test("a signature checked against the wrong key or the wrong algorithm is refused by every provider", async () => {
  const [ed1, , , p256] = VECTORS as [Vector, Vector, Vector, Vector];
  const ed2 = VECTORS[1] as Vector;
  for (const [name, provider] of PROVIDERS) {
    const wrongKey = await provider.importPublicKey(inputFor(ed2, "jwk") as never);
    assert.equal(await provider.verifySignature(ED25519, wrongKey, ed1.data, ed1.signature), false, `${name} wrong key`);
    const edKey = await provider.importPublicKey(inputFor(ed1, "jwk") as never);
    assert.equal(await provider.verifySignature(P256, edKey, p256.data, p256.signature), false, `${name} ed25519 key, ecdsa algorithm`);
    assert.equal(await provider.verifySignature(RSA_V15, edKey, ed1.data, ed1.signature), false, `${name} ed25519 key, rsa algorithm`);
    const ecKey = await provider.importPublicKey(inputFor(p256, "jwk") as never);
    assert.equal(await provider.verifySignature(P384, ecKey, p256.data, p256.signature), false, `${name} p256 key, p384 algorithm`);
    assert.equal(await provider.verifySignature(ED25519, ecKey, p256.data, p256.signature), false, `${name} p256 key, ed25519 algorithm`);
  }
});

test("a hash that the signature was not made with does not verify", async () => {
  const p256 = VECTORS[3] as Vector;
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey(inputFor(p256, "jwk") as never);
    assert.equal(await provider.verifySignature({ name: "ecdsa", curve: "p256", hash: "sha-512" }, key, p256.data, p256.signature), false, name);
  }
});

// --- secp256k1: Node only ------------------------------------------------------------------------

test("secp256k1 verifies on the Node provider and is described but never verified by Web Crypto", async () => {
  const vector = SIGNED_LABELS.secp256k1[0];
  assert.ok(vector);
  const jwk = importAtprotoMultikey(KEYS.secp256k1).key.export({ format: "jwk" }) as Record<string, string>;
  const data = Uint8Array.from(Buffer.from(vector.cbor, "hex"));
  const signature = Uint8Array.from(Buffer.from(vector.sig, "base64"));

  const key = await nodeProvider.importPublicKey({ format: "jwk", jwk });
  assert.deepEqual({ ...key }, { type: "ec", curve: "secp256k1" });
  assert.equal(nodeProvider.supportsSignature(K1), true);
  assert.equal(await nodeProvider.verifySignature(K1, key, data, signature), true);
  assert.equal(await nodeProvider.verifySignature(K1, key, flip(data), signature), false);
  assert.equal(await nodeProvider.verifySignature(K1, key, data, flip(signature)), false);

  assert.equal(webProvider.supportsSignature(K1), false);
  // Web Crypto reads the key type like the Node provider does (so the verifier reports the same reason for it),
  // but it has no way to verify with this curve: not with its own key, and not with one borrowed from Node.
  const webKey = await webProvider.importPublicKey({ format: "jwk", jwk });
  assert.deepEqual({ ...webKey }, { type: "ec", curve: "secp256k1" });
  assert.equal(await webProvider.verifySignature(K1, webKey, data, signature), false);
  assert.equal(await webProvider.verifySignature(K1, key, data, signature), false);
});

test("the P-256 ATProto label signature verifies on both providers from a Node-exported SPKI", async () => {
  const vector = SIGNED_LABELS.p256[0];
  assert.ok(vector);
  const der = Uint8Array.from(importAtprotoMultikey(KEYS.p256).key.export({ format: "der", type: "spki" }));
  const data = Uint8Array.from(Buffer.from(vector.cbor, "hex"));
  const signature = Uint8Array.from(Buffer.from(vector.sig, "base64"));
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey({ format: "spki", der });
    assert.equal(await provider.verifySignature(P256, key, data, signature), true, name);
    assert.equal(await provider.verifySignature(P256, key, flip(data), signature), false, name);
  }
});

// --- keys that must never import -----------------------------------------------------------------

test("private keys, malformed keys and look-alikes are refused by every provider, with a message that holds no key text", async () => {
  const ed = generateKeyPairSync("ed25519");
  const privatePem = ed.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const privateJwk = ed.privateKey.export({ format: "jwk" }) as Record<string, string>;
  const publicDer = Uint8Array.from(ed.publicKey.export({ format: "der", type: "spki" }));
  const secretLooking = "SECRET-MARKER-12345";
  const bad: Array<[string, unknown]> = [
    ["private PEM", { format: "pem", pem: privatePem }],
    ["public PEM header with garbage", { format: "pem", pem: `-----BEGIN PUBLIC KEY-----\n${secretLooking}\n-----END PUBLIC KEY-----` }],
    ["private JWK", { format: "jwk", jwk: privateJwk }],
    ["public JWK that also names d", { format: "jwk", jwk: { ...(ed.publicKey.export({ format: "jwk" }) as object), d: secretLooking } }],
    ["JWK with a symmetric key", { format: "jwk", jwk: { kty: "oct", k: secretLooking } }],
    ["JWK with an object member", { format: "jwk", jwk: { kty: "OKP", crv: "Ed25519", x: { nested: secretLooking } } }],
    ["SPKI with trailing bytes", { format: "spki", der: Uint8Array.from([...publicDer, 0]) }],
    ["SPKI cut short", { format: "spki", der: publicDer.slice(0, publicDer.length - 1) }],
    ["empty SPKI", { format: "spki", der: new Uint8Array() }],
    ["SPKI that is not DER at all", { format: "spki", der: enc.encode(secretLooking) }],
    ["oversized SPKI", { format: "spki", der: new Uint8Array(20_000) }],
    ["native key from nowhere", { format: "native", key: { secretLooking } }],
    ["unknown format", { format: "raw", bytes: publicDer }],
    ["not an object", secretLooking]
  ];
  for (const [name, provider] of PROVIDERS) {
    for (const [label, input] of bad) {
      await rejects(provider.importPublicKey(input as never), (error: unknown) => {
        assert.ok(error instanceof CryptoProviderError, `${name} ${label}`);
        assert.ok(!error.message.includes(secretLooking) && !error.message.includes(privatePem.slice(30, 60)), `${name} ${label} leaks`);
        return true;
      }, `${name}: ${label}`);
    }
  }
});

test("a PEM is one PUBLIC KEY block and nothing else, the same on every provider", async () => {
  const ed = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const publicPem = ed.publicKey.export({ format: "pem", type: "spki" }) as string;
  const otherPem = other.publicKey.export({ format: "pem", type: "spki" }) as string;
  const privatePem = other.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const message = enc.encode("pem");
  const signature = Uint8Array.from(sign(null, message, ed.privateKey));

  // Blanks around the block and Windows line endings are fine.
  const tolerated = [publicPem, `\n  ${publicPem}\n\n`, publicPem.replace(/\n/gu, "\r\n")];
  for (const [name, provider] of PROVIDERS) {
    for (const [index, pem] of tolerated.entries()) {
      const key = await provider.importPublicKey({ format: "pem", pem });
      assert.equal(await provider.verifySignature(ED25519, key, message, signature), true, `${name} ${index}`);
    }
  }

  const refused: Array<[string, string]> = [
    ["trailing text", `${publicPem}trailing text`],
    ["a second public block", publicPem + otherPem],
    ["a private block after it", publicPem + privatePem],
    ["a private block before it", privatePem + publicPem],
    ["text before it", `note\n${publicPem}`],
    ["a comment line after it", `${publicPem}# comment\n`],
    ["a different label", publicPem.replace(/PUBLIC KEY/gu, "RSA PUBLIC KEY")],
    ["a missing end line", publicPem.slice(0, publicPem.indexOf("-----END"))],
    ["a base64 body with a stray character", publicPem.replace("\n", "\n!")],
    ["a body that is not canonical DER (a byte appended)", `-----BEGIN PUBLIC KEY-----\n${Buffer.from([...(ed.publicKey.export({ format: "der", type: "spki" }) as Buffer), 0]).toString("base64")}\n-----END PUBLIC KEY-----\n`]
  ];
  for (const [name, provider] of PROVIDERS) {
    for (const [label, pem] of refused) {
      await rejects(provider.importPublicKey({ format: "pem", pem }), invalidKey, `${name}: ${label}`);
    }
  }
});

test("a DER length that is not the shortest form is refused as a PEM and as raw SPKI, the same on every provider", async () => {
  const keys = [generateKeyPairSync("ed25519").publicKey, generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey];
  for (const publicKey of keys) {
    const der = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
    assert.ok(der[1] !== undefined && der[1] < 0x80, "the fixture starts with a short-form length");
    const long = (extra: number[]): Uint8Array => Uint8Array.from([der[0] as number, ...extra, ...der.subarray(1)]);
    const variants: Array<[string, Uint8Array]> = [
      ["30 81 xx", long([0x81])],
      ["30 82 00 xx", Uint8Array.from([der[0] as number, 0x82, 0x00, der[1] as number, ...der.subarray(2)])]
    ];
    for (const [name, provider] of PROVIDERS) {
      const key = await provider.importPublicKey({ format: "spki", der });
      assert.ok(key, `${name}: the canonical form imports`);
      for (const [label, bad] of variants) {
        await rejects(provider.importPublicKey({ format: "spki", der: bad }), invalidKey, `${name} spki ${label}`);
        const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(bad).toString("base64")}\n-----END PUBLIC KEY-----\n`;
        await rejects(provider.importPublicKey({ format: "pem", pem }), invalidKey, `${name} pem ${label}`);
      }
    }
  }
});

test("a JWK array whose length changes on each read is capped by the length read first", () => {
  let reads = 0;
  const growing = new Proxy(["AAAA"], {
    get(target, property, receiver) {
      if (property === "length") { reads += 1; return reads === 1 ? 1 : 1000; }
      return Reflect.get(target, property, receiver);
    }
  });
  const copy = snapshotCryptoPublicKeyInput({ format: "jwk", jwk: { ...edJwk(), x5c: growing } });
  assert.deepEqual((copy as unknown as { jwk: { x5c: string[] } }).jwk.x5c, ["AAAA"]);
  assert.equal(reads, 1, "length is read once");
});

test("a public JWK may carry certificate chains and key operations, as the standard allows", async () => {
  const vector = VECTORS[0] as Vector;
  const jwk = { ...(vector.jwk as Record<string, string>), kid: "k1", use: "sig", key_ops: ["verify"], x5c: ["A".repeat(2000), "B".repeat(2000)], ext: true };
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey({ format: "jwk", jwk });
    assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), true, name);
  }
});

test("a public JWK with numeric members such as exp and iat still imports, and a non-finite number does not", async () => {
  const vector = VECTORS[0] as Vector;
  const jwk = { ...(vector.jwk as Record<string, string>), exp: 1_900_000_000, iat: 1_700_000_000, nbf: 0 };
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey({ format: "jwk", jwk });
    assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), true, name);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...jwk, exp: bad } }), (error: unknown) => error instanceof CryptoProviderError, `${name} ${bad}`);
    }
  }
});

// --- the limits on a public JWK ---------------------------------------------------------------------
// 32 members, 16 entries in an array, 8,192 characters in a string. Each is checked on both sides of the
// line, on every provider, so loosening or dropping one fails here.

const edJwk = (): Record<string, unknown> => ({ ...(VECTORS[0] as Vector).jwk });

test("a public JWK may have 32 members and no more", async () => {
  const withMembers = (count: number): Record<string, unknown> => {
    const jwk = edJwk();
    for (let index = 0; Object.keys(jwk).length < count; index += 1) jwk[`m${index}`] = "v";
    return jwk;
  };
  assert.equal(Object.keys(withMembers(32)).length, 32);
  for (const [name, provider] of PROVIDERS) {
    const vector = VECTORS[0] as Vector;
    const key = await provider.importPublicKey({ format: "jwk", jwk: withMembers(32) });
    assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), true, name);
    await rejects(provider.importPublicKey({ format: "jwk", jwk: withMembers(33) }), invalidKey, name);
  }
});

test("a JWK array may hold 16 strings and not 17", async () => {
  for (const [name, provider] of PROVIDERS) {
    await provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), x5c: Array.from({ length: 16 }, () => "AAAA") } });
    await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), x5c: Array.from({ length: 17 }, () => "AAAA") } }), invalidKey, name);
    await provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), key_ops: [] } });
  }
});

test("a JWK string may be 8,192 characters and not 8,193", async () => {
  for (const [name, provider] of PROVIDERS) {
    await provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), kid: "k".repeat(8192) } });
    await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), kid: "k".repeat(8193) } }), invalidKey, name);
    // The same limit applies to each entry of an array.
    await provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), x5c: ["k".repeat(8192)] } });
    await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), x5c: ["k".repeat(8193)] } }), invalidKey, name);
  }
});

test("a JWK member that is an object, null, undefined, a nested array or an array of non-strings is refused; a number or boolean is not", async () => {
  const refused: Array<[string, unknown]> = [
    ["object", { nested: "x" }], ["null", null], ["undefined", undefined], ["function", () => "x"], ["bigint", 1n], ["symbol", Symbol("x")],
    ["nested array", [["a"]]], ["array of numbers", [1, 2]], ["array of objects", [{ a: 1 }]], ["array with undefined", ["a", undefined]]
  ];
  for (const [name, provider] of PROVIDERS) {
    for (const [label, member] of refused) {
      await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), extra: member } }), invalidKey, `${name} ${label}`);
    }
    await provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), extra: 12.5, flag: false, ext: true } });
  }
});

test("a JWK array with holes is refused, though `every` would skip them", async () => {
  const holey: Array<[string, unknown[]]> = [["all holes", new Array(3)], ["one hole", ["AAAA", , "AAAA"]], ["trailing hole", ["AAAA", "AAAA", ,]]];
  for (const [name, provider] of PROVIDERS) {
    for (const [label, list] of holey) {
      await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), x5c: list } }), invalidKey, `${name} ${label}`);
    }
  }
});

test("a multi-prime JWK (`oth`) is refused as private, with or without the other private members", async () => {
  for (const [name, provider] of PROVIDERS) {
    await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), oth: [{ r: "AAAA", d: "AAAA", t: "AAAA" }] } }), invalidKey, name);
    await rejects(provider.importPublicKey({ format: "jwk", jwk: { ...edJwk(), oth: [] } }), invalidKey, name);
  }
});

test("real public keys of every kind stay inside the JWK limits: RSA 4096, EC P-256 and P-384, OKP, with key_ops, ext, a certificate chain", async () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 4096 });
  const rsaJwk = rsa.publicKey.export({ format: "jwk" }) as Record<string, string>;
  assert.equal((rsaJwk.n as string).length, 683);
  const message = enc.encode("limits");
  const rsaSignature = Uint8Array.from(sign("sha256", message, rsa.privateKey));
  const chain = Array.from({ length: 4 }, (_, index) => Buffer.from(`certificate ${index} `.repeat(300)).toString("base64"));
  const extras = { kid: "k1", use: "sig", key_ops: ["verify"], ext: true, x5c: chain, x5t: "AAAA", "x5t#S256": "AAAA", x5u: "https://example.test/cert.pem", exp: 1_900_000_000 };
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey({ format: "jwk", jwk: { ...rsaJwk, ...extras } });
    assert.deepEqual({ ...key }, { type: "rsa", modulusBits: 4096 }, name);
    assert.equal(await provider.verifySignature(RSA_V15, key, message, rsaSignature), true, name);
    for (const vector of [VECTORS[0], VECTORS[3], VECTORS[4]] as Vector[]) {
      const imported = await provider.importPublicKey({ format: "jwk", jwk: { ...vector.jwk, ...extras } });
      assert.equal(await provider.verifySignature(vector.algorithm, imported, vector.data, vector.signature), true, `${name} ${vector.name}`);
    }
  }
});

test("a key imported by one provider cannot be used with another, and a hand-made key does nothing", async () => {
  const vector = VECTORS[0] as Vector;
  const fromNode = await nodeProvider.importPublicKey(inputFor(vector, "jwk") as never);
  assert.equal(await webProvider.verifySignature(ED25519, fromNode, vector.data, vector.signature), false);
  const forged = { type: "ed25519" } as CryptoPublicKey;
  for (const [name, provider] of PROVIDERS) assert.equal(await provider.verifySignature(ED25519, forged, vector.data, vector.signature), false, name);
});

test("the Node provider takes its own KeyObject and nothing else as a native key", async () => {
  const ed = generateKeyPairSync("ed25519");
  const key = await nodeProvider.importPublicKey({ format: "native", key: ed.publicKey });
  const message = enc.encode("native");
  assert.equal(await nodeProvider.verifySignature(ED25519, key, message, sign(null, message, ed.privateKey)), true);
  assert.equal(nodeProvider.isNativeKey?.(ed.publicKey), true);
  await rejects(nodeProvider.importPublicKey({ format: "native", key: ed.privateKey }), CryptoProviderError);
  assert.equal(webProvider.isNativeKey?.(ed.publicKey), false);
  await rejects(webProvider.importPublicKey({ format: "native", key: ed.publicKey }), CryptoProviderError);
});

// --- caller data is snapshotted ------------------------------------------------------------------

test("a JWK changed while the import is pending does not change which key is imported", async () => {
  const [one, two] = [VECTORS[0], VECTORS[1]] as [Vector, Vector];
  for (const [name, provider] of PROVIDERS) {
    const jwk = { ...(one.jwk as Record<string, string>) };
    const pending = provider.importPublicKey({ format: "jwk", jwk });
    jwk.x = (two.jwk as Record<string, string>).x as string;
    const key = await pending;
    assert.equal(await provider.verifySignature(ED25519, key, one.data, one.signature), true, name);
  }
});

test("SPKI bytes changed while the import is pending do not change which key is imported", async () => {
  const [one, two] = [VECTORS[0], VECTORS[1]] as [Vector, Vector];
  for (const [name, provider] of PROVIDERS) {
    const der = (one.spki as Uint8Array).slice();
    const pending = provider.importPublicKey({ format: "spki", der });
    der.set((two.spki as Uint8Array));
    const key = await pending;
    assert.equal(await provider.verifySignature(ED25519, key, one.data, one.signature), true, name);
  }
});

test("a provider that reads its input late still sees the copy made at the call, not the caller's later edits", async () => {
  const [one, two] = [VECTORS[0], VECTORS[1]] as [Vector, Vector];
  for (const [name, base] of PROVIDERS) {
    const provider = guardCryptoProvider({ ...base, importPublicKey: async (input) => { await Promise.resolve(); await Promise.resolve(); return base.importPublicKey(input); } });
    const der = (one.spki as Uint8Array).slice();
    const jwk = { ...(one.jwk as Record<string, string>) };
    const [pendingDer, pendingJwk] = [provider.importPublicKey({ format: "spki", der }), provider.importPublicKey({ format: "jwk", jwk })];
    der.set(two.spki as Uint8Array);
    jwk.x = (two.jwk as Record<string, string>).x as string;
    for (const key of [await pendingDer, await pendingJwk]) assert.equal(await provider.verifySignature(ED25519, key, one.data, one.signature), true, name);
  }
});

test("message and signature bytes changed while a verify is pending do not change the verdict", async () => {
  const vector = VECTORS[1] as Vector;
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey(inputFor(vector, "jwk") as never);
    const data = vector.data.slice();
    const signature = vector.signature.slice();
    const pending = provider.verifySignature(ED25519, key, data, signature);
    data.fill(0);
    signature.fill(0);
    assert.equal(await pending, true, name);
  }
});

test("an algorithm object changed while a verify is pending does not change what is checked", async () => {
  const vector = VECTORS[3] as Vector;
  for (const [name, provider] of PROVIDERS) {
    const key = await provider.importPublicKey(inputFor(vector, "jwk") as never);
    const algorithm = { name: "ecdsa", curve: "p256", hash: "sha-256" } as { name: string; curve: string; hash: string };
    const pending = provider.verifySignature(algorithm as CryptoSignatureAlgorithm, key, vector.data, vector.signature);
    algorithm.hash = "sha-512";
    assert.equal(await pending, true, name);
  }
});

// --- a provider that misbehaves fails closed -----------------------------------------------------

function broken(overrides: Partial<Record<keyof CryptoProvider, unknown>>): CryptoProvider {
  return guardCryptoProvider({ ...nodeProvider, ...overrides } as CryptoProvider);
}

test("a provider that throws never yields a pass", async () => {
  const vector = VECTORS[0] as Vector;
  const boom = () => { throw new Error("boom with a key: SECRET"); };
  const provider = broken({ digest: boom, verifySignature: boom, randomBytes: boom, timingSafeEqual: boom, supportsSignature: boom });
  const key = await provider.importPublicKey(inputFor(vector, "jwk") as never);
  assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), false);
  assert.equal(provider.supportsSignature(ED25519), false);
  await rejects(provider.digest("sha-256", enc.encode("x")), (error: unknown) => error instanceof CryptoProviderError && error.code === "provider_failure" && !error.message.includes("SECRET"));
  assert.throws(() => provider.randomBytes(16), CryptoProviderError);
  assert.equal(provider.timingSafeEqual(Uint8Array.of(1), Uint8Array.of(1)), false);
  const failing = broken({ importPublicKey: boom });
  await rejects(failing.importPublicKey(inputFor(vector, "jwk") as never), (error: unknown) => error instanceof CryptoProviderError && !error.message.includes("SECRET"));
});

test("a provider that rejects asynchronously never yields a pass", async () => {
  const vector = VECTORS[0] as Vector;
  const provider = broken({ verifySignature: () => Promise.reject(new Error("no")), digest: () => Promise.reject(new Error("no")) });
  const key = await provider.importPublicKey(inputFor(vector, "jwk") as never);
  assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), false);
  await rejects(provider.digest("sha-256", enc.encode("x")), CryptoProviderError);
});

test("only a literal true counts as a valid signature", async () => {
  const vector = VECTORS[0] as Vector;
  for (const junk of [1, "true", "yes", {}, [], null, undefined, Promise.resolve("true"), NaN]) {
    const provider = broken({ verifySignature: () => junk });
    const key = await provider.importPublicKey(inputFor(vector, "jwk") as never);
    assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), false, String(junk));
  }
});

test("digest answers of the wrong type or length are refused", async () => {
  for (const junk of ["abc", null, undefined, new Uint8Array(31), new Uint8Array(33), new Uint8Array(32).buffer, [1, 2, 3], {}]) {
    const provider = broken({ digest: () => junk });
    await rejects(provider.digest("sha-256", enc.encode("x")), CryptoProviderError, String(junk));
  }
  await rejects(broken({ digest: () => new Uint8Array(32) }).digest("sha-512", enc.encode("x")), CryptoProviderError, "a sha-512 answer has to be 64 bytes");
});

test("key descriptions of the wrong shape are refused", async () => {
  const vector = VECTORS[0] as Vector;
  const junk: unknown[] = [null, "ed25519", {}, { type: "dsa" }, { type: "ec" }, { type: "ec", curve: "p521" }, { type: "rsa" }, { type: "rsa", modulusBits: 8 }, { type: "rsa", modulusBits: 1e9 }, { type: "rsa", modulusBits: 2048.5 }];
  for (const item of junk) {
    await rejects(broken({ importPublicKey: () => item }).importPublicKey(inputFor(vector, "jwk") as never), CryptoProviderError, JSON.stringify(item));
  }
});

test("random bytes of the wrong length, the wrong type, or all zeros are refused", () => {
  for (const junk of [new Uint8Array(15), new Uint8Array(17), "0123456789abcdef", null, new Uint8Array(16)]) {
    assert.throws(() => broken({ randomBytes: () => junk }).randomBytes(16), CryptoProviderError, String(junk));
  }
  for (const length of [0, -1, 1.5, 65_537, Number.NaN]) assert.throws(() => nodeProvider.randomBytes(length), CryptoProviderError, String(length));
  for (const [, provider] of PROVIDERS) {
    const a = provider.randomBytes(32);
    assert.equal(a.length, 32);
    assert.notDeepEqual(a, provider.randomBytes(32));
  }
});

test("timingSafeEqual refuses unequal lengths without asking the provider, and only a literal true is equal", () => {
  let asked = 0;
  const provider = broken({ timingSafeEqual: () => { asked += 1; return 1 as unknown as boolean; } });
  assert.equal(provider.timingSafeEqual(Uint8Array.of(1), Uint8Array.of(1, 2)), false);
  assert.equal(asked, 0);
  assert.equal(provider.timingSafeEqual(Uint8Array.of(1), Uint8Array.of(1)), false);
  for (const [, real] of PROVIDERS) {
    assert.equal(real.timingSafeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2)), true);
    assert.equal(real.timingSafeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), false);
  }
});

test("an algorithm the provider does not claim is refused, and so is a malformed one", async () => {
  const vector = VECTORS[0] as Vector;
  let verified = 0;
  const provider = broken({ supportsSignature: () => false, verifySignature: () => { verified += 1; return true; } });
  const key = await provider.importPublicKey(inputFor(vector, "jwk") as never);
  assert.equal(await provider.verifySignature(ED25519, key, vector.data, vector.signature), false);
  assert.equal(verified, 0, "the provider is not asked to verify what it does not support");
  const lenient = broken({ verifySignature: () => { verified += 1; return true; } });
  const lenientKey = await lenient.importPublicKey(inputFor(vector, "jwk") as never);
  for (const bad of [null, "ed25519", {}, { name: "hmac" }, { name: "ecdsa", curve: "p521", hash: "sha-256" }, { name: "ecdsa", curve: "p256", hash: "md5" }, { name: "rsa-pss", hash: "sha-256", saltLength: -1 }, { name: "rsa-pss", hash: "sha-256", saltLength: 99_999 }]) {
    assert.equal(await lenient.verifySignature(bad as never, lenientKey, vector.data, vector.signature), false, JSON.stringify(bad));
    assert.equal(lenient.supportsSignature(bad as never), false);
  }
  assert.equal(verified, 0);
});

test("a provider that is missing a method cannot be wrapped, and changing it afterwards changes nothing", async () => {
  assert.throws(() => guardCryptoProvider({ ...nodeProvider, digest: undefined } as never), CryptoProviderError);
  assert.throws(() => guardCryptoProvider(null as never), CryptoProviderError);
  const vector = VECTORS[0] as Vector;
  const mutable = { ...nodeProvider } as { -readonly [K in keyof CryptoProvider]: CryptoProvider[K] };
  const wrapped = guardCryptoProvider(mutable);
  mutable.verifySignature = () => true;
  const key = await wrapped.importPublicKey(inputFor(vector, "jwk") as never);
  assert.equal(await wrapped.verifySignature(ED25519, key, flip(vector.data.length === 0 ? Uint8Array.of(0) : vector.data), vector.signature), false);
  assert.equal(guardCryptoProvider(wrapped), wrapped, "wrapping twice returns the same guarded provider");
});

test("the guard checks key type and key origin itself, so a permissive provider cannot be talked into a pass", async () => {
  const [ed, p256] = [VECTORS[0], VECTORS[3]] as [Vector, Vector];
  const permissive = broken({ verifySignature: () => true });
  const edKey = await permissive.importPublicKey(inputFor(ed, "jwk") as never);
  const ecKey = await permissive.importPublicKey(inputFor(p256, "jwk") as never);
  assert.equal(await permissive.verifySignature(ED25519, edKey, ed.data, ed.signature), true, "control: the permissive provider says yes when the pairing is right");
  assert.equal(await permissive.verifySignature(P256, edKey, ed.data, ed.signature), false, "ed25519 key with an ECDSA scheme");
  assert.equal(await permissive.verifySignature(RSA_V15, edKey, ed.data, ed.signature), false, "ed25519 key with an RSA scheme");
  assert.equal(await permissive.verifySignature(P384, ecKey, p256.data, p256.signature), false, "P-256 key with a P-384 scheme");
  assert.equal(await permissive.verifySignature(ED25519, ecKey, p256.data, p256.signature), false, "EC key with Ed25519");
  assert.equal(await permissive.verifySignature(ED25519, { type: "ed25519" }, ed.data, ed.signature), false, "a key description nobody issued");
  const other = broken({ verifySignature: () => true });
  const foreign = await other.importPublicKey(inputFor(ed, "jwk") as never);
  assert.equal(await permissive.verifySignature(ED25519, foreign, ed.data, ed.signature), false, "a key issued by a different guard");
});

test("a provider that scribbles on its input cannot change the caller's bytes", async () => {
  const data = enc.encode("keep me");
  const copy = data.slice();
  const provider = broken({ digest: (_algorithm: unknown, bytes: Uint8Array) => { bytes.fill(7); return new Uint8Array(32).fill(1); } });
  await provider.digest("sha-256", data);
  assert.deepEqual(data, copy);
});

// --- availability and defaults ------------------------------------------------------------------

test("the default provider on Node is the Node provider, and it is kept after the first lookup", async () => {
  const first = await resolveDefaultCryptoProvider();
  assert.equal(first.id, "node");
  assert.equal(await resolveDefaultCryptoProvider(), first);
});

test("Web Crypto provider says it is unavailable, rather than failing later, when the platform has none", () => {
  assert.throws(() => createWebCryptoProvider({ crypto: {} as Crypto }), (error: unknown) => error instanceof CryptoProviderError && error.code === "unavailable");
});

test("SHA-256 from the provider and from node:crypto agree on random inputs", async () => {
  for (let length = 0; length < 300; length += 37) {
    const data = nodeProvider.randomBytes(Math.max(length, 1)).subarray(0, length);
    const expected = createHash("sha256").update(data).digest("hex");
    for (const [name, provider] of PROVIDERS) assert.equal(toHex(await provider.digest("sha-256", data)), expected, name);
  }
});

// --- withCryptoTimeout -----------------------------------------------------------------------------------

test("withCryptoTimeout passes answers and errors through unchanged and keeps the other methods", async () => {
  const vector = VECTORS[0] as Vector;
  for (const [name, provider] of PROVIDERS) {
    const bounded = withCryptoTimeout(provider, 5_000);
    assert.equal(bounded.id, provider.id);
    const key = await bounded.importPublicKey(inputFor(vector, "jwk") as never);
    assert.equal(await bounded.verifySignature(ED25519, key, vector.data, vector.signature), true, name);
    assert.equal(await bounded.verifySignature(ED25519, key, vector.data, flip(vector.signature)), false, name);
    assert.equal(toHex(await bounded.digest("sha-256", enc.encode("abc"))), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", name);
    // The provider's own refusal is not turned into a timeout.
    await rejects(bounded.importPublicKey({ format: "jwk", jwk: { kty: "oct", k: "AAAA" } }), invalidKey, name);
    assert.equal(bounded.supportsSignature(ED25519), true);
    assert.equal(bounded.randomBytes(8).length, 8);
    assert.equal(bounded.timingSafeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2)), true);
    assert.equal(bounded.timingSafeEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), false);
    assert.equal(typeof bounded.isNativeKey, typeof provider.isNativeKey);
  }
});

test("withCryptoTimeout turns a call that never settles, or throws at once, into a rejection, and only a timeout is a timeout", async (t) => {
  const hangs = withCryptoTimeout({ ...nodeProvider, digest: () => new Promise<never>(() => {}) }, 25);
  await rejects(hangs.digest("sha-256", new Uint8Array(1)), (error: unknown) => error instanceof CryptoProviderError && error.code === "timeout" && error.message === "The crypto provider did not answer in time.");
  // An unguarded provider may throw synchronously, which must come out as a rejection of the same kind as any other failure.
  const throws = withCryptoTimeout({ ...nodeProvider, digest: () => { throw new RangeError("sync"); } }, 5_000);
  const cleared = t.mock.method(globalThis, "clearTimeout");
  await rejects(throws.digest("sha-256", new Uint8Array(1)), RangeError);
  assert.equal(cleared.mock.callCount(), 1, "the timer of a call that threw is cleared");
});

test("withCryptoTimeout refuses a limit that is not a whole number of milliseconds from 1 to 60,000", () => {
  for (const bad of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 60_001, "5" as unknown as number]) {
    assert.throws(() => withCryptoTimeout(nodeProvider, bad), (error: unknown) => error instanceof CryptoProviderError && error.code === "invalid_input", String(bad));
  }
  assert.doesNotThrow(() => withCryptoTimeout(nodeProvider, 1));
  assert.doesNotThrow(() => withCryptoTimeout(nodeProvider, 60_000));
});

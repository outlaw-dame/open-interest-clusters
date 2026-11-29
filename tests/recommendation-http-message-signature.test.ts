import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createSecretKey, generateKeyPairSync, sign, constants, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  verifyRecommendationHttpMessageSignature,
  type RecommendationHttpSignatureMessage,
  type RecommendationHttpSignaturePolicy,
  type RecommendationHttpSignatureResolvedKey
} from "../src/recommendation/http-message-signature.js";
import { parseStructuredDictionary } from "../src/recommendation/http-structured-fields.js";

// Vectors: RFC 9421 Appendix B and draft-cavage-http-signatures-12 Appendix C, fetched from the
// published documents and extracted by script into tests/fixtures/http-signature-vectors.json.
// Nothing in that file was typed from memory. The cavage draft says its own vectors are old and
// possibly wrong; they verify here, and that is all this suite claims about them.
interface Vectors {
  rfc9421: {
    keys: Record<string, string>;
    request: { method: string; url: string; headers: [string, string][]; body: string };
    response: { status: number; headers: [string, string][]; body: string };
    cases: Record<string, { signatureInput: string; signature: string }>;
  };
  cavage: { publicKeyPem: string; default: string; basic: string; allHeaders: string };
}
const V = JSON.parse(readFileSync(new URL("../../tests/fixtures/http-signature-vectors.json", import.meta.url), "utf8")) as Vectors;

const CREATED = 1618884473;
const NOW = new Date((CREATED + 30) * 1000).toISOString();
const enc = new TextEncoder();

function requestWith(caseName: string, mutate?: (headers: [string, string][]) => void, body: string | Uint8Array = V.rfc9421.request.body): RecommendationHttpSignatureMessage {
  const c = V.rfc9421.cases[caseName] as { signatureInput: string; signature: string };
  const headers: [string, string][] = [...V.rfc9421.request.headers.map((h): [string, string] => [h[0], h[1]]), ["Signature-Input", c.signatureInput], ["Signature", c.signature]];
  mutate?.(headers);
  return { kind: "request", method: V.rfc9421.request.method, url: V.rfc9421.request.url, headers, body: typeof body === "string" ? enc.encode(body) : body };
}

function keyFor(name: string, algorithm?: RecommendationHttpSignatureResolvedKey["algorithm"]): RecommendationHttpSignatureResolvedKey {
  return { key: V.rfc9421.keys[name] as string, ...(algorithm === undefined ? {} : { algorithm }) };
}

function policy(overrides: Partial<RecommendationHttpSignaturePolicy> = {}, keys: Record<string, RecommendationHttpSignatureResolvedKey> = {}): RecommendationHttpSignaturePolicy {
  return {
    now: NOW,
    standards: ["rfc9421"],
    requiredComponents: { rfc9421: ["@method"] },
    resolveKey: ({ keyId }) => keys[keyId],
    ...overrides
  };
}

const ED = { "test-key-ed25519": keyFor("test-key-ed25519") };
const PSS = { "test-key-rsa-pss": keyFor("test-key-rsa-pss", "rsa-pss-sha512") };
const P256 = { "test-key-ecc-p256": keyFor("test-key-ecc-p256") };

function reasonOf(result: { verified: boolean; reason?: string }): string | undefined {
  return result.verified ? undefined : result.reason;
}

// --- RFC 9421 published vectors -------------------------------------------------------------

test("RFC 9421 B.2.6 verifies with the published Ed25519 key", async () => {
  const result = await verifyRecommendationHttpMessageSignature(requestWith("sig-b26"), policy({ requiredComponents: { rfc9421: ["@method", "@path", "@authority", "date"] } }, ED));
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal(result.algorithm, "ed25519");
  assert.equal(result.label, "sig-b26");
  assert.equal(result.created, CREATED);
  assert.equal(result.bodyBound, false);
  assert.deepEqual([...result.coveredComponents], ["date", "@method", "@path", "@authority", "content-type", "content-length"]);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.coveredComponents));
});

test("RFC 9421 B.2.2 verifies with rsa-pss-sha512 and binds the body through Content-Digest", async () => {
  const result = await verifyRecommendationHttpMessageSignature(
    requestWith("sig-b22"),
    policy({ requiredComponents: { rfc9421: ["@authority", "content-digest", '@query-param;name="Pet"'] }, requireBodyDigest: true }, PSS)
  );
  assert.equal(result.verified, true);
  if (result.verified) {
    assert.equal(result.algorithm, "rsa-pss-sha512");
    assert.equal(result.bodyBound, true);
  }
});

test("RFC 9421 B.2.3 verifies with query and path components", async () => {
  const result = await verifyRecommendationHttpMessageSignature(requestWith("sig-b23"), policy({ requiredComponents: { rfc9421: ["@path", "@query", "content-digest"] } }, PSS));
  assert.equal(result.verified, true);
});

test("RFC 9421 B.2.4 verifies a response with ecdsa-p256-sha256", async () => {
  const c = V.rfc9421.cases["sig-b24"] as { signatureInput: string; signature: string };
  const message: RecommendationHttpSignatureMessage = {
    kind: "response",
    status: V.rfc9421.response.status,
    headers: [...V.rfc9421.response.headers.map((h): [string, string] => [h[0], h[1]]), ["Signature-Input", c.signatureInput], ["Signature", c.signature]],
    body: enc.encode(V.rfc9421.response.body)
  };
  const result = await verifyRecommendationHttpMessageSignature(message, policy({ requiredComponents: { rfc9421: ["@status", "content-digest"] }, now: new Date((CREATED + 5) * 1000).toISOString() }, P256));
  assert.equal(result.verified, true);
  if (result.verified) assert.equal(result.bodyBound, true);
});

test("RFC 9421 B.2.1 covers nothing, so it is refused however good the signature", async () => {
  const result = await verifyRecommendationHttpMessageSignature(requestWith("sig-b21"), policy({}, PSS));
  assert.equal(reasonOf(result), "missing_required_component");
});

// --- Tampering, wrong keys, key substitution --------------------------------------------------

test("a different key does not verify the signature", async () => {
  const other = generateKeyPairSync("ed25519").publicKey;
  const result = await verifyRecommendationHttpMessageSignature(requestWith("sig-b26"), policy({}, { "test-key-ed25519": { key: other } }));
  assert.equal(reasonOf(result), "signature_mismatch");
});

test("changing any covered part breaks the signature", async () => {
  const cases: Array<[string, (h: [string, string][]) => void]> = [
    ["date", (h) => { h[h.findIndex((x) => x[0] === "Date")] = ["Date", "Tue, 20 Apr 2021 02:07:56 GMT"]; }],
    ["content-type", (h) => { h[h.findIndex((x) => x[0] === "Content-Type")] = ["Content-Type", "text/plain"]; }],
    ["content-length", (h) => { h[h.findIndex((x) => x[0] === "Content-Length")] = ["Content-Length", "19"]; }]
  ];
  for (const [name, mutate] of cases) {
    const result = await verifyRecommendationHttpMessageSignature(requestWith("sig-b26", mutate), policy({}, ED));
    assert.equal(reasonOf(result), "signature_mismatch", name);
  }
  const moved = { ...requestWith("sig-b26"), method: "PUT" } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(moved, policy({}, ED))), "signature_mismatch");
  const otherPath = { ...requestWith("sig-b26"), url: "https://example.com/bar?param=Value&Pet=dog" } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(otherPath, policy({}, ED))), "signature_mismatch");
  const otherHost = { ...requestWith("sig-b26"), url: "https://evil.example/foo?param=Value&Pet=dog" } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(otherHost, policy({}, ED))), "signature_mismatch");
});

test("a tampered body fails the digest check, and a body with a swapped digest fails the signature", async () => {
  const tampered = await verifyRecommendationHttpMessageSignature(requestWith("sig-b22", undefined, '{"hello": "evil!"}'), policy({ requiredComponents: { rfc9421: ["content-digest"] } }, PSS));
  assert.equal(reasonOf(tampered), "digest_mismatch");

  const evil = '{"hello": "evil!"}';
  const evilDigest = `sha-512=:${createHash("sha512").update(evil).digest("base64")}:`;
  const swapped = requestWith("sig-b22", (h) => { h[h.findIndex((x) => x[0] === "Content-Digest")] = ["Content-Digest", evilDigest]; }, evil);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(swapped, policy({ requiredComponents: { rfc9421: ["content-digest"] } }, PSS))), "signature_mismatch");
});

test("a covered digest with no body supplied is not reported as bound, and requireBodyDigest refuses it", async () => {
  const noBody = { ...requestWith("sig-b22") } as { body?: Uint8Array };
  delete noBody.body;
  const msg = noBody as RecommendationHttpSignatureMessage;
  const loose = await verifyRecommendationHttpMessageSignature(msg, policy({ requiredComponents: { rfc9421: ["content-digest"] } }, PSS));
  assert.equal(loose.verified && loose.bodyBound, false);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ requiredComponents: { rfc9421: ["content-digest"] }, requireBodyDigest: true }, PSS))), "body_not_bound");
  // b26 does not cover a digest at all.
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(requestWith("sig-b26"), policy({ requireBodyDigest: true }, ED))), "body_not_bound");
});

test("an edited keyid selects another key but cannot keep the signature valid", async () => {
  const seen: string[] = [];
  const swapped = requestWith("sig-b26", (h) => {
    const i = h.findIndex((x) => x[0] === "Signature-Input");
    h[i] = ["Signature-Input", (h[i] as [string, string])[1].replace("test-key-ed25519", "attacker-key")];
  });
  const attackerKey = generateKeyPairSync("ed25519").publicKey;
  const result = await verifyRecommendationHttpMessageSignature(swapped, {
    ...policy({}, {}),
    resolveKey: ({ keyId }) => { seen.push(keyId); return keyId === "attacker-key" ? { key: attackerKey } : ED["test-key-ed25519"]; }
  });
  assert.deepEqual(seen, ["attacker-key"]);
  assert.equal(reasonOf(result), "signature_mismatch");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(requestWith("sig-b26"), policy({}, {}))), "key_not_found");
});

test("the Ed25519 signature cannot be re-encoded into a second valid one", async () => {
  const L = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn;
  const c = V.rfc9421.cases["sig-b26"] as { signature: string };
  const raw = Buffer.from(c.signature.slice("sig-b26=:".length, -1), "base64");
  const s = BigInt(`0x${Buffer.from(raw.subarray(32)).reverse().toString("hex")}`);
  const malleated = Buffer.concat([raw.subarray(0, 32), Buffer.from((s + L).toString(16).padStart(64, "0"), "hex").reverse()]);
  const msg = requestWith("sig-b26", (h) => { h[h.findIndex((x) => x[0] === "Signature")] = ["Signature", `sig-b26=:${malleated.toString("base64")}:`]; });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({}, ED))), "signature_mismatch");
});

// --- Algorithm handling -----------------------------------------------------------------------

function signRfc9421(options: {
  key: KeyObject;
  algorithm?: string | null;
  ids?: string[];
  values?: Record<string, string>;
  extraParams?: string;
  keyid?: string;
  created?: number;
  label?: string;
  hash?: string | null;
  pss?: boolean;
}): { signatureInput: string; signature: string } {
  const ids = options.ids ?? ['"@method"', '"@authority"'];
  const values: Record<string, string> = { '"@method"': "POST", '"@authority"': "example.com", ...(options.values ?? {}) };
  const alg = options.algorithm === null || options.algorithm === undefined ? "" : `;alg="${options.algorithm}"`;
  const params = `(${ids.join(" ")});created=${options.created ?? CREATED};keyid="${options.keyid ?? "k1"}"${alg}${options.extraParams ?? ""}`;
  const base = [...ids.map((id) => `${id}: ${values[id]}`), `"@signature-params": ${params}`].join("\n");
  const data = Buffer.from(base);
  let signature: Buffer;
  if (options.pss === true) signature = sign("sha512", data, { key: options.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 });
  else signature = sign(options.hash === undefined ? null : options.hash, data, options.key);
  const label = options.label ?? "sig1";
  return { signatureInput: `${label}=${params}`, signature: `${label}=:${signature.toString("base64")}:` };
}

function messageWith(signed: { signatureInput: string; signature: string }, extra: [string, string][] = []): RecommendationHttpSignatureMessage {
  return {
    kind: "request", method: "POST", url: "https://example.com/inbox",
    headers: [["Host", "example.com"], ...extra, ["Signature-Input", signed.signatureInput], ["Signature", signed.signature]]
  };
}

test("a key that is not on the algorithm list is refused, and the signature's own alg claim is never trusted", async () => {
  const ed = generateKeyPairSync("ed25519");
  const signed = signRfc9421({ key: ed.privateKey });
  const resolve = { k1: { key: ed.publicKey } };
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, resolve))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({ algorithms: ["rsa-pss-sha512"] }, resolve))), "unsupported_algorithm");

  // The classic confusion: claim HMAC and hope the verifier treats the RSA public key as the secret.
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const hmacClaim = signRfc9421({ key: rsa.privateKey, algorithm: "hmac-sha256", hash: "sha256" });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(hmacClaim), policy({}, { k1: { key: rsa.publicKey, algorithm: "rsa-v1_5-sha256" } }))), "algorithm_mismatch");
  const noneClaim = signRfc9421({ key: ed.privateKey, algorithm: "none" });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(noneClaim), policy({}, resolve))), "algorithm_mismatch");
  // Claiming a different real algorithm than the key's is refused too.
  const wrongClaim = signRfc9421({ key: ed.privateKey, algorithm: "rsa-pss-sha512" });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(wrongClaim), policy({}, resolve))), "algorithm_mismatch");
  // A matching claim is fine.
  const rightClaim = signRfc9421({ key: ed.privateKey, algorithm: "ed25519" });
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(rightClaim), policy({}, resolve))).verified, true);
});

test("the algorithm the resolver declares has to match the key it returned", async () => {
  const ed = generateKeyPairSync("ed25519");
  const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signed = signRfc9421({ key: ed.privateKey });
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: ed.publicKey, algorithm: "ed25519" } }))).verified, true);
  for (const wrong of ["ecdsa-p256-sha256", "rsa-pss-sha512", "rsa-v1_5-sha256"] as const) {
    assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: ed.publicKey, algorithm: wrong } }))), "algorithm_mismatch", `ed25519 key declared ${wrong}`);
  }
  for (const wrong of ["ed25519", "rsa-pss-sha512", "rsa-v1_5-sha256"] as const) {
    assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: p256.publicKey, algorithm: wrong } }))), "algorithm_mismatch", `P-256 key declared ${wrong}`);
  }
});

test("a KeyObject is recognised by type, not by shape", async () => {
  const ed = generateKeyPairSync("ed25519");
  const signed = signRfc9421({ key: ed.privateKey });
  const lookalike = { type: "public", asymmetricKeyType: "ed25519", asymmetricKeyDetails: {}, export: () => Buffer.alloc(0) };
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: lookalike as never } }))), "invalid_key");
  // Prototype tricks do not turn a plain object into a key either.
  const faked = Object.assign(Object.create(null), { type: "public", asymmetricKeyType: "ed25519" });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: faked as never } }))), "invalid_key");
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: ed.publicKey } }))).verified, true);
});

test("a digest header that names no algorithm we know proves nothing and is never reported as binding the body", async () => {
  const ed = generateKeyPairSync("ed25519");
  const body = enc.encode("hello");
  const unknownDigests = ["md5=:AAAA:", "sha-1=:AAAA:", "unixsum=:AAAA:", "md5=:AAAA:, sha=:BBBB:"];
  for (const value of unknownDigests) {
    const signed = signRfc9421({ key: ed.privateKey, ids: ['"@method"', '"content-digest"'], values: { '"content-digest"': value } });
    const message = { ...messageWith(signed, [["Content-Digest", value]]), body } as RecommendationHttpSignatureMessage;
    const result = await verifyRecommendationHttpMessageSignature(message, policy({ requiredComponents: { rfc9421: ["content-digest"] } }, { k1: { key: ed.publicKey } }));
    assert.equal(reasonOf(result), "digest_mismatch", value);
  }
  // An unknown member beside a matching known one is fine: the known one is what gets compared.
  const good = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
  const mixed = `md5=:AAAA:, ${good}`;
  const signed = signRfc9421({ key: ed.privateKey, ids: ['"@method"', '"content-digest"'], values: { '"content-digest"': mixed } });
  const message = { ...messageWith(signed, [["Content-Digest", mixed]]), body } as RecommendationHttpSignatureMessage;
  const result = await verifyRecommendationHttpMessageSignature(message, policy({ requiredComponents: { rfc9421: ["content-digest"] } }, { k1: { key: ed.publicKey } }));
  assert.equal(result.verified && result.bodyBound, true);
});

test("a cavage Digest header that names no algorithm we know proves nothing either", async () => {
  const ed = generateKeyPairSync("ed25519");
  const body = '{"hello": "world"}';
  const goodDigest = `SHA-256=${createHash("sha256").update(body).digest("base64")}`;
  const resolve = () => ({ key: ed.publicKey });
  const run = async (digest: string) => {
    const base = `(request-target): post /foo?param=value&pet=dog\ndigest: ${digest}\ndate: Sun, 05 Jan 2014 21:31:40 GMT`;
    const sig = sign(null, Buffer.from(base), ed.privateKey).toString("base64");
    const header = `keyId="k",algorithm="hs2019",headers="(request-target) digest date",signature="${sig}"`;
    const extra: [string, string][] = [];
    const message = cavageMessage(header, extra, body);
    (message as unknown as { headers: [string, string][] }).headers = message.headers.map((h) => (h[0] === "Digest" ? ["Digest", digest] : h)) as [string, string][];
    return verifyRecommendationHttpMessageSignature(message, cavagePolicy({ resolveKey: resolve, requiredComponents: { cavage: ["digest"] } }));
  };
  for (const value of ["md5=abc", "MD5=AAAA", "sha=AAAA, unixsum=BBBB", "X=Y"]) assert.equal(reasonOf(await run(value)), "digest_mismatch", value);
  const ok = await run(goodDigest);
  assert.equal(ok.verified && ok.bodyBound, true);
  const mixed = await run(`md5=abc, ${goodDigest}`);
  assert.equal(mixed.verified && mixed.bodyBound, true);
});

test("RSA keys need a declared algorithm, and PSS and v1.5 signatures are not interchangeable", async () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pss = signRfc9421({ key: rsa.privateKey, pss: true });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(pss), policy({}, { k1: { key: rsa.publicKey } }))), "algorithm_mismatch");
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(pss), policy({}, { k1: { key: rsa.publicKey, algorithm: "rsa-pss-sha512" } }))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(pss), policy({}, { k1: { key: rsa.publicKey, algorithm: "rsa-v1_5-sha256" } }))), "signature_mismatch");
  const v15 = signRfc9421({ key: rsa.privateKey, hash: "sha256" });
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(v15), policy({}, { k1: { key: rsa.publicKey, algorithm: "rsa-v1_5-sha256" } }))).verified, true);
});

test("secret keys, private keys and weak RSA keys are refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const signed = signRfc9421({ key: ed.privateKey });
  const refusals: Array<[string, RecommendationHttpSignatureResolvedKey]> = [
    ["secret", { key: createSecretKey(Buffer.alloc(32, 1)) }],
    ["private KeyObject", { key: ed.privateKey }],
    ["private PEM", { key: ed.privateKey.export({ type: "pkcs8", format: "pem" }) as string }],
    ["private JWK", { key: ed.privateKey.export({ format: "jwk" }) as Record<string, unknown> }],
    ["garbage", { key: "not a key" }],
    ["number", { key: 7 as unknown as string }]
  ];
  for (const [name, key] of refusals) {
    assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: key }))), "invalid_key", name);
  }
  // A public JWK is fine.
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: ed.publicKey.export({ format: "jwk" }) as Record<string, unknown> } }))).verified, true);

  const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const weakSigned = signRfc9421({ key: weak.privateKey, hash: "sha256" });
  const weakKey = { k1: { key: weak.publicKey, algorithm: "rsa-v1_5-sha256" as const } };
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(weakSigned), policy({}, weakKey))), "weak_key");
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(weakSigned), policy({ minRsaModulusBits: 1024 }, weakKey))).verified, true);

  // Curves other than P-256 are not on the list.
  const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: p384.publicKey } }))), "invalid_key");
});

test("a key resolver that throws or rejects leaks nothing and fails closed", async () => {
  const ed = generateKeyPairSync("ed25519");
  const signed = signRfc9421({ key: ed.privateKey });
  const throwing = { ...policy(), resolveKey: () => { throw new Error("internal host 10.0.0.5 refused"); } };
  assert.deepEqual(await verifyRecommendationHttpMessageSignature(messageWith(signed), throwing), { verified: false, reason: "key_resolution_failed" });
  const rejecting = { ...policy(), resolveKey: async () => { throw new Error("boom"); } };
  assert.deepEqual(await verifyRecommendationHttpMessageSignature(messageWith(signed), rejecting), { verified: false, reason: "key_resolution_failed" });
});

// --- Required components, duplicates, canonical form -------------------------------------------

test("a signature that does not cover what the policy requires is refused", async () => {
  const msg = requestWith("sig-b26");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ requiredComponents: { rfc9421: ["content-digest"] } }, ED))), "missing_required_component");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ requiredComponents: { rfc9421: ["@target-uri"] } }, ED))), "missing_required_component");
});

test("empty or missing required component lists are a configuration error, not a pass", async () => {
  const msg = requestWith("sig-b26");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ requiredComponents: { rfc9421: [] } }, ED))), "invalid_input");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ requiredComponents: {} }, ED))), "invalid_input");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ standards: [] }, ED))), "invalid_input");
});

test("duplicate and case-variant headers are refused when they matter", async () => {
  const dateTwice = requestWith("sig-b26", (h) => { h.push(["Date", "Tue, 20 Apr 2021 02:07:55 GMT"]); });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(dateTwice, policy({}, ED))), "duplicate_header");
  const caseVariant = requestWith("sig-b26", (h) => { h.push(["dAtE", "Tue, 20 Apr 2021 02:07:55 GMT"]); });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(caseVariant, policy({}, ED))), "duplicate_header");
  const sigTwice = requestWith("sig-b26", (h) => { h.push(["signature", (h.find((x) => x[0] === "Signature") as [string, string])[1]]); });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(sigTwice, policy({}, ED))), "duplicate_header");
  const inputTwice = requestWith("sig-b26", (h) => { h.push(["SIGNATURE-INPUT", (h.find((x) => x[0] === "Signature-Input") as [string, string])[1]]); });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(inputTwice, policy({}, ED))), "duplicate_header");
  // A repeated header that is not covered is none of our business.
  const extra = requestWith("sig-b26", (h) => { h.push(["Via", "a"], ["via", "b"]); });
  assert.equal((await verifyRecommendationHttpMessageSignature(extra, policy({}, ED))).verified, true);
});

test("a covered header that is missing is refused", async () => {
  const noDate = requestWith("sig-b26", (h) => { h.splice(h.findIndex((x) => x[0] === "Date"), 1); });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(noDate, policy({}, ED))), "component_unavailable");
});

test("unsupported component forms are refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const forms: Array<[string, string[], Record<string, string>]> = [
    ["sf variant", ['"content-type";sf'], { '"content-type";sf': "x" }],
    ["upper case name", ['"Content-Type"'], { '"Content-Type"': "x" }],
    ["signature-params", ['"@signature-params"'], { '"@signature-params"': "x" }],
    ["unknown derived", ['"@bogus"'], { '"@bogus"': "x" }],
    ["req variant", ['"content-type";req'], { '"content-type";req': "x" }],
    ["bs variant", ['"content-type";bs'], { '"content-type";bs': "x" }],
    ["param on derived", ['"@method";name="x"'], { '"@method";name="x"': "POST" }],
    ["query-param without name", ['"@query-param"'], { '"@query-param"': "x" }],
    ["status on request", ['"@status"'], { '"@status"': "200" }]
  ];
  for (const [name, ids, values] of forms) {
    const signed = signRfc9421({ key: ed.privateKey, ids, values });
    const result = await verifyRecommendationHttpMessageSignature(messageWith(signed, [["Content-Type", "x"]]), policy({ requiredComponents: { rfc9421: [ids[0]?.replace(/^"([^"]*)"/u, "$1") as string] } }, resolve));
    assert.equal(result.verified, false, name);
  }
});

test("a repeated covered component is refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const signed = signRfc9421({ key: ed.privateKey, ids: ['"@method"', '"@method"'] });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed), policy({}, { k1: { key: ed.publicKey } }))), "malformed_signature");
});

test("query parameters that repeat or are missing make the component unavailable", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const id = '"@query-param";name="a"';
  const signed = signRfc9421({ key: ed.privateKey, ids: [id], values: { [id]: "1" } });
  const required = { requiredComponents: { rfc9421: ['@query-param;name="a"'] } };
  const at = (url: string): RecommendationHttpSignatureMessage => ({ ...messageWith(signed), url }) as RecommendationHttpSignatureMessage;
  assert.equal((await verifyRecommendationHttpMessageSignature(at("https://example.com/i?a=1"), policy(required, resolve))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(at("https://example.com/i?a=1&a=1"), policy(required, resolve))), "component_unavailable");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(at("https://example.com/i?b=1"), policy(required, resolve))), "component_unavailable");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(at("https://example.com/i"), policy(required, resolve))), "component_unavailable");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(at("https://example.com/i?a=%zz"), policy(required, resolve))), "component_unavailable");
  // Re-encoding: a plus sign decodes to a space and is signed as %20.
  const spaced = signRfc9421({ key: ed.privateKey, ids: [id], values: { [id]: "x%20y" } });
  const spacedMsg = { ...messageWith(spaced), url: "https://example.com/i?a=x+y" } as RecommendationHttpSignatureMessage;
  assert.equal((await verifyRecommendationHttpMessageSignature(spacedMsg, policy(required, resolve))).verified, true);
});

test("the authority is normalised and userinfo or a mismatched host cannot sneak in", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const signed = signRfc9421({ key: ed.privateKey });
  const at = (url: string): RecommendationHttpSignatureMessage => ({ ...messageWith(signed), url }) as RecommendationHttpSignatureMessage;
  assert.equal((await verifyRecommendationHttpMessageSignature(at("https://EXAMPLE.com:443/x"), policy({}, resolve))).verified, true);
  assert.equal((await verifyRecommendationHttpMessageSignature(at("http://example.com:80/x"), policy({}, resolve))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(at("https://example.com:8443/x"), policy({}, resolve))), "signature_mismatch");
  for (const bad of ["https://user@example.com/x", "https://example.com\\@evil.test/x", "ftp://example.com/x", "https://example.com/x#frag", "example.com/x", "https://exa mple.com/"]) {
    assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(at(bad), policy({}, resolve))), "invalid_input", bad);
  }
});

// --- Time -------------------------------------------------------------------------------------

test("created is checked against the caller's clock in both directions", async () => {
  const msg = requestWith("sig-b26");
  const at = (offsetSec: number) => new Date((CREATED + offsetSec) * 1000).toISOString();
  assert.equal((await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(0) }, ED))).verified, true);
  assert.equal((await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(-30) }, ED))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(-600) }, ED))), "future_created");
  assert.equal((await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(300) }, ED))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(400) }, ED))), "expired");
  assert.equal((await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(400), maxAgeMs: 3_600_000 }, ED))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(0), maxAgeMs: 0 }, ED))), "invalid_input");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ now: at(0), maxAgeMs: 90_000_000 }, ED))), "invalid_input");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ now: "yesterday" }, ED))), "invalid_input");
});

test("expires is honoured and a signature with no created is refused unless the policy allows it", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const expired = signRfc9421({ key: ed.privateKey, extraParams: `;expires=${CREATED + 10}` });
  assert.equal((await verifyRecommendationHttpMessageSignature(messageWith(expired), policy({ now: new Date((CREATED + 5) * 1000).toISOString() }, resolve))).verified, true);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(expired), policy({ now: new Date((CREATED + 200) * 1000).toISOString(), maxAgeMs: 3_600_000 }, resolve))), "expired");

  const ids = ['"@method"'];
  const params = "(\"@method\");keyid=\"k1\"";
  const base = `"@method": POST\n"@signature-params": ${params}`;
  const sig = sign(null, Buffer.from(base), ed.privateKey).toString("base64");
  const noCreated: RecommendationHttpSignatureMessage = { kind: "request", method: "POST", url: "https://example.com/i", headers: [["Signature-Input", `s=${params}`], ["Signature", `s=:${sig}:`]] };
  assert.equal(ids.length, 1);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(noCreated, policy({}, resolve))), "missing_created");
  assert.equal((await verifyRecommendationHttpMessageSignature(noCreated, policy({ requireCreated: false }, resolve))).verified, true);
});

test("RFC 9421 created and expires that overflow once turned into milliseconds are refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const keys = { k1: { key: ed.publicKey } };
  const hugeCreated = signRfc9421({ key: ed.privateKey, created: 999_999_999_999_999 });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(hugeCreated), policy({}, keys))), "malformed_signature");
  const hugeExpires = signRfc9421({ key: ed.privateKey, extraParams: ";expires=999999999999999" });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(hugeExpires), policy({}, keys))), "malformed_signature");
});

// --- Nonce and replay --------------------------------------------------------------------------

test("nonce handling: required, consulted only after the signature verifies, and a repeat is refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const withNonce = signRfc9421({ key: ed.privateKey, extraParams: ';nonce="n-1"' });
  const without = signRfc9421({ key: ed.privateKey });
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(without), policy({ requireNonce: true }, resolve))), "missing_nonce");

  const seen = new Set<string>();
  const acceptNonce = ({ keyId, nonce }: { keyId: string; nonce: string }) => {
    const id = `${keyId}/${nonce}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  const first = await verifyRecommendationHttpMessageSignature(messageWith(withNonce), policy({ acceptNonce }, resolve));
  assert.equal(first.verified, true);
  if (first.verified) assert.equal(first.nonce, "n-1");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(withNonce), policy({ acceptNonce }, resolve))), "replayed");

  // A forged signature must not be able to fill the store.
  let calls = 0;
  const forged = { ...messageWith(withNonce), method: "PUT" } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(forged, policy({ acceptNonce: () => { calls += 1; return true; } }, resolve))), "signature_mismatch");
  assert.equal(calls, 0);

  // A store that throws counts as a refusal.
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(withNonce), policy({ acceptNonce: () => { throw new Error("db down"); } }, resolve))), "replayed");

  // A replay store with no nonce to store is refused, without the store ever being asked.
  let asked = 0;
  const counting = { acceptNonce: () => { asked += 1; return true; } };
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(without), policy(counting, resolve))), "missing_nonce");
  assert.equal(asked, 0);
  // Not a function is a configuration error, not a silent skip.
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(withNonce), policy({ acceptNonce: "yes" as never }, resolve))), "invalid_input");
  // Cavage has no nonce, so a policy with a store refuses it.
  const cavageSig = `keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date",signature="${V.cavage.basic}"`;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(cavageSig), cavagePolicy({ acceptNonce: () => true }))), "missing_nonce");
});

// --- Malformed input and bounds ----------------------------------------------------------------

test("malformed Signature-Input and Signature headers are refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const good = signRfc9421({ key: ed.privateKey });
  const sigValue = good.signature.slice("sig1=".length);
  const bad: Array<[string, string, string]> = [
    ["unterminated list", 'sig1=("@method";created=1;keyid="k1"', good.signature],
    ["no closing quote", 'sig1=("@method);created=1618884473;keyid="k1"', good.signature],
    ["decimal created", 'sig1=("@method");created=1618884473.5;keyid="k1"', good.signature],
    ["negative created", 'sig1=("@method");created=-5;keyid="k1"', good.signature],
    ["created as string", 'sig1=("@method");created="1618884473";keyid="k1"', good.signature],
    ["keyid as token", 'sig1=("@method");created=1618884473;keyid=k1', good.signature],
    ["unknown parameter", 'sig1=("@method");created=1618884473;keyid="k1";extra=1', good.signature],
    ["duplicate parameter", 'sig1=("@method");created=1618884473;keyid="k1";created=1618884473', good.signature],
    ["duplicate label", 'sig1=("@method");keyid="k1", sig1=("@method");keyid="k1"', good.signature],
    ["list not inner", 'sig1="@method"', good.signature],
    ["items run together", 'sig1=("@method""@authority");created=1618884473;keyid="k1"', good.signature],
    ["trailing comma", `${good.signatureInput},`, good.signature],
    ["empty", "", good.signature],
    ["unpadded signature", good.signatureInput, `sig1=:${sigValue.slice(1, -1).replace(/=+$/u, "")}:`],
    ["non-base64 signature", good.signatureInput, "sig1=:!!!!:"],
    ["signature not bytes", good.signatureInput, 'sig1="abc"'],
    ["label missing in Signature", good.signatureInput, good.signature.replace("sig1=", "other=")],
    ["control char in string", 'sig1=("@method");created=1618884473;keyid="k\u0001"', good.signature],
    ["backslash escape of other", 'sig1=("@method");created=1618884473;keyid="k\\n"', good.signature]
  ];
  for (const [name, input, signature] of bad) {
    const msg: RecommendationHttpSignatureMessage = {
      kind: "request", method: "POST", url: "https://example.com/inbox",
      headers: [["Signature-Input", input], ["Signature", signature]]
    };
    const result = await verifyRecommendationHttpMessageSignature(msg, policy({}, resolve));
    assert.equal(result.verified, false, name);
  }
});

test("labels: several signatures need an explicit label", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = { k1: { key: ed.publicKey } };
  const a = signRfc9421({ key: ed.privateKey, label: "a" });
  const b = signRfc9421({ key: ed.privateKey, label: "b" });
  const msg: RecommendationHttpSignatureMessage = {
    kind: "request", method: "POST", url: "https://example.com/inbox",
    headers: [["Signature-Input", `${a.signatureInput}, ${b.signatureInput}`], ["Signature", `${a.signature}, ${b.signature}`]]
  };
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({}, resolve))), "ambiguous_signature");
  const chosen = await verifyRecommendationHttpMessageSignature(msg, policy({ label: "b" }, resolve));
  assert.equal(chosen.verified && chosen.label, "b");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(msg, policy({ label: "zzz" }, resolve))), "no_signature");
});

test("oversized and malformed messages are refused without throwing", async () => {
  const good = requestWith("sig-b26");
  const headers = (good as unknown as { headers: [string, string][] }).headers;
  const hugeValue = { ...good, headers: [...headers, ["X-Big", "a".repeat(9_000)]] } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(hugeValue, policy({}, ED))), "invalid_input");
  const manyHeaders = { ...good, headers: [...headers, ...Array.from({ length: 300 }, (_, i): [string, string] => [`X-${i}`, "v"])] } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(manyHeaders, policy({}, ED))), "invalid_input");
  const bigBody = { ...good, body: new Uint8Array(8 * 1024 * 1024 + 1) } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(bigBody, policy({}, ED))), "invalid_input");
  // A subclass can report any length it likes. The size check has to look at the real byte count.
  class LyingBody extends Uint8Array {
    override get length(): number { return 16; }
    override get byteLength(): number { return 16; }
  }
  const liar = new LyingBody(9 * 1024 * 1024);
  assert.equal(liar.length, 16);
  const lyingBody = { ...good, body: liar } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(lyingBody, policy({}, ED))), "invalid_input");
  const longUrl = { ...good, url: `https://example.com/${"a".repeat(9_000)}` } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(longUrl, policy({}, ED))), "invalid_input");
  const hugeInput = { ...good, headers: [["Signature-Input", `sig1=${"(".repeat(9_000)}`], ["Signature", "sig1=:AAAA:"]] } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(hugeInput, policy({}, ED))), "invalid_input");

  const garbage: unknown[] = [null, undefined, 5, "x", [], {}, { kind: "request" }, { kind: "request", method: "POST", url: "https://a.test/", headers: "no" },
    { kind: "request", method: "POST", url: "https://a.test/", headers: [["a"]] }, { kind: "request", method: "POST\r\nX: y", url: "https://a.test/", headers: [] },
    { kind: "request", method: "POST", url: "https://a.test/", headers: [["Bad Name", "v"]] },
    { kind: "request", method: "POST", url: "https://a.test/", headers: [["X", "line\r\nbreak"]] },
    { kind: "request", method: "POST", url: "https://a.test/", headers: [["X", "caf\u00e9"]] },
    { kind: "response", status: 99, headers: [] }, { kind: "response", status: 200.5, headers: [] }];
  for (const input of garbage) {
    const result = await verifyRecommendationHttpMessageSignature(input as RecommendationHttpSignatureMessage, policy({}, ED));
    assert.equal(result.verified, false);
  }
  assert.equal((await verifyRecommendationHttpMessageSignature(good, null as unknown as RecommendationHttpSignaturePolicy)).verified, false);
});

test("too many covered components or members are refused", async () => {
  const ed = generateKeyPairSync("ed25519");
  const ids = Array.from({ length: 40 }, (_, i) => `"x-h${i}"`);
  const values = Object.fromEntries(ids.map((id) => [id, "v"]));
  const signed = signRfc9421({ key: ed.privateKey, ids, values });
  const extra: [string, string][] = ids.map((id): [string, string] => [id.slice(1, -1), "v"]);
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(messageWith(signed, extra), policy({ requiredComponents: { rfc9421: ["x-h0"] } }, { k1: { key: ed.publicKey } }))), "malformed_signature");
});

// --- Structured field reader -------------------------------------------------------------------

test("the structured field reader refuses what signatures never use", () => {
  assert.equal(parseStructuredDictionary("a=:AAAA:, b=:AQID:").length, 2);
  for (const bad of ["a", "a=1", "A=:AAAA:", "a=:AAA:", "a=:AAAA", "a=:AAAA:, a=:AAAA:", "a=(1.5)", "a=(?2)", "a=:AAAA:;k=1;k=2", "a=(\"x\" )junk", " "]) {
    assert.throws(() => parseStructuredDictionary(bad), Error, bad);
  }
  const parsed = parseStructuredDictionary('s=("a" "b";name="x\\"y");created=5;flag');
  assert.equal(parsed[0]?.value.kind, "inner_list");
});

// --- draft-cavage -------------------------------------------------------------------------------

const CAVAGE_HEADERS: [string, string][] = [
  ["Host", "example.com"],
  ["Date", "Sun, 05 Jan 2014 21:31:40 GMT"],
  ["Content-Type", "application/json"],
  ["Digest", "SHA-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE="],
  ["Content-Length", "18"]
];
const CAVAGE_NOW = new Date(Date.parse("Sun, 05 Jan 2014 21:31:40 GMT") + 10_000).toISOString();

function cavageMessage(signatureHeader: string, extra: [string, string][] = [], body: string = '{"hello": "world"}'): RecommendationHttpSignatureMessage {
  return {
    kind: "request", method: "POST", url: "https://example.com/foo?param=value&pet=dog",
    headers: [...CAVAGE_HEADERS, ...extra, ["Signature", signatureHeader]],
    body: enc.encode(body)
  };
}

function cavagePolicy(overrides: Partial<RecommendationHttpSignaturePolicy> = {}): RecommendationHttpSignaturePolicy {
  return {
    now: CAVAGE_NOW,
    standards: ["cavage"],
    requiredComponents: { cavage: ["date"] },
    resolveKey: ({ keyId }) => (keyId === "Test" ? { key: V.cavage.publicKeyPem, algorithm: "rsa-v1_5-sha256" } : undefined),
    minRsaModulusBits: 1024,
    ...overrides
  };
}

test("draft-cavage C.1 (default headers) verifies", async () => {
  const result = await verifyRecommendationHttpMessageSignature(cavageMessage(`keyId="Test",algorithm="rsa-sha256",signature="${V.cavage.default}"`), cavagePolicy());
  assert.equal(result.verified, true);
  if (result.verified) {
    assert.equal(result.standard, "cavage");
    assert.deepEqual([...result.coveredComponents], ["date"]);
  }
});

test("draft-cavage C.2 (basic) verifies and binds nothing about the body", async () => {
  const result = await verifyRecommendationHttpMessageSignature(
    cavageMessage(`keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date",signature="${V.cavage.basic}"`),
    cavagePolicy({ requiredComponents: { cavage: ["(request-target)", "host", "date"] } })
  );
  assert.equal(result.verified, true);
  if (result.verified) assert.equal(result.bodyBound, false);
});

test("draft-cavage C.3 does not verify, because the draft's own example contradicts its text", async () => {
  // The draft lists (created) and (expires) in `headers` but its published signature was made over a
  // string without those two lines (checked directly with node:crypto while writing this suite). The
  // normative text says pseudo-headers go in the signing string, and so does this verifier. The
  // mismatch is the expected result, not a bug to chase. The draft warns its vectors may be wrong.
  const header = `keyId="Test",algorithm="rsa-sha256",created=1402170695, expires=1402170699,headers="(request-target) (created) (expires) host date content-type digest content-length",signature="${V.cavage.allHeaders}"`;
  const now = new Date(1402170697 * 1000).toISOString();
  const result = await verifyRecommendationHttpMessageSignature(cavageMessage(header), cavagePolicy({ now }));
  assert.equal(reasonOf(result), "signature_mismatch");
});

test("cavage with (created), (expires) and Digest: verifies, binds the body and honours expiry", async () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const names = "(request-target) (created) (expires) host date content-type digest content-length";
  const signingString = [
    "(request-target): post /foo?param=value&pet=dog",
    "(created): 1402170695",
    "(expires): 1402170699",
    "host: example.com",
    "date: Sun, 05 Jan 2014 21:31:40 GMT",
    "content-type: application/json",
    "digest: SHA-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=",
    "content-length: 18"
  ].join("\n");
  const signature = sign("sha256", Buffer.from(signingString), rsa.privateKey).toString("base64");
  const header = `keyId="Test",algorithm="rsa-sha256",created=1402170695, expires=1402170699,headers="${names}",signature="${signature}"`;
  const resolveKey = () => ({ key: rsa.publicKey, algorithm: "rsa-v1_5-sha256" as const });
  const now = new Date(1402170697 * 1000).toISOString();
  const result = await verifyRecommendationHttpMessageSignature(cavageMessage(header), cavagePolicy({ now, resolveKey, minRsaModulusBits: 2048, requiredComponents: { cavage: ["digest", "(created)"] }, requireBodyDigest: true }));
  assert.equal(result.verified, true);
  if (result.verified) {
    assert.equal(result.bodyBound, true);
    assert.equal(result.created, 1402170695);
    assert.equal(result.expires, 1402170699);
  }
  const late = await verifyRecommendationHttpMessageSignature(cavageMessage(header), cavagePolicy({ now: new Date(1402170800 * 1000).toISOString(), maxAgeMs: 3_600_000, resolveKey }));
  assert.equal(reasonOf(late), "expired");
});

test("draft-cavage refusals: weak key, wrong key, tampering, downgrade and algorithm tricks", async () => {
  const basic = `keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date",signature="${V.cavage.basic}"`;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(basic), cavagePolicy({ minRsaModulusBits: 2048 }))), "weak_key");
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(basic), cavagePolicy({ resolveKey: () => ({ key: other, algorithm: "rsa-v1_5-sha256" }) }))), "signature_mismatch");

  const moved = { ...cavageMessage(basic), url: "https://example.com/foo?param=value&pet=cat" } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(moved, cavagePolicy())), "signature_mismatch");
  const otherMethod = { ...cavageMessage(basic), method: "PUT" } as RecommendationHttpSignatureMessage;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(otherMethod, cavagePolicy())), "signature_mismatch");
  const redated = cavageMessage(basic);
  (redated as unknown as { headers: [string, string][] }).headers[1] = ["Date", "Sun, 05 Jan 2014 21:31:41 GMT"];
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(redated, cavagePolicy())), "signature_mismatch");

  // A covered Digest header is checked against the body before the signature is looked at.
  const covered = `keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${V.cavage.basic}"`;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(covered, [], '{"hello": "evil!"}'), cavagePolicy())), "digest_mismatch");

  // The same signature must not be accepted under a different declared algorithm.
  for (const algorithm of ["hmac-sha256", "rsa-sha1", "none", "ecdsa-sha256", "RSA-SHA256", ""]) {
    const swapped = `keyId="Test",algorithm="${algorithm}",headers="(request-target) host date",signature="${V.cavage.basic}"`;
    assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(swapped), cavagePolicy())), "unsupported_algorithm", algorithm);
  }
  const noAlg = `keyId="Test",headers="(request-target) host date",signature="${V.cavage.basic}"`;
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(noAlg), cavagePolicy())), "unsupported_algorithm");
  // rsa-sha256 on a key the resolver says is Ed25519 is a mismatch, not a pass.
  const ed = generateKeyPairSync("ed25519");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(basic), cavagePolicy({ resolveKey: () => ({ key: ed.publicKey }) }))), "algorithm_mismatch");

  // Downgrade: with Signature-Input present the cavage header is not consulted, and a policy that
  // only lists rfc9421 does not read a cavage header at all.
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(basic), cavagePolicy({ standards: ["rfc9421"], requiredComponents: { rfc9421: ["@method"] } }))), "unsupported_standard");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(basic, [["Signature-Input", 'sig1=("@method");created=1']]), cavagePolicy())), "unsupported_standard");
});

test("cavage created and expires are only believed when the signature covers them", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = () => ({ key: ed.publicKey });
  const baseText = (date: string) => `date: ${date}`;
  const date = "Sun, 05 Jan 2014 21:31:40 GMT";
  const sig = sign(null, Buffer.from(baseText(date)), ed.privateKey).toString("base64");
  // created is in the header but outside the signed bytes. Setting it far into the future must not help.
  // The forged value matches the policy clock, so if it were believed the signature would pass as fresh.
  const laterNow = "2014-01-05T23:00:00.000Z";
  const forgedCreated = `keyId="k",algorithm="hs2019",created=${Math.floor(Date.parse(laterNow) / 1000)},headers="date",signature="${sig}"`;
  const stale = await verifyRecommendationHttpMessageSignature(cavageMessage(forgedCreated), cavagePolicy({ now: laterNow, resolveKey: resolve }));
  assert.equal(reasonOf(stale), "expired");
  // Same for expires: an uncovered one is not consulted, and a junk one is not even parsed.
  const forgedExpires = `keyId="k",algorithm="hs2019",expires="abc",headers="date",signature="${sig}"`;
  assert.equal((await verifyRecommendationHttpMessageSignature(cavageMessage(forgedExpires), cavagePolicy({ resolveKey: resolve }))).verified, true);
  // hs2019 hands the choice to the key. It verifies with Ed25519 and the Date header sets freshness.
  const ok = await verifyRecommendationHttpMessageSignature(cavageMessage(`keyId="k",algorithm="hs2019",headers="date",signature="${sig}"`), cavagePolicy({ resolveKey: resolve }));
  assert.equal(ok.verified && ok.algorithm, "ed25519");
  // Without created and without a covered Date there is nothing to check age against.
  const hostOnly = sign(null, Buffer.from("host: example.com"), ed.privateKey).toString("base64");
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(cavageMessage(`keyId="k",algorithm="hs2019",headers="host",signature="${hostOnly}"`), cavagePolicy({ resolveKey: resolve, requiredComponents: { cavage: ["host"] } }))), "missing_created");
});

test("cavage created and expires must be plain digits, so junk cannot skip the age checks", async () => {
  const ed = generateKeyPairSync("ed25519");
  const resolve = () => ({ key: ed.publicKey });
  const nowSec = Math.floor(Date.parse(CAVAGE_NOW) / 1000);
  const signedWith = (covered: "(created)" | "(expires)", value: string, quoted: boolean) => {
    const base = `(request-target): post /foo?param=value&pet=dog\n${covered}: ${value}`;
    const sig = sign(null, Buffer.from(base), ed.privateKey).toString("base64");
    const shown = quoted ? `"${value}"` : value;
    return cavageMessage(`keyId="k",algorithm="hs2019",${covered === "(created)" ? "created" : "expires"}=${shown},headers="(request-target) ${covered}",signature="${sig}"`);
  };
  const policyFor = (covered: string) => cavagePolicy({ resolveKey: resolve, requiredComponents: { cavage: ["(request-target)", covered] } });

  for (const covered of ["(created)", "(expires)"] as const) {
    for (const junk of ["abc", "-5", "+5", "1.5", "1e3", "0x10", " 12", "12 ", "", "9".repeat(16), "9".repeat(40)]) {
      const result = await verifyRecommendationHttpMessageSignature(signedWith(covered, junk, true), policyFor(covered));
      assert.equal(reasonOf(result), "malformed_signature", `${covered} ${JSON.stringify(junk)}`);
    }
  }
  // 15 digits that still overflow once turned into milliseconds are refused too.
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(signedWith("(created)", "999999999999999", true), policyFor("(created)"))), "malformed_signature");

  // A well-formed old value is still an ordinary expiry, a current one still verifies.
  assert.equal(reasonOf(await verifyRecommendationHttpMessageSignature(signedWith("(created)", "1000", true), policyFor("(created)"))), "expired");
  const fresh = await verifyRecommendationHttpMessageSignature(signedWith("(created)", String(nowSec), true), policyFor("(created)"));
  assert.equal(fresh.verified && fresh.created, nowSec);
  const unquoted = await verifyRecommendationHttpMessageSignature(signedWith("(created)", String(nowSec), false), policyFor("(created)"));
  assert.equal(unquoted.verified, true);
  // An expires in the past is refused; one in the future is fine (created comes from the Date header here).
  const withDate = async (value: string) => {
    const base = `(request-target): post /foo?param=value&pet=dog\n(expires): ${value}\ndate: Sun, 05 Jan 2014 21:31:40 GMT`;
    const sig = sign(null, Buffer.from(base), ed.privateKey).toString("base64");
    return verifyRecommendationHttpMessageSignature(
      cavageMessage(`keyId="k",algorithm="hs2019",expires="${value}",headers="(request-target) (expires) date",signature="${sig}"`),
      cavagePolicy({ resolveKey: resolve, requiredComponents: { cavage: ["(request-target)", "(expires)", "date"] } })
    );
  };
  assert.equal(reasonOf(await withDate("1000")), "expired");
  assert.equal((await withDate(String(nowSec + 60))).verified, true);
});

test("cavage parameter parsing is strict", async () => {
  const sig = V.cavage.basic;
  const good = `keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date",signature="${sig}"`;
  const bad = [
    `${good},keyId="Other"`,
    `${good},extra="x"`,
    `keyId=Test,algorithm="rsa-sha256",signature="${sig}"`,
    `keyId="Te\\"st",algorithm="rsa-sha256",signature="${sig}"`,
    `keyId="Test",algorithm="rsa-sha256",headers="Host date",signature="${sig}"`,
    `keyId="Test",algorithm="rsa-sha256",headers="date date",signature="${sig}"`,
    `keyId="Test",algorithm="rsa-sha256",headers="date",signature="${sig.slice(0, -1)}"`,
    `keyId="Test",algorithm="rsa-sha256",headers="date",signature="@@@@"`,
    `keyId="Test",algorithm="rsa-sha256",headers="(foo) date",signature="${sig}"`,
    `keyId="Test",algorithm="rsa-sha256",headers="",signature="${sig}"`,
    `keyId="",algorithm="rsa-sha256",signature="${sig}"`,
    `algorithm="rsa-sha256",signature="${sig}"`,
    `keyId="Test" algorithm="rsa-sha256"`,
    ""
  ];
  for (const header of bad) {
    const result = await verifyRecommendationHttpMessageSignature(cavageMessage(header), cavagePolicy());
    assert.equal(result.verified, false, header);
  }
});

// --- ml-dsa-44 (Mastodon 5.0 verifies it, this library does not) -------------------------------

test("an RFC 9421 signature claiming ml-dsa-44 is refused with a fixed reason and never verifies", async () => {
  const ed = generateKeyPairSync("ed25519");
  // A genuine Ed25519 signature that merely labels itself ml-dsa-44 must not pass.
  const claimed = signRfc9421({ key: ed.privateKey, algorithm: "ml-dsa-44" });
  const result = await verifyRecommendationHttpMessageSignature(messageWith(claimed), policy({}, { k1: { key: ed.publicKey } }));
  assert.deepEqual(result, { verified: false, reason: "algorithm_mismatch" });
  // A resolver that declares ml-dsa-44 for a key we can handle is refused as well.
  const plain = signRfc9421({ key: ed.privateKey });
  const declared = await verifyRecommendationHttpMessageSignature(messageWith(plain), policy({}, { k1: { key: ed.publicKey, algorithm: "ml-dsa-44" as never } }));
  assert.deepEqual(declared, { verified: false, reason: "algorithm_mismatch" });
  // Listing it in the policy does not switch anything on.
  const listed = await verifyRecommendationHttpMessageSignature(messageWith(claimed), policy({ algorithms: ["ml-dsa-44" as never, "ed25519"] }, { k1: { key: ed.publicKey } }));
  assert.equal(listed.verified, false);
  assert.ok(!JSON.stringify([result, declared, listed]).includes("ml-dsa"), "the reason must not echo the attacker supplied algorithm name");
});

test("a cavage signature naming ml-dsa-44 is refused with a fixed reason and never verifies", async () => {
  const header = `keyId="Test",algorithm="ml-dsa-44",headers="(request-target) host date",signature="${V.cavage.basic}"`;
  const result = await verifyRecommendationHttpMessageSignature(cavageMessage(header), cavagePolicy());
  assert.deepEqual(result, { verified: false, reason: "unsupported_algorithm" });
  // The same vector with its real algorithm still verifies, so the refusal above is about the name.
  const control = `keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date",signature="${V.cavage.basic}"`;
  assert.equal((await verifyRecommendationHttpMessageSignature(cavageMessage(control), cavagePolicy())).verified, true);
});

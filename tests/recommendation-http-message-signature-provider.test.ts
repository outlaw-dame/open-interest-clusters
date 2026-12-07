import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  verifyRecommendationHttpMessageSignature,
  type RecommendationHttpSignatureKeyObjectLike,
  type RecommendationHttpSignatureMessage,
  type RecommendationHttpSignaturePolicy,
  type RecommendationHttpSignatureResolvedKey
} from "../src/recommendation/http-message-signature.js";
import { DEFAULT_CRYPTO_TIMEOUT_MS, MAX_CRYPTO_TIMEOUT_MS, guardCryptoProvider, type CryptoProvider } from "../src/runtime/crypto-provider.js";
import { createNodeCryptoProvider } from "../src/runtime/crypto-provider-node.js";
import { createWebCryptoProvider } from "../src/runtime/crypto-provider-webcrypto.js";

// The same RFC 9421 and draft-cavage vectors as recommendation-http-message-signature.test.ts, run
// through every provider. The verifier is one piece of code, so what is checked here is that the
// provider changes nothing about the verdict.
interface Vectors {
  rfc9421: {
    keys: Record<string, string>;
    request: { method: string; url: string; headers: [string, string][]; body: string };
    response: { status: number; headers: [string, string][]; body: string };
    cases: Record<string, { signatureInput: string; signature: string }>;
  };
  cavage: { publicKeyPem: string; default: string; basic: string };
}
const V = JSON.parse(readFileSync(new URL("../../tests/fixtures/http-signature-vectors.json", import.meta.url), "utf8")) as Vectors;
const CREATED = 1618884473;
const NOW = new Date((CREATED + 30) * 1000).toISOString();
const enc = new TextEncoder();

const nodeProvider = await createNodeCryptoProvider();
const webProvider = createWebCryptoProvider();
const PROVIDERS: ReadonlyArray<readonly [string, CryptoProvider | undefined]> = [["default", undefined], ["node", nodeProvider], ["webcrypto", webProvider]];

function request(caseName: string, body: string | Uint8Array = V.rfc9421.request.body): RecommendationHttpSignatureMessage {
  const c = V.rfc9421.cases[caseName] as { signatureInput: string; signature: string };
  return {
    kind: "request", method: V.rfc9421.request.method, url: V.rfc9421.request.url,
    headers: [...V.rfc9421.request.headers.map((h): [string, string] => [h[0], h[1]]), ["Signature-Input", c.signatureInput], ["Signature", c.signature]],
    body: typeof body === "string" ? enc.encode(body) : body
  };
}

function policy(provider: CryptoProvider | undefined, keys: Record<string, RecommendationHttpSignatureResolvedKey>, overrides: Partial<RecommendationHttpSignaturePolicy> = {}): RecommendationHttpSignaturePolicy {
  return {
    now: NOW, standards: ["rfc9421"], requiredComponents: { rfc9421: ["@method"] },
    resolveKey: ({ keyId }) => keys[keyId],
    ...(provider === undefined ? {} : { cryptoProvider: provider }),
    ...overrides
  };
}

const pem = (name: string): string => V.rfc9421.keys[name] as string;
const ED = { "test-key-ed25519": { key: pem("test-key-ed25519") } };
const PSS = { "test-key-rsa-pss": { key: pem("test-key-rsa-pss"), algorithm: "rsa-pss-sha512" as const } };
const P256 = { "test-key-ecc-p256": { key: pem("test-key-ecc-p256") } };
const reason = (result: { verified: boolean; reason?: string }): string | undefined => (result.verified ? undefined : result.reason);

function cavageMessage(signatureHeader: string): RecommendationHttpSignatureMessage {
  return {
    kind: "request", method: "POST", url: "https://example.com/foo?param=value&pet=dog",
    headers: [["Host", "example.com"], ["Date", "Sun, 05 Jan 2014 21:31:40 GMT"], ["Content-Type", "application/json"], ["Digest", "SHA-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE="], ["Content-Length", "18"], ["Signature", signatureHeader]],
    body: enc.encode('{"hello": "world"}')
  };
}
const cavagePolicy = (provider: CryptoProvider | undefined, overrides: Partial<RecommendationHttpSignaturePolicy> = {}): RecommendationHttpSignaturePolicy => ({
  now: new Date(Date.parse("Sun, 05 Jan 2014 21:31:40 GMT") + 10_000).toISOString(),
  standards: ["cavage"], requiredComponents: { cavage: ["date"] },
  resolveKey: ({ keyId }) => (keyId === "Test" ? { key: V.cavage.publicKeyPem, algorithm: "rsa-v1_5-sha256" } : undefined),
  minRsaModulusBits: 1024,
  ...(provider === undefined ? {} : { cryptoProvider: provider }),
  ...overrides
});

// --- the published vectors verify on every provider, with identical results ----------------------

async function everywhere(run: (provider: CryptoProvider | undefined) => Promise<unknown>): Promise<unknown> {
  const results = await Promise.all(PROVIDERS.map(async ([, provider]) => run(provider)));
  for (const other of results.slice(1)) assert.deepEqual(other, results[0]);
  return results[0];
}

test("RFC 9421 B.2.6 (Ed25519) gives the same verified result on every provider", async () => {
  const result = await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, ED, { requiredComponents: { rfc9421: ["@method", "@path", "@authority", "date"] } }))) as { verified: boolean; algorithm: string };
  assert.equal(result.verified, true);
  assert.equal(result.algorithm, "ed25519");
});

test("RFC 9421 B.2.2 (RSA-PSS SHA-512 with Content-Digest) gives the same verified result on every provider", async () => {
  const result = await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(p, PSS, { requiredComponents: { rfc9421: ["@authority", "content-digest", '@query-param;name="Pet"'] }, requireBodyDigest: true }))) as { verified: boolean; bodyBound: boolean; bodySha256: string; signatureBaseSha256: string };
  assert.equal(result.verified, true);
  assert.equal(result.bodyBound, true);
  assert.match(result.bodySha256, /^sha256:[0-9a-f]{64}$/u);
  assert.match(result.signatureBaseSha256, /^sha256:[0-9a-f]{64}$/u);
});

test("RFC 9421 B.2.4 (ECDSA P-256, a response) gives the same verified result on every provider", async () => {
  const c = V.rfc9421.cases["sig-b24"] as { signatureInput: string; signature: string };
  const message: RecommendationHttpSignatureMessage = {
    kind: "response", status: V.rfc9421.response.status,
    headers: [...V.rfc9421.response.headers.map((h): [string, string] => [h[0], h[1]]), ["Signature-Input", c.signatureInput], ["Signature", c.signature]],
    body: enc.encode(V.rfc9421.response.body)
  };
  const result = await everywhere((p) => verifyRecommendationHttpMessageSignature(message, policy(p, P256, { requiredComponents: { rfc9421: ["@status", "content-digest"] }, now: new Date((CREATED + 5) * 1000).toISOString() }))) as { verified: boolean };
  assert.equal(result.verified, true);
});

test("draft-cavage C.1 and C.2 (RSA PKCS#1 v1.5) give the same verified result on every provider", async () => {
  const first = await everywhere((p) => verifyRecommendationHttpMessageSignature(cavageMessage(`keyId="Test",algorithm="rsa-sha256",signature="${V.cavage.default}"`), cavagePolicy(p))) as { verified: boolean };
  assert.equal(first.verified, true);
  const second = await everywhere((p) => verifyRecommendationHttpMessageSignature(cavageMessage(`keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date",signature="${V.cavage.basic}"`), cavagePolicy(p, { requiredComponents: { cavage: ["(request-target)", "host", "date"] } }))) as { verified: boolean };
  assert.equal(second.verified, true);
});

test("a public JWK works as the key on every provider", async () => {
  const jwk = createPublicKey(pem("test-key-ed25519")).export({ format: "jwk" }) as Record<string, unknown>;
  const result = await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, { "test-key-ed25519": { key: jwk } }))) as { verified: boolean };
  assert.equal(result.verified, true);
});

// --- the same refusals on every provider -----------------------------------------------------------

test("tampering, wrong keys and a bad digest are refused with the same reason on every provider", async () => {
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }) as string;
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature({ ...request("sig-b26"), method: "PUT" } as RecommendationHttpSignatureMessage, policy(p, ED)).then(reason)), "signature_mismatch");
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, { "test-key-ed25519": { key: other } })).then(reason)), "signature_mismatch");
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b22", '{"hello": "tampered"}'), policy(p, PSS, { requiredComponents: { rfc9421: ["content-digest"] } })).then(reason)), "digest_mismatch");
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(p, PSS, { minRsaModulusBits: 4096, requiredComponents: { rfc9421: ["content-digest"] } })).then(reason)), "weak_key");
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(p, { "test-key-rsa-pss": { key: pem("test-key-rsa-pss") } }, { requiredComponents: { rfc9421: ["content-digest"] } })).then(reason)), "algorithm_mismatch");
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, ED, { algorithms: ["rsa-pss-sha512"] })).then(reason)), "unsupported_algorithm");
});

test("keys the verifier does not accept are invalid_key on every provider", async () => {
  const privatePem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const p384 = createPublicKey(generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "pem", type: "spki" })).export({ format: "jwk" });
  const k1Pair = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const k1 = k1Pair.publicKey.export({ format: "jwk" });
  const privateJwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const cases: Array<[string, unknown]> = [["private PEM", privatePem], ["P-384 JWK", p384], ["private JWK", privateJwk], ["not a key", 42], ["array", []], ["null", null]];
  for (const [label, key] of cases) {
    const got = await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, { "test-key-ed25519": { key: key as never } })).then(reason));
    assert.equal(got, "invalid_key", label);
  }
  // secp256k1 is a key type this verifier never accepted. Whatever the provider can or cannot read, the reason is the same.
  const k1Pem = k1Pair.publicKey.export({ format: "pem", type: "spki" }) as string;
  const k1Forms = [
    ["JWK", k1],
    ["PEM", k1Pem],
    ["PEM with blanks around it", `\n${k1Pem}\n`]
  ] as const;
  for (const [label, key] of k1Forms) {
    const got = await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, { "test-key-ed25519": { key } })).then(reason));
    assert.equal(got, "invalid_key", `secp256k1 ${label}`);
  }
});

test("a PEM with anything after the key is invalid_key on every provider, and the same PEM alone verifies", async () => {
  const privatePem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  for (const extra of ["junk", privatePem, pem("test-key-ed25519")]) {
    const keys = { "test-key-ed25519": { key: `${pem("test-key-ed25519")}${extra}` } };
    assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, keys)).then(reason)), "invalid_key");
  }
  assert.equal(await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(p, ED)).then(reason)), undefined);
});

test("a Node KeyObject works with the Node provider and is refused by the Web Crypto provider", async () => {
  const keyObject = createPublicKey(pem("test-key-ed25519"));
  const keys = { "test-key-ed25519": { key: keyObject } };
  assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(undefined, keys))).verified, true);
  assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, keys))).verified, true);
  assert.equal(reason(await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(webProvider, keys))), "invalid_key");
});

test("the key type is structural, but only a real key object is accepted at run time", async () => {
  // Source compatibility: a real KeyObject still type-checks as the key, and so does a plain object with the same fields.
  const real: RecommendationHttpSignatureKeyObjectLike = createPublicKey(pem("test-key-ed25519"));
  const lookalike: RecommendationHttpSignatureKeyObjectLike = { type: "public", asymmetricKeyType: "ed25519" };
  const asResolved: RecommendationHttpSignatureResolvedKey[] = [{ key: real }, { key: lookalike }];
  assert.equal(asResolved.length, 2);
  // The runtime does not follow the type: the lookalike is not a key object, so it is read as a JWK and refused.
  for (const [name, provider] of PROVIDERS) {
    const refused = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(provider, { "test-key-ed25519": { key: lookalike } }));
    assert.equal(reason(refused), "invalid_key", name);
  }
  assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, { "test-key-ed25519": { key: real } }))).verified, true);
});

// --- a broken provider fails closed ------------------------------------------------------------------

const broken = (overrides: Partial<Record<keyof CryptoProvider, unknown>>): CryptoProvider => ({ ...nodeProvider, ...overrides }) as CryptoProvider;

test("a provider that throws or answers with junk never lets a signature through", async () => {
  const boom = () => { throw new Error("internal detail"); };
  const cases: Array<[string, CryptoProvider, string]> = [
    ["verify throws", broken({ verifySignature: boom }), "signature_mismatch"],
    ["verify rejects", broken({ verifySignature: () => Promise.reject(new Error("x")) }), "signature_mismatch"],
    ["verify says 'true'", broken({ verifySignature: () => "true" }), "signature_mismatch"],
    ["verify says 1", broken({ verifySignature: () => 1 }), "signature_mismatch"],
    ["import throws", broken({ importPublicKey: boom }), "invalid_key"],
    ["import answers junk", broken({ importPublicKey: () => ({ type: "ed25519", extra: 1, curve: 5 }) }), "signature_mismatch"],
    ["import answers nothing", broken({ importPublicKey: () => undefined }), "invalid_key"],
    ["does not claim the algorithm", broken({ supportsSignature: () => false }), "unsupported_algorithm"]
  ];
  for (const [label, provider, expected] of cases) {
    const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(provider, ED));
    assert.equal(result.verified, false, label);
    if (label !== "import answers junk") assert.equal(reason(result), expected, label);
    assert.ok(!JSON.stringify(result).includes("internal detail"), label);
  }
});

test("a provider that cannot hash makes a body-bound signature fail, in both standards", async () => {
  const boom = () => { throw new Error("no hashing"); };
  const wrongLength = () => new Uint8Array(5);
  for (const digest of [boom, wrongLength, () => "abc", () => undefined]) {
    const provider = broken({ digest });
    const rfc = await verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(provider, PSS, { requiredComponents: { rfc9421: ["content-digest"] }, requireBodyDigest: true }));
    assert.equal(reason(rfc), "invalid_input");
    const cavage = await verifyRecommendationHttpMessageSignature(
      cavageMessage(`keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${V.cavage.basic}"`),
      cavagePolicy(provider, { requiredComponents: { cavage: ["digest"] } })
    );
    assert.equal(reason(cavage), "invalid_input");
  }
});

test("an Ed25519 signature that is not 64 bytes is refused before the provider is asked", async () => {
  const permissive = broken({ verifySignature: () => true });
  const resized = (caseName: string, length: number): RecommendationHttpSignatureMessage => {
    const message = request(caseName);
    const headers = (message.headers as unknown as [string, string][]).map(([name, value]): [string, string] => {
      if (name !== "Signature") return [name, value];
      const label = value.slice(0, value.indexOf("="));
      const bytes = Buffer.from(value.slice(label.length + 2, -1), "base64");
      return [name, `${label}=:${Buffer.concat([bytes, Buffer.alloc(64)]).subarray(0, length).toString("base64")}:`];
    });
    return { ...message, headers } as RecommendationHttpSignatureMessage;
  };
  // Control: at 64 bytes the permissive provider's yes is accepted, so the length check is what the loop below tests.
  assert.equal((await verifyRecommendationHttpMessageSignature(resized("sig-b26", 64), policy(permissive, ED))).verified, true);
  for (const length of [0, 1, 63, 65, 96, 128]) {
    assert.equal(reason(await verifyRecommendationHttpMessageSignature(resized("sig-b26", length), policy(permissive, ED))), "signature_mismatch", `${length} bytes`);
  }
});

test("a digest that a lying provider reports as all zeros does not match the signed one", async () => {
  const provider = broken({ digest: (algorithm: string) => new Uint8Array(algorithm === "sha-512" ? 64 : algorithm === "sha-384" ? 48 : 32) });
  const result = await verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(provider, PSS, { requiredComponents: { rfc9421: ["content-digest"] } }));
  assert.equal(reason(result), "digest_mismatch");
});

test("a value that is not a provider is refused as invalid input, and the call still resolves", async () => {
  for (const bad of [{}, "node", 5, { ...nodeProvider, digest: undefined }, [] as unknown]) {
    const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(bad as CryptoProvider, ED));
    assert.equal(reason(result), "invalid_input");
  }
});

// --- nothing the caller owns is read after the first await ---------------------------------------------

test("a policy changed after the call starts does not change the call", async () => {
  const mine = policy(nodeProvider, ED, { requireBodyDigest: false });
  const pending = verifyRecommendationHttpMessageSignature(request("sig-b26"), mine);
  // If requireBodyDigest were read late, this would turn a pass into body_not_bound.
  mine.requireBodyDigest = true;
  mine.resolveKey = () => undefined;
  mine.cryptoProvider = broken({ verifySignature: () => false });
  mine.acceptNonce = () => false;
  assert.equal((await pending).verified, true);
});

// sig-b26 has no nonce, so the nonce store is never reached by the test above. This signature carries one.
function nonceRequest(): { message: RecommendationHttpSignatureMessage; keys: Record<string, RecommendationHttpSignatureResolvedKey> } {
  const pair = generateKeyPairSync("ed25519");
  const params = `("@method");created=${CREATED};keyid="nonce-key";nonce="n-0001"`;
  const signature = sign(null, Buffer.from(`"@method": POST\n"@signature-params": ${params}`), pair.privateKey).toString("base64");
  return {
    message: { kind: "request", method: "POST", url: "https://example.com/inbox", headers: [["Signature-Input", `sig1=${params}`], ["Signature", `sig1=:${signature}:`]] },
    keys: { "nonce-key": { key: pair.publicKey.export({ format: "pem", type: "spki" }) as string } }
  };
}

test("a signature with a nonce verifies, and the nonce store is asked once with what the signature carries", async () => {
  const { message, keys } = nonceRequest();
  const asked: unknown[] = [];
  for (const [, provider] of PROVIDERS) {
    asked.length = 0;
    const result = await verifyRecommendationHttpMessageSignature(message, policy(provider, keys, { acceptNonce: (info) => { asked.push(info); return true; } }));
    assert.equal(result.verified, true);
    assert.deepEqual(asked, [{ keyId: "nonce-key", nonce: "n-0001", created: CREATED }]);
  }
});

test("a nonce store replaced or removed after the call starts is not the one that is asked", async () => {
  const { message, keys } = nonceRequest();
  for (const replace of [() => false, undefined] as const) {
    const asked: unknown[] = [];
    const mine = policy(nodeProvider, keys, { acceptNonce: (info) => { asked.push(info); return true; } });
    const pending = verifyRecommendationHttpMessageSignature(message, mine);
    // A live read would see the new value: a store that says "replayed", or none at all, which would skip the check.
    (mine as { acceptNonce?: unknown }).acceptNonce = replace;
    assert.equal((await pending).verified, true);
    assert.equal(asked.length, 1);
  }
});

test("policy.cryptoProvider is read once, so a getter cannot swap the provider mid-call", async () => {
  let reads = 0;
  const mine = policy(undefined, ED);
  Object.defineProperty(mine, "cryptoProvider", {
    enumerable: true,
    get: () => { reads += 1; return reads === 1 ? nodeProvider : broken({ verifySignature: () => false }); }
  });
  const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), mine);
  assert.equal(result.verified, true);
  assert.equal(reads, 1);
});

test("a body or header list changed after the call starts does not change the call", async () => {
  const message = request("sig-b22");
  const jwk = createPublicKey(pem("test-key-rsa-pss")).export({ format: "jwk" }) as Record<string, unknown>;
  const pending = verifyRecommendationHttpMessageSignature(message, policy(webProvider, { "test-key-rsa-pss": { key: jwk, algorithm: "rsa-pss-sha512" } }, { requiredComponents: { rfc9421: ["content-digest"] } }));
  (message as { body: Uint8Array }).body.fill(0x41);
  (message.headers as unknown as [string, string][]).length = 0;
  const result = await pending;
  assert.equal(result.verified, true);
});

test("the object a key resolver returns is read once, so changing it later changes nothing", async () => {
  const jwk = createPublicKey(pem("test-key-rsa-pss")).export({ format: "jwk" }) as Record<string, unknown>;
  const reads = { key: 0, algorithm: 0, jwkMember: 0 };
  const guarded: Record<string, unknown> = { ...jwk };
  // Each getter gives the real value the first time and something unusable afterwards.
  Object.defineProperty(guarded, "n", { enumerable: true, get() { reads.jwkMember += 1; return reads.jwkMember === 1 ? jwk.n : "AAAA"; } });
  const resolved = {
    get key() { reads.key += 1; return reads.key === 1 ? guarded : "not a key"; },
    get algorithm() { reads.algorithm += 1; return reads.algorithm === 1 ? "rsa-pss-sha512" : "rsa-v1_5-sha256"; }
  } as unknown as RecommendationHttpSignatureResolvedKey;
  for (const [name, provider] of PROVIDERS) {
    reads.key = reads.algorithm = reads.jwkMember = 0;
    const result = await verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(provider, { "test-key-rsa-pss": resolved }, { requiredComponents: { rfc9421: ["content-digest"] } }));
    assert.equal(result.verified, true, name);
    assert.deepEqual(reads, { key: 1, algorithm: 1, jwkMember: 1 }, name);
  }
});

test("what the resolver returned is read before the provider is first called", async () => {
  const jwk = createPublicKey(pem("test-key-rsa-pss")).export({ format: "jwk" }) as Record<string, unknown>;
  let providerCalled = false;
  const watching = broken({ importPublicKey: (input: never) => { providerCalled = true; return nodeProvider.importPublicKey(input); } });
  // Right until the provider is called, then wrong: a late read would see the wrong value.
  const resolved = {
    key: jwk,
    get algorithm() { return providerCalled ? "rsa-v1_5-sha256" : "rsa-pss-sha512"; }
  } as unknown as RecommendationHttpSignatureResolvedKey;
  const result = await verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(watching, { "test-key-rsa-pss": resolved }, { requiredComponents: { rfc9421: ["content-digest"] } }));
  assert.equal(result.verified, true);
});

test("advisory JWK members (alg, use, key_ops) do not stop a key from being used on any provider", async () => {
  const jwk = { ...(createPublicKey(pem("test-key-rsa-pss")).export({ format: "jwk" }) as Record<string, unknown>), alg: "RS256", use: "sig", key_ops: ["verify"], ext: true };
  const got = await everywhere((p) => verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(p, { "test-key-rsa-pss": { key: jwk, algorithm: "rsa-pss-sha512" } }, { requiredComponents: { rfc9421: ["content-digest"] } })).then(reason));
  assert.equal(got, undefined);
});

test("resolveKey still sees the policy as `this`", async () => {
  let seen: unknown;
  const mine: RecommendationHttpSignaturePolicy = {
    ...policy(undefined, ED),
    resolveKey(this: unknown, request) { seen = this; return ED[request.keyId as keyof typeof ED]; }
  };
  assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), mine)).verified, true);
  assert.equal(seen, mine);
});

test("a guarded provider can be passed in directly and gives the same answer", async () => {
  const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(guardCryptoProvider(nodeProvider), ED));
  assert.equal(result.verified, true);
});

// --- a provider that never answers ----------------------------------------------------------------------

const never = (): Promise<never> => new Promise<never>(() => {});
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("a provider whose verifySignature never settles ends as provider_timeout, in the time asked for", async () => {
  const started = Date.now();
  const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(broken({ verifySignature: never }), ED, { cryptoTimeoutMs: 40 }));
  assert.equal(reason(result), "provider_timeout");
  assert.ok(Date.now() - started < 5_000);
});

test("a provider whose importPublicKey never settles ends as provider_timeout", async () => {
  const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(broken({ importPublicKey: never }), ED, { cryptoTimeoutMs: 40 }));
  assert.equal(reason(result), "provider_timeout");
});

test("a timeout on the last hash leaves the nonce unspent, so the retry verifies; a replay after that is refused", async () => {
  const { message, keys } = nonceRequest();
  const seen = new Set<string>();
  const acceptNonce = (info: { nonce: string }): boolean => !seen.has(info.nonce) && Boolean(seen.add(info.nonce));
  let stall = true;
  const flaky = broken({ digest: (...args: unknown[]) => (stall ? never() : (nodeProvider.digest as (...a: unknown[]) => unknown)(...args)) });
  const first = await verifyRecommendationHttpMessageSignature(message, policy(flaky, keys, { acceptNonce, cryptoTimeoutMs: 40 }));
  assert.equal(reason(first), "provider_timeout");
  assert.equal(seen.size, 0, "the nonce was not spent");
  stall = false;
  assert.equal((await verifyRecommendationHttpMessageSignature(message, policy(flaky, keys, { acceptNonce, cryptoTimeoutMs: 40 }))).verified, true);
  assert.equal(reason(await verifyRecommendationHttpMessageSignature(message, policy(flaky, keys, { acceptNonce, cryptoTimeoutMs: 40 }))), "replayed");
});

test("a provider whose digest never settles ends as provider_timeout, for both standards", async () => {
  const hangs = broken({ digest: never });
  const rfc = await verifyRecommendationHttpMessageSignature(request("sig-b22"), policy(hangs, PSS, { cryptoTimeoutMs: 40, requiredComponents: { rfc9421: ["content-digest"] } }));
  assert.equal(reason(rfc), "provider_timeout");
  const cavage = await verifyRecommendationHttpMessageSignature(
    cavageMessage(`keyId="Test",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${V.cavage.basic}"`),
    cavagePolicy(hangs, { cryptoTimeoutMs: 40, requiredComponents: { cavage: ["digest"] } })
  );
  assert.equal(reason(cavage), "provider_timeout");
});

test("a late answer is dropped: a verify that would have said true after the timeout does not turn the result into a pass", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown): void => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  try {
    let lateAnswers = 0;
    const late = broken({ verifySignature: async () => { await pause(120); lateAnswers += 1; return true; } });
    const lateFailure = broken({ verifySignature: async () => { await pause(120); lateAnswers += 1; throw new Error("late"); } });
    for (const provider of [late, lateFailure]) {
      const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(provider, ED, { cryptoTimeoutMs: 30 }));
      assert.equal(reason(result), "provider_timeout");
    }
    await pause(300);
    assert.equal(lateAnswers, 2);
    await pause(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("timers are cleared once the provider has answered, and none is left after a timeout", async () => {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const MARK = 4_321;
  const live = new Set<unknown>();
  let created = 0;
  (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    const handle = (realSet as (...a: unknown[]) => unknown)(fn, ms, ...rest);
    if (ms === MARK) { created += 1; live.add(handle); }
    return handle;
  }) as typeof setTimeout;
  (globalThis as { clearTimeout: unknown }).clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    (realClear as (h: unknown) => void)(handle);
  }) as typeof clearTimeout;
  try {
    for (const [, provider] of PROVIDERS) {
      const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(provider, ED, { cryptoTimeoutMs: MARK }));
      assert.equal(result.verified, true);
    }
    assert.ok(created >= 3, "a timer was set around the provider calls");
    assert.equal(live.size, 0);
    // A call that fails (here: a private key, refused by the provider) clears its timer too.
    const privatePem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const before = created;
    const refused = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, { "test-key-ed25519": { key: privatePem } }, { cryptoTimeoutMs: MARK }));
    assert.equal(reason(refused), "invalid_key");
    assert.equal(created, before, "a private PEM is refused before the provider is called");
    const wrongKey = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(broken({ importPublicKey: () => { throw new Error("no"); } }), ED, { cryptoTimeoutMs: MARK }));
    assert.equal(reason(wrongKey), "invalid_key");
    assert.ok(created > before);
    assert.equal(live.size, 0);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

test("the default limit is 10 seconds, and it is the policy's to change", async (t) => {
  assert.equal(DEFAULT_CRYPTO_TIMEOUT_MS, 10_000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled: string | undefined;
  const pending = verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(broken({ verifySignature: never }), ED)).then((result) => { settled = reason(result); });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(DEFAULT_CRYPTO_TIMEOUT_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, undefined);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(settled, "provider_timeout");
  mock.timers.reset();
});

test("cryptoTimeoutMs: null is refused, and only a missing value means the default", async () => {
  const refused = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, ED, { cryptoTimeoutMs: null as never }));
  assert.equal(reason(refused), "invalid_input");
  assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, ED, { cryptoTimeoutMs: undefined as never }))).verified, true);
  assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, ED))).verified, true);
});

test("cryptoTimeoutMs is read once, before the first await, even from a getter that answers differently later", async () => {
  let reads = 0;
  const mine = policy(broken({ verifySignature: never }), ED);
  Object.defineProperty(mine, "cryptoTimeoutMs", { enumerable: true, get: () => { reads += 1; return reads === 1 ? 40 : 60_000; } });
  const started = Date.now();
  const pending = verifyRecommendationHttpMessageSignature(request("sig-b26"), mine);
  assert.equal(reads, 1, "read synchronously, before the call yields");
  assert.equal(reason(await pending), "provider_timeout");
  // A second, live read would have given 60 seconds.
  assert.ok(Date.now() - started < 5_000);
  assert.equal(reads, 1);
});

test("cryptoTimeoutMs must be a whole number of milliseconds from 1 to 60,000", async () => {
  assert.equal(MAX_CRYPTO_TIMEOUT_MS, 60_000);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 60_001, "10", {}]) {
    const result = await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, ED, { cryptoTimeoutMs: bad as never }));
    assert.equal(reason(result), "invalid_input", String(bad));
  }
  for (const good of [1, 250, 60_000]) {
    assert.equal((await verifyRecommendationHttpMessageSignature(request("sig-b26"), policy(nodeProvider, ED, { cryptoTimeoutMs: good }))).verified, true, String(good));
  }
});

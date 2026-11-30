import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  canonicalizeJson,
  verifyRecommendationObjectIntegrityProof,
  type RecommendationObjectIntegrityProofInput,
  type RecommendationObjectProofKey
} from "../src/recommendation/object-integrity-proof.js";

// Published vector: W3C Data Integrity EdDSA Cryptosuites, Appendix B.3 (eddsa-jcs-2022), extracted by
// script into the fixture below. FEP-8b32 recommends this cryptosuite but gives no signed example of
// its own, so tests that use an ActivityPub shaped object sign it here with a generated key. Those
// prove the handling around the suite (controller, purpose, context, time), not the suite itself.
interface Vectors {
  publicKeyMultibase: string;
  unsecuredCredential: Record<string, unknown>;
  canonicalCredential: string;
  credentialHashHex: string;
  proofOptions: Record<string, unknown>;
  canonicalProofOptions: string;
  proofOptionsHashHex: string;
  combinedHashHex: string;
  signatureHex: string;
  signatureBase58: string;
  securedCredential: Record<string, unknown> & { proof: Record<string, unknown> };
}
const W3C = JSON.parse(readFileSync(new URL("../../tests/fixtures/data-integrity-eddsa-jcs-2022-vectors.json", import.meta.url), "utf8")) as Vectors;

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
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const W3C_DID = `did:key:${W3C.publicKeyMultibase}`;
const W3C_VM = `${W3C_DID}#${W3C.publicKeyMultibase}`;
const W3C_NOW = "2023-02-25T00:00:00.000Z";
const w3cKey: RecommendationObjectProofKey = { publicKeyMultibase: W3C.publicKeyMultibase, controller: W3C_DID, relationships: ["assertionMethod"] };

function input(document: unknown, overrides: Partial<RecommendationObjectIntegrityProofInput> = {}): RecommendationObjectIntegrityProofInput {
  return {
    document,
    now: W3C_NOW,
    expectedController: W3C_DID,
    resolveVerificationMethod: (vm) => (vm === W3C_VM ? w3cKey : undefined),
    ...overrides
  };
}

const reasonOf = (result: { verified: boolean; reason?: string }) => (result.verified ? undefined : result.reason);

// --- The published vector ---------------------------------------------------------------------

test("JCS and the hashing steps reproduce every intermediate value in the W3C example", () => {
  assert.equal(canonicalizeJson(W3C.unsecuredCredential), W3C.canonicalCredential);
  assert.equal(sha256(W3C.canonicalCredential), W3C.credentialHashHex);
  assert.equal(canonicalizeJson(W3C.proofOptions), W3C.canonicalProofOptions);
  assert.equal(sha256(W3C.canonicalProofOptions), W3C.proofOptionsHashHex);
  assert.equal(W3C.proofOptionsHashHex + W3C.credentialHashHex, W3C.combinedHashHex);
  assert.equal(base58(Buffer.from(W3C.signatureHex, "hex")), W3C.signatureBase58.slice(1));
});

test("the W3C eddsa-jcs-2022 signed credential verifies", async () => {
  const result = await verifyRecommendationObjectIntegrityProof(input(W3C.securedCredential));
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal(result.cryptosuite, "eddsa-jcs-2022");
  assert.equal(result.verificationMethod, W3C_VM);
  assert.equal(result.controller, W3C_DID);
  assert.equal(result.proofPurpose, "assertionMethod");
  assert.equal(result.created, "2023-02-24T23:36:38Z");
  assert.equal(canonicalizeJson(result.document), W3C.canonicalCredential);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.document));
  assert.equal((result.document as Record<string, unknown>).proof, undefined);
});

test("the resolver is asked for exactly the verification method named in the proof", async () => {
  const asked: string[] = [];
  await verifyRecommendationObjectIntegrityProof(input(W3C.securedCredential, { resolveVerificationMethod: (vm) => { asked.push(vm); return w3cKey; } }));
  assert.deepEqual(asked, [W3C_VM]);
});

// --- Tampering ----------------------------------------------------------------------------------

test("any change to the document or the proof options breaks the signature", async () => {
  const mutations: Array<[string, (d: Record<string, any>) => void, Partial<RecommendationObjectIntegrityProofInput>?]> = [
    ["name", (d) => { d.name = "Alumni Credential!"; }],
    ["nested subject", (d) => { d.credentialSubject.alumniOf = "Evil School"; }],
    ["added field", (d) => { d.extra = true; }],
    ["removed field", (d) => { delete d.description; }],
    ["array element", (d) => { d.type = ["VerifiableCredential"]; }],
    ["proof created", (d) => { d.proof.created = "2023-02-24T23:36:39Z"; }],
    ["proof verificationMethod key fragment", (d) => { d.proof.verificationMethod = `${W3C_DID}#other`; }],
    // The caller expects the edited value, so the signature is what has to catch it.
    ["proof domain", (d) => { d.proof.domain = "evil.example"; }, { expectedDomain: "evil.example" }],
    ["proof challenge", (d) => { d.proof.challenge = "c2"; }, { expectedChallenge: "c2" }],
    ["proof nonce", (d) => { d.proof.nonce = "n2"; }]
  ];
  for (const [name, mutate, overrides] of mutations) {
    const doc = clone(W3C.securedCredential) as Record<string, any>;
    mutate(doc);
    const result = await verifyRecommendationObjectIntegrityProof(input(doc, { resolveVerificationMethod: () => w3cKey, ...overrides }));
    assert.equal(result.verified, false, name);
    assert.equal(reasonOf(result), "signature_mismatch", name);
  }
});

test("a flipped bit anywhere in the proofValue fails", async () => {
  const raw = Buffer.from(W3C.signatureHex, "hex");
  for (const index of [0, 31, 32, 63]) {
    const copy = Buffer.from(raw);
    copy[index] = (copy[index] as number) ^ 1;
    const doc = clone(W3C.securedCredential);
    doc.proof.proofValue = `z${base58(copy)}`;
    const result = await verifyRecommendationObjectIntegrityProof(input(doc));
    assert.equal(result.verified, false, `byte ${index}`);
  }
});

test("a signature cannot be re-encoded with S + L", async () => {
  const L = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn;
  const raw = Buffer.from(W3C.signatureHex, "hex");
  const s = BigInt(`0x${Buffer.from(raw.subarray(32)).reverse().toString("hex")}`);
  const high = Buffer.concat([raw.subarray(0, 32), Buffer.from((s + L).toString(16).padStart(64, "0"), "hex").reverse()]);
  const doc = clone(W3C.securedCredential);
  doc.proof.proofValue = `z${base58(high)}`;
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof(input(doc))), "signature_mismatch");
});

test("a different key does not verify, and a key with another multicodec is invalid", async () => {
  const other = generateKeyPairSync("ed25519").publicKey;
  const raw = other.export({ format: "jwk" }) as { x: string };
  const multikey = `z${base58(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(raw.x, "base64url")]))}`;
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof(input(W3C.securedCredential, { resolveVerificationMethod: () => ({ ...w3cKey, publicKeyMultibase: multikey }) }))), "signature_mismatch");
  // A secp256k1 multikey (0xe7 0x01) must not be treated as Ed25519.
  const k1 = "zQ3shRoyxFdysojH6ats8WBoyx6bZ9WTpQTKVKaD8JsP9XrFd";
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof(input(W3C.securedCredential, { resolveVerificationMethod: () => ({ ...w3cKey, publicKeyMultibase: k1 }) }))), "invalid_key");
  for (const bad of ["", "z", "6Mk", "z6Mk0OIl", `z${"1".repeat(200)}`, 42 as unknown as string]) {
    assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof(input(W3C.securedCredential, { resolveVerificationMethod: () => ({ ...w3cKey, publicKeyMultibase: bad }) }))), "invalid_key", String(bad));
  }
});

// --- Identity, purpose, and substitution ---------------------------------------------------------

function signedActivity(options: { actor?: string; vm?: string; purpose?: string; created?: string; expires?: string; proofContext?: unknown; docContext?: unknown; key?: KeyObject; extraProof?: Record<string, unknown>; cryptosuite?: string; type?: string } = {}) {
  const pair = options.key === undefined ? generateKeyPairSync("ed25519") : undefined;
  const privateKey = pair?.privateKey as KeyObject;
  const publicKey = pair?.publicKey as KeyObject;
  const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  const multikey = `z${base58(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(x, "base64url")]))}`;
  const context = options.docContext ?? ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/data-integrity/v2"];
  const actor = options.actor ?? "https://server.example/users/alice";
  const unsecured = {
    "@context": context,
    id: "https://server.example/activities/1",
    type: "Create",
    actor,
    object: { id: "https://server.example/objects/1", type: "Note", attributedTo: actor, content: "Hello world" }
  };
  const proofOptions: Record<string, unknown> = {
    type: options.type ?? "DataIntegrityProof",
    cryptosuite: options.cryptosuite ?? "eddsa-jcs-2022",
    verificationMethod: options.vm ?? `${actor}#ed25519-key`,
    proofPurpose: options.purpose ?? "assertionMethod",
    created: options.created ?? "2023-02-24T23:36:38Z",
    ...(options.expires === undefined ? {} : { expires: options.expires }),
    ...(options.extraProof ?? {}),
    "@context": options.proofContext ?? context
  };
  const signedContext = { ...unsecured, "@context": proofOptions["@context"] };
  const hash = Buffer.concat([
    createHash("sha256").update(canonicalizeJson(proofOptions)).digest(),
    createHash("sha256").update(canonicalizeJson(signedContext)).digest()
  ]);
  const proofValue = `z${base58(sign(null, hash, privateKey))}`;
  return { document: { ...unsecured, proof: { ...proofOptions, proofValue } }, multikey, actor, vm: proofOptions.verificationMethod as string, privateKey, publicKey };
}

function keyOf(s: ReturnType<typeof signedActivity>, overrides: Partial<RecommendationObjectProofKey> = {}): RecommendationObjectProofKey {
  return { publicKeyMultibase: s.multikey, controller: s.actor, relationships: ["assertionMethod"], ...overrides };
}

test("an ActivityPub shaped activity signed the FEP-8b32 way verifies", async () => {
  const s = signedActivity();
  const result = await verifyRecommendationObjectIntegrityProof({
    document: s.document, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s)
  });
  assert.equal(result.verified, true);
});

test("a key whose controller is someone else is refused, however valid the signature", async () => {
  // Mallory signs an activity that claims to be from Alice, with her own key, and points the proof at it.
  const mallory = signedActivity({ vm: "https://evil.example/users/mallory#key" });
  const result = await verifyRecommendationObjectIntegrityProof({
    document: { ...mallory.document, actor: "https://server.example/users/alice" },
    now: "2023-02-25T00:00:00Z",
    expectedController: "https://server.example/users/alice",
    resolveVerificationMethod: () => keyOf(mallory, { controller: "https://evil.example/users/mallory" })
  });
  assert.equal(reasonOf(result), "controller_mismatch");
  // Mallory signs her own activity honestly, then edits the actor to Alice after signing. Her key
  // matches her own controller, so only the signature can catch the edit.
  const own = signedActivity({ actor: "https://evil.example/users/mallory" });
  const edited = await verifyRecommendationObjectIntegrityProof({
    document: { ...own.document, actor: "https://server.example/users/alice" },
    now: "2023-02-25T00:00:00Z", expectedController: "https://evil.example/users/mallory", resolveVerificationMethod: () => keyOf(own)
  });
  assert.equal(reasonOf(edited), "signature_mismatch");
});

test("the verification method has to be listed for the proof's purpose", async () => {
  const s = signedActivity();
  const run = (relationships: readonly string[]) => verifyRecommendationObjectIntegrityProof({
    document: s.document, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s, { relationships })
  });
  assert.equal(reasonOf(await run(["authentication"])), "purpose_not_authorized");
  assert.equal(reasonOf(await run([])), "purpose_not_authorized");
  assert.equal((await run(["authentication", "assertionMethod"])).verified, true);
  // A proof made for another purpose is refused before any key is fetched.
  const auth = signedActivity({ purpose: "authentication" });
  let asked = 0;
  const result = await verifyRecommendationObjectIntegrityProof({ document: auth.document, now: "2023-02-25T00:00:00Z", expectedController: auth.actor, resolveVerificationMethod: () => { asked += 1; return keyOf(auth, { relationships: ["authentication"] }); } });
  assert.equal(reasonOf(result), "wrong_proof_purpose");
  assert.equal(asked, 0);
  // Unless the caller deliberately asks for that purpose.
  const allowed = await verifyRecommendationObjectIntegrityProof({ document: auth.document, now: "2023-02-25T00:00:00Z", expectedController: auth.actor, proofPurpose: "authentication", resolveVerificationMethod: () => keyOf(auth, { relationships: ["authentication"] }) });
  assert.equal(allowed.verified, true);
});

test("other cryptosuites and proof types are refused, never skipped or downgraded", async () => {
  const run = (doc: unknown) => verifyRecommendationObjectIntegrityProof(input(doc, { expectedController: "https://server.example/users/alice", resolveVerificationMethod: () => undefined }));
  for (const cryptosuite of ["eddsa-rdfc-2022", "ecdsa-jcs-2019", "none", "", "EDDSA-JCS-2022"]) {
    const s = signedActivity({ cryptosuite });
    assert.equal(reasonOf(await run(s.document)), "unsupported_cryptosuite", cryptosuite);
  }
  assert.equal(reasonOf(await run(signedActivity({ type: "Ed25519Signature2020" }).document)), "malformed_proof");
  const noSuite = signedActivity().document as Record<string, any>;
  delete noSuite.proof.cryptosuite;
  assert.equal(reasonOf(await run(noSuite)), "unsupported_cryptosuite");
});

test("an mldsa44-jcs-2024 proof (Mastodon 5.0 verifies these) is refused with a fixed reason and never verifies", async () => {
  let resolverCalls = 0;
  const run = (doc: unknown) => verifyRecommendationObjectIntegrityProof(input(doc, {
    expectedController: "https://server.example/users/alice",
    resolveVerificationMethod: () => { resolverCalls += 1; return undefined; }
  }));
  const s = signedActivity({ cryptosuite: "mldsa44-jcs-2024" });
  assert.deepEqual(await run(s.document), { verified: false, reason: "unsupported_cryptosuite" });
  assert.equal(resolverCalls, 0, "no key lookup happens for a suite we cannot verify");
  // Case variants are not accepted either.
  assert.deepEqual(await run(signedActivity({ cryptosuite: "MLDSA44-JCS-2024" }).document), { verified: false, reason: "unsupported_cryptosuite" });
  assert.ok(!JSON.stringify(await run(s.document)).includes("mldsa44"), "the reason must not echo the attacker supplied suite name");
});

test("proof sets, chains and unknown proof fields are refused", async () => {
  const s = signedActivity();
  const resolver = { resolveVerificationMethod: () => keyOf(s) };
  const base = { now: "2023-02-25T00:00:00Z", expectedController: s.actor, ...resolver };
  const doc = s.document as Record<string, any>;
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof({ ...base, document: { ...doc, proof: [doc.proof] } })), "multiple_proofs");
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof({ ...base, document: { ...doc, proof: [doc.proof, doc.proof] } })), "multiple_proofs");
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof({ ...base, document: { ...doc, proof: { ...doc.proof, previousProof: "urn:x" } } })), "unsupported_proof_field");
  const { proof: _removed, ...bare } = doc;
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof({ ...base, document: bare })), "no_proof");
  for (const proof of [null, "x", 5, true]) {
    assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof({ ...base, document: { ...doc, proof } })), "malformed_proof");
  }
});

// --- Domain, challenge and nonce ---------------------------------------------------------------

async function verifyActivity(s: ReturnType<typeof signedActivity>, extra: Partial<RecommendationObjectIntegrityProofInput> = {}) {
  return verifyRecommendationObjectIntegrityProof({ document: s.document, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s), ...extra });
}

test("a proof signed for another domain is refused: the caller has to say which domain it expects", async () => {
  const s = signedActivity({ extraProof: { domain: "https://login.victim.example" } });
  // The signature is genuine. Without an expectation the proof is still not accepted.
  assert.equal(reasonOf(await verifyActivity(s)), "domain_mismatch");
  assert.equal(reasonOf(await verifyActivity(s, { expectedDomain: "https://login.other.example" })), "domain_mismatch");
  assert.equal(reasonOf(await verifyActivity(s, { expectedDomain: "https://LOGIN.victim.example" })), "domain_mismatch");
  assert.equal(reasonOf(await verifyActivity(s, { expectedDomain: "https://login.victim.example/" })), "domain_mismatch");
  const ok = await verifyActivity(s, { expectedDomain: "https://login.victim.example" });
  assert.equal(ok.verified, true);
  if (ok.verified) assert.equal(ok.domain, "https://login.victim.example");
});

test("a proof with no domain is refused when the caller expects one, and accepted when nothing is expected", async () => {
  const s = signedActivity();
  assert.equal(reasonOf(await verifyActivity(s, { expectedDomain: "https://login.victim.example" })), "domain_mismatch");
  const plain = await verifyActivity(s);
  assert.equal(plain.verified, true);
  if (plain.verified) assert.equal(plain.domain, undefined);
});

test("challenge follows the same rules as domain", async () => {
  const s = signedActivity({ extraProof: { challenge: "abc123" } });
  assert.equal(reasonOf(await verifyActivity(s)), "challenge_mismatch");
  assert.equal(reasonOf(await verifyActivity(s, { expectedChallenge: "abc124" })), "challenge_mismatch");
  assert.equal((await verifyActivity(s, { expectedChallenge: "abc123" })).verified, true);
  assert.equal(reasonOf(await verifyActivity(signedActivity(), { expectedChallenge: "abc123" })), "challenge_mismatch");
  // Domain and challenge are independent: matching one does not excuse the other.
  const both = signedActivity({ extraProof: { domain: "d.example", challenge: "c1" } });
  assert.equal(reasonOf(await verifyActivity(both, { expectedDomain: "d.example" })), "challenge_mismatch");
  assert.equal(reasonOf(await verifyActivity(both, { expectedChallenge: "c1" })), "domain_mismatch");
  assert.equal((await verifyActivity(both, { expectedDomain: "d.example", expectedChallenge: "c1" })).verified, true);
});

test("domain, challenge and nonce that are not one plain string are refused, as are unusable expectations", async () => {
  for (const key of ["domain", "challenge", "nonce"]) {
    for (const value of [["a"], 5, "", "x".repeat(3000), "a\nb"]) {
      const s = signedActivity({ extraProof: { [key]: value } });
      assert.equal(reasonOf(await verifyActivity(s, { expectedDomain: "a", expectedChallenge: "a" })), "malformed_proof", `${key} ${JSON.stringify(value).slice(0, 12)}`);
    }
  }
  const s = signedActivity();
  for (const bad of ["", 5, null, ["a"], "x".repeat(3000), "a\nb"]) {
    assert.equal(reasonOf(await verifyActivity(s, { expectedDomain: bad as never })), "invalid_input");
    assert.equal(reasonOf(await verifyActivity(s, { expectedChallenge: bad as never })), "invalid_input");
  }
});

test("nonce handling matches the HTTP verifier: required on request, checked after the signature, replays refused", async () => {
  const withNonce = signedActivity({ extraProof: { nonce: "n-1" } });
  const without = signedActivity();
  // A nonce on its own is reported but not enforced, as for HTTP signatures.
  const plain = await verifyActivity(withNonce);
  assert.equal(plain.verified, true);
  if (plain.verified) assert.equal(plain.nonce, "n-1");
  assert.equal(reasonOf(await verifyActivity(without, { requireNonce: true })), "missing_nonce");

  const seen = new Set<string>();
  const acceptNonce = ({ verificationMethod, nonce }: { verificationMethod: string; nonce: string }) => {
    const id = `${verificationMethod}/${nonce}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  assert.equal((await verifyActivity(withNonce, { acceptNonce })).verified, true);
  assert.equal(reasonOf(await verifyActivity(withNonce, { acceptNonce })), "replayed");
  // A store with no nonce to put in it is refused, without being asked.
  let asked = 0;
  assert.equal(reasonOf(await verifyActivity(without, { acceptNonce: () => { asked += 1; return true; } })), "missing_nonce");
  assert.equal(asked, 0);
  // A forged proof must not reach the store.
  const forged = clone(withNonce.document) as Record<string, any>;
  forged.object.content = "changed";
  assert.equal(reasonOf(await verifyRecommendationObjectIntegrityProof({ document: forged, now: "2023-02-25T00:00:00Z", expectedController: withNonce.actor, resolveVerificationMethod: () => keyOf(withNonce), acceptNonce: () => { asked += 1; return true; } })), "signature_mismatch");
  assert.equal(asked, 0);
  // A store that throws or answers anything but true is a refusal.
  assert.equal(reasonOf(await verifyActivity(withNonce, { acceptNonce: () => { throw new Error("db down"); } })), "replayed");
  assert.equal(reasonOf(await verifyActivity(withNonce, { acceptNonce: () => "yes" as never })), "replayed");
  assert.equal(reasonOf(await verifyActivity(withNonce, { acceptNonce: "yes" as never })), "invalid_input");
});

test("the proof's @context has to be a prefix of the document's, and it replaces it for hashing", async () => {
  const ctx = ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/data-integrity/v2"];
  const run = (s: ReturnType<typeof signedActivity>) => verifyRecommendationObjectIntegrityProof({ document: s.document, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s) });
  // Proof context is the first entry of a longer document context: allowed, and the signature covers the shorter one.
  const longer = signedActivity({ docContext: [...ctx, "https://example.com/extra"], proofContext: ctx });
  assert.equal((await run(longer)).verified, true);
  // Proof context that the document does not start with.
  const mismatched = signedActivity({ docContext: ctx, proofContext: ["https://www.w3.org/ns/credentials/v2"] });
  assert.equal(reasonOf(await run(mismatched)), "context_mismatch");
  // Same entries in another order.
  const reordered = signedActivity({ docContext: ctx, proofContext: [ctx[1], ctx[0]] });
  assert.equal(reasonOf(await run(reordered)), "context_mismatch");
  // Proof context longer than the document's.
  const tooLong = signedActivity({ docContext: [ctx[0]], proofContext: ctx });
  assert.equal(reasonOf(await run(tooLong)), "context_mismatch");
  // A proof @context with the document having none.
  const noDocContext = signedActivity();
  delete (noDocContext.document as Record<string, unknown>)["@context"];
  assert.equal(reasonOf(await run(noDocContext)), "context_mismatch");
});

// --- Time ----------------------------------------------------------------------------------------

test("created and expires are checked against the caller's clock", async () => {
  const run = (s: ReturnType<typeof signedActivity>, now: string, extra: Partial<RecommendationObjectIntegrityProofInput> = {}) =>
    verifyRecommendationObjectIntegrityProof({ document: s.document, now, expectedController: s.actor, resolveVerificationMethod: () => keyOf(s), ...extra });
  const s = signedActivity({ created: "2023-02-24T23:36:38Z", expires: "2023-03-01T00:00:00Z" });
  assert.equal((await run(s, "2023-02-25T00:00:00Z")).verified, true);
  assert.equal(reasonOf(await run(s, "2023-02-24T23:00:00Z")), "future_created");
  assert.equal((await run(s, "2023-02-24T23:36:00Z")).verified, true, "inside the 60 second skew");
  assert.equal(reasonOf(await run(s, "2023-03-01T00:02:00Z")), "proof_expired");
  const noExpiry = signedActivity();
  assert.equal((await run(noExpiry, "2030-01-01T00:00:00Z")).verified, true, "old proofs stay checkable by default");
  assert.equal(reasonOf(await run(noExpiry, "2030-01-01T00:00:00Z", { maxAgeMs: 86_400_000 })), "proof_too_old");
  const noCreated = signedActivity();
  delete (noCreated.document.proof as Record<string, unknown>).created;
  // created is part of the signed options, so removing it also breaks the signature. With a maxAge the
  // refusal comes first and says why.
  assert.equal(reasonOf(await run(noCreated, "2023-02-25T00:00:00Z", { maxAgeMs: 86_400_000 })), "proof_too_old");
  for (const bad of ["yesterday", "2023-02-30T00:00:00Z", "2023-02-25", 5 as unknown as string]) {
    assert.equal(reasonOf(await run(s, bad)), "invalid_input", String(bad));
  }
  const badCreated = signedActivity({ created: "last tuesday" });
  assert.equal(reasonOf(await run(badCreated, "2023-02-25T00:00:00Z")), "malformed_proof");
});

// --- Malformed proofs and documents ---------------------------------------------------------------

test("malformed proof members are refused", async () => {
  const s = signedActivity();
  const doc = s.document as Record<string, any>;
  const run = (proof: Record<string, unknown>) => verifyRecommendationObjectIntegrityProof({ document: { ...doc, proof }, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s) });
  const mutate = (patch: Record<string, unknown>) => ({ ...doc.proof, ...patch });
  const cases: Array<[string, Record<string, unknown>]> = [
    ["proofValue without multibase prefix", mutate({ proofValue: doc.proof.proofValue.slice(1) })],
    ["proofValue base64 multibase", mutate({ proofValue: `m${Buffer.alloc(64).toString("base64")}` })],
    ["proofValue too short", mutate({ proofValue: "z3yMX" })],
    ["proofValue with a zero", mutate({ proofValue: `z${"0".repeat(88)}` })],
    ["proofValue too long", mutate({ proofValue: `z${"2".repeat(200)}` })],
    ["proofValue not a string", mutate({ proofValue: 7 })],
    ["empty verificationMethod", mutate({ verificationMethod: "" })],
    ["verificationMethod with control char", mutate({ verificationMethod: "https://a.example/\u0000k" })],
    ["verificationMethod relative", mutate({ verificationMethod: "alice#key" })],
    ["verificationMethod javascript scheme", mutate({ verificationMethod: "javascript:alert(1)" })],
    ["verificationMethod oversize", mutate({ verificationMethod: `https://a.example/${"a".repeat(3_000)}` })],
    ["verificationMethod object", mutate({ verificationMethod: { id: "https://a.example/k" } })]
  ];
  for (const [name, proof] of cases) {
    const result = await run(proof);
    assert.equal(result.verified, false, name);
    assert.equal(reasonOf(result), "malformed_proof", name);
  }
});

test("documents that are not plain JSON are refused without throwing", async () => {
  const s = signedActivity();
  const base = { now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s) };
  const doc = s.document as Record<string, any>;
  class Odd { proof = doc.proof; }
  const getter = { ...doc };
  Object.defineProperty(getter, "content", { get: () => "x", enumerable: true });
  const deep: Record<string, unknown> = {};
  let cursor = deep;
  for (let i = 0; i < 60; i += 1) { cursor.next = {}; cursor = cursor.next as Record<string, unknown>; }
  const wide = { ...doc, list: Array.from({ length: 120_000 }, () => 1) };
  const huge = { ...doc, text: "a".repeat(1_100_000) };
  const cases: Array<[string, unknown]> = [
    ["null", null], ["array", [doc]], ["string", "x"], ["class instance", new Odd()], ["getter", getter],
    ["undefined member", { ...doc, x: undefined }], ["NaN", { ...doc, x: Number.NaN }], ["Infinity", { ...doc, x: Infinity }],
    ["bigint", { ...doc, x: 1n }], ["function", { ...doc, x: () => 1 }], ["Date", { ...doc, x: new Date(0) }], ["Map", { ...doc, x: new Map() }],
    ["lone surrogate", { ...doc, x: "\ud800" }], ["lone surrogate key", { ...doc, "\udc00": 1 }], ["sparse array", { ...doc, x: [1, , 3] }],
    ["too deep", { ...doc, deep }], ["too many values", wide], ["too large", huge]
  ];
  for (const [name, document] of cases) {
    const result = await verifyRecommendationObjectIntegrityProof({ ...base, document });
    assert.equal(result.verified, false, name);
  }
  for (const bad of [null, undefined, {}, { document: doc }, { document: doc, now: W3C_NOW }]) {
    assert.equal((await verifyRecommendationObjectIntegrityProof(bad as unknown as RecommendationObjectIntegrityProofInput)).verified, false);
  }
});

test("an own __proto__ key is data, not a prototype change", async () => {
  const s = signedActivity();
  const poisoned = JSON.parse(JSON.stringify(s.document).replace(/^\{/u, '{"__proto__":{"polluted":true},')) as Record<string, unknown>;
  const result = await verifyRecommendationObjectIntegrityProof({ document: poisoned, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s) });
  assert.equal(reasonOf(result), "signature_mismatch");
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("resolver failures fail closed and say nothing about the cause", async () => {
  const run = (resolveVerificationMethod: RecommendationObjectIntegrityProofInput["resolveVerificationMethod"]) =>
    verifyRecommendationObjectIntegrityProof(input(W3C.securedCredential, { resolveVerificationMethod }));
  assert.deepEqual(await run(() => { throw new Error("connect ECONNREFUSED 10.0.0.1"); }), { verified: false, reason: "key_resolution_failed" });
  assert.deepEqual(await run(async () => { throw new Error("x"); }), { verified: false, reason: "key_resolution_failed" });
  assert.equal(reasonOf(await run(() => undefined)), "key_not_found");
  assert.equal(reasonOf(await run(() => ({ publicKeyMultibase: W3C.publicKeyMultibase } as RecommendationObjectProofKey))), "invalid_key");
  assert.equal(reasonOf(await run(() => null as unknown as RecommendationObjectProofKey)), "invalid_key");
});

test("canonicalizeJson follows RFC 8785 for keys, numbers and strings", () => {
  assert.equal(canonicalizeJson({ b: 1, a: [true, null, "x"], "\u00e9": 1, "\ud83d\ude00": 2, "\uff5e": 3 }), '{"a":[true,null,"x"],"b":1,"é":1,"😀":2,"～":3}');
  assert.equal(canonicalizeJson([1e21, 1.5, -0, 0.000001, 123456789012345680000, 1e-7]), "[1e+21,1.5,0,0.000001,123456789012345680000,1e-7]");
  assert.equal(canonicalizeJson("\u0008\u000c\n\r\t\u0001\"\\/\u007f\u2028"), '"\\b\\f\\n\\r\\t\\u0001\\"\\\\/\u007f\u2028"');
  assert.throws(() => canonicalizeJson(undefined), TypeError);
});

test("the verifier works on a private copy: changes made while the key is being resolved do not leak into the result", async () => {
  const s = signedActivity();
  const live = JSON.parse(JSON.stringify(s.document)) as Record<string, any>;
  const result = await verifyRecommendationObjectIntegrityProof({
    document: live, now: "2023-02-25T00:00:00Z", expectedController: s.actor,
    resolveVerificationMethod: () => {
      live.object.content = "changed while resolving";
      live.proof.created = "2024-01-01T00:00:00Z";
      return keyOf(s);
    }
  });
  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal((result.document as any).object.content, "Hello world");
  assert.equal(result.created, "2023-02-24T23:36:38Z");
});

test("a getter on the proof or inside the document is refused", async () => {
  const s = signedActivity();
  const withGetterProof = { ...(s.document as Record<string, unknown>) };
  Object.defineProperty(withGetterProof, "proof", { enumerable: true, get: () => (s.document as Record<string, unknown>).proof });
  const inner = JSON.parse(JSON.stringify(s.document)) as Record<string, any>;
  Object.defineProperty(inner.proof, "proofValue", { enumerable: true, get: () => "z2" });
  for (const document of [withGetterProof, inner]) {
    const result = await verifyRecommendationObjectIntegrityProof({ document, now: "2023-02-25T00:00:00Z", expectedController: s.actor, resolveVerificationMethod: () => keyOf(s) });
    assert.equal(reasonOf(result), "malformed_document");
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PublicJsonFetchError, createPublicJsonFetcher } from "../src/fetch/public-json-fetcher.js";
import {
  RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES,
  createRecommendationAtprotoDidResolver,
  verifyWithRecommendationAtprotoDidReresolve,
  type RecommendationAtprotoDidResolutionFailure,
  type RecommendationAtprotoDidResolverOptions,
  type RecommendationAtprotoDidResolved
} from "../src/recommendation/atproto-did-resolution.js";
import { verifyRecommendationAtprotoRepo } from "../src/recommendation/atproto-repo-verification.js";
import * as publicApi from "../src/index.js";
import { COLLECTION, buildRepoCar, multikeyOf, signer, withKey } from "./helpers/atproto-synthetic-repo.js";

// Every case runs through an injected fetchImpl. Nothing here touches the network. The real did:plc
// document is the one kept in atproto-repo-full-vector.json (provenance in tests/fixtures/README.md).

const REAL = JSON.parse(readFileSync(new URL("../../tests/fixtures/atproto-repo-full-vector.json", import.meta.url), "utf8")) as {
  did: string;
  didDocument: Record<string, unknown>;
};
const PLC_DID = REAL.did;
const PLC_URL = `https://plc.directory/${PLC_DID}`;
const CLOCK = Date.parse("2026-11-29T05:00:00.000Z");
const WEB_DID = "did:web:alice.example.com";
const WEB_URL = "https://alice.example.com/.well-known/did.json";

const observed = new Set<string>();

interface Call {
  url: string;
  init: RequestInit;
}

function reply(body: unknown, type = "application/json; charset=utf-8", status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
}

function scripted(steps: Array<Response | Error | ((url: string) => Response)>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error("no step");
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step(String(input)) : step.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function resolverFor(steps: Array<Response | Error | ((url: string) => Response)>, options: RecommendationAtprotoDidResolverOptions = {}) {
  const s = scripted(steps);
  const resolver = createRecommendationAtprotoDidResolver({ fetchImpl: s.fetchImpl, now: () => CLOCK, ...options });
  return { resolver, calls: s.calls };
}

const REAL_KEY = (REAL.didDocument.verificationMethod as Array<{ publicKeyMultibase: string }>)[0]?.publicKeyMultibase as string;

function docFor(did: string, overrides: Record<string, unknown> = {}, key: string = REAL_KEY): Record<string, any> {
  return {
    "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/multikey/v1"],
    id: did,
    alsoKnownAs: ["at://alice.example.com"],
    verificationMethod: [{ id: `${did}#atproto`, type: "Multikey", controller: did, publicKeyMultibase: key }],
    service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.net" }],
    ...overrides
  };
}

async function failure(promise: Promise<unknown>, reason: RecommendationAtprotoDidResolutionFailure) {
  const result = (await promise) as { resolved: boolean; reason?: string };
  observed.add(String(result.reason));
  assert.equal(result.resolved, false);
  assert.equal(result.reason, reason);
  return result as { resolved: false; reason: string; fetchErrorCode?: string; status?: number };
}

// --- did:plc ----------------------------------------------------------------------------------------

test("a real did:plc document resolves from plc.directory with application/did+ld+json", async () => {
  const { resolver, calls } = resolverFor([reply(REAL.didDocument, "application/did+ld+json; charset=utf-8")]);
  const result = (await resolver.resolve(PLC_DID)) as RecommendationAtprotoDidResolved;
  assert.equal(result.resolved, true);
  assert.equal(result.did, PLC_DID);
  assert.equal(result.method, "plc");
  assert.equal(result.signingKey.publicKeyMultibase, REAL_KEY);
  assert.equal(result.signingKey.keyType, "secp256k1");
  assert.equal(result.pdsOrigin, "https://enoki.us-east.host.bsky.network");
  assert.equal(result.claimedHandle, "headed2enoki.bsky.social");
  assert.equal(result.handleVerified, false);
  assert.equal(result.fetchedAt, "2026-11-29T05:00:00.000Z");
  assert.equal(result.sourceUrl, PLC_URL);
  assert.equal(result.caching, "none");
  assert.deepEqual(result.didDocument, REAL.didDocument);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.didDocument) && Object.isFrozen(result.signingKey));
  assert.deepEqual(calls.map((c) => c.url), [PLC_URL]);
  assert.equal(calls[0]?.init.redirect, "manual");
  assert.equal(calls[0]?.init.credentials, "omit");
});

test("did:plc also accepts plain application/json, and a custom directory origin is used", async () => {
  const { resolver, calls } = resolverFor([reply(REAL.didDocument)], { plcDirectoryOrigin: "https://plc.mirror.example" });
  assert.equal(((await resolver.resolve(PLC_DID)) as RecommendationAtprotoDidResolved).sourceUrl, `https://plc.mirror.example/${PLC_DID}`);
  assert.equal(calls[0]?.url, `https://plc.mirror.example/${PLC_DID}`);
});

test("resolution does not cache: a second call fetches again", async () => {
  const { resolver, calls } = resolverFor([reply(REAL.didDocument)]);
  await resolver.resolve(PLC_DID);
  await resolver.resolve(PLC_DID);
  assert.equal(calls.length, 2);
});

test("a bad directory origin or option is a TypeError at construction", () => {
  for (const origin of ["http://plc.example", "https://plc.example/path", "https://127.0.0.1", "https://localhost", "https://plc.example:8443", "plc.example"]) {
    assert.throws(() => createRecommendationAtprotoDidResolver({ plcDirectoryOrigin: origin }), PublicJsonFetchError, origin);
  }
  for (const maxDocumentBytes of [0, -1, 1.5, 2_000_000, Number.NaN]) {
    assert.throws(() => createRecommendationAtprotoDidResolver({ maxDocumentBytes }), TypeError);
  }
  assert.throws(() => createRecommendationAtprotoDidResolver({ now: 5 as never }), TypeError);
  assert.throws(() => createRecommendationAtprotoDidResolver({ fetcherFactory: 5 as never }), TypeError);
});

test("did:plc syntax is strict and nothing is fetched for a bad DID", async () => {
  const bad: unknown[] = [
    undefined, null, 5, {}, "", "did:plc:", "did:plc:abc",
    "did:plc:xnrekaoj4gfrtqs37zajmhiz0", "did:plc:xnrekaoj4gfrtqs37zajmhi",
    "did:plc:XNREKAOJ4GFRTQS37ZAJMHIZ", "did:plc:xnrekaoj4gfrtqs37zajmhi1", "did:plc:xnrekaoj4gfrtqs37zajmhi8",
    `${PLC_DID}:extra`, `${PLC_DID}#atproto`, `${PLC_DID}?x=1`, `${PLC_DID}/`, ` ${PLC_DID}`, `${PLC_DID}\n`,
    "DID:plc:xnrekaoj4gfrtqs37zajmhiz", "did:plc:xnrekaoj4gfrtqs37zajmh%7a", `did:plc:${"a".repeat(3000)}`, "did:web:", "did:web:alice.example.com:"
  ];
  const { resolver, calls } = resolverFor([reply(REAL.didDocument)]);
  for (const did of bad) await failure(resolver.resolve(did), "invalid_did");
  assert.equal(calls.length, 0);
  await failure(resolver.resolve("did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"), "unsupported_method");
  await failure(resolver.resolve("did:example:abc"), "unsupported_method");
  assert.equal(calls.length, 0);
});

test("a document for another DID is never trusted", async () => {
  const other = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  for (const doc of [docFor(other), { ...REAL.didDocument, id: PLC_DID.toUpperCase() }, { ...REAL.didDocument, id: `${PLC_DID} ` }, { ...REAL.didDocument, id: undefined }, { ...REAL.didDocument, id: [PLC_DID] }]) {
    const { resolver } = resolverFor([reply(doc)]);
    await failure(resolver.resolve(PLC_DID), "did_mismatch");
  }
});

test("a non-object document is refused", async () => {
  for (const body of ["[]", "null", "5", '"did"', "[{}]"]) {
    const { resolver } = resolverFor([reply(body)]);
    await failure(resolver.resolve(PLC_DID), "malformed_document");
  }
});

test("wrong media types are refused: html, text, near misses, and no type at all", async () => {
  for (const type of ["text/html", "text/plain", "application/did+json", "application/did+ld+jsonx", "application/xml", "application/json; charset=latin1", ""]) {
    const response = new Response(JSON.stringify(REAL.didDocument), { status: 200, headers: type === "" ? {} : { "content-type": type } });
    const { resolver } = resolverFor([response]);
    const result = await failure(resolver.resolve(PLC_DID), "fetch_failed");
    assert.equal(result.fetchErrorCode, "wrong_content_type", type);
  }
});

test("redirects are not followed, even to a public host, and are not retried", async () => {
  for (const status of [301, 302, 307, 308]) {
    const { resolver, calls } = resolverFor([new Response(null, { status, headers: { location: "https://evil.example/doc" } })]);
    const result = await failure(resolver.resolve(PLC_DID), "fetch_failed");
    assert.equal(result.fetchErrorCode, "blocked_redirect");
    assert.equal(result.status, status);
    assert.equal(calls.length, 1);
  }
});

test("HTTP errors are reported with their status, 404 and 410 are not retried", async () => {
  for (const status of [404, 410]) {
    const { resolver, calls } = resolverFor([new Response("{}", { status })]);
    const result = await failure(resolver.resolve(PLC_DID), "fetch_failed");
    assert.deepEqual([result.fetchErrorCode, result.status], ["http_status", status]);
    assert.equal(calls.length, 1);
  }
});

test("a transient 503 is retried by the fetcher, and a transport error is reported as network_error", async () => {
  const retrying = scripted([new Response("", { status: 503 }), reply(REAL.didDocument)]);
  const resolver = createRecommendationAtprotoDidResolver({
    fetcherFactory: () => createPublicJsonFetcher({ fetchImpl: retrying.fetchImpl, sleep: async () => undefined, random: () => 0 })
  });
  assert.equal((await resolver.resolve(PLC_DID)).resolved, true);
  assert.equal(retrying.calls.length, 2);

  const down = scripted([new Error("connect ECONNREFUSED")]);
  const failing = createRecommendationAtprotoDidResolver({
    fetcherFactory: () => createPublicJsonFetcher({ fetchImpl: down.fetchImpl, sleep: async () => undefined, random: () => 0 })
  });
  const result = await failure(failing.resolve(PLC_DID), "fetch_failed");
  assert.equal(result.fetchErrorCode, "network_error");
  assert.equal(down.calls.length, 3);
});

test("a throwing custom fetcher is reported as a fetch failure, not thrown", async () => {
  const resolver = createRecommendationAtprotoDidResolver({ fetcherFactory: () => async () => { throw new Error("boom"); } });
  const result = await failure(resolver.resolve(PLC_DID), "fetch_failed");
  assert.equal(result.fetchErrorCode, "network_error");
});

test("an oversized document is refused, by header and by streamed size", async () => {
  const big = JSON.stringify({ ...REAL.didDocument, padding: "x".repeat(2_000) });
  const { resolver } = resolverFor([reply(big)], { maxDocumentBytes: 1_024 });
  assert.equal((await failure(resolver.resolve(PLC_DID), "fetch_failed")).fetchErrorCode, "body_too_large");
  const declared = new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": "99999999" } });
  const second = resolverFor([declared]);
  assert.equal((await failure(second.resolver.resolve(PLC_DID), "fetch_failed")).fetchErrorCode, "body_too_large");
  const defaults = resolverFor([reply(JSON.stringify({ ...REAL.didDocument, padding: "x".repeat(300_000) }))]);
  assert.equal((await failure(defaults.resolver.resolve(PLC_DID), "fetch_failed")).fetchErrorCode, "body_too_large");
});

test("deeply nested or invalid JSON is refused", async () => {
  const deep = `{"id":"${PLC_DID}","x":${"[".repeat(40)}${"]".repeat(40)}}`;
  assert.equal((await failure(resolverFor([reply(deep)]).resolver.resolve(PLC_DID), "fetch_failed")).fetchErrorCode, "json_too_complex");
  assert.equal((await failure(resolverFor([reply("{not json")]).resolver.resolve(PLC_DID), "fetch_failed")).fetchErrorCode, "invalid_json");
});

// --- the document itself ----------------------------------------------------------------------------

test("signing key problems are told apart: missing, duplicated, wrong type, bad controller, bad point", async () => {
  const method = (extra: Record<string, unknown> = {}) => ({ id: `${PLC_DID}#atproto`, type: "Multikey", controller: PLC_DID, publicKeyMultibase: REAL_KEY, ...extra });
  const cases: Array<[string, Record<string, unknown>, RecommendationAtprotoDidResolutionFailure]> = [
    ["no verificationMethod", { verificationMethod: undefined }, "signing_key_missing"],
    ["empty list", { verificationMethod: [] }, "signing_key_missing"],
    ["only another fragment", { verificationMethod: [method({ id: `${PLC_DID}#other` })] }, "signing_key_missing"],
    ["duplicate #atproto", { verificationMethod: [method(), method({ id: "#atproto" })] }, "signing_key_missing"],
    ["wrong method type", { verificationMethod: [method({ type: "EcdsaSecp256k1VerificationKey2019" })] }, "signing_key_unsupported"],
    ["ed25519 key", { verificationMethod: [method({ publicKeyMultibase: "z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK" })] }, "signing_key_unsupported"],
    ["garbage key", { verificationMethod: [method({ publicKeyMultibase: "zNotAKey" })] }, "signing_key_unsupported"],
    ["key without z prefix", { verificationMethod: [method({ publicKeyMultibase: REAL_KEY.slice(1) })] }, "signing_key_unsupported"],
    ["no key value", { verificationMethod: [method({ publicKeyMultibase: undefined })] }, "signing_key_unsupported"],
    ["other controller", { verificationMethod: [method({ controller: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" })] }, "signing_key_unsupported"],
    ["no controller", { verificationMethod: [method({ controller: undefined })] }, "signing_key_unsupported"],
    ["not an array", { verificationMethod: { id: "#atproto" } }, "signing_key_missing"]
  ];
  for (const [label, overrides, reason] of cases) {
    const { resolver } = resolverFor([reply({ ...REAL.didDocument, ...overrides })]);
    await failure(resolver.resolve(PLC_DID), reason).catch((error: unknown) => { throw new Error(`${label}: ${String(error)}`); });
  }
});

test("a relative or fully qualified #atproto id both work", async () => {
  for (const id of ["#atproto", `${PLC_DID}#atproto`]) {
    const doc = { ...REAL.didDocument, verificationMethod: [{ id, type: "Multikey", controller: PLC_DID, publicKeyMultibase: REAL_KEY }] };
    assert.equal((await resolverFor([reply(doc)]).resolver.resolve(PLC_DID)).resolved, true, id);
  }
});

test("a p256 key is reported as p256", async () => {
  const p = signer("p256");
  const key = (p.didDocument as { verificationMethod: Array<{ publicKeyMultibase: string }> }).verificationMethod[0]?.publicKeyMultibase as string;
  const result = (await resolverFor([reply(docFor(PLC_DID, {}, key))]).resolver.resolve(PLC_DID)) as RecommendationAtprotoDidResolved;
  assert.equal(result.signingKey.keyType, "p256");
});

test("the PDS service must exist, have the right type and be a public https origin", async () => {
  const svc = (extra: Record<string, unknown>) => [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.net", ...extra }];
  const missing: Array<Record<string, unknown>> = [
    { service: undefined },
    { service: [] },
    { service: "x" },
    { service: svc({ id: "#other" }) },
    { service: svc({ type: "SomethingElse" }) },
    { service: svc({ id: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa#atproto_pds" }) }
  ];
  for (const overrides of missing) await failure(resolverFor([reply({ ...REAL.didDocument, ...overrides })]).resolver.resolve(PLC_DID), "pds_missing");
  const invalid = [
    "http://pds.example.net", "https://pds.example.net/xrpc", "https://pds.example.net/path/", "https://pds.example.net?x=1", "https://pds.example.net#x",
    "https://user:pw@pds.example.net", "https://127.0.0.1", "https://localhost", "https://[::1]", "https://10.0.0.1", "https://2130706433", "https://pds.internal",
    "ftp://pds.example.net", "pds.example.net", "", " https://pds.example.net", "https://pds.example.net ", 5, null, { url: "https://pds.example.net" }
  ];
  for (const serviceEndpoint of invalid) {
    await failure(resolverFor([reply({ ...REAL.didDocument, service: svc({ serviceEndpoint }) })]).resolver.resolve(PLC_DID), "pds_invalid");
  }
  const ok = (await resolverFor([reply({ ...REAL.didDocument, service: svc({ serviceEndpoint: "https://pds.example.net:8443/" }) })]).resolver.resolve(PLC_DID)) as RecommendationAtprotoDidResolved;
  assert.equal(ok.pdsOrigin, "https://pds.example.net:8443");
  // The first matching service wins, as the spec says.
  const two = [...svc({ serviceEndpoint: "https://first.example.net" }), ...svc({ serviceEndpoint: "https://second.example.net" })];
  const first = (await resolverFor([reply({ ...REAL.didDocument, service: two })]).resolver.resolve(PLC_DID)) as RecommendationAtprotoDidResolved;
  assert.equal(first.pdsOrigin, "https://first.example.net");
});

test("claimedHandle is the first well-formed at:// alias and is never marked verified", async () => {
  const handleOf = async (alsoKnownAs: unknown) => {
    const r = (await resolverFor([reply({ ...REAL.didDocument, alsoKnownAs })]).resolver.resolve(PLC_DID)) as RecommendationAtprotoDidResolved;
    assert.equal(r.handleVerified, false);
    return r.claimedHandle;
  };
  assert.equal(await handleOf(["https://x.example", "at://Bob.Example.com", "at://other.example.com"]), "bob.example.com");
  assert.equal(await handleOf(["at://bad_handle.example.com", "at://ok.example.com"]), "ok.example.com");
  assert.equal(await handleOf(["at://nodots", "at://has/path.example.com", "at://a.example.com/x", "at://-a.example.com", "at://a.example.com:80", "at://1.2.3.4"]), undefined);
  assert.equal(await handleOf(undefined), undefined);
  assert.equal(await handleOf("at://x.example.com"), undefined);
  assert.equal(await handleOf([5, null, {}]), undefined);
});

// --- did:web ----------------------------------------------------------------------------------------

test("a host-level did:web resolves from /.well-known/did.json", async () => {
  const { resolver, calls } = resolverFor([reply(docFor(WEB_DID), "application/did+json")]);
  const result = (await resolver.resolve(WEB_DID)) as RecommendationAtprotoDidResolved;
  assert.equal(result.resolved, true);
  assert.equal(result.method, "web");
  assert.equal(result.sourceUrl, WEB_URL);
  assert.deepEqual(calls.map((c) => c.url), [WEB_URL]);
  assert.equal(result.claimedHandle, "alice.example.com");
});

test("did:web accepts application/json and application/did+ld+json, and refuses html", async () => {
  for (const type of ["application/json", "application/did+ld+json"]) {
    assert.equal((await resolverFor([reply(docFor(WEB_DID), type)]).resolver.resolve(WEB_DID)).resolved, true, type);
  }
  const result = await failure(resolverFor([reply(docFor(WEB_DID), "text/html")]).resolver.resolve(WEB_DID), "fetch_failed");
  assert.equal(result.fetchErrorCode, "wrong_content_type");
});

test("did:web with a path needs allowDidWebPaths, then uses <path>/did.json", async () => {
  const did = "did:web:alice.example.com:users:alice";
  const refused = resolverFor([reply(docFor(did))]);
  await failure(refused.resolver.resolve(did), "did_web_refused");
  assert.equal(refused.calls.length, 0);
  const { resolver, calls } = resolverFor([reply(docFor(did))], { allowDidWebPaths: true });
  const result = (await resolver.resolve(did)) as RecommendationAtprotoDidResolved;
  assert.equal(result.sourceUrl, "https://alice.example.com/users/alice/did.json");
  assert.equal(calls.length, 1);
  for (const bad of [
    "did:web:alice.example.com::x", "did:web:alice.example.com:..", "did:web:alice.example.com:.:x", "did:web:alice.example.com:a%2Fb",
    "did:web:alice.example.com:a b", "did:web:alice.example.com:a?x", "did:web:alice.example.com:a#x", "did:web:alice.example.com:a:b:c:d:e:f:g:h:i",
    `did:web:alice.example.com:${"a".repeat(65)}`
  ]) {
    await failure(resolverFor([reply(docFor(did))], { allowDidWebPaths: true }).resolver.resolve(bad), bad.includes(" ") || bad.includes("?") || bad.includes("#") ? "invalid_did" : "did_web_refused");
  }
});

test("did:web refuses ports, IP literals, internal and malformed hosts without fetching", async () => {
  const refused = [
    "did:web:localhost", "did:web:localhost%3A3000", "did:web:example.com%3A3000", "did:web:example.com%3a3000", "did:web:127.0.0.1", "did:web:10.0.0.1",
    "did:web:192.168.1.1", "did:web:169.254.169.254", "did:web:2130706433", "did:web:0x7f.1", "did:web:017700000001", "did:web:[::1]", "did:web:%5B%3A%3A1%5D",
    "did:web:printer.local", "did:web:host.internal", "did:web:site.onion", "did:web:x.arpa", "did:web:Alice.Example.com", "did:web:alice.example.com.",
    "did:web:alice", "did:web:-bad.example.com", "did:web:bad_.example.com", "did:web:xn--bad.example.com@evil.example",
    "did:web:user@example.com", "did:web:example.com%2Fpath", "did:web:ex%61mple.com", `did:web:${"a".repeat(64)}.example.com`, `did:web:${"a.".repeat(130)}com`,
    "did:web:exämple.com", "did:web:alice.example.com\\evil.example"
  ];
  const { resolver, calls } = resolverFor([reply(docFor(WEB_DID))]);
  for (const did of refused) {
    const result = (await resolver.resolve(did)) as { resolved: boolean; reason?: string };
    observed.add(String(result.reason));
    assert.equal(result.resolved, false, did);
    assert.ok(result.reason === "did_web_refused" || result.reason === "invalid_did", `${did}: ${String(result.reason)}`);
  }
  assert.equal(calls.length, 0);
});

test("did:web: a document for a different DID, even on the right host, is refused", async () => {
  await failure(resolverFor([reply(docFor("did:web:evil.example.com"))]).resolver.resolve(WEB_DID), "did_mismatch");
  await failure(resolverFor([reply(docFor("did:web:alice.example.com:users:bob"))]).resolver.resolve(WEB_DID), "did_mismatch");
});

test("did:web: a redirect to another host is not followed", async () => {
  const { resolver, calls } = resolverFor([new Response(null, { status: 302, headers: { location: "https://evil.example/.well-known/did.json" } })]);
  assert.equal((await failure(resolver.resolve(WEB_DID), "fetch_failed")).fetchErrorCode, "blocked_redirect");
  assert.equal(calls.length, 1);
});

test("the fetcher factory is asked for one origin and its own media types per resolution", async () => {
  const seen: Array<[string, readonly string[]]> = [];
  const resolver = createRecommendationAtprotoDidResolver({
    now: () => CLOCK,
    fetcherFactory: (origin, types) => {
      seen.push([origin, types]);
      return async (url, request) => {
        assert.equal(request.origin, origin);
        assert.ok(url.startsWith(`${origin}/`));
        return url.includes("plc.directory") ? REAL.didDocument : docFor(WEB_DID);
      };
    }
  });
  await resolver.resolve(PLC_DID);
  await resolver.resolve(WEB_DID);
  assert.deepEqual(seen, [
    ["https://plc.directory", ["application/did+ld+json"]],
    ["https://alice.example.com", ["application/did+ld+json", "application/did+json"]]
  ]);
});

test("a custom fetcher cannot slip a bad document past the checks", async () => {
  const resolver = createRecommendationAtprotoDidResolver({ fetcherFactory: () => async () => docFor("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa") });
  await failure(resolver.resolve(PLC_DID), "did_mismatch");
});

test("the injected clock is read after the fetch and must be finite", async () => {
  const order: string[] = [];
  const resolver = createRecommendationAtprotoDidResolver({
    now: () => { order.push("now"); return CLOCK; },
    fetcherFactory: () => async () => { order.push("fetch"); return REAL.didDocument; }
  });
  await resolver.resolve(PLC_DID);
  assert.deepEqual(order, ["fetch", "now"]);
  const broken = createRecommendationAtprotoDidResolver({ now: () => Number.NaN, fetcherFactory: () => async () => REAL.didDocument });
  await assert.rejects(broken.resolve(PLC_DID), TypeError);
});

test("a caller abort stops the request", async () => {
  const controller = new AbortController();
  controller.abort();
  const { resolver, calls } = resolverFor([reply(REAL.didDocument)]);
  assert.equal((await failure(resolver.resolve(PLC_DID, { signal: controller.signal }), "fetch_failed")).fetchErrorCode, "aborted");
  assert.equal(calls.length, 0);
});

// --- use with the repo verifier and key rotation ---------------------------------------------------

const ROT_DID = "did:plc:rotatingaccount22222222a";
const NOW = "2026-11-28T20:00:00.000Z";

test("a resolved result feeds the whole-repo verifier, and after a key rotation the old signature fails", async () => {
  const oldKey = signer();
  const newKey = signer();
  const keyOf = (s: ReturnType<typeof signer>) => (s.didDocument as { verificationMethod: Array<{ publicKeyMultibase: string }> }).verificationMethod[0]?.publicKeyMultibase as string;
  const paths = [`${COLLECTION}/a1`, `${COLLECTION}/a2`];
  const signedByOld = buildRepoCar(oldKey, paths, { did: ROT_DID }).bytes;
  const signedByNew = buildRepoCar(newKey, paths, { did: ROT_DID }).bytes;

  const before = (await resolverFor([reply(docFor(ROT_DID, {}, keyOf(oldKey)))]).resolver.resolve(ROT_DID)) as RecommendationAtprotoDidResolved;
  assert.equal(verifyRecommendationAtprotoRepo({ car: signedByOld, did: ROT_DID, didDocument: before.didDocument, now: NOW }).verified, true);
  // The same account after rotation: the new document is served, so the old repo state no longer verifies.
  const after = (await resolverFor([reply(docFor(ROT_DID, {}, keyOf(newKey)))]).resolver.resolve(ROT_DID)) as RecommendationAtprotoDidResolved;
  const stale = verifyRecommendationAtprotoRepo({ car: signedByOld, did: ROT_DID, didDocument: after.didDocument, now: NOW });
  assert.equal(stale.verified, false);
  assert.equal(stale.verified ? "" : stale.reason, "signature_mismatch");
  assert.equal(verifyRecommendationAtprotoRepo({ car: signedByNew, did: ROT_DID, didDocument: after.didDocument, now: NOW }).verified, true);
  assert.notEqual(before.signingKey.publicKeyMultibase, after.signingKey.publicKeyMultibase);
});

test("the re-resolve helper reads its input once, so a getter cannot change the DID or callbacks between passes", async () => {
  const seen: string[] = [];
  const resolver = createRecommendationAtprotoDidResolver({ fetcherFactory: () => async (url: string) => { seen.push(url); return docFor(ROT_DID); } });
  let reads = 0;
  const other = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const calls: string[] = [];
  const input = {
    resolver,
    get did() { reads += 1; return reads === 1 ? ROT_DID : other; },
    get verify() { reads += 1; return () => { calls.push("first"); return "bad"; }; },
    get shouldReresolve() { reads += 1; return () => true; }
  };
  const outcome = await verifyWithRecommendationAtprotoDidReresolve(input as never);
  assert.equal(outcome.outcome, "completed");
  // Each field is read exactly once, and both fetches asked about the first DID.
  assert.equal(reads, 3);
  assert.ok(seen.every((url) => url.endsWith(ROT_DID)));
});

test("a custom fetcher that returns very deeply nested JSON cannot make resolve throw a RangeError", async () => {
  let deep: unknown = {};
  for (let i = 0; i < 60_000; i += 1) deep = { n: deep };
  const doc = { ...docFor(ROT_DID), extra: deep };
  const resolver = createRecommendationAtprotoDidResolver({ fetcherFactory: () => async () => doc });
  const result = await resolver.resolve(ROT_DID);
  assert.equal(result.resolved, true);
});

test("re-resolving once on a signature failure recovers from a rotated key and stops there", async () => {
  const oldKey = signer();
  const newKey = signer();
  const keyOf = (s: ReturnType<typeof signer>) => (s.didDocument as { verificationMethod: Array<{ publicKeyMultibase: string }> }).verificationMethod[0]?.publicKeyMultibase as string;
  const car = buildRepoCar(newKey, [`${COLLECTION}/a1`], { did: ROT_DID }).bytes;
  const { resolver, calls } = resolverFor([reply(docFor(ROT_DID, {}, keyOf(oldKey))), reply(docFor(ROT_DID, {}, keyOf(newKey)))]);
  const verify = (r: RecommendationAtprotoDidResolved) => verifyRecommendationAtprotoRepo({ car, did: ROT_DID, didDocument: r.didDocument, now: NOW });
  const shouldReresolve = (r: { verified: boolean; reason?: string }) => !r.verified && r.reason === "signature_mismatch";

  const outcome = await verifyWithRecommendationAtprotoDidReresolve({ resolver, did: ROT_DID, verify, shouldReresolve });
  assert.equal(outcome.outcome, "completed");
  assert.ok(outcome.outcome === "completed" && outcome.result.verified && outcome.reresolved);
  assert.equal(outcome.outcome === "completed" ? outcome.resolution.signingKey.publicKeyMultibase : "", keyOf(newKey));
  assert.equal(calls.length, 2);

  // A genuinely bad signature: the directory keeps serving the same key, so there is one extra fetch and no second verify.
  const forged = buildRepoCar(signer(), [`${COLLECTION}/a1`], { did: ROT_DID }).bytes;
  const same = resolverFor([reply(docFor(ROT_DID, {}, keyOf(oldKey)))]);
  let verifications = 0;
  const bad = await verifyWithRecommendationAtprotoDidReresolve({
    resolver: same.resolver, did: ROT_DID, shouldReresolve,
    verify: (r) => { verifications += 1; return verifyRecommendationAtprotoRepo({ car: forged, did: ROT_DID, didDocument: r.didDocument, now: NOW }); }
  });
  assert.ok(bad.outcome === "completed" && !bad.result.verified && !bad.reresolved);
  assert.equal(same.calls.length, 2);
  assert.equal(verifications, 1);

  // Never more than two fetches, however the verdict comes out.
  const always = resolverFor([reply(docFor(ROT_DID, {}, keyOf(oldKey))), reply(docFor(ROT_DID, {}, keyOf(newKey))), reply(docFor(ROT_DID, {}, keyOf(signer())))]);
  await verifyWithRecommendationAtprotoDidReresolve({ resolver: always.resolver, did: ROT_DID, verify: () => ({ verified: false }), shouldReresolve: () => true });
  assert.equal(always.calls.length, 2);
});

test("the re-resolve helper does not refetch on success, and reports resolution failures and a failed second fetch", async () => {
  const ok = resolverFor([reply(REAL.didDocument)]);
  const done = await verifyWithRecommendationAtprotoDidReresolve({ resolver: ok.resolver, did: PLC_DID, verify: () => "fine", shouldReresolve: () => false });
  assert.ok(done.outcome === "completed" && done.result === "fine" && !done.reresolved);
  assert.equal(ok.calls.length, 1);

  const gone = await verifyWithRecommendationAtprotoDidReresolve({ resolver: resolverFor([new Response("", { status: 404 })]).resolver, did: PLC_DID, verify: () => "x", shouldReresolve: () => true });
  assert.ok(gone.outcome === "resolution_failed" && gone.resolution.reason === "fetch_failed" && gone.resolution.status === 404);

  const flaky = resolverFor([reply(REAL.didDocument), new Response("", { status: 404 })]);
  const kept = await verifyWithRecommendationAtprotoDidReresolve({ resolver: flaky.resolver, did: PLC_DID, verify: () => "first", shouldReresolve: () => true });
  assert.ok(kept.outcome === "completed" && kept.result === "first" && !kept.reresolved);
});

// --- surface -----------------------------------------------------------------------------------------

test("the resolver is exported from the package entry point", () => {
  assert.equal(publicApi.createRecommendationAtprotoDidResolver, createRecommendationAtprotoDidResolver);
  assert.equal(publicApi.verifyWithRecommendationAtprotoDidReresolve, verifyWithRecommendationAtprotoDidReresolve);
  assert.equal(publicApi.RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES, RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES);
});

test("every failure reason in the exported list was produced by some test", () => {
  const missing = RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES.filter((reason) => !observed.has(reason));
  assert.deepEqual(missing, []);
});

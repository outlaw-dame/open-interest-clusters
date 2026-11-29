import test from "node:test";
import assert from "node:assert/strict";

import {
  createRecommendationLoopsStarterKitClient,
  createRecommendationPixelfedStarterKitClient,
  diffRecommendationCuratedAccountSet,
  createRecommendationPublicJsonCuratedAccountSetTransport,
  isIssuedRecommendationOriginReadReceipt,
  type RecommendationCuratedAccountSetTransport
} from "../src/index.js";
import {
  AUTHORIZATION, BASE, SET_ID, SUBJECT, T_FRESH, T_PREV,
  collectionBody, collectionClient, fakeFetch, fakeOrigin, jsonResponse, originTransport
} from "./recommendation-curated-set-origin-fixtures.js";
import { PublicJsonFetchError } from "../src/fetch/public-json-fetcher.js";

const SHAPE = { members: [{ name: "alice", state: "accepted" as const }] };

test("a read through the shipped transport returns the set, a receipt, and an observedAt taken after the body", async () => {
  const origin = fakeOrigin(SHAPE);
  // The clock only moves once the body has been handed over, so a clock read before the fetch would be wrong.
  origin.fake.state.respond = () => { origin.clock.at = T_FRESH; return jsonResponse(collectionBody(SHAPE)); };
  const { fresh, receipt } = await origin.read();
  assert.equal(fresh.status, "found");
  assert.ok(fresh.status === "found" && fresh.set.observedAt === T_FRESH);
  assert.ok(isIssuedRecommendationOriginReadReceipt(receipt));
  assert.equal(receipt?.verifiedAt, T_FRESH);
  assert.equal(receipt?.origin, BASE);
  assert.equal(receipt?.outcome, "found");
  const call = origin.fake.state.calls[0]!;
  assert.equal(call.url, `${BASE}/api/v1/collections/${SET_ID}`);
  assert.equal(call.init.redirect, "manual");
  assert.equal(call.init.credentials, "omit");
});

test("read() on a client keeps returning the plain set", async () => {
  const origin = fakeOrigin(SHAPE);
  const set = await origin.client.read({ subjectId: SUBJECT, authorization: AUTHORIZATION });
  assert.equal(set.id, SET_ID);
  assert.equal(set.members.length, 1);
  assert.deepEqual(Object.keys(set).includes("receipt"), false);
});

test("the shipped transport refuses authenticated reads and non-https urls", async () => {
  const origin = fakeOrigin(SHAPE);
  await assert.rejects(origin.transport.get({ url: `${BASE}/x`, requiresAuthentication: true }), TypeError);
  assert.equal(origin.fake.state.calls.length, 0);
  await assert.rejects(origin.transport.get({ url: "http://social.example/x", requiresAuthentication: false }), PublicJsonFetchError);
  assert.equal(origin.fake.state.calls.length, 0);
  // An authenticated client is refused before any request goes out.
  const authenticated = (await import("../src/index.js")).createRecommendationMastodonCollectionClient({
    baseUrl: BASE, collectionId: SET_ID, authenticated: true, transport: origin.transport
  });
  await assert.rejects(authenticated.readFresh({
    subjectId: SUBJECT,
    authorization: { status: "authorized", subjectId: SUBJECT, checkedAt: T_PREV, sourceVisibility: "unknown", accessBasis: "oauth_scope", containsPrivateData: true } as never
  }), TypeError);
  assert.equal(origin.fake.state.calls.length, 0);
});

test("the transport takes no ready-made fetcher, and rejects bad options", () => {
  assert.throws(() => createRecommendationPublicJsonCuratedAccountSetTransport(null as never), TypeError);
  assert.throws(() => createRecommendationPublicJsonCuratedAccountSetTransport({ now: "nope" as never }), TypeError);
  assert.throws(() => createRecommendationPublicJsonCuratedAccountSetTransport({ fetchOptions: { fetchImpl: "nope" as never } }), TypeError);
  // A fetcher passed in the options is ignored. Only fetchOptions.fetchImpl is the trusted seam.
  let injectedCalls = 0;
  const fake = fakeFetch(() => jsonResponse(collectionBody(SHAPE)));
  const transport = createRecommendationPublicJsonCuratedAccountSetTransport({
    fetchOptions: { fetchImpl: fake.fetchImpl, attempts: 1 },
    fetcher: async () => { injectedCalls += 1; return {}; }
  } as never);
  return transport.get({ url: `${BASE}/api/v1/collections/c1`, requiresAuthentication: false }).then(() => {
    assert.equal(injectedCalls, 0);
    assert.equal(fake.state.calls.length, 1);
  });
});

test("a bad clock is refused instead of stamping a made-up time", async () => {
  const fake = fakeFetch(() => jsonResponse(collectionBody(SHAPE)));
  const transport = createRecommendationPublicJsonCuratedAccountSetTransport({ fetchOptions: { fetchImpl: fake.fetchImpl, attempts: 1 }, now: () => new Date(Number.NaN) });
  await assert.rejects(transport.get({ url: `${BASE}/api/v1/collections/c1`, requiresAuthentication: false }), TypeError);
});

test("a caller transport, a lookalike and a wrapper around the shipped transport never get a receipt", async () => {
  const origin = fakeOrigin(SHAPE);
  const clock = { at: T_FRESH };
  const body = collectionBody(SHAPE);
  const caller: RecommendationCuratedAccountSetTransport = { get: () => ({ body, observedAt: T_FRESH }) };
  const lookalike = Object.freeze({ get: origin.transport.get.bind(origin.transport) });
  const wrapper: RecommendationCuratedAccountSetTransport = { get: (request) => origin.transport.get(request) };
  const spread = { ...origin.transport };
  for (const transport of [caller, lookalike, wrapper, spread]) {
    const result = await collectionClient(transport).readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION });
    assert.equal(result.fresh.status, "found");
    assert.equal(result.receipt, undefined);
  }
  assert.equal(clock.at, T_FRESH);
});

test("404 and 410 from the shipped transport become not_found with a receipt", async () => {
  for (const code of [404, 410]) {
    const origin = fakeOrigin(SHAPE);
    origin.clock.at = T_FRESH;
    origin.status(code);
    const { fresh, receipt } = await origin.read();
    assert.deepEqual(fresh, { status: "not_found", provider: "mastodon_collection", setId: SET_ID, observedAt: T_FRESH });
    assert.ok(isIssuedRecommendationOriginReadReceipt(receipt));
    assert.equal(receipt?.outcome, "not_found");
    assert.equal(receipt?.verifiedAt, T_FRESH);
  }
});

test("other failures throw and give no receipt: 403, 429, 500, 503, timeout, invalid JSON, wrong shape, network error, abort", async () => {
  const cases: Array<[string, (origin: ReturnType<typeof fakeOrigin>) => void]> = [
    ["403", (o) => o.status(403)],
    ["429", (o) => o.status(429)],
    ["500", (o) => o.status(500)],
    ["503", (o) => o.status(503)],
    ["invalid json", (o) => { o.fake.state.respond = () => new Response("{nope", { status: 200, headers: { "content-type": "application/json" } }); }],
    ["wrong shape", (o) => { o.fake.state.respond = () => jsonResponse([1, 2, 3]); }],
    ["network", (o) => { o.fake.state.respond = () => new Error("connection reset"); }]
  ];
  for (const [label, arrange] of cases) {
    const origin = fakeOrigin(SHAPE);
    arrange(origin);
    await assert.rejects(origin.read(), (error: unknown) => error instanceof Error, label);
  }
  // A stalled origin ends in a timeout error, not a not_found.
  const hang = fakeFetch(() => new Promise<Response>(() => undefined));
  const slow = collectionClient(originTransport(hang.fetchImpl, { at: T_FRESH }, { timeoutMs: 20 }));
  await assert.rejects(slow.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION }), (error: unknown) => error instanceof PublicJsonFetchError && error.code === "timeout");
  // A caller who aborts gets an abort, not a not_found.
  const controller = new AbortController();
  controller.abort();
  const origin = fakeOrigin(SHAPE);
  await assert.rejects(origin.client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION, signal: controller.signal }));
});

test("a redirect to another host is not followed and does not read as not_found", async () => {
  const origin = fakeOrigin(SHAPE);
  origin.fake.state.respond = () => new Response(null, { status: 301, headers: { location: "https://elsewhere.example/" } });
  await assert.rejects(origin.read(), (error: unknown) => error instanceof PublicJsonFetchError && error.code === "blocked_redirect");
});

test("a 404 through a caller transport is thrown, not reported as not_found, and has no receipt", async () => {
  const caller: RecommendationCuratedAccountSetTransport = {
    get() { throw new PublicJsonFetchError("http_status", "gone", { status: 404 }); }
  };
  await assert.rejects(collectionClient(caller).readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION }), PublicJsonFetchError);
  // Same for a wrapper that forwards to the shipped transport: it is not the registered object.
  const origin = fakeOrigin(SHAPE);
  origin.status(404);
  const wrapper: RecommendationCuratedAccountSetTransport = { get: (request) => origin.transport.get(request) };
  await assert.rejects(collectionClient(wrapper).readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION }), PublicJsonFetchError);
});

test("a failed authorization stops readFresh before any request", async () => {
  const origin = fakeOrigin(SHAPE);
  await assert.rejects(origin.client.readFresh({ subjectId: SUBJECT, authorization: { ...AUTHORIZATION, subjectId: "someone-else" } }), TypeError);
  await assert.rejects(origin.client.readFresh(null as never), TypeError);
  assert.equal(origin.fake.state.calls.length, 0);
});

test("readFresh on the Loops client reports not_found with the starter kit id it asked for", async () => {
  const fake = fakeFetch(() => new Response("gone", { status: 404 }));
  const client = createRecommendationLoopsStarterKitClient({ baseUrl: "https://loops.example", starterKitId: "kit-9", transport: originTransport(fake.fetchImpl, { at: T_FRESH }) });
  const { fresh, receipt } = await client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION });
  assert.deepEqual(fresh, { status: "not_found", provider: "loops_starter_kit", setId: "kit-9", observedAt: T_FRESH });
  assert.ok(isIssuedRecommendationOriginReadReceipt(receipt));
});

test("readFresh on the Pixelfed client: a 404 lines up with an earlier set that had a body id when knownSetId is passed", async () => {
  const documentUrl = "https://pixelfed.example/starter-kits/photo.json";
  const bodyId = "https://pixelfed.example/starter-kits/photo";
  const fake = fakeFetch(() => jsonResponse({ id: bodyId, name: "Photo", creator_id: "https://pixelfed.example/u/curator", actions: [] }));
  const clock = { at: T_PREV };
  const client = createRecommendationPixelfedStarterKitClient({ documentUrl, transport: originTransport(fake.fetchImpl, clock) });
  const first = await client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION });
  assert.ok(first.fresh.status === "found" && first.fresh.set.id === bodyId);
  const previous = first.fresh.set;

  clock.at = T_FRESH;
  fake.state.respond = () => new Response("gone", { status: 404 });
  const plain = await client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION });
  assert.deepEqual(plain.fresh, { status: "not_found", provider: "pixelfed_starter_kit", setId: documentUrl, observedAt: T_FRESH });
  const gone = await client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION, knownSetId: previous.id });
  assert.deepEqual(gone.fresh, { status: "not_found", provider: "pixelfed_starter_kit", setId: bodyId, observedAt: T_FRESH });
  assert.ok(isIssuedRecommendationOriginReadReceipt(gone.receipt));

  // Without the known id the read is for another set and the diff refuses it.
  assert.throws(() => diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: plain.fresh, freshReceipt: plain.receipt! }), /does not match the previous snapshot/u);
  const report = diffRecommendationCuratedAccountSet({ subjectId: SUBJECT, previous, fresh: gone.fresh, freshReceipt: gone.receipt! });
  assert.equal(report.outcome, "changed");
  assert.deepEqual(report.events.map((event) => event.kind), ["set_deleted"]);
  assert.equal(report.attestations?.length, 1);
  // A bad known id is refused, and the other clients ignore it.
  await assert.rejects(client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION, knownSetId: "x".repeat(5_000) }), TypeError);
});

import assert from "node:assert/strict";
import test from "node:test";

import { PublicJsonFetchError, createPublicJsonFetcher } from "../src/fetch/public-json-fetcher.js";
import {
  isRecommendationCandidateSourceAdapter,
  readRecommendationCandidateSourceAdapter,
  type RecommendationCandidateSourceAdapter
} from "../src/recommendation/candidate-source-adapter.js";
import { createRecommendationCuratedAccountSetMemberCandidateId } from "../src/recommendation/curated-account-set-candidate-source.js";
import { createRecommendationMastodonPublicDirectoryCandidateSourceAdapter } from "../src/recommendation/mastodon-public-directory-candidate-source.js";

const ORIGIN = "https://social.example.org";
const NOW = new Date("2026-09-01T10:00:00Z");

// Interests and request ids that must never show up in anything sent over the wire.
const PRIVATE_INTEREST = "health.chronic-illness.private";
const PRIVATE_LANGUAGE = "xx-secret";
const PRIVATE_REQUEST_ID = "request-with-private-context";

function account(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `id-${name}`,
    username: name,
    acct: name,
    display_name: `Person ${name}`,
    url: `${ORIGIN}/@${name}`,
    uri: `${ORIGIN}/users/${name}`,
    note: "<p>Hello <script>alert(1)</script></p>",
    discoverable: true,
    bot: false,
    ...overrides
  };
}

function tag(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, url: `${ORIGIN}/tags/${name}`, history: [{ day: "1", uses: "9", accounts: "3" }], ...overrides };
}

interface Wire {
  url: string;
  init: RequestInit;
}

function transport(routes: { directory?: unknown; tags?: unknown; status?: number }) {
  const wire: Wire[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    wire.push({ url: String(input), init: init ?? {} });
    const body = url.pathname === "/api/v1/directory" ? routes.directory : url.pathname === "/api/v1/trends/tags" ? routes.tags : undefined;
    if (body === undefined) return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(body), {
      status: routes.status ?? 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }) as typeof fetch;
  return { wire, fetchImpl };
}

function build(routes: Parameters<typeof transport>[0], extra: Record<string, unknown> = {}) {
  const net = transport(routes);
  const adapter = createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({
    id: "mastodon-directory.social-example",
    instanceOrigin: ORIGIN,
    now: () => NOW,
    fetchOptions: { fetchImpl: net.fetchImpl, sleep: async () => undefined, random: () => 0 },
    ...extra
  });
  return { adapter, wire: net.wire };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    requestId: PRIVATE_REQUEST_ID,
    candidateKinds: ["account"] as const,
    canonicalInterestIds: [PRIVATE_INTEREST],
    languages: [PRIVATE_LANGUAGE],
    ...overrides
  } as Parameters<typeof readRecommendationCandidateSourceAdapter>[1];
}

test("capabilities are declared honestly: a public, remote, untrusted-hint source", () => {
  const { adapter } = build({});
  assert.equal(isRecommendationCandidateSourceAdapter(adapter), true);
  assert.equal(adapter.authority, "untrusted_hint");
  assert.equal(adapter.transport, "remote");
  assert.deepEqual([...adapter.protocols], ["activitypub"]);
  assert.deepEqual([...adapter.candidateKinds].sort(), ["account", "hashtag"]);
  assert.equal(adapter.capabilities.includes("returns_untrusted_hints"), true);
  assert.equal(adapter.capabilities.includes("returns_authority_verified_identity"), false);
  assert.equal(adapter.privacy.containsPrivateData, false);
  assert.equal(adapter.privacy.sourceVisibility, "public");
  assert.equal(Object.isFrozen(adapter), true);
});

test("account candidates come back as unverified hints with directory provenance", async () => {
  const { adapter } = build({ directory: [account("alice"), account("bob")] });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request());
  assert.equal(result.candidates.length, 2);
  for (const candidate of result.candidates) {
    assert.equal(candidate.kind, "account");
    assert.equal(candidate.protocol, "activitypub");
    assert.equal(candidate.provider, "social.example.org");
    assert.deepEqual(candidate.verification, { state: "unverified_hint" });
    assert.equal(candidate.observedAt, "2026-09-01T10:00:00.000Z");
    assert.deepEqual(candidate.metadata.canonicalInterestIds, []);
    assert.equal(candidate.provenance.length, 1);
    assert.equal(candidate.provenance[0]?.kind, "instance_directory_metadata");
    assert.equal(candidate.provenance[0]?.trustBoundary, "remote_provider");
    assert.equal(candidate.provenance[0]?.sourceUrl, `${ORIGIN}/api/v1/directory`);
  }
  const alice = result.candidates.find((candidate) => candidate.nativeId.endsWith("/alice"));
  assert.equal(alice?.metadata.displayName, "Person alice");
  assert.equal(alice?.uri, `${ORIGIN}/users/alice`);
});

test("account candidates share their id with the same actor from a curated set", async () => {
  const { adapter } = build({ directory: [account("alice")] });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request());
  assert.equal(result.candidates[0]?.candidateId, createRecommendationCuratedAccountSetMemberCandidateId(`${ORIGIN}/users/alice`));
});

test("nothing about the user reaches the transport", async () => {
  const { adapter, wire } = build({ directory: [account("alice")], tags: [tag("gardening")] });
  await readRecommendationCandidateSourceAdapter(adapter, request({ candidateKinds: ["account", "hashtag"], limit: 30 }));
  assert.equal(wire.length, 2);
  const allowedParameters = new Set(["local", "order", "limit", "offset"]);
  for (const call of wire) {
    const url = new URL(call.url);
    assert.equal(url.origin, ORIGIN);
    assert.equal(url.hash, "");
    for (const key of url.searchParams.keys()) assert.ok(allowedParameters.has(key), `unexpected parameter ${key}`);
    const everything = JSON.stringify({ url: call.url, init: call.init });
    for (const secret of [PRIVATE_INTEREST, PRIVATE_LANGUAGE, PRIVATE_REQUEST_ID, "health", "subject"]) {
      assert.ok(!everything.includes(secret), `${secret} leaked into ${everything}`);
    }
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.body, undefined);
    assert.deepEqual(call.init.headers, { Accept: "application/json" });
  }
  const directory = wire.map((call) => new URL(call.url)).find((url) => url.pathname === "/api/v1/directory");
  assert.equal(directory?.searchParams.get("local"), "true");
  assert.equal(directory?.searchParams.get("order"), "active");
});

test("accounts that opted out, are bots, moved, or live elsewhere are dropped", async () => {
  const directory = [
    account("good"),
    account("hidden", { discoverable: false }),
    account("noindex", { noindex: true }),
    account("botty", { bot: true }),
    account("suspended", { suspended: true }),
    account("limited", { limited: true }),
    account("moved", { moved: { id: "x" } }),
    account("remote", { uri: "https://elsewhere.example.net/users/remote", url: "https://elsewhere.example.net/@remote" }),
    account("httponly", { uri: "http://social.example.org/users/httponly" }),
    account("creds", { uri: "https://user:pw@social.example.org/users/creds" }),
    account("urlmismatch", { url: "https://elsewhere.example.net/@urlmismatch" }),
    account("nouri", { uri: undefined }),
    account("bad name!"),
    "not an object",
    null,
    42
  ];
  const { adapter } = build({ directory });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request({ limit: 80 }));
  assert.deepEqual(result.candidates.map((candidate) => candidate.nativeId), [`${ORIGIN}/users/good`]);
});

test("hostile display names are dropped and never reach the output as markup or control text", async () => {
  const hostile = [
    "<img src=x onerror=alert(1)>",
    "evil\u0000name",
    "line\nbreak",
    "\u202Egnp.exe",
    "x".repeat(500),
    "   "
  ];
  const directory = hostile.map((display_name, index) => account(`user${index}`, { display_name }));
  directory.push(account("fine", { display_name: "  Plain Name  " }));
  const { adapter } = build({ directory });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request({ limit: 80 }));
  assert.equal(result.candidates.length, hostile.length + 1);
  for (const candidate of result.candidates) {
    const name = candidate.metadata.displayName ?? "";
    assert.doesNotMatch(name, /[<>\u0000-\u001f\u202a-\u202e]/u);
    assert.ok(name.length <= 200);
    // The profile bio is HTML and is never copied.
    assert.equal(candidate.metadata.summary, undefined);
  }
  assert.equal(result.candidates.find((candidate) => candidate.nativeId.endsWith("/fine"))?.metadata.displayName, "Plain Name");
  assert.equal(result.candidates.find((candidate) => candidate.nativeId.endsWith("/user0"))?.metadata.displayName, "@user0@social.example.org");
});

test("duplicate actors in one page collapse to one candidate", async () => {
  const { adapter } = build({ directory: [account("alice"), account("alice")] });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request());
  assert.equal(result.candidates.length, 1);
});

test("a full page hands back a cursor that continues at the right offset, a short page ends", async () => {
  const page = Array.from({ length: 3 }, (_, index) => account(`u${index}`));
  const first = build({ directory: page });
  const firstResult = await readRecommendationCandidateSourceAdapter(first.adapter, request({ limit: 3 }));
  assert.equal(firstResult.cursor, "offset:3");
  assert.equal(new URL(first.wire[0]?.url ?? "").searchParams.get("offset"), "0");

  const second = build({ directory: [account("u9")] });
  const secondResult = await readRecommendationCandidateSourceAdapter(second.adapter, request({ limit: 3, cursor: "offset:3" }));
  assert.equal(new URL(second.wire[0]?.url ?? "").searchParams.get("offset"), "3");
  assert.equal(secondResult.cursor, undefined);
});

test("cursors that are not ours are refused before any request", async () => {
  const { adapter, wire } = build({ directory: [] });
  for (const cursor of ["offset:-1", "offset:99999", "offset:1001", "https://evil.example.net/?offset=1", "offset:1;drop", "offset: 1", "page:2", "offset:1e3"]) {
    await assert.rejects(() => readRecommendationCandidateSourceAdapter(adapter, request({ cursor })), TypeError, cursor);
  }
  await assert.rejects(() => readRecommendationCandidateSourceAdapter(adapter, request({ candidateKinds: ["hashtag"], cursor: "offset:5" })), TypeError);
  assert.equal(wire.length, 0);
});

test("trending hashtags are normalized and invalid ones are skipped", async () => {
  const tags = [
    tag("Gardening"),
    tag("#Cooking"),
    tag("bad tag"),
    tag("<script>"),
    tag("ok_tag", { url: "https://elsewhere.example.net/tags/ok_tag" }),
    tag("x".repeat(400)),
    { nope: true },
    "text"
  ];
  const { adapter } = build({ tags });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request({ candidateKinds: ["hashtag"], limit: 20 }));
  assert.deepEqual(result.candidates.map((candidate) => candidate.nativeId).sort(), ["cooking", "gardening", "ok_tag"]);
  const gardening = result.candidates.find((candidate) => candidate.nativeId === "gardening");
  assert.equal(gardening?.uri, `${ORIGIN}/tags/Gardening`);
  assert.equal(gardening?.provenance[0]?.kind, "public_trend");
  assert.deepEqual(gardening?.verification, { state: "unverified_hint" });
  assert.equal(result.candidates.find((candidate) => candidate.nativeId === "ok_tag")?.uri, undefined);
  assert.equal(result.cursor, undefined);
});

test("asking for both kinds splits the limit and never exceeds it", async () => {
  const { adapter, wire } = build({
    directory: Array.from({ length: 5 }, (_, index) => account(`u${index}`)),
    tags: Array.from({ length: 4 }, (_, index) => tag(`t${index}`))
  });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request({ candidateKinds: ["account", "hashtag"], limit: 10 }));
  const limits = Object.fromEntries(wire.map((call) => [new URL(call.url).pathname, new URL(call.url).searchParams.get("limit")]));
  assert.equal(limits["/api/v1/trends/tags"], "5");
  assert.equal(limits["/api/v1/directory"], "5");
  assert.ok(result.candidates.length <= 10);
});

test("kinds this source does not serve cause no request at all", async () => {
  const { adapter, wire } = build({ directory: [account("alice")] });
  const result = await readRecommendationCandidateSourceAdapter(adapter, request({ candidateKinds: ["feed", "post"] }));
  assert.deepEqual(result.candidates, []);
  assert.equal(wire.length, 0);
});

test("a server that ignores the limit or returns the wrong shape fails the whole read", async () => {
  const tooMany = build({ directory: Array.from({ length: 5 }, (_, index) => account(`u${index}`)) });
  await assert.rejects(() => readRecommendationCandidateSourceAdapter(tooMany.adapter, request({ limit: 3 })), /unexpected response/u);
  const notAnArray = build({ directory: { accounts: [] } });
  await assert.rejects(() => readRecommendationCandidateSourceAdapter(notAnArray.adapter, request()), /unexpected response/u);
});

test("provider errors fail closed with a typed error and the retry budget is respected", async () => {
  const down = build({ directory: [], status: 503 });
  await assert.rejects(
    () => readRecommendationCandidateSourceAdapter(down.adapter, request()),
    (error: unknown) => error instanceof PublicJsonFetchError && error.code === "http_status" && error.status === 503
  );
  assert.equal(down.wire.length, 3);

  const missing = build({});
  await assert.rejects(
    () => readRecommendationCandidateSourceAdapter(missing.adapter, request({ candidateKinds: ["hashtag"] })),
    (error: unknown) => error instanceof PublicJsonFetchError && error.status === 404
  );
  assert.equal(missing.wire.length, 1);
});

test("an abort signal reaches the transport and stops the read", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const adapter = createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({
    id: "abortable",
    instanceOrigin: ORIGIN,
    now: () => NOW,
    fetchOptions: {
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch
    }
  });
  const pending = readRecommendationCandidateSourceAdapter(adapter, request({ signal: controller.signal }));
  setImmediate(() => controller.abort());
  await assert.rejects(pending, (error: unknown) => error instanceof PublicJsonFetchError && error.code === "aborted");
  assert.ok(seen !== undefined);
  await assert.rejects(
    () => readRecommendationCandidateSourceAdapter(adapter, request({ signal: controller.signal })),
    (error: unknown) => error !== undefined
  );
});

test("a redirect to an internal address is never followed by the default fetcher wiring", async () => {
  const calls: string[] = [];
  const adapter = createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({
    id: "redirecting",
    instanceOrigin: ORIGIN,
    now: () => NOW,
    fetcher: createPublicJsonFetcher({
      fetchImpl: (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response(null, { status: 307, headers: { location: "https://169.254.169.254/latest/meta-data/" } });
      }) as typeof fetch
    })
  });
  await assert.rejects(
    () => readRecommendationCandidateSourceAdapter(adapter, request()),
    (error: unknown) => error instanceof PublicJsonFetchError && error.code === "blocked_redirect"
  );
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.startsWith(ORIGIN));
});

test("reads are deterministic for the same response and clock", async () => {
  const directory = [account("bob"), account("alice"), account("carol")];
  const left = build({ directory });
  const right = build({ directory });
  const a = await readRecommendationCandidateSourceAdapter(left.adapter, request());
  const b = await readRecommendationCandidateSourceAdapter(right.adapter, request());
  assert.deepEqual(a, b);
  assert.deepEqual(a.candidates.map((candidate) => candidate.nativeId.split("/").pop()), ["bob", "alice", "carol"]);
});

test("construction refuses unsafe origins, ids, orders and clocks", async () => {
  const base = { id: "ok", instanceOrigin: ORIGIN };
  for (const instanceOrigin of ["http://social.example.org", "https://127.0.0.1", "https://localhost", "https://social.example.org/path", "https://u:p@social.example.org", "https://social.example.org:444", "https://intranet", "nope"]) {
    assert.throws(() => createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({ ...base, instanceOrigin }), PublicJsonFetchError, instanceOrigin);
  }
  for (const id of ["", " padded ", "bad\u0000id", "x".repeat(300)]) {
    assert.throws(() => createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({ ...base, id }), TypeError);
  }
  assert.throws(() => createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({ ...base, order: "random" as "active" }), TypeError);
  assert.throws(() => createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({ ...base, fetcher: "nope" as never }), TypeError);
  assert.throws(() => createRecommendationMastodonPublicDirectoryCandidateSourceAdapter(null as never), TypeError);

  const badClock = createRecommendationMastodonPublicDirectoryCandidateSourceAdapter({ ...base, now: () => new Date("nope"), fetcher: async () => [] });
  await assert.rejects(() => readRecommendationCandidateSourceAdapter(badClock, request()), TypeError);
});

test("the adapter can be swapped in wherever a candidate source adapter is expected", async () => {
  const { adapter } = build({ directory: [account("alice")] });
  const sources: readonly RecommendationCandidateSourceAdapter[] = [adapter];
  const result = await readRecommendationCandidateSourceAdapter(sources[0] as RecommendationCandidateSourceAdapter, request());
  assert.equal(result.candidates.length, 1);
});

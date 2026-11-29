import assert from "node:assert/strict";
import test from "node:test";

import {
  PublicJsonFetchError,
  createPublicJsonFetcher,
  normalizePublicHttpsOrigin,
  type PublicJsonFetchErrorCode,
  type PublicJsonFetchOptions
} from "../src/fetch/public-json-fetcher.js";

const ORIGIN = "https://social.example.org";
const URL_OK = `${ORIGIN}/api/v1/directory?limit=5`;

interface Call {
  url: string;
  init: RequestInit;
}

type Step = Response | Error | (() => Promise<Response>);

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    ...init
  });
}

function scripted(steps: Step[]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error("no scripted step");
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step() : step.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function fetcherFor(steps: Step[], options: PublicJsonFetchOptions = {}) {
  const sleeps: number[] = [];
  const scriptedFetch = scripted(steps);
  const fetcher = createPublicJsonFetcher({
    fetchImpl: scriptedFetch.fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...options
  });
  return { fetcher, calls: scriptedFetch.calls, sleeps };
}

async function codeOf(promise: Promise<unknown>): Promise<PublicJsonFetchErrorCode> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PublicJsonFetchError, `expected PublicJsonFetchError, got ${String(error)}`);
    return error.code;
  }
  assert.fail("expected the call to fail");
}

test("a plain GET goes out with only an Accept header, no credentials and manual redirects", async () => {
  const { fetcher, calls } = fetcherFor([json([{ ok: true }])]);
  assert.deepEqual(await fetcher(URL_OK, { origin: ORIGIN }), [{ ok: true }]);
  assert.equal(calls.length, 1);
  const init = calls[0]?.init ?? {};
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "manual");
  assert.equal(init.credentials, "omit");
  assert.deepEqual(init.headers, { Accept: "application/json" });
  assert.equal(init.body, undefined);
});

test("origins that could reach internal or non-public hosts are refused", () => {
  const bad = [
    "http://social.example.org",
    "https://user:pw@social.example.org",
    "https://social.example.org:8443",
    "https://social.example.org/path",
    "https://social.example.org/?q=1",
    "https://127.0.0.1",
    "https://2130706433",
    "https://0x7f.0.0.1",
    "https://0177.0.0.1",
    "https://169.254.169.254",
    "https://10.0.0.5",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://localhost",
    "https://app.localhost",
    "https://printer.local",
    "https://metadata.google.internal",
    "https://intranet",
    "https://social.example.org.",
    "https://exa_mple.org",
    "ftp://social.example.org",
    "",
    " https://social.example.org",
    "not a url"
  ];
  for (const value of bad) {
    assert.throws(() => normalizePublicHttpsOrigin(value), (error: unknown) => error instanceof PublicJsonFetchError && error.code === "invalid_url", value);
  }
  assert.throws(() => normalizePublicHttpsOrigin(42), PublicJsonFetchError);
  assert.equal(normalizePublicHttpsOrigin("https://Social.Example.org"), ORIGIN);
  assert.equal(normalizePublicHttpsOrigin("https://xn--bcher-kva.example/"), "https://xn--bcher-kva.example");
});

test("a request URL must stay on the declared origin and the transport is never called otherwise", async () => {
  const { fetcher, calls } = fetcherFor([json([])]);
  for (const url of [
    "https://evil.example.net/api/v1/directory",
    "http://social.example.org/api/v1/directory",
    "https://social.example.org.evil.example.net/x",
    "https://user:pw@social.example.org/x",
    "https://127.0.0.1/x",
    "nope"
  ]) {
    assert.equal(await codeOf(fetcher(url, { origin: ORIGIN })), "invalid_url", url);
  }
  assert.equal(await codeOf(fetcher(URL_OK, { origin: "https://127.0.0.1" })), "invalid_url");
  assert.equal(calls.length, 0);
});

test("a redirect to an internal address is not followed and is not retried", async () => {
  const redirect = new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
  const { fetcher, calls, sleeps } = fetcherFor([redirect]);
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "blocked_redirect");
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("a response that reports a different final address is refused", async () => {
  const response = json([]);
  Object.defineProperty(response, "url", { value: "https://other.example.net/api/v1/directory" });
  const { fetcher } = fetcherFor([() => Promise.resolve(response)]);
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "blocked_redirect");
});

test("only application/json in utf-8 is accepted", async () => {
  for (const type of ["text/html", "application/activity+json", "application/json-seq", "application/json; charset=latin1", "", "application/jsonx"]) {
    const headers: Record<string, string> = type === "" ? {} : { "content-type": type };
    const { fetcher } = fetcherFor([new Response("[]", { status: 200, headers })]);
    assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "wrong_content_type", type);
  }
  const { fetcher } = fetcherFor([new Response("[]", { status: 200, headers: { "content-type": "Application/JSON; Charset=UTF-8" } })]);
  assert.deepEqual(await fetcher(URL_OK, { origin: ORIGIN }), []);
});

test("an oversized body is refused from the declared length without reading it", async () => {
  let pulled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      pulled = true;
    }
  }, { highWaterMark: 0 });
  const response = new Response(stream, { status: 200, headers: { "content-type": "application/json", "content-length": "5000000" } });
  const { fetcher } = fetcherFor([() => Promise.resolve(response)], { maxBodyBytes: 1_000 });
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "body_too_large");
  assert.equal(pulled, false);
});

test("a body that lies about its length is cut off mid-stream and the stream is cancelled", async () => {
  let cancelled = false;
  let chunks = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunks += 1;
      controller.enqueue(new Uint8Array(400).fill(0x20));
    },
    cancel() {
      cancelled = true;
    }
  });
  const response = new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  const { fetcher } = fetcherFor([() => Promise.resolve(response)], { maxBodyBytes: 1_000 });
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "body_too_large");
  assert.equal(cancelled, true);
  assert.ok(chunks < 10, `read ${chunks} chunks`);
});

test("malformed JSON, bad UTF-8 and empty bodies fail without a retry", async () => {
  const bodies: Array<string | ArrayBuffer> = ["{not json", "", "[1,", Uint8Array.from([0x5b, 0x22, 0xff, 0xfe, 0x22, 0x5d]).buffer];
  for (const body of bodies) {
    const { fetcher, calls } = fetcherFor([new Response(body, { status: 200, headers: { "content-type": "application/json" } })]);
    assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "invalid_json");
    assert.equal(calls.length, 1);
  }
});

test("deeply nested or very wide JSON is refused after parsing", async () => {
  const deep = `${"[".repeat(500)}${"]".repeat(500)}`;
  const deepFetch = fetcherFor([new Response(deep, { status: 200, headers: { "content-type": "application/json" } })]);
  assert.equal(await codeOf(deepFetch.fetcher(URL_OK, { origin: ORIGIN })), "json_too_complex");

  const wide = JSON.stringify(Array.from({ length: 300 }, (_, index) => ({ index })));
  const wideFetch = fetcherFor([new Response(wide, { status: 200, headers: { "content-type": "application/json" } })], { maxJsonNodes: 100 });
  assert.equal(await codeOf(wideFetch.fetcher(URL_OK, { origin: ORIGIN })), "json_too_complex");

  const shallow = fetcherFor([json({ a: { b: { c: [1, 2, 3] } } })]);
  assert.deepEqual(await shallow.fetcher(URL_OK, { origin: ORIGIN }), { a: { b: { c: [1, 2, 3] } } });
});

test("transient statuses back off exponentially and then succeed", async () => {
  const { fetcher, calls, sleeps } = fetcherFor([
    new Response("busy", { status: 503 }),
    new Response("busy", { status: 502 }),
    json({ ok: 1 })
  ]);
  assert.deepEqual(await fetcher(URL_OK, { origin: ORIGIN }), { ok: 1 });
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [250, 500]);
});

test("jitter only ever adds to the backoff and stays under the ceiling", async () => {
  const { fetcher, sleeps } = fetcherFor(
    [new Response("", { status: 503 }), new Response("", { status: 503 }), new Response("", { status: 503 }), json([])],
    { attempts: 4, random: () => 0.999, maxDelayMs: 600 }
  );
  await fetcher(URL_OK, { origin: ORIGIN });
  assert.equal(sleeps.length, 3);
  for (const delay of sleeps) assert.ok(delay >= 250 && delay <= 600, String(delay));
  assert.ok(sleeps[0] !== undefined && sleeps[0] > 250);
  assert.equal(sleeps[2], 600);
});

test("Retry-After in seconds or as a date is honoured when it is within the cap", async () => {
  const seconds = fetcherFor([new Response("", { status: 429, headers: { "retry-after": "2" } }), json([])]);
  await seconds.fetcher(URL_OK, { origin: ORIGIN });
  assert.deepEqual(seconds.sleeps, [2_000]);

  const date = new Date(1_700_000_000_000 + 3_000).toUTCString();
  const dated = fetcherFor([new Response("", { status: 503, headers: { "retry-after": date } }), json([])], { now: () => 1_700_000_000_000 });
  await dated.fetcher(URL_OK, { origin: ORIGIN });
  assert.deepEqual(dated.sleeps, [3_000]);

  const junk = fetcherFor([new Response("", { status: 503, headers: { "retry-after": "soon-ish" } }), json([])]);
  await junk.fetcher(URL_OK, { origin: ORIGIN });
  assert.deepEqual(junk.sleeps, [250]);
});

test("a Retry-After longer than the cap stops retrying instead of waiting", async () => {
  const { fetcher, calls, sleeps } = fetcherFor([new Response("", { status: 429, headers: { "retry-after": "3600" } }), json([])]);
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "retry_after_too_long");
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("permanent failures are not retried", async () => {
  for (const status of [400, 401, 403, 404, 410, 422]) {
    const { fetcher, calls, sleeps } = fetcherFor([new Response("no", { status }), json([])]);
    assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "http_status", String(status));
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
  }
});

test("retries stop at the attempt limit and report the last failure", async () => {
  const { fetcher, calls, sleeps } = fetcherFor([new Response("", { status: 503 })], { attempts: 3 });
  try {
    await fetcher(URL_OK, { origin: ORIGIN });
    assert.fail("expected failure");
  } catch (error) {
    assert.ok(error instanceof PublicJsonFetchError);
    assert.equal(error.code, "http_status");
    assert.equal(error.status, 503);
  }
  assert.equal(calls.length, 3);
  assert.equal(sleeps.length, 2);
});

test("network errors are retried and the error text does not echo the URL", async () => {
  const flaky = fetcherFor([new TypeError("fetch failed https://secret.internal/x"), json([1])]);
  assert.deepEqual(await flaky.fetcher(URL_OK, { origin: ORIGIN }), [1]);
  assert.equal(flaky.calls.length, 2);

  const dead = fetcherFor([new TypeError("fetch failed https://secret.internal/x")], { attempts: 2 });
  try {
    await dead.fetcher(URL_OK, { origin: ORIGIN });
    assert.fail("expected failure");
  } catch (error) {
    assert.ok(error instanceof PublicJsonFetchError);
    assert.equal(error.code, "network_error");
    assert.doesNotMatch(error.message, /secret\.internal/u);
  }
});

test("a signal that is already aborted stops before any request", async () => {
  const { fetcher, calls } = fetcherFor([json([])]);
  const controller = new AbortController();
  controller.abort();
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN, signal: controller.signal })), "aborted");
  assert.equal(calls.length, 0);
});

test("aborting while the request is in flight stops it and does not retry", async () => {
  const controller = new AbortController();
  const { fetcher, calls, sleeps } = fetcherFor([() => new Promise<Response>(() => undefined)]);
  const pending = codeOf(fetcher(URL_OK, { origin: ORIGIN, signal: controller.signal }));
  setImmediate(() => controller.abort());
  assert.equal(await pending, "aborted");
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("aborting while waiting to retry ends the call", async () => {
  const controller = new AbortController();
  const steps = scripted([new Response("", { status: 503 }), json([])]);
  const fetcher = createPublicJsonFetcher({
    fetchImpl: steps.fetchImpl,
    random: () => 0,
    sleep: (_ms, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        setImmediate(() => controller.abort());
      })
  });
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN, signal: controller.signal })), "aborted");
  assert.equal(steps.calls.length, 1);
});

test("a request that hangs times out, including a body that stalls", async () => {
  const hang = fetcherFor([() => new Promise<Response>(() => undefined)], { timeoutMs: 20, attempts: 1 });
  assert.equal(await codeOf(hang.fetcher(URL_OK, { origin: ORIGIN })), "timeout");

  const stalled = new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
  const stall = fetcherFor([() => Promise.resolve(stalled)], { timeoutMs: 20, attempts: 1 });
  assert.equal(await codeOf(stall.fetcher(URL_OK, { origin: ORIGIN })), "timeout");
});

test("bad option values are rejected when the fetcher is built", () => {
  for (const options of [
    { attempts: 0 },
    { attempts: 99 },
    { timeoutMs: 0 },
    { timeoutMs: 10 ** 9 },
    { maxBodyBytes: -1 },
    { maxBodyBytes: 10 ** 12 },
    { maxJsonDepth: 0 },
    { maxRetryAfterMs: 10 ** 9 },
    { fetchImpl: "nope" as unknown as typeof fetch }
  ]) {
    assert.throws(() => createPublicJsonFetcher(options), TypeError);
  }
});

test("by default application/did+ld+json is refused, and the Accept header stays application/json", async () => {
  const { fetcher, calls } = fetcherFor([new Response("{}", { status: 200, headers: { "content-type": "application/did+ld+json; charset=utf-8" } })]);
  assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "wrong_content_type");
  assert.deepEqual(calls[0]?.init.headers, { Accept: "application/json" });
});

test("additionalContentTypes allows exactly the listed media types and nothing near them", async () => {
  const allowed = ["application/did+ld+json; charset=utf-8", "Application/DID+LD+JSON", "application/did+ld+json", "application/json"];
  for (const type of allowed) {
    const { fetcher } = fetcherFor([new Response('{"ok":true}', { status: 200, headers: { "content-type": type } })], { additionalContentTypes: ["application/did+ld+json"] });
    assert.deepEqual(await fetcher(URL_OK, { origin: ORIGIN }), { ok: true }, type);
  }
  const refused = [
    "text/html",
    "text/plain",
    "application/did+json",
    "application/did+ld+jsonx",
    "application/did+ld+json2",
    "application/did+ld",
    "application/ld+json",
    "application/did+ld+json; charset=latin1",
    "text/html; application/did+ld+json",
    "text/html;x=application/did+ld+json",
    "application/*",
    "*/*",
    ""
  ];
  for (const type of refused) {
    const headers: Record<string, string> = type === "" ? {} : { "content-type": type };
    const { fetcher } = fetcherFor([new Response("{}", { status: 200, headers })], { additionalContentTypes: ["application/did+ld+json"] });
    assert.equal(await codeOf(fetcher(URL_OK, { origin: ORIGIN })), "wrong_content_type", type);
  }
});

test("additionalContentTypes is advertised in Accept and checked when the fetcher is built", async () => {
  const { fetcher, calls } = fetcherFor([json({})], { additionalContentTypes: ["application/did+ld+json", "application/did+json"] });
  await fetcher(URL_OK, { origin: ORIGIN });
  assert.deepEqual(calls[0]?.init.headers, { Accept: "application/json, application/did+ld+json, application/did+json" });
  const bad: unknown[] = ["application/did+ld+json", [""], ["*/*"], ["application/*"], ["Application/Json"], ["text/html; charset=utf-8"], [1], [null], ["a/b", "a/c", "a/d", "a/e", "a/f"], ["application/x y"]];
  for (const value of bad) {
    assert.throws(() => createPublicJsonFetcher({ fetchImpl: scripted([]).fetchImpl, additionalContentTypes: value as never }), TypeError, JSON.stringify(value));
  }
});

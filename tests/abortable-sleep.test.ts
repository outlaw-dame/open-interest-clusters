import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as nodeSleep } from "node:timers/promises";
import { getEventListeners } from "node:events";

import { abortableSleep } from "../src/utils/abortable-sleep.js";

async function settle(run: () => Promise<void>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
  }
}

function shape(error: unknown): Record<string, unknown> {
  const e = error as Error & { code?: string };
  return {
    isError: error instanceof Error,
    ctor: e.constructor.name,
    name: e.name,
    code: e.code,
    message: e.message,
    ownKeys: Object.keys(e).sort()
  };
}

test("abortableSleep resolves after the delay without a signal", async () => {
  const started = Date.now();
  assert.equal(await abortableSleep(20), undefined);
  assert.ok(Date.now() - started >= 15);
});

test("abortableSleep rejects like node timers when the signal is already aborted", async () => {
  for (const reason of [undefined, new Error("boom"), "text"]) {
    const a = new AbortController();
    const b = new AbortController();
    a.abort(reason);
    b.abort(reason);
    const mine = await settle(() => abortableSleep(1000, a.signal));
    const node = await settle(() => nodeSleep(1000, undefined, { signal: b.signal }) as Promise<void>);
    assert.deepEqual(shape(mine), shape(node));
    assert.equal((mine as Error).cause, a.signal.reason);
    assert.equal((node as Error).cause, b.signal.reason);
  }
});

test("abortableSleep rejects like node timers when aborted mid sleep", async () => {
  const a = new AbortController();
  const b = new AbortController();
  setTimeout(() => { a.abort(new Error("late")); b.abort(new Error("late")); }, 10);
  const started = Date.now();
  const mine = await settle(() => abortableSleep(5000, a.signal));
  const node = await settle(() => nodeSleep(5000, undefined, { signal: b.signal }) as Promise<void>);
  assert.deepEqual(shape(mine), shape(node));
  assert.equal(((mine as Error).cause as Error).message, "late");
  assert.ok(Date.now() - started < 2000);
});

test("abortableSleep removes its abort listener after finishing", async () => {
  const controller = new AbortController();
  await abortableSleep(5, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("abortableSleep removes its listener and timer after an abort", async () => {
  const controller = new AbortController();
  const pending = settle(() => abortableSleep(60_000, controller.signal));
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  await pending;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("abortableSleep leaves no active timer after an abort", async () => {
  const controller = new AbortController();
  const originalClear = globalThis.clearTimeout;
  let cleared = 0;
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => { cleared += 1; originalClear(handle); }) as typeof clearTimeout;
  try {
    const pending = settle(() => abortableSleep(60_000, controller.signal));
    controller.abort();
    await pending;
  } finally {
    globalThis.clearTimeout = originalClear;
  }
  assert.equal(cleared, 1);
});

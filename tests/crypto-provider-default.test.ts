import test from "node:test";
import assert from "node:assert/strict";

import { CryptoProviderError } from "../src/runtime/crypto-provider.js";
import { resolveDefaultCryptoProvider } from "../src/runtime/crypto-provider-default.js";

// This file runs in its own process, so nothing has asked for the default provider before the first call
// below. The lookup is broken on purpose: `process.getBuiltinModule` throws and Web Crypto is absent, so
// neither provider can be found.

test("a failed default provider lookup is tried again on the next call, and a good one is kept", async () => {
  const processDescriptor = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const realGetBuiltinModule = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  let lookups = 0;
  let broken = true;
  Object.defineProperty(process, "getBuiltinModule", {
    configurable: true,
    writable: true,
    value: (id: string) => {
      lookups += 1;
      if (broken) throw new Error("not today");
      return realGetBuiltinModule?.call(process, id);
    }
  });
  Object.defineProperty(globalThis, "crypto", { configurable: true, writable: true, value: undefined });
  try {
    const unavailable = (error: unknown): boolean => error instanceof CryptoProviderError && error.code === "unavailable";
    await assert.rejects(resolveDefaultCryptoProvider(), unavailable);
    assert.equal(lookups, 1);
    // Still broken: a second call has to look again, and not hand back the first failure.
    await assert.rejects(resolveDefaultCryptoProvider(), unavailable);
    assert.equal(lookups, 2);

    broken = false;
    if (cryptoDescriptor === undefined) delete (globalThis as { crypto?: unknown }).crypto;
    else Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
    const provider = await resolveDefaultCryptoProvider();
    assert.equal(provider.id, "node");
    const lookupsAfterSuccess = lookups;
    assert.ok(lookupsAfterSuccess >= 3);

    // A success is kept: the same provider comes back and nothing is looked up again.
    assert.equal(await resolveDefaultCryptoProvider(), provider);
    assert.equal(lookups, lookupsAfterSuccess);
  } finally {
    if (processDescriptor === undefined) delete (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule;
    else Object.defineProperty(process, "getBuiltinModule", processDescriptor);
    if (cryptoDescriptor !== undefined) Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
  }
});

import { createNodeCryptoProvider } from "./crypto-provider-node.js";
import { createWebCryptoProvider } from "./crypto-provider-webcrypto.js";
import { CryptoProviderError, type CryptoProvider } from "./crypto-provider.js";

let pending: Promise<CryptoProvider> | undefined;

async function pick(): Promise<CryptoProvider> {
  // Node first, so callers on Node keep exactly the key handling and algorithms they had before
  // providers existed (KeyObject inputs, secp256k1). Elsewhere `node:crypto` cannot be found and Web
  // Crypto is used. If neither exists there is nothing to verify with, and that is an error, not a pass.
  try {
    return await createNodeCryptoProvider();
  } catch {
    try {
      return createWebCryptoProvider();
    } catch {
      throw new CryptoProviderError("unavailable");
    }
  }
}

/**
 * The provider used when a caller does not pass one: the Node provider where `node:crypto` exists, the
 * Web Crypto provider otherwise. The answer is looked up once and kept. A failed lookup is not kept, so
 * a later call can try again.
 */
export function resolveDefaultCryptoProvider(): Promise<CryptoProvider> {
  if (pending === undefined) {
    const attempt = pick();
    pending = attempt;
    attempt.catch(() => {
      if (pending === attempt) pending = undefined;
    });
  }
  return pending;
}

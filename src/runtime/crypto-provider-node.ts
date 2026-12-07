import {
  CryptoProviderError,
  decodePublicKeyPem,
  guardCryptoProvider,
  type CryptoEcdsaCurve,
  type CryptoHashAlgorithm,
  type CryptoProvider,
  type CryptoPublicKey,
  type CryptoPublicKeyInput,
  type CryptoSignatureAlgorithm
} from "./crypto-provider.js";

// The Node provider. It has no static import of `node:crypto`: the module is found at call time, so a
// bundler that follows static imports never sees it, and in a browser the lookup simply fails with
// `unavailable`. Type-only references below are erased by the compiler.

type NodeCrypto = typeof import("node:crypto");
type NodeKeyObject = import("node:crypto").KeyObject;

/** Finds `node:crypto`. Uses `process.getBuiltinModule` when it exists (Node 20.16+, 22.3+), else a dynamic import whose specifier a bundler cannot follow. */
async function loadNodeCrypto(): Promise<NodeCrypto> {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const direct = typeof proc?.getBuiltinModule === "function" ? proc.getBuiltinModule("node:crypto") : undefined;
    const loaded = (direct ?? (await import(/* @vite-ignore */ NODE_CRYPTO_SPECIFIER))) as Partial<NodeCrypto> & { default?: Partial<NodeCrypto> };
    const mod = typeof loaded.createHash === "function" ? loaded : loaded.default;
    if (mod !== undefined && typeof mod.createHash === "function" && typeof mod.verify === "function" && typeof mod.createPublicKey === "function") return mod as NodeCrypto;
  } catch {
    // Handled below, with a fixed message.
  }
  throw new CryptoProviderError("unavailable");
}

// Held in a variable so that bundlers treat the import as dynamic and leave it alone.
const NODE_CRYPTO_SPECIFIER: string = "node:crypto";

const HASH_NAMES: Record<CryptoHashAlgorithm, string> = { "sha-256": "sha256", "sha-384": "sha384", "sha-512": "sha512" };
const CURVE_FROM_NODE: Readonly<Record<string, CryptoEcdsaCurve>> = { prime256v1: "p256", secp384r1: "p384", secp256k1: "secp256k1" };

function describe(key: NodeKeyObject): CryptoPublicKey {
  if (key.type !== "public") throw new CryptoProviderError("invalid_key");
  switch (key.asymmetricKeyType) {
    case "ed25519":
      return { type: "ed25519" };
    case "ec": {
      const curve = CURVE_FROM_NODE[key.asymmetricKeyDetails?.namedCurve ?? ""];
      if (curve === undefined) throw new CryptoProviderError("invalid_key");
      return { type: "ec", curve };
    }
    case "rsa": {
      const bits = key.asymmetricKeyDetails?.modulusLength;
      if (bits === undefined) throw new CryptoProviderError("invalid_key");
      return { type: "rsa", modulusBits: bits };
    }
    default:
      throw new CryptoProviderError("invalid_key");
  }
}

function buildNodeProvider(nc: NodeCrypto): CryptoProvider {
  const keys = new WeakMap<object, NodeKeyObject>();

  const fromSpki = (der: Uint8Array): NodeKeyObject => {
    const key = nc.createPublicKey({ key: der as unknown as Buffer, format: "der", type: "spki" });
    // OpenSSL tolerates bytes after the structure and non-minimal lengths. Only the canonical encoding
    // is accepted, so every provider reads the same bytes as the same key.
    const canonical = key.export({ format: "der", type: "spki" });
    if (canonical.length !== der.length || !nc.timingSafeEqual(canonical, der)) throw new CryptoProviderError("invalid_key");
    return key;
  };

  const toKeyObject = (input: CryptoPublicKeyInput): NodeKeyObject => {
    switch (input.format) {
      // `createPublicKey(pem)` would read the first block and ignore whatever follows it. The text is
      // decoded here instead, under the same rules as the Web Crypto provider, and then treated as SPKI.
      case "pem":
        return fromSpki(decodePublicKeyPem(input.pem));
      case "spki":
        return fromSpki(input.der);
      case "jwk":
        return nc.createPublicKey({ key: input.jwk as import("node:crypto").JsonWebKey, format: "jwk" });
      case "native":
        if (!(input.key instanceof nc.KeyObject)) throw new CryptoProviderError("invalid_key");
        return input.key;
    }
  };

  return {
    id: "node",
    supportsSignature(): boolean {
      // Every scheme the interface can name is available through OpenSSL in the Node builds this package targets.
      return true;
    },
    digest(algorithm, data) {
      return new Uint8Array(nc.createHash(HASH_NAMES[algorithm]).update(data).digest());
    },
    importPublicKey(input) {
      let key: NodeKeyObject;
      try {
        key = toKeyObject(input);
      } catch {
        throw new CryptoProviderError("invalid_key");
      }
      const description = describe(key);
      keys.set(description, key);
      return description;
    },
    verifySignature(algorithm: CryptoSignatureAlgorithm, key, data, signature) {
      const nodeKey = keys.get(key);
      if (nodeKey === undefined) return false;
      switch (algorithm.name) {
        case "ed25519":
          return nc.verify(null, data, nodeKey, signature);
        case "ecdsa":
          return nc.verify(HASH_NAMES[algorithm.hash], data, { key: nodeKey, dsaEncoding: "ieee-p1363" }, signature);
        case "rsa-pkcs1-v1_5":
          return nc.verify(HASH_NAMES[algorithm.hash], data, { key: nodeKey, padding: nc.constants.RSA_PKCS1_PADDING }, signature);
        case "rsa-pss":
          return nc.verify(HASH_NAMES[algorithm.hash], data, { key: nodeKey, padding: nc.constants.RSA_PKCS1_PSS_PADDING, saltLength: algorithm.saltLength }, signature);
      }
    },
    randomBytes(length) {
      return new Uint8Array(nc.randomBytes(length));
    },
    timingSafeEqual(a, b) {
      return nc.timingSafeEqual(a, b);
    },
    isNativeKey(value) {
      return value instanceof nc.KeyObject;
    }
  };
}

/** A provider backed by Node's `crypto` module. Rejects with `CryptoProviderError("unavailable")` anywhere that module cannot be found. */
export async function createNodeCryptoProvider(): Promise<CryptoProvider> {
  return guardCryptoProvider(buildNodeProvider(await loadNodeCrypto()));
}

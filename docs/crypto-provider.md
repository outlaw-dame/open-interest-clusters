# Crypto provider

This page covers the injectable `CryptoProvider`, what moved off `node:crypto` because of it, what could not, and the options for the rest. Everything stated as measured was run on Node v22.23.4 (OpenSSL 3.5.9) in the sandbox that wrote this page. Browsers were not available, so nothing is claimed about them beyond what the specifications say.

## Status

| Item | State |
| --- | --- |
| `CryptoProvider` interface, `guardCryptoProvider`, `CryptoProviderError` | Built, tested |
| Node provider (`createNodeCryptoProvider`) | Built, tested |
| Web Crypto provider (`createWebCryptoProvider`) | Built, tested on Node 22 only |
| Default provider selection (`resolveDefaultCryptoProvider`) | Built, tested |
| HTTP message signatures on a provider (`policy.cryptoProvider`, `policy.cryptoTimeoutMs`) | Built, tested with the RFC 9421 and draft-cavage vectors on all three providers. A provider that hangs is cut off with `provider_timeout`. |
| Synchronous SHA-256 on bytes (`sha256Bytes`) and internal sync helpers | Built, tested |
| Six modules with no `node:crypto` import (hashing, UUIDs, constant-time compare) | Built, tested |
| Object integrity proof (`verifyRecommendationObjectIntegrityProof`) on a provider | Not built. The function is already async, so it fits. It needs the Ed25519 multikey import split from `atproto-multikey.ts`. See [Next steps](#next-steps). |
| ATProto label, repo, record proof and firehose verification without `node:crypto` | Not built. Their public functions are synchronous. See [The constraint](#the-constraint-synchronous-callers-and-asynchronous-web-crypto). |
| secp256k1 or ML-DSA in a browser | Not built. Interface only: [Optional providers](#optional-providers-interface-only). |
| `./crypto-provider` and `./portable` package subpaths | Built, tested. Bundle for `browser` and `neutral` with esbuild and run under Bun. Not run in a browser. See [Subpaths](#subpaths). |
| `Buffer` removed from the HTTP signature files | Done. `src/runtime/bytes.ts` replaces it. |
| A browser-clean root entrypoint | Not achieved. 13 unresolved imports remain in 11 files, 4 of them `node:crypto`. The rest are not crypto. |

Nothing here changes what an existing caller gets. All existing tests pass unmodified, and every addition is a new export or an optional field.

## The constraint: synchronous callers and asynchronous Web Crypto

`crypto.subtle` is asynchronous for everything: digest, import, verify. `node:crypto` is synchronous. A function that returns a plain value today cannot call Web Crypto without becoming async, and that would break every caller. So each function falls into one of three groups.

| Function | Public return | Crypto it does | In a browser |
| --- | --- | --- | --- |
| `sha256Hex`, `sha256Fingerprint`, `sha256HexAsync`, `sha256FingerprintAsync` | sync, async | SHA-256 on text | Already portable (plain JS, async twin uses Web Crypto). Unchanged. |
| `recommendationEvidenceContentDigest` | sync | SHA-256 | **Stays sync, now portable.** Uses `sha256Bytes` or Node's hash. |
| `hashEmbeddingText` | sync | SHA-256 | **Stays sync, now portable.** |
| `normalizeActivityPubSignal` (default id), candidate event store CAS probe | sync, async | random UUID | **Stays sync, now portable.** Uses `crypto.randomUUID`, and throws when there is none instead of falling back to `Math.random`. |
| `verifyRecommendationAtprotoRepo`, `verifyRecommendationAtprotoRepoRecordProof`, firehose frame verification | sync | SHA-256 per block, commit signature (ECDSA secp256k1 or P-256) | Hashing is now portable. The signature check is `node:crypto` and **cannot be sync in a browser**: secp256k1 is not in Web Crypto, and P-256 is async there. |
| `verifyRecommendationAtprotoLabelSignature` | sync | ECDSA secp256k1 or P-256 | Same: cannot be sync in a browser. |
| `verifyRecommendationObjectIntegrityProof` | async | SHA-256, Ed25519 | Could move to a provider. Not done yet. |
| `verifyRecommendationHttpMessageSignature` | async | SHA-256 and SHA-512, Ed25519, ECDSA P-256, RSA-PSS, RSA v1.5 | **Moved to a provider.** |

Internal callers follow the public ones: `atproto-dag-cbor` (CID and block hashing), `atproto-repo-verification` (records digest), `atproto-repo-core` (MST key height, commit signature), `atproto-multikey` (key import) and `atproto-did-resolution` (key type check).

Three ways out for a synchronous function, with their cost:

1. **Keep it Node-backed.** Zero risk, and it is what the four remaining files do.
2. **Async twin.** `verifyXxxAsync` that takes a provider, sharing one core with the sync function. The core would have to be written so the same code runs with a sync or an async primitive, which in TypeScript means either generator plumbing or two near-identical bodies. Two bodies is the drift this package tries to avoid, so the sync function would have to become the thin one, and it cannot (it would need a sync verify). Doing this properly means a decision per module, not a mechanical edit.
3. **A synchronous pure-JS verifier** for ECDSA (secp256k1, P-256) and Ed25519. This is real cryptographic code to write, constant-time-review and keep. It is the only way a sync API gets verified in a browser. It is not built, and this package has no dependency to borrow it from.

For SHA-256 alone the answer is easy because a small pure-JS implementation exists in this repo (`src/runtime/hash.ts`). Speed measured on a 4 MiB input: plain JS `sha256Bytes` 39 MiB/s, Node's `createHash` 1,499 MiB/s. That is why the internal `sha256Sync` asks Node for its native hash first (through `process.getBuiltinModule`, Node 20.16+ and 22.3+) and falls back to `sha256Bytes` where that is missing. Both give the same bytes; `tests/runtime-sync-crypto.test.ts` checks them against FIPS 180-4 vectors, against `node:crypto` at every padding boundary, and for lone surrogates.

## The provider

```ts
import { createWebCryptoProvider, verifyRecommendationHttpMessageSignature } from "@memory/open-interest-clusters";

const result = await verifyRecommendationHttpMessageSignature(message, {
  now: new Date().toISOString(),
  standards: ["rfc9421"],
  requiredComponents: { rfc9421: ["@method", "@authority", "content-digest"] },
  resolveKey,
  cryptoProvider: createWebCryptoProvider() // optional
});
```

`CryptoProvider` has six required methods and one optional:

- `supportsSignature(algorithm)`: a claim, checked again when a key is imported.
- `digest(hash, data)`: SHA-256, SHA-384 or SHA-512.
- `importPublicKey(input)`: from `{ format: "pem" | "spki" | "jwk" | "native" }`. Private keys are never accepted. It returns a description (`type`, `curve`, `modulusBits`) and keeps the key material inside the provider.
- `verifySignature(algorithm, key, data, signature)`: Ed25519, ECDSA (P-256, P-384, secp256k1, with `r || s` signatures), RSA PKCS#1 v1.5 and RSA-PSS with a stated salt length.
- `randomBytes(length)` and `timingSafeEqual(a, b)`.
- `isNativeKey(value)` (optional): lets the platform's own key objects (a Node `KeyObject`) be passed as `{ format: "native" }`.

### What the guard does

Every provider the package hands out, and every provider passed in `policy.cryptoProvider`, goes through `guardCryptoProvider`. It exists because a provider is code you may not have written. It:

- captures the provider's methods and id when it is wrapped, so changing the object later changes nothing;
- copies every input (data, signature, key bytes, JWK members, the algorithm object) before the provider sees it, and before any await, so a caller editing a buffer while a verify is pending cannot change what is checked;
- turns a throw, a rejection, or an answer of the wrong type or length into `CryptoProviderError` (digests, imports, random bytes) or `false` (verification). Only a literal `true` counts as a valid signature. It does not time anything out: see [A provider that never answers](#a-provider-that-never-answers);
- refuses to verify with a key the provider did not issue, with an algorithm that does not match the key (an Ed25519 key with an ECDSA scheme, a P-256 key with a P-384 scheme), or with an algorithm the provider does not claim;
- refuses a JWK that has any of `d p q dp dq qi k oth`, a PEM that is not a `PUBLIC KEY` block, key input over 16 KiB, and random-byte requests outside 1 to 65,536 bytes;
- treats a run of 16 or more zero bytes from `randomBytes` as a broken source;
- uses fixed error messages. No key, input or platform error text is ever copied into one.

A guard cannot protect against a provider that lies with a plausible `true`. A provider is trusted code, in the same way `resolveKey` is.

### Injecting a provider

Pass `cryptoProvider` in the policy. Leave it out and `resolveDefaultCryptoProvider()` decides: the Node provider where `node:crypto` can be found, otherwise the Web Crypto provider, otherwise the call is refused as `invalid_input`. The answer is cached, a failed lookup is not. On Node this means existing callers get the same primitives as before, including `KeyObject` keys.

To plug in your own (for secp256k1 or ML-DSA), implement `CryptoProvider`. It is free to wrap another one:

```ts
const base = createWebCryptoProvider();
const withK1: CryptoProvider = {
  ...base,
  supportsSignature: (a) => (a.name === "ecdsa" && a.curve === "secp256k1") || base.supportsSignature(a),
  importPublicKey: (input) => /* route secp256k1 keys to your library, others to base */,
  verifySignature: (algorithm, key, data, signature) => /* same routing */
};
```

### A provider that never answers

The HTTP verifier puts a time limit on every call it makes to the provider: each hash, the key import and the signature check. The limit is 10,000 ms unless `policy.cryptoTimeoutMs` says otherwise (a whole number from 1 to 60,000; anything else, `null` included, is refused as `invalid_input`, and only a missing or `undefined` value means the default). A call that is not done in time ends the verification with the fixed reason `provider_timeout`.

- The timer is cleared as soon as a call settles, whether it succeeds or fails, so nothing is left running.
- A late answer, or a late error, is dropped. It cannot turn a `provider_timeout` into a pass, and it cannot reach an unhandled rejection handler.
- The limit is per call, and a verification makes a handful of calls (a body-bound signature makes about five), so the worst case is several times the limit, not one.
- The provider's work is not cancelled. `CryptoProvider` has no way to cancel, and there is no `AbortSignal` in it. The verifier stops waiting and the provider finishes or hangs on its own. A provider that loops forever without yielding cannot be interrupted from JavaScript, and no timeout fixes that.
- `resolveKey` and `acceptNonce` are not covered. They are the caller's code, and bounding them is up to the caller, as before.
- `guardCryptoProvider` on its own has no timeout. The limit is applied by the verifier (through an internal helper that is not exported from the package root), so a provider you call directly is on its own clock.

### Where the Node provider finds `node:crypto`

It has no static import. It uses `process.getBuiltinModule("node:crypto")` when that exists, and otherwise `import(specifier)` with the specifier held in a variable, which a bundler cannot follow. In a browser both fail and `createNodeCryptoProvider()` rejects with `CryptoProviderError("unavailable")`. On Node 20.11 to 20.15, which have no `getBuiltinModule`, the dynamic import is used.

### Node 20.11 to 20.15 hash more slowly

`process.getBuiltinModule` was added in Node v22.3.0 and v20.16.0 ([Node's `process` documentation](https://nodejs.org/api/process.html#processgetbuiltinmoduleid), checked when this was written). The package's `engines` floor is 20.11.0, so on 20.11 through 20.15 the synchronous helpers (`sha256Sync` and everything built on it: evidence content digests, embedding text hashes, candidate ids, CID and block hashing in the ATProto verifiers) cannot reach Node's native SHA-256 and use the plain JavaScript `sha256Bytes` instead. That is about 40 times slower for large inputs (39 MiB/s against 1,499 MiB/s on a 4 MiB input, measured on Node 22, so the ratio on those older versions is not measured here). The results are identical. Verifying a large ATProto repo is where it would show. The HTTP verifier is not affected, since it hashes through the provider, which finds `node:crypto` by dynamic import on those versions. Upgrading to 20.16 or later removes the cost.

## Algorithm support

Measured on Node v22.23.4 with the vectors named in `tests/crypto-provider.test.ts`. "yes" means the known-answer vector verified, and a changed message, changed signature, short signature, empty signature and all-zero signature were all refused.

| Algorithm | Vector | Node provider | Web Crypto provider (Node 22) |
| --- | --- | --- | --- |
| SHA-256, SHA-384, SHA-512 | FIPS 180-4 "abc", and "" for SHA-256 | yes | yes |
| Ed25519 | RFC 8032 section 7.1 tests 1, 2, 3, from JWK and from SPKI | yes | yes |
| ECDSA P-256 / SHA-256 | RFC 6979 A.2.5 "sample", from JWK | yes | yes |
| ECDSA P-384 / SHA-384 | RFC 6979 A.2.6 "sample", from JWK | yes | yes |
| ECDSA P-256 (ATProto label) | `tests/atproto-label-vectors.ts`, from Node-exported SPKI | yes | yes |
| RSA PKCS#1 v1.5 / SHA-256 | draft-cavage-12 C.1, 1024-bit key, from PEM | yes | yes |
| RSA-PSS / SHA-512, salt 64 | RFC 9421 B.2.2 through the HTTP verifier | yes | yes |
| ECDSA secp256k1 / SHA-256 | ATProto label signed by `@atproto/crypto` | yes | **no**. `supportsSignature` is false. The key is still described as `{ type: "ec", curve: "secp256k1" }`, as the Node provider describes it, and every verification with it returns false. Raw `crypto.subtle` answers `NotSupportedError` for the curve. |

Both providers gave the same verdict on every vector above, and the same key description (`type`, `curve`, `modulusBits`). They also gave identical results, reason codes included, for the HTTP verifier on every RFC 9421 and draft-cavage vector, and for tampering, wrong keys, a bad body digest, a weak RSA key and a secp256k1 key in JWK or PEM form (`invalid_key` on both: the verifier accepts no secp256k1 key).

Differences worth knowing:

- Node's `createPublicKey` accepts bytes after an SPKI structure, and OpenSSL reads the first PEM block and ignores the rest of the text. Both providers therefore decode a PEM themselves, with one shared rule: exactly one `PUBLIC KEY` block, blanks around it and nothing else, so a second block, a private-key block or trailing text is refused as `invalid_key`. The Node provider then re-exports the key and refuses an input that is not the canonical SPKI encoding, so both providers read the same bytes as the same key. A JWK is the exception: each provider reads it with its own platform code.
- Web Crypto binds the hash for RSA at import time. The Web Crypto provider imports an RSA key lazily per scheme and hash and keeps each result. It drops the advisory JWK members `alg`, `use`, `key_ops` and `ext` before import, because they can disagree with the scheme the verifier chose.
- A `KeyObject` key works only with the Node provider. The Web Crypto provider refuses it as `invalid_key`.
- Whether a browser has Ed25519 in `crypto.subtle` depends on the browser version. That is **unverified here**. Where it is missing, the import fails with `NotSupportedError`, which becomes `unsupported` and the verifier reports `unsupported_algorithm`. Nothing passes. Edge cases of non-canonical Ed25519 or ECDSA encodings may also differ between engines. This was not checked outside Node.

## Subpaths

Two subpaths in `package.json` expose the provider and the code that no longer needs `node:crypto`:

```ts
import { createWebCryptoProvider, sha256Bytes, guardCryptoProvider } from "@memory/open-interest-clusters/crypto-provider";
import { verifyRecommendationHttpMessageSignature } from "@memory/open-interest-clusters/portable";
```

`./crypto-provider` has 9 runtime exports: `CryptoProviderError`, `guardCryptoProvider`, `createWebCryptoProvider`, `bytesToHex`, `sha256Bytes`, `sha256Hex`, `sha256HexAsync`, `sha256Fingerprint` and `sha256FingerprintAsync`, plus the types. `./portable` has 186 runtime exports and includes all of those along with the HTTP verifier. `createNodeCryptoProvider` and `resolveDefaultCryptoProvider` are left off both, because they are Node specific. They are still exported from the root. Each name is the same binding as the root's. [`runtime-neutrality.md`](runtime-neutrality.md) lists everything on `./portable` and what stays off it.

## Does the root entrypoint bundle for a browser?

No. Measured on this branch with esbuild 0.28.2, installed in a scratch directory and never added to this repo:

```sh
esbuild dist/src/index.js --bundle --platform=browser --format=esm --outfile=out.js
esbuild dist/src/index.js --bundle --platform=neutral --format=esm --outfile=out.js
```

| Tree | Unresolved imports | `node:crypto` |
| --- | --- | --- |
| `origin/main` (23f3c70), rebuilt | 24 | 11 files |
| `origin/main` (704a93e) with the audit fixes, esbuild 0.25.12, re-measured | 17 | 4 files |
| Now (this branch, esbuild 0.28.2) | 13 | 4 files |

The drop from 17 to 13 is the four `node:timers/promises` imports that the portable sleep replaced. The 4 remaining `node:crypto` importers are `atproto-label-verification`, `atproto-multikey`, `atproto-repo-core` and `object-integrity-proof`. The other 9 unresolved imports are not crypto: `node:fs/promises` (4), `node:path` (2), `fs/promises` (1), `node:url` (1), `node:module` (1).

A consumer that imports only from `./portable` and `./crypto-provider` bundles for both platforms with no errors and no `node:` imports (153,663 bytes unminified). The text `node:crypto` still appears twice in that bundle: the `getBuiltinModule("node:crypto")` probe, and a dynamic `import()` of a specifier held in a constant, which a bundler cannot follow. Both belong to the Node provider that the verifier falls back to when no `cryptoProvider` is passed, and neither runs when one is. The bundle ran under Bun 1.2.14 with the same output as under Node: the RFC 9421 Ed25519 vector `sig-b26` verified through `createWebCryptoProvider`, and a message with a changed method was refused as `signature_mismatch`. It was not run in a browser, a Worker or Deno.

`tests/runtime-crypto-import-graph.test.ts` checks the import graph without esbuild by following the static imports in the compiled files, and pins the list of remaining `node:crypto` importers so it cannot grow or shrink unnoticed. `tests/portable-subpaths.test.ts` does the same for the two subpaths and also bans `Buffer`, `process`, `require` and similar globals in everything they reach.

### The `Buffer` global

An earlier version of this page measured the HTTP verifier in a `vm` context with no `Buffer`, where it refused the RFC 9421 vector as `invalid_input`. `Buffer` has since been removed from `http-message-signature.ts`, `http-structured-fields.ts` and `evidence-attestation.ts`. The replacement helpers in `src/runtime/bytes.ts` (`utf8Bytes`, `bytesToBase64`, `base64ToBytes`, `bytesEqual`) were compared against `Buffer` on fuzzed input. The `vm` run was a scratch experiment and was not repeated; the Bun run above is the current evidence.

### TypeScript declaration files

The declarations reachable from `./portable` and `./crypto-provider` import nothing from `node:` and name no Node types, so a TypeScript app with no `@types/node` and `skipLibCheck: false` compiles against them. The HTTP verifier's `key` is typed with a small structural interface, `RecommendationHttpSignatureKeyObjectLike`, instead of Node's `KeyObject`. A real `KeyObject` is still accepted by the type and by the Node provider; the interface does not make any other object a valid key at run time. The package root still needs `@types/node`, because `importAtprotoMultikey` returns a `KeyObject`. Details and the exact check are in [`runtime-neutrality.md`](runtime-neutrality.md#typescript-consumers).

### Options for a fully clean root

| Option | Works with bundlers? | Cost and risk |
| --- | --- | --- |
| A. Keep the four sync verifiers in the root and say so | Root still fails | None. This is the current state. |
| B. `package.json` `exports` conditions (`browser` / `node` / `default`) pointing at a different entry | Yes, for bundlers that read conditions | The browser entry has to omit the sync verifiers, so it is a different API surface per condition. Adding conditions to `.` can change which file existing consumers resolve, so it needs a version bump decision. Not done. |
| C. Subpath exports for the portable and Node-only parts | Yes | Additive, and does not change `.`. Needs the root to stop re-exporting the Node-only parts for a browser to use `.`, which is a breaking change, so the new subpaths would sit next to an unchanged root. This is the safest real fix. |
| D. Async twins of the four sync verifiers on a provider | Yes | Each is a new public function and a new test matrix. A provider covers Ed25519, P-256, P-384 and RSA, but not secp256k1, so ATProto repos and labels still need an optional provider. |
| E. Pure-JS sync verifiers | Yes | Real cryptographic code to write and maintain. Not recommended in this package. |

**Recommendation:** C (done in part: `./portable` and `./crypto-provider` exist, and `.` is unchanged), then D for the object integrity proof (async already, Ed25519 only, the easiest win), then D for ATProto behind an optional secp256k1 provider. Do not change `exports` for `.` or convert any existing sync function. Option B only if consumers ask, and with a version bump.

## Optional providers (interface only)

secp256k1 and ML-DSA are not in Web Crypto. A provider for them should live outside the core (a separate package or an optional subpath that is not imported by the root), implement `CryptoProvider`, answer `supportsSignature` truthfully, and be passed in `cryptoProvider`. Nothing in the core needs to know about it. A Wasm implementation fits the same shape, with the Wasm load done before the provider is returned. The guard's rules apply to it unchanged: copy inputs, refuse on any error, true only for `true`.

The interface can already name secp256k1 (`{ name: "ecdsa", curve: "secp256k1", hash }`). ML-DSA has no entry in `CryptoSignatureAlgorithm` yet, because adding a name is cheap and the key and signature formats are not settled. That is a decision for whoever builds that provider.

## Next steps

1. Move `verifyRecommendationObjectIntegrityProof` onto a provider. It needs `decodeBase58` and the Ed25519 multikey decoding split out of `atproto-multikey.ts`, so that file's remaining `node:crypto` import (for the ATProto curves) is not pulled in. The raw 32-byte key can be wrapped in an SPKI prefix and passed as `{ format: "spki" }`.
2. The `KeyObject` type import is gone from the portable declarations (see above). The root still has it in `atproto-multikey`.
3. Decide between options C and D for the ATProto verifiers.

## Tests

- `tests/crypto-provider.test.ts`: the JWK limits on both sides, PEM strictness, the timeout helper, known-answer vectors per algorithm and provider, tampering, wrong key and algorithm, key description parity, private and malformed key refusal with no key text in errors, secp256k1 on Node and its refusal on Web Crypto, snapshots while an import or verify is pending, and the guard against throwing, rejecting and junk-returning providers.
- `tests/recommendation-http-message-signature-provider.test.ts`: the same vectors as the existing HTTP suite through the default, Node and Web Crypto providers with identical results, the same refusals on each, broken providers failing closed in both standards, and the policy and resolver object read before the first await.
- `tests/runtime-sync-crypto.test.ts`: the sync SHA-256, its native and portable paths, UTF-8 edge cases, and the migrated digests keeping their exact values.
- `tests/runtime-crypto-import-graph.test.ts`: the static import-graph check above.
- `tests/portable-subpaths.test.ts`: the same kind of check for the two subpaths, plus identity with the root exports.
- `tests/bytes.test.ts`: the byte helpers against `Buffer`.

Each guard in the provider, the Node and Web Crypto providers and the HTTP verifier was removed once and the suites were run to see at least one test fail; guards that survived got a test and were checked again. The edit list was 25 mutations, all caught in the end.

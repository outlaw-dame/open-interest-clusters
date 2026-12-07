# Runtime neutrality

This page started as an audit of the "runtime-neutral" claim at 0.4.0 (`origin/main` 23f3c70) and now also records what changed afterwards. The first half describes the package as it is today and what was measured on it. The second half, from [Baseline audit](#baseline-audit-040-at-23f3c70), is the original audit with its original numbers, kept so the before and after can be compared. Numbers in the first half were re-run on the current tree.

## Where things stand

- The package root still cannot be bundled for a browser or for `platform=neutral`. esbuild 0.28.2 reports 13 unresolved Node imports in 11 files, down from 24 at the baseline.
- Two new subpaths can be bundled: `@memory/open-interest-clusters/portable` and `@memory/open-interest-clusters/crypto-provider`. The root and its exports are unchanged.
- A small consumer that imports from both subpaths bundles for `browser` and `neutral` with no errors and no `node:` imports.
- On Node 20.11 to 20.15 `process.getBuiltinModule` does not exist (it arrived in 20.16 and 22.3), so the synchronous SHA-256 helpers use the plain JavaScript implementation there. See [`crypto-provider.md`](crypto-provider.md#node-2011-to-2015-hash-more-slowly).
- That is a bundling result plus a run under Bun 1.2.14. Nothing here was run in a real browser, a Worker or Deno.

## Importing the portable parts

```ts
import {
  createInMemoryRecommendationProfileStore,
  normalizeRecommendationInterestSignal,
  hybridScore,
  verifyRecommendationHttpMessageSignature
} from "@memory/open-interest-clusters/portable";

import { createWebCryptoProvider, sha256Bytes } from "@memory/open-interest-clusters/crypto-provider";
```

Every name on a subpath is the same binding the root exports (the tests check identity), so mixing root and subpath imports in one app is fine. The subpath entry files contain only explicit named re-exports, no `export *`.

| Subpath | Runtime exports | Named exports (types included) | Built file |
| --- | --- | --- | --- |
| `./portable` | 186 | 401 (215 are types) | `dist/src/portable.js` |
| `./crypto-provider` | 9 | 18 (9 are types) | `dist/src/crypto-provider-entry.js` |
| `.` (root, for comparison) | 595 | not counted | `dist/src/index.js` |

`./crypto-provider` exports `CryptoProviderError`, `guardCryptoProvider`, `createWebCryptoProvider`, `bytesToHex`, `sha256Bytes`, `sha256Hex`, `sha256HexAsync`, `sha256Fingerprint` and `sha256FingerprintAsync`, plus types.

`./portable` covers:

- interest signals, the catalog and the global catalog (the profile store and onboarding are not usable without them);
- onboarding seed, bootstrap, first-session orchestration and cold-start generation and scoring input;
- the profile store, its persistence helpers, state placement policy and storage authority;
- consent and consent enforcement;
- candidate domain, candidate eligibility and account recommendation eligibility;
- scoring: bandit, context, contextual store, hybrid, multi-objective, reward normalization and session (not the feedback file store);
- serving candidates and structured explanations;
- the onboarding lifecycle, candidate event store and device record store;
- evidence attestation and curated account set change diff;
- HTTP message signature verification (RFC 9421 and draft-cavage) on an injectable crypto provider;
- the crypto provider interface, the Web Crypto provider and the hash helpers.

Left off both subpaths on purpose: `createNodeCryptoProvider` and `resolveDefaultCryptoProvider` (Node specific, even though they bundle), and everything in [What stays Node-only](#what-stays-node-only).

### What changed in the source to make this possible

All of it is behavior preserving and covered by tests. Existing assertions were kept as they were. Two existing test files were touched only to move the shared crawler into a helper (`tests/runtime-crypto-import-graph.test.ts`) and to add the `subpaths` key to the API surface fixture (`tests/public-api-surface.test.ts`).

- `node:timers/promises` is gone from `src/`. `src/utils/abortable-sleep.ts` replaces it with a `setTimeout` based sleep that rejects with the same error shape (`name`, `code: "ABORT_ERR"`, `cause`), clears its timer and removes its listener. The tests compare the shape against Node's own.
- `Buffer` is gone from `http-structured-fields`, `http-message-signature` and `evidence-attestation`. `src/runtime/bytes.ts` has `utf8Bytes`, `bytesToBase64`, `base64ToBytes` and `bytesEqual`. The base64 decoder is deliberately as lenient as `Buffer.from(x, "base64")`, and was fuzzed against it. Callers that validate strictly still do, before decoding.
- `node:crypto` is not imported statically by any file on the subpaths. See the next section for the two places the string still appears.

### How the guard works

`tests/portable-subpaths.test.ts` follows the static imports of each subpath's compiled entry and fails on any `node:` or bare builtin specifier, on `Buffer`, `process`, `require`, `__dirname`, `__filename` or `module.exports` in code (comments, strings and regexes are skipped, template expressions are not), on `export *` in an entry file, and on any name that the root does not also export. Two files, `runtime/sync-crypto.js` and `runtime/crypto-provider-node.js`, may read `globalThis.process` to look for `getBuiltinModule`, and a test checks that this allowlist matches the files actually reached. Breaking the rule once in `consent.ts` (a `node:crypto` import) and once in `scoring/hybrid.ts` (a `Buffer.from`) made the matching tests fail. `scripts/verify-package-entrypoints.mjs` now also checks every object-form `exports` entry, and in full mode imports each one and fails if it exports nothing.

## Measured results

Environment: Node v22.23.4, esbuild 0.28.2 in a scratch directory outside the repository (not in `package.json` or the lockfile, not committed), Bun 1.2.14. Deno is not installed, so nothing ran under Deno.

### The root, still not bundlable

```sh
esbuild dist/src/index.js --bundle --platform=browser --format=esm --outfile=out.js
esbuild dist/src/index.js --bundle --platform=neutral --format=esm --outfile=out.js
```

Both fail with 13 errors in 11 files:

| Unresolved import | Importing modules (under `dist/src/`) |
| --- | --- |
| `node:crypto` (4) | `recommendation/atproto-label-verification`, `atproto-multikey`, `atproto-repo-core`, `object-integrity-proof` |
| `node:fs/promises` (4) | `loaders/dataset-loader`, `embedding/serialization`, `entities/cache`, `scoring/feedback-store` |
| `node:path` (2) | `embedding/serialization`, `graph/serialization` |
| `fs/promises` (1) | `graph/serialization` |
| `node:url` (1) | `recommendation/protocol-source-contexts` |
| `node:module` (1) | `validation/validator` |

With `--platform=node --metafile`, the root graph has 200 modules and 33 of them (those 11 files and the root `index` included) are or reach one of those 11 files. The 13 errors are the same set on both platforms.

### A consumer of the subpaths

The package was packed into a tarball with `pnpm pack`, the tarball was added to a scratch project as a `file:` dependency and installed with `npm install`, and a 40-line `app.ts` imported the profile store, `normalizeRecommendationInterestSignal`, `hybridScore`, `sha256Bytes`, `bytesToHex`, `createWebCryptoProvider` and `verifyRecommendationHttpMessageSignature` from the two subpaths.

```sh
esbuild app.ts --bundle --platform=browser --format=esm --outfile=bundle.browser.mjs
esbuild app.ts --bundle --platform=neutral --format=esm --outfile=bundle.neutral.mjs
```

| Check | Result |
| --- | --- |
| Node ESM import of `.`, `./portable`, `./crypto-provider` | 595, 186 and 9 runtime exports |
| esbuild `browser` | no errors, 153,663 bytes (150.1 kb), unminified |
| esbuild `neutral` | no errors, 153,663 bytes (150.1 kb), unminified |
| `node:` imports or `require(` in either bundle | none |
| the text `node:crypto` in either bundle | twice, see below |
| Bun 1.2.14 running the browser bundle, the neutral bundle and the Node run | identical output |

An earlier run of the same bundle reported 153,671 bytes; the 8 byte difference came from reinstalling the scratch project, and the figure above is from the latest run.

The two remaining `node:crypto` strings are the `getBuiltinModule("node:crypto")` probe and a constant used by a dynamic `import()` with a non-literal specifier, both in the Node provider that the HTTP verifier reaches when no `cryptoProvider` is passed. A bundler cannot follow either, and with a provider passed they never run. They are strings, not imports.

What the Bun run did: SHA-256 of `abc` gave `ba7816bf...15ad`, the profile store accepted one signal and held one entry, `hybridScore` gave 10.315 and 2, the RFC 9421 Ed25519 vector `sig-b26` verified through `createWebCryptoProvider`, and the same message with a changed method was refused as `signature_mismatch`.

### TypeScript consumers

`RecommendationHttpSignatureResolvedKey.key` used to be typed with Node's `KeyObject`, which left `import type { KeyObject } from "node:crypto"` in `http-message-signature.d.ts`. With no `@types/node` and `skipLibCheck: false`, `tsc` failed on that line with TS2307. The key is now `RecommendationHttpSignatureKeyObjectLike | string | Record<string, unknown>`, where the interface is just `{ readonly type: string; readonly asymmetricKeyType?: string | undefined }`. A real `KeyObject` is assignable to it, so callers that pass one still compile. This only widens an input type.

The interface is for source compatibility, not a promise about what runs. At run time only an object the crypto provider recognises as its own key is used as a key object (for the Node provider, a genuine `KeyObject` instance). A plain `{ type: "public" }` type-checks and is then read as a JWK and refused as `invalid_key`, on every provider. `tests/recommendation-http-message-signature-provider.test.ts` covers that.

What was measured, from the `pnpm pack` tarball installed in a directory outside the repo, TypeScript 5, `strict`, `skipLibCheck: false`, `"types": []` and no `@types/node` installed:

- A file importing `./portable` and `./crypto-provider` (the HTTP verifier types, `createWebCryptoProvider`, `guardCryptoProvider`) compiles with no errors under `moduleResolution` `NodeNext` and `Bundler`.
- Importing a type from the package root, with the same settings, still fails: `atproto-multikey.d.ts(1,32): error TS2307: Cannot find module 'node:crypto'`. `importAtprotoMultikey` and `importEd25519Multikey` return a `KeyObject`, which is an output type and cannot be made structural without breaking callers. The root needs `@types/node` (or `skipLibCheck: true`).
- The root compiles with `@types/node` installed.

`tests/portable-subpaths.test.ts` now also walks the `.d.ts` files reachable from each subpath and fails on a `node:` import, a `NodeJS.` name, a `Buffer` name or `KeyObject`.

## What stays Node-only

These are not on either subpath, and importing them still needs Node (or Bun, which supplies the `node:*` modules).

| Modules | Why |
| --- | --- |
| `protocol-source-contexts`, `fediverse-eligibility-evidence`, and what imports them (`activitypods-*`, `activitypub-public-outbox-source-adapter`, `canonical-source-adapter`, `legacy-fediverse-follow-packs`, `mastodon-timeline-source-adapter`, `protocol-source-adapters`, `protocol-source-normalizers`, `protocol-provider-source-adapters`, `protocol-source-provider-records`) | `node:url` `domainToASCII`. `new URL(...).hostname` is not a drop-in: `domainToASCII` returns an empty string on invalid input, the URL class throws or rewrites. This sits on an untrusted-hostname path, so it is left alone until a vector test shows identical results. |
| `atproto-label-verification`, `atproto-multikey`, `atproto-repo-core`, `object-integrity-proof`, and what depends on them (firehose, repo and proof attestation, DID resolution) | Synchronous signature verification with `node:crypto` `KeyObject`, `createHash` and `verify`, and `Buffer`. Moving them to the provider means async APIs, and secp256k1 has no Web Crypto support. See [`crypto-provider.md`](crypto-provider.md). |
| `dataset-loader`, `remote-loader`, `embedding/serialization`, `entities/cache`, `graph/serialization`, `scoring/feedback-store`, `workers/semantic-refresh` | File system or path work, Node by nature. |
| `validation/validator` | `createRequire` and schema compilation at import time. |
| `src/index.ts` (the root) | It re-exports all of the above. |

## Bundling is not running in a browser

Everything above shows that esbuild can resolve the code and that Bun runs the result. It does not show the code works in a browser. No browser engine, Web Worker or Deno was used. Web Crypto support for Ed25519 and for each ECDSA and RSA scheme differs by engine and version and was not checked outside Node and Bun. The Web Crypto provider is tested on Node 22 only.

## Baseline audit (0.4.0 at 23f3c70)

The rest of this page is the original audit, unchanged except where noted. Its counts describe the 0.4.0 tree, not the current one. "This change" below means that first audit, which only edited documentation.

### What was measured and how

Environment: Node v22.23.4, esbuild 0.28.2 installed in a scratch directory outside the repository (never added to `package.json` or the lockfile), Bun 1.2.14. Deno is not installed in this environment, so nothing was run under Deno. The package was built with `pnpm build` first so the esbuild runs read the real `dist/` output.

### Bundling the root entrypoint

```sh
esbuild dist/src/index.js --bundle --platform=browser --format=esm --outfile=out.js
esbuild dist/src/index.js --bundle --platform=neutral --format=esm --outfile=out.js
```

Both runs exit with status 1 and report the same 24 errors:

| Unresolved import | Count | Importing modules (under `dist/src/`) |
| --- | --- | --- |
| `node:crypto` | 11 | `signals/activitypub`, `embedding/refresh`, `recommendation/candidate-event-store`, `evidence-attestation`, `atproto-multikey`, `atproto-label-verification`, `http-message-signature`, `object-integrity-proof`, `atproto-dag-cbor`, `atproto-repo-core`, `atproto-repo-verification` |
| `node:timers/promises` | 4 | `utils/retry-policy`, `fetch/public-json-fetcher`, `adapters/pgvector/provider`, `entities/wikidata-graph-resolver` |
| `node:fs/promises` | 4 | `loaders/dataset-loader`, `embedding/serialization`, `entities/cache`, `scoring/feedback-store` |
| `node:path` | 2 | `embedding/serialization`, `graph/serialization` |
| `node:url` | 1 | `recommendation/protocol-source-contexts` |
| `node:module` | 1 | `validation/validator` |
| `fs/promises` (no `node:` prefix) | 1 | `graph/serialization` |

`platform=neutral` does not help because esbuild has no built-in knowledge of Node modules on that platform either. Marking these as `--external` would silence the errors but not fix anything: the bundle would then throw at import time in a browser.

### Which modules are affected

A second esbuild run with `--platform=node --metafile` listed the full import graph from the root. It contains 192 modules under `dist/src/`. Walking the graph:

- 136 modules reach no Node-only import.
- 56 modules reach at least one. That count includes the root `index` module, which only re-exports.

`recommendation/fediverse-eligibility-evidence` (imports `node:timers/promises` and `node:url`) and `fetch/remote-dataset` are in `dist/` but not reachable from the root, because nothing re-exports them.

### Importing named exports from the root, with tree shaking

To test whether a browser app that only wants a few functions could get away with it, I bundled this entry (profile store, local preference profile, hybrid scoring) against the root:

```js
import { createInMemoryRecommendationProfileStore, createLocalPreferenceProfile, hybridScore }
  from ".../dist/src/index.js";
```

Result: the same 24 errors under both `platform=browser` and `platform=neutral`. Module resolution runs before tree shaking, so unused exports still break the build. Bundling the same entry with `--platform=node --minify` and checking the output shows the one import that survives shaking is `node:module`. `validation/validator` compiles the JSON schema at module load (`createRequire(import.meta.url)`, then `ajv.compile`), so importing the root always executes it.

### Importing the clean modules directly

```js
import { createInMemoryRecommendationProfileStore } from ".../dist/src/recommendation/profile-store.js";
import { createLocalPreferenceProfile } from ".../dist/src/local-preferences/profile.js";
import { hybridScore } from ".../dist/src/scoring/hybrid.js";
```

`platform=browser` and `platform=neutral` both succeed: 31.1 kb unminified, 15.3 kb minified. This proves the clean modules are portable at the import level. It does not prove they run in a browser, because I did not execute the bundle in a browser engine. It also uses deep `dist/` paths that the package `exports` map forbids for real consumers (see below).

### Running the built package in another runtime

```sh
bun _bunt.mjs   # import * as m from "./dist/src/index.js"
```

Bun 1.2.14 runs and loads the root with 588 exports, the same count Node reports. This shows the package is not tied to Node's exact process. It does not show Node-independence: Bun implements `node:crypto`, `node:fs/promises`, `node:module` and the rest, so a successful Bun run says nothing about browsers, Workers, or Deno. Deno is not installed here, so there is no Deno result. I did not run a Web Worker or browser engine check.

## Findings

### Node-only imports in `src/`

"Root" means reachable from the package root entrypoint. Sync/async describes how the module consumes the Node API.

| Module | Node API | Root | Class | Sync or async |
| --- | --- | --- | --- | --- |
| `embedding/refresh.ts` | `crypto.createHash` | yes | avoidable | sync (`hashEmbeddingText` returns a string) |
| `signals/activitypub.ts` | `crypto.randomUUID` | yes | avoidable | sync |
| `recommendation/candidate-event-store.ts` | `crypto.randomUUID` | yes | avoidable | sync |
| `recommendation/evidence-attestation.ts` | `createHash`, `timingSafeEqual`, `Buffer` | yes | avoidable | sync |
| `recommendation/atproto-dag-cbor.ts` | `createHash`, `Buffer` | yes | avoidable | sync |
| `recommendation/atproto-repo-verification.ts` | `createHash` | yes | avoidable | sync (`verifyRecommendationAtprotoRepo`) |
| `recommendation/atproto-repo-core.ts` | `createHash`, `verify`, `Buffer` | yes | partly avoidable (hash) / needs a verifier (signature) | sync |
| `recommendation/atproto-label-verification.ts` | `verify`, `Buffer` | yes | needs a verifier | sync (`verifyRecommendationAtprotoLabelSignature`) |
| `recommendation/atproto-multikey.ts` | `createPublicKey`, `Buffer` | yes | needs a verifier | sync |
| `recommendation/object-integrity-proof.ts` | `createHash`, `verify`, `Buffer` | yes | partly avoidable / needs a verifier | async public API |
| `recommendation/http-message-signature.ts` | `createHash`, `createPublicKey`, `verify`, `timingSafeEqual`, `constants`, `Buffer` | yes | partly avoidable / needs a verifier | async public API |
| `utils/retry-policy.ts` | `timers/promises.setTimeout` | yes | avoidable | async |
| `fetch/public-json-fetcher.ts` | `timers/promises.setTimeout` | yes | avoidable | async |
| `adapters/pgvector/provider.ts` | `timers/promises.setTimeout` | yes | avoidable | async |
| `entities/wikidata-graph-resolver.ts` | `timers/promises.setTimeout` | yes | avoidable | async |
| `recommendation/fediverse-eligibility-evidence.ts` | `timers/promises.setTimeout`, `url.domainToASCII` | no | avoidable | async |
| `recommendation/protocol-source-contexts.ts` | `url.domainToASCII` | yes | avoidable (`new URL(...).hostname` or `URL.domainToASCII` are not equivalent, see notes) | sync |
| `loaders/dataset-loader.ts` | `fs/promises.readFile` | yes | legitimately Node-only | async |
| `embedding/serialization.ts` | `fs/promises`, `path`, `process.pid` | yes | legitimately Node-only | async |
| `entities/cache.ts` | `fs/promises` | yes | legitimately Node-only | async |
| `scoring/feedback-store.ts` | `fs/promises` | yes | legitimately Node-only | async |
| `graph/serialization.ts` | `fs/promises` (no `node:` prefix), `path` | yes | legitimately Node-only | async |
| `validation/validator.ts` | `module.createRequire`, `import.meta.url` | yes | avoidable | sync, runs at import time |

That is 23 files, 22 reachable from the root. Not counted: `scripts/` and `tests/`, which are allowed to use Node.

### Node globals in `src/`

- `Buffer` is used in 10 files: `atproto-dag-cbor`, `atproto-label-verification`, `atproto-mst-inversion`, `atproto-multikey`, `atproto-repo-core`, `atproto-repo-proof`, `evidence-attestation`, `http-message-signature`, `http-structured-fields`, `object-integrity-proof`. Uses are base64/hex/utf8 conversion, `Buffer.equals`, `Buffer.concat`, and `Buffer.byteLength`. All have a `Uint8Array` or `TextEncoder` equivalent. `http-structured-fields` is the one file with no `node:` import that still depends on the global, so the import-graph measurement above does not catch it. It would throw `ReferenceError` the first time it decodes a byte sequence in a browser.
- `process` is used once, `process.pid` in `embedding/serialization.ts`, which is a file-writing helper that is Node-only anyway. There is no `process.env` use, no `__dirname`, and no `require()` outside `validation/validator.ts`.
- `globalThis.crypto.subtle` is used in `runtime/hash.ts`, and only with a fallback (below).

### What `runtime/hash.ts` actually is

`runtime/hash.ts` is sometimes described as WebCrypto-based. That is only partly right. The file contains a pure JavaScript SHA-256. `sha256Hex` (sync) always uses it. `sha256HexAsync` calls `globalThis.crypto.subtle.digest` when present and falls back to the same pure JavaScript code. It is portable and 15 files use its helpers, but 11 other files still call `node:crypto` directly for SHA-256, random UUIDs, or signature verification. The hash and UUID uses could use `runtime/hash.ts` and `globalThis.crypto` instead. That is the drift this audit found.

### Why `exports` makes this worse

At 0.4.0 `package.json` exposed `.` for code and three data/schema files. There were no code subpaths, so there was no way to import only the portable part. The `./portable` and `./crypto-provider` subpaths added afterwards fix that. `scripts/verify-package-entrypoints.mjs` then only checked that `main`, `types`, and `exports['.']` point at files and then does `await import(...)` of the root in Node. It cannot detect a portability regression.

## Needs for a local-first browser app

| Capability | Main exports | Pulls Node-only code from the root? |
| --- | --- | --- |
| Local preference profile, decay, serialization, explanations | `local-preferences/*` | Clean when imported alone. |
| Profile store | `createInMemoryRecommendationProfileStore` (`recommendation/profile-store`) | Clean. |
| Profile persistence | `recommendation/profile-store-persistence*` | Clean (storage is injected). |
| Scoring | `scoring/hybrid`, `bandit`, `context`, `session`, `multi-objective`, `reward-normalization`, `contextual-store` | Clean. |
| Scoring feedback persistence | `scoring/feedback-store` | `node:fs/promises`. File store, server-side by design. |
| Cold start and first session | `cold-start-candidate-generation`, `first-session-orchestrator`, `onboarding-profile-seed`, `onboarding-profile-bootstrap` | Clean. |
| Onboarding lifecycle | `createRecommendationOnboardingLifecycle` | `node:timers/promises` (via `retry-policy`) and `node:crypto` (via `candidate-event-store` and `evidence-attestation`). |
| Device record store | `recommendation/device-record-store` | `node:crypto` via `candidate-event-store`. |
| Proofs and attestations | `evidence-attestation`, `proof-registry`, `proof-attestation`, `object-integrity-proof`, `http-message-signature`, `atproto-*` verification | `node:crypto`, `Buffer`. |
| Dataset validation and loading | `validateDataset`, `loadDataset` | `node:module`, `node:fs/promises`. |

So the capabilities a local-first browser app needs most (profile, scoring, seeding, cold start) are portable in code, and the lifecycle and proof pieces are not. All of it is blocked at the package boundary because the single root entrypoint imports everything.

Notes on the avoidable cases:

- SHA-256 and UUID: `runtime/hash.ts` already provides a sync SHA-256. `globalThis.crypto.randomUUID()` exists in Node 19+ and in secure-context browsers.
- Timers: a `setTimeout` promise with `AbortSignal` handling is easy to write; `retry-policy` already contains the cancellation contract. The portable version must keep today's abort semantics.
- `domainToASCII`: the global `URL` class in browsers gives punycode through `new URL("https://" + host).hostname`, but it accepts and rewrites more inputs than `domainToASCII` (which returns an empty string for invalid input). A swap needs tests that compare both on the existing test vectors before it is trusted.
- Signature verification: Ed25519, ECDSA P-256 and RSA are available in WebCrypto but only asynchronously. secp256k1 (used by ATProto keys) is not available in WebCrypto at all. Several public verifiers (`verifyRecommendationAtprotoRepo`, `verifyRecommendationAtprotoLabelSignature`) are synchronous, so a WebCrypto port is a breaking API change for them, and secp256k1 would need either a new dependency or an in-house implementation.

## Claim versus reality

Before this change, the only runtime statement in `docs/canonical-status.md` was: "The core remains protocol-neutral, runtime-neutral, deny-by-default, and infrastructure-neutral." Measured result: the published package runs on Node and on Bun, which provides `node:*` modules. It does not bundle or load without `node:*` modules. The statement has been replaced with a version that says what is true (see that file). `docs/reference-architecture.md`, `docs/adapter-contributor-guide.md` and `docs/deployment-profiles.md` contain the same phrase as a design goal and were left as they are, since they describe intent for adapters rather than the current package.

## Options

1. **Document only.** Keep the code as is and state that the package targets Node 20+ (and Bun). Costs nothing and is now accurate. Does nothing for browser apps.
2. **Add a portable subpath.** Add an `exports` entry (for example `./local-first`) that re-exports only the clean modules, and mark the rest as Node-targeted. This unblocks browser apps without touching any verification code. Needs a decision about which symbols belong in the subset and a test that bundles it with `platform=neutral` in CI.
3. **Remove the avoidable Node imports.** Use `runtime/hash.ts` instead of `createHash`, `globalThis.crypto.randomUUID`, `Uint8Array` helpers instead of `Buffer`, a portable sleep, and lazy or injected schema validation. About 15 files, mostly mechanical, and no public API change except where a sync function would have to become async (not needed for hashing, since the sync helper exists).
4. **Make signature verification injectable or WebCrypto-based.** The hard part: sync public APIs, secp256k1, RSA-PSS with a 64 byte salt, and `createPublicKey` from JWK all behave differently outside Node. Likely breaking and needs its own design.

## Recommendation

This was the recommendation of the first audit. Option 1 was done in that change. Options 2 and 3 were done afterwards, in part (see the first half of this page). Option 4 was not done.

Original text: do option 1 now (this change). Then do option 3 for the hashing, UUID, `Buffer` and timer cases, since they are mechanical, covered by existing tests, and remove most of the 24 errors. Then add option 2 with a CI check that bundles the subpath for `platform=neutral`, so the portability claim is tested and cannot drift again. Leave option 4 for a separate design; until then, document that proof verification needs a Node-compatible runtime.

Do not re-introduce the phrase "runtime-neutral" for the whole package until a CI bundle check for the root or the documented subpath passes.

## Reproducing

```sh
pnpm build
mkdir -p /tmp/scratch-esbuild && cd /tmp/scratch-esbuild && npm init -y && npm i esbuild
./node_modules/.bin/esbuild <repo>/dist/src/index.js --bundle --platform=browser --format=esm --outfile=out.js
./node_modules/.bin/esbuild <repo>/dist/src/index.js --bundle --platform=neutral --format=esm --outfile=out.js
./node_modules/.bin/esbuild <repo>/dist/src/index.js --bundle --platform=node --format=esm --outfile=out.js --metafile=meta.json
```

Walk `meta.json` for `node:*` imports to get the reachability counts above.

# Runtime neutrality audit

This audit checks the repository's "runtime-neutral" claim against what the built package actually does. It covers the 0.4.0 tree at `origin/main` 23f3c70. No source files were changed. Everything below was measured on that tree unless it is marked as a reading of the code.

> **Update.** The figures in this audit are a snapshot of `origin/main` 23f3c70 and are kept as they were. The crypto provider work (see [crypto-provider.md](crypto-provider.md)) has moved them: on `origin/main` 704a93e plus the audit fixes that followed it, the same two esbuild commands report 17 unresolved imports for both `platform=browser` and `platform=neutral` (24 before), 4 of them `node:crypto` (11 before). The other 13 are `node:fs/promises` (4), `node:timers/promises` (4), `node:path` (2), `fs/promises` (1), `node:module` (1) and `node:url` (1). Measured with esbuild 0.25.12 installed in a scratch directory outside the repository, against a fresh `pnpm build`.

## Summary

- The package root (`@memory/open-interest-clusters`, `./dist/src/index.js`) cannot be bundled for a browser or any non-Node target. A browser bundle of the root fails with 24 unresolved Node imports, and so does a `platform=neutral` bundle.
- 23 files under `src/` import Node-only modules. 22 of them are reachable from the root entrypoint. 56 of the 192 modules in the root's import graph (the root `index` module included) reach a Node-only import, directly or through another module.
- The local-first core (profile store, local preference profile, hybrid scoring, bandit, session scoring) is clean when imported module by module. The onboarding lifecycle, device record store, proof registry, proof attestation, and everything that verifies signatures are not.
- The package `exports` map exposes only `.` for code, so a consumer cannot import the clean modules directly. That makes the clean subset unreachable in practice.
- The claim in `docs/canonical-status.md` that the core is "runtime-neutral" was false for the shipped package. It has been rewritten (see [Claim versus reality](#claim-versus-reality)).

## What was measured and how

Environment: Node v22.23.4, esbuild 0.28.2 installed in a scratch directory outside the repository (`/tmp/scratch-esbuild`, never added to `package.json` or the lockfile), Bun 1.2.14. Deno is not installed in this environment, so nothing was run under Deno. The package was built with `pnpm build` first so the esbuild runs read the real `dist/` output.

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

`package.json` exposes `.` for code and three data/schema files. There are no code subpaths, so there is no way to import only the portable part. `scripts/verify-package-entrypoints.mjs` checks that `main`, `types`, and `exports['.']` point at files and then does `await import(...)` of the root in Node. It cannot detect a portability regression.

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

Do option 1 now (this change). Then do option 3 for the hashing, UUID, `Buffer` and timer cases, since they are mechanical, covered by existing tests, and remove most of the 24 errors. Then add option 2 with a CI check that bundles the subpath for `platform=neutral`, so the portability claim is tested and cannot drift again. Leave option 4 for a separate design; until then, document that proof verification needs a Node-compatible runtime.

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

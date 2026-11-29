# Legacy Linked Data Signatures and `eddsa-rdfc-2022`: is either worth supporting?

[`proof-verification.md`](proof-verification.md) lists two things as not done: Mastodon-style Linked Data Signatures (`RsaSignature2017`) and the `eddsa-rdfc-2022` cryptosuite. Both need JSON-LD processing and RDF canonicalization. This page works out who actually needs them, what verifying them would take, and whether this project should build it. Nothing here is code, and nothing was built.

**Short answer.** Do not build it now. Neither format is something this project has a concrete use for today. Write down the triggers (below) and build it as a separate, optional entrypoint if one of them happens. If it is built, it should be offline-only: a fixed set of bundled JSON-LD contexts, no remote context loading, and limits on canonicalization work.

Everything below was read in this session unless it says otherwise. Where I could not check something, I say so.

## What exists today

The package verifies HTTP message signatures, `eddsa-jcs-2022` object proofs, one ATProto repo record, and builds attestations from those results. All of it uses `node:crypto` only. The runtime dependencies are `ajv` and `ajv-formats` and nothing else (`package.json`, version 0.4.0). The package has one code entrypoint, `.`, and the verifiers take keys from a caller-supplied resolver and never fetch anything.

## Who emits what

### `eddsa-jcs-2022` (JSON Canonicalization Scheme)

This is the suite the fediverse picked. [FEP-8b32](https://codeberg.org/fediverse/fep/raw/branch/main/fep/8b32/fep-8b32.md) (a draft when I read it, on the `main` branch) recommends `eddsa-jcs-2022` with a `DataIntegrityProof` and `proofPurpose: assertionMethod`. Its implementation list names Mitra, Vervis, Streams, Hubzilla, Fedify, apsig, tootik, Gush!, squidcity and Mastodon (verification only).

- Mastodon: [PR 39530](https://github.com/mastodon/mastodon/pull/39530) adds verification only. The author's argument for JCS is that it avoids "all of the JSON-LD pitfalls and expenses". The [Mastodon federation notes](https://raw.githubusercontent.com/mastodon/mastodon/main/FEDERATION.md) say 4.7 verifies `eddsa-jcs-2022` proofs but "we do not emit any Object Integrity Proof". The [security docs](https://docs.joinmastodon.org/spec/security/) (page dated July 20, 2026 when I read it) mark 4.7.0 as unreleased.
- Mitra: its [FEDERATION.md](https://codeberg.org/silverpill/mitra/raw/branch/main/FEDERATION.md) says it signs outgoing activities with `eddsa-jcs-2022`, and also accepts a variant called `jcs-eddsa-2022` that skips context injection.
- Fedify: its [send documentation](https://raw.githubusercontent.com/fedify-dev/fedify/main/docs/manual/send.md) says it creates object integrity proofs for Ed25519 keys (since 0.10.0).

### `eddsa-rdfc-2022` (RDF Dataset Canonicalization)

I found no fediverse implementation that emits it. FEP-8b32 does not require it. I searched the FEP text, Mitra's and Mastodon's federation notes, and Fedify's send docs and its 700 KB changelog for "rdfc" and found no match. That is not a survey. I did not look at Hubzilla, Streams, Vervis, tootik, apsig or GoToSocial in any depth (GoToSocial's federation doc URL I guessed returned 404), so "I found none" is the honest claim, not "none exist".

The suite is real and standardized. The W3C [Data Integrity EdDSA Cryptosuites v1.0](https://www.w3.org/TR/vc-di-eddsa/) defines both `eddsa-rdfc-2022` and `eddsa-jcs-2022`. The copy served at that URL when I fetched it cites other Recommendations dated 15 May 2025, which is how I'm dating it. I did not find its own publication date in the text I parsed. The proof is a `DataIntegrityProof` whose `proofValue` is a multibase base58-btc detached EdDSA signature. The place where `eddsa-rdfc-2022` is actually used is the Verifiable Credentials world, where documents already carry JSON-LD contexts and tooling already does RDF canonicalization. I did not read the implementation report, so I can't say who emits it there.

### Legacy Linked Data Signatures 1.0 (`RsaSignature2017`)

Mastodon still sends and verifies these. Mastodon's own docs describe their implementation as outdated, say LD Signatures 1.0 was superseded by Verifiable Credential Data Integrity, and say "it is not advised to implement support for LD Signatures". They also say LD Signatures are not widely used inside Mastodon and are used in two cases:

1. A self-destruct sequence that sends `Delete` activities to every known peer. HTTP signatures are unavailable then because the server no longer hosts the actor. Receivers check the signature against the actor key they cached earlier.
2. Activities received from a relay. A relay forwards a public activity with its LD signature so subscribers don't have to refetch it from the origin.

### Update after Mastodon 5.0

Re-read on the day of this change. Mastodon's `FEDERATION.md` on `main` says Mastodon 5.0 still accepts and sends `RsaSignature2017` Linked Data Signatures (the table lists "inbound and outbound" for every version from 4.4.0 through 5.0.0). The same table lists top-level FEP-8b32 proofs as inbound only, and the FEP section says Mastodon does not emit any Object Integrity Proof.

The v5.0.0-rc.1 release notes add "forwarding of activities with FEP-8b32 Object Integrity Proofs" (#41856). I read that from the release notes only. I did not read the code, so I don't know which activities are forwarded, whether a forwarded activity keeps its LD signature alongside the proof, or whether Mastodon signs anything itself. Also in rc.1: creator controls for relays (#41636), and relay setup by fediverse handle with bidirectional or broadcast-only modes.

What that changes here:

- Trigger 2 below ("a relay source is added") is more plausible than before, because 5.0 makes relays a first-class, user-visible feature and forwards proofs. Nothing in this repo reads relays today, so the trigger has not fired.
- Trigger 4 does not fire. Mastodon has not dropped LD signatures.
- Mastodon 5.0 also verifies `mldsa44-jcs-2024` proofs and `ml-dsa-44` HTTP signatures. Those are not LD signatures and are covered in [`proof-verification.md`](proof-verification.md#post-quantum-ml-dsa-44-not-supported).

The decision stays the same: do not build LD signature verification now. No adapter in this project needs to authenticate relayed or forwarded activities. The effort estimate and the open questions below are unchanged.

Release status: the [Mastodon releases page](https://github.com/mastodon/mastodon/releases) listed `v5.0.0-rc.2` as the newest pre-release, and `https://github.com/mastodon/mastodon/releases/tag/v5.0.0` returned 404 when I checked. So I could confirm the 5.0 release candidates and the 5.0 text in `FEDERATION.md` on `main`, but not a stable 5.0.0 release. Statements about "Mastodon 5.0" in these docs describe `main` and the release candidates.

Fedify [says](https://raw.githubusercontent.com/fedify-dev/fedify/main/docs/manual/send.md) it signs with LD Signatures when the actor has an RSA PKCS#1 v1.5 key, and that (as of the doc's own November 2024 note) the main implementations still rely on LD Signatures for portable activities. It recommends sending both an HTTP signature and an LD signature, and both an object integrity proof and an LD signature for new implementations.

What Mastodon's page does not say: the page's verification steps list "strip type, id, signatureValue" and then verify, and leave out canonicalization. My recollection is that Mastodon's real code canonicalizes with JSON-LD normalization (URDNA2015) before hashing. I did not read the Ruby source this session, so treat that as unverified.

### Behavior differences to know about

- FEP-8b32 says a top-level integrity proof takes precedence over the HTTP signature, and that the LD signature MUST be removed before the proof is verified when both are present. It says the proof must be created before the LD signature is added.
- Mastodon's docs say Mastodon currently prefers the LD signature and only tries the integrity proof if the LD signature is absent or does not verify. These rules cover different pairs (proof versus HTTP signature, proof versus LD signature), so they don't contradict each other. They do mean two implementations can disagree about which of two valid signatures decides trust.
- Mastodon's docs note that JCS is not preserved by JSON-LD expansion, compaction or framing. A proof made with JCS covers the exact JSON text structure. A document that gets re-compacted by an intermediary will stop verifying.

## What verification would require

### Legacy LD Signature (`RsaSignature2017`)

1. Read `signature.creator`, fetch the key it points to, check `type` is `RsaSignature2017`.
2. Build a signature options document (`creator`, `created`, and the security context) and canonicalize it as RDF.
3. Canonicalize the document minus `signature` as RDF.
4. Hash both, concatenate, and verify RSA PKCS#1 v1.5 over that.

Steps 2 and 3 mean JSON-LD expansion to RDF (`toRdf`) with a context loader, then canonicalization. The RSA verification itself is the easy part and `node:crypto` already does it. Note that `RsaSignature2017` predates the final security vocabulary, so the right context to inject is a historical one, and getting it byte-exact matters. I did not test any of this.

### `eddsa-rdfc-2022`

Same JSON-LD to RDF to canonical N-Quads path, then SHA-256 over the proof options and the document separately, concatenated, then Ed25519 (via `node:crypto`). Canonicalization uses RDFC-1.0 ([RDF Dataset Canonicalization](https://www.w3.org/TR/rdf-canon/), W3C Recommendation, 21 May 2024, cited from the vc-di-eddsa reference list, I did not read it directly). It is specified to detect poisoned datasets and abort.

### Can it be done without dependencies?

In principle yes, in practice not worth it. The two pieces are a JSON-LD 1.1 expansion (context processing, term definitions, scoped contexts, `@type` coercion, `@id` and `@vocab` resolution, `@graph`, language and datatype handling) and RDFC-1.0 (hashing blank nodes, including the n-degree hash for symmetric graphs). Both are large, subtle specs with test suites. Writing them here would mean maintaining a JSON-LD processor inside a library whose stated stance is no dependencies and no network. A subtle bug in the expansion step is a signature bypass, not a crash. A narrower variant is conceivable: process only documents that use a known fixed context set and reject everything else. That shrinks the expansion work but does not remove it, and every shortcut is a place for a verification mismatch against real implementations. I would not do it.

### With npm packages

Facts from the npm registry this session:

| Package | Version | Published | License | Node | Runtime deps | Unpacked size |
| --- | --- | --- | --- | --- | --- | --- |
| [`jsonld`](https://www.npmjs.com/package/jsonld) | 9.0.0 | 2025-11-21 | BSD-3-Clause | >=18 | `lru-cache` ^6, `canonicalize` ^2.1.0, `rdf-canonize` ^5.0.0, `@digitalbazaar/http-client` ^4.2.0 | about 2.08 MB, 35 files |
| [`rdf-canonize`](https://www.npmjs.com/package/rdf-canonize) | 5.0.0 | 2025-11-20 | BSD-3-Clause | >=18 | `setimmediate` ^1.0.5 | about 82 KB, 14 files |

Earlier `jsonld` releases: 8.3.3 (2024-12-21) and 8.3.2 (2023-12-06). Weekly downloads for 2026-11-21 to 2026-11-27: `jsonld` 411,248 and `rdf-canonize` 531,165. Both are maintained by Digital Bazaar, the group behind much of the JSON-LD and Data Integrity work.

- The jsonld.js [changelog](https://github.com/digitalbazaar/jsonld.js/blob/main/CHANGELOG.md) for 9.0.0 (2025-11-20) says the default canonicalization algorithm changed from URDNA2015 to RDFC-1.0, that the complexity controls `maxWorkFactor` and `maxDeepIterations` may need tuning, and that an `AbortSignal` option exists to cap resource use.
- `jsonld` depends on `@digitalbazaar/http-client`, so its default document loader does remote HTTP fetches. That is the exact behavior we would have to switch off, not rely on.
- Security record: the GitHub advisories API returned no advisories for the repository or for either package name, the OSV query returned empty for both, and GitHub shows "No security policy detected" for jsonld.js. An empty result is not evidence of safety. I did not check Snyk, and I did not read the issue tracker in depth. A search of open issues turned up many open context-processing correctness bugs (for example #593, #588, #586, #409, #406). Those are conformance bugs, not reported vulnerabilities, but in a signature verifier a disagreement with other implementations about what a document means is exactly the area that matters.
- `rdf-canonize` alone is small and enough for the canonicalization step. The JSON-LD expansion step is the only reason to pull in `jsonld`.

So a dependency-based version is feasible and well supported. Writing the expansion in-house is not recommended.

## Shape of an optional build

This follows how the package builds entrypoints today.

- `package.json` `exports` has `.`, `./schema`, `./datasets/global-v1` and one data file. A code subpath such as `./ld-signatures` would be added there. `scripts/verify-package-entrypoints.mjs` already loops over every non-`.` export and checks the target file exists, so it should accept a new subpath without changes. That differs from what `proof-verification.md` says about the `atproto-repo-full` proposal, which I did not correct here. I read the script but did not run it against a new export. It does not check peer dependency metadata or the import graph.
- `jsonld` and `rdf-canonize` would be `peerDependencies` with `peerDependenciesMeta.<name>.optional = true`, and also `devDependencies` so the build and tests can run. That changes `pnpm-lock.yaml`. `prepare` runs `pnpm build`, so type-checking the new files needs the packages' type declarations. I did not check whether `jsonld` ships types or relies on `@types/jsonld`.
- Core must never import it. A test should prove this, for example by walking the compiled import graph from `dist/src/index.js` and failing if it reaches the subpath or either package. The existing `tests/recommendation-onboarding-boundary.test.ts` shows the style of boundary tests already used here.
- The `files` field already ships `dist`, so nothing changes there.
- The loader: a `documentLoader` that serves a fixed, versioned set of contexts bundled in the package (ActivityStreams, the security vocabularies the signature formats use, and the Data Integrity context) and throws for any other URL. No remote loading, no redirects, no caching layer to poison. Any inline `@context` is rejected unless it is exactly one of the allowed values.
- Limits: RDFC-1.0 with explicit work-factor limits, an `AbortSignal` with a timeout, and a size cap on the document before processing.
- The result type would reuse the existing verifier shape (a frozen `{ verified, reason }`, no throwing) and could feed `createRecommendationProofAttestation` through the same registry.

## Value to this project

What verifying these signatures would buy:

- Authenticity of a relayed or forwarded copy of an activity when the only proof it carries is an LD signature. Without it, such a copy is `unverified`.
- Authenticity of a `Delete` sent during a server shutdown, where the origin is gone and cannot be refetched.
- Verification of `eddsa-rdfc-2022` proofs if a source that emits them is ever added.

What it would not buy:

- Most of what this library reads is public objects fetched from their origin over HTTPS. That gives origin binding already. A signature adds little to an object you fetched yourself from the right host, and the library's attestation model already labels such evidence as `https_origin` or `authenticated_fetch`.
- It would not tell you the key belongs to the identity you care about, that the content is true, or that it is current. The same caveats as in `proof-verification.md` apply.
- It would not help with the `eddsa-jcs-2022` proofs, which already work.

Today the library has no adapter that receives relayed activities, and the adapters drop signatures before events reach the lifecycle (see `proof-verification.md`, "The attestation default"). Supporting LD signatures would add a verifier nothing calls.

## Minimal threat model

Assume the document and its `signature` or `proof` are attacker-controlled up to the point where a signature check passes.

| Threat | How it works | Mitigation if built |
| --- | --- | --- |
| Unsigned-field injection | RDF canonicalization only covers triples. A property whose term is not defined in the active context is dropped during expansion, so it is not signed, yet a plain JSON consumer still reads it. An attacker adds or changes such a field in an otherwise valid signed document. | Compare the document the application will read with the verified RDF. Practically: reject any document that has a key the allowed contexts do not define, and hand the application only data derived from the verified form. This property is not available with JCS, which covers all keys. |
| Context injection or redefinition | An inline or remote `@context` redefines a term (for example maps `object` to something else) so the signed triples mean something different from the JSON the application reads. | Only accept `@context` values that exactly equal an allowed list. Reject inline context objects. Reject `@import`, scoped contexts and `@protected` overrides outside the bundled set. |
| Remote context fetch | The default loader fetches context URLs: SSRF into internal addresses, slow or huge responses, and supply-chain risk if a context host changes content (a signature that verified yesterday stops verifying, or verifies differently). | Static bundled contexts only. A loader that throws on everything else. No network in the verifier. |
| Canonicalization DoS | A crafted graph of many symmetric blank nodes makes canonicalization expensive. | RDFC-1.0 work-factor limits, a document size cap, an `AbortSignal` timeout, and verification only after cheaper checks (`created` freshness, key lookup, algorithm allowlist) pass. The spec says RDFC detects poisoned datasets and aborts, but the limits still need setting. I did not measure any real cost. |
| Downgrade or confusion between proof, LD signature and HTTP signature | An attacker strips the stronger proof and leaves a weaker one, or supplies two signatures that disagree and relies on an implementation choosing the one they control. | Fix a precedence rule in code and in the docs. Never accept "any one valid" without recording which one was checked, and report the mechanism in the attestation. Follow FEP-8b32: remove `signature` before verifying `proof`. |
| Stale or replayed relay activity | A relay or attacker resends an old signed activity, including a `Delete` or `Create` that has since been reversed. A valid signature says nothing about freshness. | Apply the existing freshness window to `created`, require activity ids, and keep replay tracking in the caller as with HTTP signatures. State plainly that an old valid signature still verifies. |
| Key discovery through `creator` or `verificationMethod` | The attacker points `creator` at a key they control. The signature verifies against the wrong party. | Never fetch from the document. Use the injected resolver and compare the key owner to the actor the activity claims, as `expectedController` does for object proofs. |
| Weak legacy algorithm | `RsaSignature2017` is RSA PKCS#1 v1.5 with no key size policy of its own. | Enforce a minimum key size, reject unknown `type` values, and label results as legacy. |

## Triggers and effort

Build it only when one of these is true:

1. A concrete adapter, source or use case in this project must authenticate relayed or forwarded activities, or shutdown `Delete`s, and the only proof they carry is an LD signature.
2. A relay source is added to the adapters and its payloads carry LD signatures.
3. A real ActivityPub implementation, or a source this project reads, is found emitting `eddsa-rdfc-2022` on activities. Verifiable Credentials tooling alone does not count, because this project does not read VCs.
4. Mastodon or another major server changes the situation, for example drops LD signature support (then trigger 1 and 2 weaken) or starts requiring them for something this project needs.

If none of these is true, the answer stays "not done" and `proof-verification.md` already says so.

Rough effort if triggered, counting one developer who already knows the verifier code:

| Piece | Time |
| --- | --- |
| Entrypoint, optional peer dependency wiring, lockfile, CI and packaging checks, import-graph test | 0.5 to 1 day |
| Static context bundle, strict loader, context allowlist, tests for rejection | 1 day |
| `eddsa-rdfc-2022` verifier (proof config, canonicalization, hashing, Ed25519, error model, limits) | 1 to 1.5 days |
| `RsaSignature2017` verifier (options document, byte-exact historical context, RSA, key size policy) | 1 to 1.5 days |
| Interop test vectors from the W3C test vectors and from real Mastodon-signed payloads, attack tests (unsigned field, context swap, poison graph, downgrade) | 1 to 2 days |
| Docs and changelog | 0.5 day |

That is about 5 to 7 days in total, and the interop vectors are the part most likely to run long. Verifying only one of the two formats is closer to 3 to 4 days. Real Mastodon payloads are needed for the legacy format, and I have none.

## What I could not verify

- Mastodon's actual LD signature code, including whether and how it canonicalizes.
- Who emits `eddsa-rdfc-2022` anywhere outside what I searched. The W3C implementation report was not read.
- The publication date of the vc-di-eddsa text beyond its references to 15 May 2025 documents.
- The RDF Dataset Canonicalization spec directly (I relied on the vc-di-eddsa reference list and the jsonld.js changelog).
- Snyk and similar databases for `jsonld` and `rdf-canonize`, and the real-world cost of poisoned graphs.
- Whether `jsonld` 9 ships its own TypeScript types.
- Which JSON-LD attack classes have published exploits against specific fediverse servers. The threat model above is built from how JSON-LD expansion and RDF canonicalization work, not from a list of reported incidents.

## Questions left for the user

1. **Should this stay deferred until a trigger fires?** Recommendation: yes. Nothing in the library consumes relayed activities today.
2. **If it is built, should it be one optional entrypoint (`./ld-signatures`) with both formats, or only `eddsa-rdfc-2022`?** Recommendation: build only the format the trigger needs, since they share the loader and limits but not the key and hashing details.
3. **Is adding `jsonld` and `rdf-canonize` as optional peers acceptable, or must the entrypoint be dependency-free?** Recommendation: optional peers. The dependency-free route means owning a JSON-LD processor.
4. **Should the bundled context set be allowed to grow?** Recommendation: no remote loading ever. New contexts are added by a code change and a review.
5. **Do you want a precedence rule written down now (FEP-8b32 puts the integrity proof above the HTTP signature and says to drop the LD signature before checking the proof; Mastodon's order is LD signature first, so the project has to pick its own), even though only the first verifier exists?** Recommendation: yes. It is a short note and it avoids a silent downgrade later.

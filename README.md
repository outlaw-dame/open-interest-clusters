# Open Interest Clusters

A portable, privacy-preserving recommendation and semantic-interest substrate for local-first applications, federated services, and protocol-neutral recommendation systems.

> **Status:** active pre-1.0 library development. The repository includes the candidate domain, cold-start candidate generation, generalized candidate eligibility, protocol/application capability hardening, runtime provider discovery, the cold-start scoring-input bridge, the first-session recommendation orchestrator, and generalized non-executable candidate action plans. Onboarding lifecycle and refresh (Phase 7) is merged and released in 0.4.0. The reference onboarding examples (Phase 8) landed in PR #142. They are a runnable reference with in-memory stores and fake providers, not a UI and not a set of real provider or storage adapters. See [`examples/README.md`](examples/README.md) and [`docs/phase8-reference-onboarding.md`](docs/phase8-reference-onboarding.md).

## Design principles

- **Privacy and consent first:** ambiguous authorization or consent fails closed.
- **Public or user-controlled recommendation policy:** affinity inference is restricted to explicitly public evidence, ATProto public repositories, explicit user-owned local evidence, or narrowly authorized ActivityPods/Solid Pod evidence under the user's ACL control.
- **Moderation is filtering-only:** blocks, mutes, domain blocks, keyword filters, safety settings, and similar private state may suppress candidates but must not become positive interests.
- **Local-first personalization:** selected interests, profiles, semantic vectors, reranking, and explanations can remain on-device or in user-controlled storage.
- **Provider-owned subject personalization is denied:** generic application-managed/provider storage is not an exception to the user-controlled-state rule.
- **Protocol-neutral core:** ActivityPub, ATProto, ActivityPods/Solid, and provider-specific records are normalized before generic recommendation logic.
- **Protocol is not application identity:** ActivityPub does not imply Mastodon; ATProto does not imply Bluesky.
- **Multi-protocol providers are supported:** protocol bindings are additive and retain their own visibility/access/provenance semantics.
- **Replaceable infrastructure:** storage, ANN, streams, HTTP, OAuth, retries, signatures, and deployment frameworks stay behind adapters.
- **Deterministic and auditable behavior:** validation, provenance, reason codes, bounds, replay handling, and explanations are first-class.

## Implemented capabilities

### Core recommendation substrate

- Canonical interest-cluster schema and starter dataset.
- Strict Unicode, hashtag, URL, identifier, timestamp, cursor, and record normalization.
- Consent, authorization, eligibility, deletion, and privacy-safe reason contracts.
- Interest signals, idempotent/retractable profile aggregation, persistence boundaries, embedding lifecycle, ANN, graph/entity intelligence, hybrid scoring, bandits, explanations, and bounded candidate serving.
- Onboarding selection and profile-bootstrap primitives.
- Reusable normalized-evidence ingestion.
- Profile-to-results execution orchestration with intentionally injected scoring-input construction.
- Durable derived-state invalidation and repair for embeddings, candidate caches, explanation caches, expiration, retractions, and deletion.
- Shared normalized-signal enforcement of the public/user-controlled affinity boundary.
- Explicit storage-authority and local-first/user-owned state-placement policy at public persistence boundaries; the low-level in-memory aggregate-only caveat remains documented.
- Existing versioned hashtag-follow action-plan primitives used by onboarding bootstrap.
- Generalized, non-executable, candidate-bound action plans (`createRecommendationCandidateActionPlan`) gated on eligibility and verified provider capability.

### Candidate and cold-start architecture

- First-class normalized recommendation candidates for account, post, feed, list, starter pack, labeler, community, hashtag, topic, and instance targets.
- Stable candidate identity separated from mutable display metadata.
- Bounded provenance and verification semantics that keep discovery evidence distinct from viewer endorsement.
- Candidate-source adapters separate from generic evidence adapters.
- Privacy-redacted remote discovery requests; raw profiles, subject IDs, languages/interests, and private moderation state are not sent through the generic remote candidate-source query.
- Bounded multi-source cold-start generation from an existing recommendation profile.
- Deterministic duplicate collapse with provenance preservation.
- Candidate-type eligibility and policy composition before expensive scoring.
- Account current-identity/move resolution, 45-day activity default, deleted/deactivated/suspended/unresolved rejection, opt-out/noindex handling, provider policy, and viewer-safety gates.

### Runtime protocol/application capability architecture

- Profile/application feature support states: `supported`, `unsupported`, or `unknown`.
- Mastodon-compatible and Bluesky-compatible capability profiles are application-specific conveniences, not protocol defaults.
- Custom ATProto applications may provide adapter-normalized profile text without being parsed as Bluesky.
- Conservative compound/camel hashtag phrase matching without rewriting canonical hashtag identity.
- Runtime provider discovery above hardened adapters.
- Provider/server identity remains separate from application/client identity.
- Application identity/profile claims carry their own authority instead of inheriting unrelated protocol-binding authority.
- Additive multi-protocol bindings for ActivityPub, ATProto, ActivityPods, and supported combinations.
- Authority-ranked capability observations with fail-closed identity/capability conflict handling.
- Validated provider+application-scoped capability caching with stale/malformed re-probe behavior and provider-only application-profile rejection.
- Freshness revalidation after asynchronous cache/probe work.
- Bounded concurrency, abort handling, partial probe isolation, and retryable-only bounded exponential backoff.
- Capability discovery never substitutes for consent, OAuth/ACL/grant authorization, storage placement, or candidate-native identity verification.

### ActivityPub and Mastodon-compatible integration

- Generic ActivityPub activity normalization and public actor/outbox traversal.
- Mastodon public/home/list timeline provider adapters.
- Consent-safe authorization checks before transport.
- Same-authority, endpoint-confined bounded pagination.
- Curated account-set ingestion for Mastodon Collections, Loops Starter Kits, and explicit Pixelfed documents.
- Legacy Fediverse follow packs.
- Public account featured hashtags and public instance trends.

Private timeline adapters may support normalized application reads, but their contents cannot become recommendation-interest affinity evidence. Private moderation/safety state may affect only local/user-owned filtering.

### ATProto integration

- Repository-record and provider API normalization.
- Strict DID, handle, NSID, record-key, AT URI, cursor, and record validation.
- Live `queryLabels` and `subscribeLabels` ingestion.
- Labeler identity, subscription evidence, provenance, expiration, negation tombstones, semantic classification, effect policy, and labeler-discovery contracts.
- Third-party directories remain optional untrusted hints until native identity is authoritatively verified.

### ActivityPods/Solid integration

- Public ActivityPods outbox reads built on generic ActivityPub traversal.
- Grant-bound live notification handling with reauthorization and public-refetch requirements.
- User-controlled ActivityPods profile persistence with owner/grant/storage binding and conditional write/delete semantics.
- Explicit `user_owned` state placement for the bundled ActivityPods persistence adapter.

ActivityPods providers may support ActivityPub + Solid/ACL semantics without supporting ATProto. The recommendation architecture does not require them to adopt ATProto.

## Architecture

```text
Dataset and canonical normalization
  -> protocol/provider source normalization
  -> authorization, consent, public/user-controlled signal policy
  -> semantic classification and signal-effect policy
  -> idempotent/retractable signal application
  -> local/user-owned profile state
  -> candidate discovery
  -> normalized candidate identity/provenance
  -> runtime provider/application capability resolution
  -> candidate eligibility / provider policy / viewer safety
  -> cold-start scoring-input construction              [IMPLEMENTED]
  -> first-session recommendation orchestration          [IMPLEMENTED]
  -> existing hybrid scoring / ANN / graph / embeddings
  -> reranking, explanations, and bounded serving
  -> candidate action plans (application-executed)       [IMPLEMENTED]
```

Provider-specific behavior remains behind adapters. Capability discovery does not perform arbitrary network fetching itself; hardened adapters remain responsible for SSRF defenses, redirect/size/content-type bounds, authentication, protocol-native identity validation, OAuth/ACL/grant checks, and provider transport behavior.

## Current roadmap status

The candidate/onboarding dependency chain is now:

1. **Phase 1 — Candidate domain and candidate-source contracts — COMPLETE** (`#114`, `#115` hardening)
2. **Phase 2 — Cold-start candidate generation — COMPLETE** (`#116`)
3. **Phase 3 — Candidate eligibility and policy composition — COMPLETE** (`#117`)
4. **Phase 3.5 — Protocol/application profile capability hardening — COMPLETE** (`#120`, `#121`)
5. **Phase 3.6 — Runtime provider discovery/capability resolution — COMPLETE** (`#122`, with late-review hardening in the immediate follow-up)
6. **Phase 4 — Cold-start scoring-input builder — COMPLETE** (`#125`)
7. **Phase 5 — First-session recommendation orchestrator — COMPLETE** (`#126`)
8. **Phase 6 — Generalized recommendation action-plan contracts — COMPLETE** (`d66c76b`; the onboarding hashtag-follow plan is unchanged)
9. **Phase 7 — Onboarding lifecycle and refresh — COMPLETE** (`#128` to `#140`, with the 0.4.0 release bump in `#141`; see [`docs/phase7-onboarding-lifecycle.md`](docs/phase7-onboarding-lifecycle.md))
10. **Phase 8 — Reference onboarding integration and UX examples — MERGED (PR #142)** (reference flow, fakes, view models and tests are done. The evidence display separates candidates checked with a provider, candidates the app itself vouches for (no badge) and candidates that were not checked; UX copy, accessibility and IndexedDB/SQLite shape are guidance only; further real provider adapters beyond the one noted after this list, an IndexedDB device persistence backend and ATProto spaces adapters are not done (a structured explanation type now exists). Dependency-free HTTP signature, `eddsa-jcs-2022` object proof and single-record ATProto repo proof checks landed afterward, see [`docs/proof-verification.md`](docs/proof-verification.md). Unreleased: whole-repo (`getRepo`) verification, firehose frame verification and `did:plc` / `did:web` document resolution, see [`docs/atproto-repo-verification.md`](docs/atproto-repo-verification.md). For the examples, see [`examples/README.md`](examples/README.md) and [`docs/phase8-reference-onboarding.md`](docs/phase8-reference-onboarding.md)). Unreleased: a first read-only provider source exists, the Mastodon public directory and trending tags candidate source, tested with a fake transport only and returning unverified hints; see [`docs/mastodon-public-directory-source.md`](docs/mastodon-public-directory-source.md)
11. **Phase 9 — Consuming federated categories (FEP-2fa1) — steps 1 to 3 implemented (unreleased), step 4 held**: untrusted, bounded category claims, a fail-closed trust store, catalog mapping and opt-in builders. No live source reads them yet, and the FEP is still a DRAFT. See [`docs/phase9-federated-categories.md`](docs/phase9-federated-categories.md)

The idempotent signal ledger/retraction layer predates this sequence and is already implemented; it is not Phase 4.

See:

- [`docs/current-roadmap-status.md`](docs/current-roadmap-status.md) for the concise current ledger;
- [`docs/canonical-status.md`](docs/canonical-status.md) for the authoritative architectural state;
- [`docs/candidate-cold-start-onboarding-roadmap.md`](docs/candidate-cold-start-onboarding-roadmap.md) for detailed phase acceptance criteria;
- [`docs/candidate-roadmap-safety-amendments.md`](docs/candidate-roadmap-safety-amendments.md) for normative privacy/safety amendments;
- [`docs/recommendation-provider-discovery.md`](docs/recommendation-provider-discovery.md) for the runtime capability layer.

## Implemented: first-session orchestration and action plans

`createRecommendationFirstSessionOrchestrator` reads a local/user-owned profile, discovers candidates, evaluates eligibility through a caller-supplied evaluator, builds scoring input, and runs the existing execution orchestrator. See [`docs/recommendation-first-session-orchestrator.md`](docs/recommendation-first-session-orchestrator.md).

`createRecommendationCandidateActionPlan` turns an eligible candidate into a plan an application can offer. Plans are never executable, always require explicit user confirmation, and are only created when fresh provider capability evidence supports the action. See [`docs/recommendation-candidate-action-plans.md`](docs/recommendation-candidate-action-plans.md).

## Implemented: onboarding lifecycle and refresh

`createRecommendationOnboardingLifecycle` edits, removes, reruns and withdraws onboarding selections as ledger retractions and applies, so reruns are idempotent and a crash resumes cleanly. `assessRecommendationCandidateActionPlan` reports whether a frozen action plan is still valid, stale or invalid after consent revocation, set deletion, moved or deleted accounts, lost verification or a vanished source. `transitionRecommendationProfilePersistence` moves the profile record between device-owned and user-owned storage without a window where neither copy exists. Plans stay non-executable and nothing here performs a provider mutation. Design, limits and tests are in [`docs/phase7-onboarding-lifecycle.md`](docs/phase7-onboarding-lifecycle.md). Breaking changes per release are in [`CHANGELOG.md`](CHANGELOG.md).

## Other remaining work

Outside the primary Phase 7-8 dependency chain:

- an IndexedDB device-local backend; a storage shape, conformance suite and file and `node:sqlite` example stores now exist, see [`docs/device-persistence.md`](docs/device-persistence.md);
- broader generic Solid Pod reference composition beyond ActivityPods-specific support;
- verified cross-protocol equivalence where independently provable;
- privacy-safe health/freshness observability;
- additional property/fuzz/replay/concurrency/reconnect coverage;
- benchmarks/performance budgets;
- compatibility examples and integration guidance;
- release automation;
- optional operator infrastructure restricted to policy-permitted non-subject/aggregate state.

## Installation

Requirements:

- Node.js `>=20.11.0`
- pnpm `10.32.1`

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm lint:types
pnpm build
pnpm verify:package-entrypoints
pnpm validate:dataset
pnpm test
```

## Package usage

```ts
import {
  createInMemoryRecommendationProfileStore,
  hybridScore,
  serveCandidates
} from "@memory/open-interest-clusters";
```

### Portable subpaths

The root imports Node-only modules (`node:fs/promises`, `node:crypto` for the ATProto verifiers, and a few others), so a bundler for a browser cannot build it. If you only need the local-first core, import from a subpath instead:

```ts
import {
  createInMemoryRecommendationProfileStore,
  hybridScore
} from "@memory/open-interest-clusters/portable";
import { createWebCryptoProvider } from "@memory/open-interest-clusters/crypto-provider";
```

esbuild builds a consumer of both subpaths for `browser` and `neutral` with no errors, and Bun runs it. It has not been run in a real browser or in Deno. The two subpaths type-check without `@types/node` and with `skipLibCheck: false`; the root still needs `@types/node`. What is and is not on the subpaths, and the measurements, are in [`docs/runtime-neutrality.md`](docs/runtime-neutrality.md).

Additional exports:

- `@memory/open-interest-clusters/portable`
- `@memory/open-interest-clusters/crypto-provider`
- `@memory/open-interest-clusters/schema`
- `@memory/open-interest-clusters/datasets/global-v1`

## Security and privacy expectations

Changes must preserve these invariants:

- ambiguous authorization and consent fail closed;
- provider-private data must not become recommendation affinity;
- user-owned local evidence remains local-first by default;
- user-controlled ActivityPods/Solid Pod evidence may use the remote path only with correctly bound authorization and user-owned state placement;
- provider-owned subject-level recommendation state is denied;
- moderation/preferences affect eligibility/filtering only;
- raw subject identifiers must not leak through snapshots, audit payloads, errors, or telemetry;
- URLs, identifiers, timestamps, cursors, signatures, provider observations, and records are validated and bounded;
- retries are bounded, cancellable, and limited to explicitly retryable failures;
- duplicate, replayed, stale, negated, or deleted events must not silently corrupt state;
- protocol/application/provider boundaries must not be flattened into false capability or privacy equivalence;
- deletion and revocation propagate to derived state;
- local-first operation remains possible without centralized behavioral tracking.

## License

MIT. See [`LICENSE`](LICENSE).

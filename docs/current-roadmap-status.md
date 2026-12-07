# Current recommendation roadmap status

This document is the concise execution-status ledger for the recommendation-engine roadmap. Phases 4, 5 and 6 landed as PRs #125, #126 and #127 and were reconciled against `main` at commit d66c76b on 2026-09-28. Phase 7 landed in PRs #128 to #140, the 0.4.0 release bump is PR #141, and Phase 8 landed in PR #142.

It complements the detailed architecture and acceptance criteria in:

- `canonical-status.md`
- `candidate-cold-start-onboarding-roadmap.md`
- `candidate-roadmap-safety-amendments.md`
- `recommendation-candidate-domain.md`
- `recommendation-protocol-platform-capabilities.md`
- `recommendation-provider-discovery.md`
- `recommendation-first-session-orchestrator.md`
- `recommendation-candidate-action-plans.md`

When older branch documents or historical phase labels disagree with this file and current `main`, current `main` wins.

## Non-negotiable project boundaries

The engine remains privacy-preserving, consent-respecting, opt-in, protocol-neutral, and local-first by default.

- Positive recommendation affinity may use explicitly public provider evidence, ATProto public-repository evidence, explicit user-owned local evidence, or narrowly authorized user-controlled ActivityPods/Solid Pod evidence permitted by repository policy.
- Provider-private activity and private moderation/settings must not become positive affinity.
- Blocks, mutes, domain blocks, keyword filters, safety settings, and equivalent private state are filtering constraints only.
- Subject-level personalization state may live by policy only in device-owned storage or explicitly user-owned remote storage. Provider-owned subject-level personalization remains denied. Public persistence boundaries enforce that placement policy before I/O; the low-level in-memory profile store still has a documented aggregate-only enforcement gap when callers explicitly enable that boundary.
- ActivityPods providers may support ActivityPub plus Solid/ACL semantics without ATProto; other providers may expose multiple protocol bindings simultaneously.
- Protocol identity must not be collapsed into application identity: ActivityPub does not imply Mastodon and ATProto does not imply Bluesky.
- Curated sets, starter packs, follow packs, directories, labeler directories, and similar sources are discovery provenance, not viewer endorsement.
- Third-party directory results remain untrusted hints until protocol/provider authority verifies the native identity.
- The engine does not auto-follow, auto-subscribe, auto-join, auto-register, or auto-subscribe labelers. Those remain explicit application/user actions.

## Candidate/onboarding roadmap status

| Phase | Status | Primary landed work |
| --- | --- | --- |
| Phase 1 — Candidate domain and candidate-source contracts | **Complete** | PR #114 plus PR #115 hardening |
| Phase 2 — Cold-start candidate generation | **Complete** | PR #116 |
| Phase 3 — Candidate eligibility and policy composition | **Complete** | PR #117; superseded review work from #118/#119 folded into final implementation |
| Phase 3.5 — Protocol/application capability hardening | **Complete** | PR #120 and PR #121 |
| Phase 3.6 — Runtime provider discovery/capability resolution | **Complete; late-review hardening applied** | PR #122 plus follow-up authority/cache/freshness fixes |
| Phase 4 — Cold-start scoring-input builder | **Complete** (PR #125) | Candidate-bound scoring bridge with stale-profile protection, bounded optional entity/graph/embedding enrichment, cancellation, and reversible scorer bindings |
| Phase 5 — First-session recommendation orchestrator | **Complete** (PR #126) | `createRecommendationFirstSessionOrchestrator` composes profile read, cold-start discovery, injected eligibility evaluation, Phase 4 scoring input, and the existing execution orchestrator. See `recommendation-first-session-orchestrator.md` |
| Phase 6 — Generalized recommendation action-plan contracts | **Complete** (commit d66c76b) | `createRecommendationCandidateActionPlan`: non-executable, candidate-bound plans gated on eligibility and verified provider capability. See `recommendation-candidate-action-plans.md`. The onboarding hashtag-follow plan is unchanged |
| Phase 7 — Onboarding lifecycle and refresh | **Complete** (merged in PRs #128 to #140, released in 0.4.0 through the bump in PR #141) | Selection edits and removals as ledger retractions, plan staleness assessment, candidate-cache invalidation, crash-safe persistence moves. See `phase7-onboarding-lifecycle.md` for limits |
| Phase 8 — Reference onboarding integration and UX examples | **Implemented** (landed in PR #142) | Runnable, dependency-free reference flow in `examples/`, tested from `tests/phase8-reference-*.test.ts`, kept out of the npm tarball. See [`phase8-reference-onboarding.md`](phase8-reference-onboarding.md) |
| Phase 9 — Consuming federated categories (FEP-2fa1) | Steps 1 to 3 implemented (unreleased), **step 4 held** | Reads `Category` tags as bounded, untrusted claims, with a fail-closed trust store, catalog mapping and pure opt-in candidate builders. Nothing in the live ActivityPub or Mastodon sources calls them yet, and FEP-2fa1 is still a DRAFT. See [`phase9-federated-categories.md`](phase9-federated-categories.md) |

The idempotent signal ledger and retraction architecture is **not** Phase 4. It was implemented earlier and is a prerequisite already satisfied by the current repository.

## What is already implemented before Phase 4

### User understanding and state

- explicit onboarding selection and profile bootstrap;
- deny-by-default consent and authorization;
- normalized public/user-controlled evidence ingestion;
- label semantics and signal-effect policy;
- idempotent signal ledger, replay protection, retractions, tombstones, and expiration behavior;
- profile application orchestration;
- privacy-preserving profile persistence and storage-authority enforcement at public persistence boundaries;
- documented low-level aggregate-only store caveat rather than an assumed universal store-level placement guarantee;
- derived-state invalidation, repair, deletion propagation, and crash-recovery barriers;
- embeddings, graph/entity infrastructure, ANN backends, hybrid scoring, bandits, reranking, explanations, and bounded serving.

### Candidate architecture

- first-class candidate kinds: account, post, feed, list, starter pack, labeler, community, hashtag, topic, and instance;
- stable candidate identity and provider-native canonicalization boundaries;
- bounded provenance, verification, availability, and public metadata;
- candidate-source adapters distinct from evidence adapters;
- remote-discovery privacy redaction and provider-policy gates;
- bounded cold-start source fan-out and deterministic duplicate collapse;
- local profile-to-candidate matching;
- candidate eligibility and viewer-safety composition;
- account moved-identity resolution, 45-day activity default, provider policy, opt-out/noindex handling, and fail-closed required state.

### Protocol/application capability architecture

- platform/profile capability states are supported, unsupported, or unknown;
- Mastodon-compatible and Bluesky-compatible profiles are application-specific convenience profiles rather than protocol defaults;
- custom ATProto applications can provide adapter-normalized profile text without being treated as Bluesky;
- compound/camel hashtag matching is conservative and matching-only, without rewriting canonical hashtag identity;
- runtime provider discovery keeps provider/server identity separate from application/client identity;
- multi-protocol bindings are additive;
- application identity/profile claims carry their own authority rather than inheriting unrelated protocol-binding authority;
- missing application-claim authority remains weak provider-probe evidence;
- weak provider fingerprinting cannot establish application identity/profile authority by itself;
- conflicting strong identity evidence fails closed;
- same-authority capability conflicts resolve to unknown;
- cache entries are validated, identity-scoped, freshness-bounded, and re-probed when stale/malformed;
- provider-only cached application profiles are rejected;
- freshness is rechecked after asynchronous cache/probe work and before final descriptor return;
- cache failures do not override otherwise valid fresh discovery;
- only explicitly classified transient probe failures are retried with bounded exponential backoff;
- capability discovery never substitutes for consent, OAuth scope authorization, ActivityPods/Solid ACL/grant validation, or storage-placement policy.

### Existing action-plan prerequisite

The repository already exports the versioned `RecommendationHashtagFollowPlan` and `createRecommendationHashtagFollowPlan`, and onboarding bootstrap can return that plan. Phase 6 added the generalized candidate-bound plan next to it and did not replace it.

## Phase 4 — Cold-start scoring-input builder

Phase 4 is implemented (PR #125). The sections below are kept as the requirements the builder was held to.

### Purpose

Transform a bounded set of already-eligible normalized candidates plus the current local/user-owned recommendation profile into the `HybridScoreInput` structures consumed by the existing execution orchestrator and scorer.

### Required behavior

The builder must:

1. accept a profile/execution context and bounded eligible candidate set;
2. bind every scoring identity losslessly back to exactly one normalized candidate;
3. compute deterministic cold-start features from current profile/candidate evidence;
4. reuse existing entity infrastructure for entity overlap;
5. optionally reuse existing graph infrastructure;
6. optionally reuse compatible embedding/ANN infrastructure;
7. treat no behavioral history as a normal supported condition;
8. omit or conservatively neutralize bandit/context/session features when no history exists;
9. reject non-finite values, duplicate scoring identities, unknown feature IDs, candidate/feature mismatches, and stale feature bindings;
10. keep profile contents, subject identity, and private moderation/filter state out of remote feature computation;
11. remain bounded and cancellation-aware for optional expensive feature resolvers.

### Staleness requirement

Cold-start candidate generation currently includes profile-derived match data. Phase 4 must not blindly trust old match weights after the underlying profile changes. It should recompute profile-dependent weights or bind them to a deterministic profile fingerprint/version and fail closed on stale bindings.

### Candidate/scorer binding

Using `candidateId` as the scorer-facing `clusterId` is acceptable if it is explicit and reversible through a bounded binding map. The generic engine must not pretend provider-native candidate identities are taxonomy cluster identities.

### Required tests

At minimum:

- zero candidates;
- no-history profile;
- optional entity/graph/embedding subsystem absent;
- valid entity/graph/embedding enrichment;
- unknown feature/candidate IDs;
- duplicate scoring identities;
- non-finite scores/features;
- stale profile/match binding;
- ineligible candidate rejection or precondition enforcement;
- cancellation of optional expensive work;
- bounded feature fan-out;
- deterministic result construction independent of asynchronous resolver completion order.

## Roadmap after Phase 4

Phase 4 provides a reusable candidate/profile → `HybridScoreInput` bridge with exact candidate binding, profile fingerprint freshness checks, eligibility preconditions, finite feature validation, bounded/cancellable optional feature resolution, and no-history-safe behavior.



### Phase 5 — First-session recommendation orchestrator (implemented, PR #126)

Implemented in `src/recommendation/first-session-orchestrator.ts`; see [`recommendation-first-session-orchestrator.md`](recommendation-first-session-orchestrator.md). It reads an existing profile rather than running onboarding bootstrap, and it has no per-kind caps. The flow below is the original design target:

```text
explicit onboarding choices
  -> onboarding bootstrap
  -> local/user-owned profile
  -> cold-start candidate discovery
  -> runtime capability-aware source selection
  -> normalized candidate identity/provenance
  -> eligibility and viewer safety
  -> Phase 4 scoring-input builder
  -> existing execution orchestrator
  -> hybrid scoring/reranking/explanations
  -> bounded first-session recommendations
```

### Phase 6 — Generalized recommendation action-plan contracts (implemented, commit d66c76b)

Implemented in `src/recommendation/candidate-action-plan.ts`; see [`recommendation-candidate-action-plans.md`](recommendation-candidate-action-plans.md) and [`phase6-review-checklist.md`](phase6-review-checklist.md). Plans also require fresh, verified provider capability evidence for the action. The design target was to extend the existing hashtag-follow plan into protocol-neutral, non-executable, candidate-bound plans for actions such as follow account, follow hashtag, subscribe feed/list/labeler, join/follow community, bounded starter-pack expansion, or open eligible instance signup. Every mutation remains application-executed and explicitly user-confirmed, with current identity/eligibility revalidation immediately before provider mutation.

### Phase 7 — Onboarding lifecycle and refresh (merged, released in 0.4.0)

Editing and removing selections retract through the signal ledger. Reruns write nothing when nothing changed. Reported candidate facts (consent revoked, set deleted, account moved, verification lost, source gone) mark action plans stale or invalid and durably clear the candidate and explanation caches through the existing task journal. Profile records can move between device-owned and user-owned storage with copy, verify, then delete. Details, public API changes and residual limits are in [`phase7-onboarding-lifecycle.md`](phase7-onboarding-lifecycle.md).

### Phase 8 — Reference onboarding integration and UX examples (landed in PR #142)

Demonstrates the stable contracts without making a specific UI framework part of the engine. Local/device-owned persistence remains the default; user-controlled ActivityPods/Solid persistence is the remote exception. The examples use in-memory stores and fake providers, import only the public entrypoint, and are not shipped to npm users. Public API gaps found while writing it are listed in [`phase8-reference-onboarding.md`](phase8-reference-onboarding.md).

Done in PR #142: the reference flow, the in-memory fakes, the view models and the tests that run them.

Guidance only, with no code behind it: UX copy, accessibility advice, and the IndexedDB/SQLite store shape.

Not done: further real provider adapters beyond the one listed below, an IndexedDB device persistence backend (a file store and a `node:sqlite` store exist as examples, see below), and ATProto spaces adapters. Whole-repo and firehose ATProto verification now exist (unreleased, see the merge state note below).

A typed `structuredExplanation` (reason codes, matched profile targets, source kinds, score parts, verification state) is now emitted by the first-session orchestrator and served through `serveCandidates`. It is additive, and the older `explanation` is unchanged. See [`phase8-reference-onboarding.md`](phase8-reference-onboarding.md).

Merge state: Phase 8 landed in PR #142. The "Not done" list above still applies. After Phase 8, [`proof-verification.md`](proof-verification.md) adds dependency-free checks for HTTP message signatures (RFC 9421 and cavage), `eddsa-jcs-2022` object proofs and one ATProto record from a signed repo, and `createRecommendationProofAttestation` for turning a verified proof into a signature-class attestation. Not done there: key fetching for HTTP and object proofs, RDF canonicalization based proofs, and wiring the checks into the shipped adapters.

Unreleased since then: [`atproto-repo-verification.md`](atproto-repo-verification.md) covers `verifyRecommendationAtprotoRepo` (a whole `getRepo` CAR), `verifyRecommendationAtprotoFirehoseFrame` (one `subscribeRepos` frame, with the caller keeping `seq` and `rev` state), `createRecommendationAtprotoDidResolver` (`did:plc` and `did:web`), and `select` on `createRecommendationProofAttestation` so one record from a verified repo or commit can be attested. No dependency was added. Not done: PLC audit log checks, handle and blob verification, a DNS rebinding defense, sockets and reconnects, and persistence of firehose state. `minimumAttestation` stays off by default. That is a breaking change that needs a decision, and the page states the precondition.

### After Phase 8: attestations from the curated-set read path (unreleased)

Built: `createRecommendationPublicJsonCuratedAccountSetTransport`, `readFresh` on the Mastodon, Loops and Pixelfed curated-set clients, origin read receipts, `deriveRecommendationCuratedSetReadAttestations`, `freshReceipt` and `attestations` on `diffRecommendationCuratedAccountSet`, and the `app_observed` class (`createRecommendationAppObservedAttestation`, `appObservedItems`). These give origin-class attestations for what a set read shows, and an explicitly labelled "the app saw it" class. Not built: attestation from the ATProto label clients, the directory, outbox, timeline and ActivityPods adapters, or signature-class attestation from any adapter. The decision to keep `minimumAttestation` off by default, with the list of what a flip would break, is in [`attestation-adapter-wiring.md`](attestation-adapter-wiring.md). Tested with fake transports only, no live provider.

### After Phase 8: first real provider source (unreleased)

A read-only Mastodon public directory and trending tags candidate source now exists (`createRecommendationMastodonPublicDirectoryCandidateSourceAdapter`), built on a hardened public JSON fetcher. It returns unverified hints only, sends no user data, and has been tested with a fake transport but not against a live instance. Details, limits (including DNS rebinding) and the extension note for category-tag candidates are in [`mastodon-public-directory-source.md`](mastodon-public-directory-source.md). Other providers (Pixelfed, Loops, Bluesky, ActivityPods) and authenticated reads are still not done.

### Post Phase 8: device persistence storage shape and conformance suite (unreleased)

Adds `RecommendationDeviceRecordStore` (a small string store with an atomic compare-and-set), wrappers that build the profile persistence adapter and the candidate event store on it, an export helper and an in-memory store, all exported and additive. A conformance suite and two example backends (files, and `node:sqlite` where Node has it) live in `examples/device-persistence/` and are not published. IndexedDB is planned but not built, and where backends ship (examples, an optional subpath or separate packages) is an open decision. Details and the decision list are in [`device-persistence.md`](device-persistence.md).

### Post Phase 8: injectable crypto provider (unreleased)

Adds `CryptoProvider` with Node and Web Crypto implementations, a guard that makes a misbehaving provider fail closed, and `cryptoProvider` on the HTTP message signature policy. Six modules and the HTTP verifier no longer import `node:crypto`. This does **not** make the root entrypoint browser-ready: 13 Node imports remain in 11 files (measured again after the subpath work below, 17 when this was first written), 4 of them `node:crypto` in the synchronous ATProto signature checks and the object integrity proof, and secp256k1 has no Web Crypto implementation. The object integrity proof is the next candidate. See [`crypto-provider.md`](crypto-provider.md) for what was measured and the options.

### Post Phase 8: portable subpaths (unreleased)

Adds `./portable` and `./crypto-provider` to `exports`, replaces `node:timers/promises` and `Buffer` in the code they reach, and adds a test that fails if either subpath picks up a Node import or global. A consumer of both bundles with esbuild for `browser` and `neutral` and runs under Bun 1.2.14. It has not been run in a real browser or Deno, the root still does not bundle, and TypeScript users without `@types/node` compile against the two subpaths with `skipLibCheck: false`; only the root needs `@types/node`. Still Node-only: the `node:url` source adapters, the synchronous `node:crypto` ATProto and object integrity verifiers, and the file and `createRequire` modules. See [`runtime-neutrality.md`](runtime-neutrality.md).

## Other important work not to confuse with the candidate/onboarding dependency chain

These remain valuable after or alongside the primary roadmap when dependency-safe:

- an IndexedDB device-local backend and a decision on where device backends ship (a file store and a `node:sqlite` store exist as examples, see [`device-persistence.md`](device-persistence.md));
- broader generic Solid Pod reference composition beyond ActivityPods-specific integration;
- cross-protocol object/account equivalence only with independently verified bindings;
- additional provider/client adapters that plug into the capability and candidate contracts;
- privacy-safe health/freshness observability;
- property/fuzz/replay/concurrency/reconnect testing;
- benchmarks and performance budgets;
- examples and compatibility matrices;
- release automation;
- optional operator infrastructure restricted to policy-permitted non-subject or aggregate state.

## Branch/document reconciliation note

The repository contains many historical implementation and documentation branches. Squash merges mean an already-landed feature branch can appear `diverged` from `main` even when its effective changes are present on `main`; branch ahead/behind counts alone are therefore not evidence that a branch contains newer authoritative work.

The old `docs/canonical-project-status*`, `docs/reconcile-post-pr94-status`, and candidate-roadmap branches predate the current `main` state. Requirements retained in current main documents remain authoritative. A branch-only ATProto third-party-directory policy was recovered during the PR #122 documentation reconciliation because its untrusted-hint boundary remains applicable to the current candidate architecture.

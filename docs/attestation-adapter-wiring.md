# Attestation wiring: what each adapter could honestly attest

This note answers one question: which of the library's adapters produce evidence that an attestation could truthfully cover, and what would it take to flip `minimumAttestation` on by default. It also records what was built from the answer and what was left alone. Statements about the code were checked against the source on this branch. Every status below says built, foundation only, or not built.

## 1. What the lifecycle verifies

The lifecycle hands three kinds of evidence to the `evidenceVerifier` hook (`RECOMMENDATION_EVIDENCE_KINDS` in `evidence-verifier.ts`). With `minimumAttestation` set, each item must be covered by an issued attestation whose content digest matches the item exactly (`recommendationEvidenceContentDigest`).

| Kind | The object that is digested | Where it comes from |
| --- | --- | --- |
| `lifecycle_event` | Each normalized lifecycle event | `reportCandidateEvents`, the `candidateEvents` of `refresh`, and the extra events of a plan assessment |
| `starter_pack_consent` | Each entry of `plan.members` (a `RecommendationStarterPackMemberBinding`) | `assessRecommendationCandidateActionPlanWithEvidence` in `candidate-lifecycle.ts` |
| `starter_pack_provenance` | Each entry of `plan.candidate.provenance` whose kind is `curated_account_set`, and only when the plan has members | same function |

The source ids an attestation must list are derived from the evidence by `recommendationEvidenceAttestationSourceIds`: for an event, every one of `setSourceId`, `sourceId`, `candidateId`, `accountUri` and `providerId` it has; for a member binding, `consentSetSourceId` and `accountUri`; for a provenance entry, `sourceId`.

Member consent is bound to curated-set provenance when the plan is built. `bindStarterPackMembers` in `candidate-action-plan.ts` requires the candidate to carry a `curated_account_set` provenance entry whose `sourceId` and `observedAt` equal the member's `consentSetSourceId` and `consentObservedAt`. The provenance entry itself is made by `provenanceForMember` in `curated-account-set-candidate-source.ts`: `sourceItemId` is the member's `accountId` and `observedAt` is the set's `observedAt`.

## 2. Inventory

"Honest" below means the library can say it without relying on the caller's word.

| Adapter | Where the fetch happens | What it produces | Feeds lifecycle evidence? | What could honestly be attested | Where it would attach | Status after this work |
| --- | --- | --- | --- | --- | --- | --- |
| ATProto `queryLabels` client (`atproto-query-labels-client.ts`) | Caller's transport (`transport` argument) | Normalized `RecommendationAtprotoLabelSignal` values | No. Signals go to `labeler-signal-policy` | Signature class is possible in principle (labels are signed), but only after a mapping to an event that does not exist | Nothing to attach to | Not built, see finding (d) |
| ATProto `subscribeLabels` client (`atproto-subscribe-labels-client.ts`) | Caller's transport (`subscribe`) | Same signal type | No | Same as above | Same | Not built, see finding (d) |
| `atproto-label-verification.ts` and `createRecommendationAtprotoLabelAttestation` | None. The caller resolves the DID document and passes the label in | Verified label signature, then an `atproto_label_signature` attestation | Only if the application maps a label to evidence itself | Signature class, issued today | Per-call `attestations` of the lifecycle | Foundation only, unchanged. Already usable by an app that does its own mapping |
| ActivityPub public-outbox adapter (`activitypub-public-outbox-source-adapter.ts`) | Caller's transport. The response type is `{ body, observedAt }`, no headers | Candidates and public signals | No | Nothing. No headers means no HTTP signature to check, and the origin is not guaranteed by a caller transport | None | Not built, see finding (c) |
| Mastodon timeline adapter (`mastodon-timeline-source-adapter.ts`) | Caller's transport, same response shape | Candidates and public signals | No | Nothing, same reasons | None | Not built, see finding (c) |
| Curated-set clients: Mastodon Collection, Loops starter kit, Pixelfed starter kit (`activitypub-curated-account-sets.ts`), the curated-set candidate source and `diffRecommendationCuratedAccountSet` | Caller's transport (`RecommendationCuratedAccountSetTransport.get`) | A `RecommendationCuratedAccountSet`, member candidates with `curated_account_set` provenance, plan member consent, and lifecycle events from a diff | Yes. This is the only path that does all three kinds | Origin class, for unauthenticated public reads over a transport the library built itself | Events, member bindings and provenance entries derived from one read | Built for the read path: `createRecommendationPublicJsonCuratedAccountSetTransport`, `readFresh`, origin read receipts, `deriveRecommendationCuratedSetReadAttestations`, `freshReceipt` on the diff (section 3). Only reads through the shipped transport get a receipt |
| Mastodon public directory source (`mastodon-public-directory-candidate-source.ts`) | Built-in `createPublicJsonFetcher`, one https origin | Candidates with authority `untrusted_hint` | No | Nothing. There is no lifecycle evidence for an attestation to cover | None | Not built, see finding (c) |
| ActivityPods adapters (`activitypods-live-outbox.ts`, `activitypods-profile-persistence-adapter.ts`, `activitypods-profile-persistence-placement.ts`, `activitypods-resource-authorization.ts`) | Caller's transports | Outbox mutations, profile persistence, grant evidence | No lifecycle events, consent or provenance | Nothing | None | Not built, see finding (c) |
| App-generated events | None. The app reports a fact it observed | Lifecycle events with no provider fetch behind them | They are lifecycle events, but no provider vouches for them | Only "the app says so" | Per-call `attestations`, new class `app_observed` | Built: `createRecommendationAppObservedAttestation` (finding (e)) |

Summary of status:

- **Built:** the curated-set read path (shipped transport, `readFresh`, receipts, derived attestations, diff propagation) and the `app_observed` class.
- **Not built:** attestation from the ATProto label clients (no lifecycle consumer, and it would need a label-to-event policy), from the directory, outbox, timeline and ActivityPods adapters (no lifecycle evidence for an attestation to cover), and signature-class attestations from any adapter (the adapters drop headers and proofs, so it would need a key fetcher, which is out of scope).
- **Not changed:** `minimumAttestation` stays off by default (section 4).

## Findings

**(a) Only the curated-set read path both produces lifecycle evidence and has a consumer for an origin attestation.** A fresh read of a set is diffed into lifecycle events by `diffRecommendationCuratedAccountSet`. The same read is the source of the plan's member consent and the `curated_account_set` provenance. Of the existing adapters, it is the one place an origin attestation is both honest and used.

**(b) Only a library-built transport can be vouched for.** The three curated-set clients take a caller-supplied `RecommendationCuratedAccountSetTransport`, so the library cannot know that a read was an https read from the owner's origin. A transport built on `createPublicJsonFetcher` can be vouched for, and `createRecommendationPublicJsonCuratedAccountSetTransport` is that transport: https only, one declared origin, redirects refused (`redirect: "manual"`), bounded body and JSON shape, `credentials: "omit"`. That covers unauthenticated public reads only. The attestation uses mechanism `https_origin`, authority `protocol_native` and the origin proof class. It is never a signature: Mastodon Collection REST carries no per-item signature. A read that needed authentication would be `authenticated_fetch`, but the public JSON fetcher cannot send credentials, so authenticated reads are not attested.

**(c) The remaining adapters produce candidates and public signals, not lifecycle events, consent or provenance.** The Mastodon directory source declares `untrusted_hint`. The outbox and timeline adapters take transports whose response is `{ body, observedAt }`, so HTTP signature headers are never seen, and the transports are caller supplied. The ActivityPods adapters yield outbox mutations and grant evidence. Attesting any of these would be a claim with no consumer, so they stay unattested and keep saying so. A signature-class attestation for outbox or timeline content would need a new adapter that keeps headers and a key fetcher. That is out of scope (see `proof-verification.md`).

**(d) The ATProto label clients are not wired to attest, on purpose.** They return normalized signals for `labeler-signal-policy`. Nothing in the library maps a label to a lifecycle event kind, and the evidence kind enum has no label kind. `createRecommendationAtprotoLabelAttestation` exists for an application that does that mapping itself: it verifies the signature against the labeler's DID document and digests the evidence the application passes. Having the clients attach a signature attestation would mean inventing a label-to-event policy and widening the signal type, so it is not built. Today's hook for an app: verify with `createRecommendationAtprotoLabelAttestation`, build the evidence item, and pass the attestation in `attestations`.

**(e) App-generated events are not provider evidence.** They get a distinct proof class, `app_observed`, built in `app-observed-attestation.ts`:

- mechanism `app_observed`, ordered below `origin` and `signature`;
- valid only for kind `lifecycle_event`, never for consent or provenance, which must come from the provider;
- authority fixed to `provider_probe` and not compared with `minimumAttestationAuthority`;
- accepted only when the policy says `minimumAttestation: "app_observed"` explicitly, so `origin` and `signature` policies refuse it.

Results never call this verified. Items accepted only on an `app_observed` attestation leave their kind out of `verifiedKinds` (so one app-observed item next to origin-attested ones of the same kind hides the verified ones too), are counted in a new optional `appObservedItems` field, and the state is `unverified` if nothing was accepted on origin or signature evidence and `partial` otherwise.

## 3. Derived attestations from one read

This is built. It follows the registry pattern in `proof-registry.ts` and the issued-object pattern in `evidence-attestation.ts`.

`createRecommendationPublicJsonCuratedAccountSetTransport` makes the one transport the clients treat as origin bound. It refuses any request that needs authentication. The Mastodon, Loops and Pixelfed clients gained `readFresh`, which returns `{ fresh, receipt? }` in the shape `diffRecommendationCuratedAccountSet` takes. A 404 or 410 from the shipped transport comes back as `not_found`. Every other failure is thrown and must be treated as an unknown read. With a transport the caller wrote, `readFresh` returns the read and no receipt. The transport's `now` option sets `observedAt`, and so the receipt's `verifiedAt`. Like `fetchImpl`, it is trusted: a clock set wrong dates a stale read as fresh. On the Pixelfed client a 404 has no body to take the set id from, so pass `knownSetId` (the `id` of the earlier read) to `readFresh` or the diff will not match it with an earlier set that had a body id.

An origin read receipt is frozen and kept in a module-private `WeakMap`. Only the clients, reading through the shipped transport, mint one (`mintRecommendationOriginReadReceipt` is not exported from the package). The registry holds a deep-frozen copy of the read taken at read time, so changing the set object later changes nothing. JSON or `structuredClone` copies are never trusted. `isIssuedRecommendationOriginReadReceipt` is the public check.

A receipt says that the library's own https transport got this answer from this origin at this time. It does not say the origin is the set's owner, and it does not say the set is still current.

An attestation is derived for an item only when the receipt's snapshot implies that item:

| Evidence item | What the receipt must show |
| --- | --- |
| `set_deleted` | A `not_found` read of the set |
| `set_not_discoverable` | `discoverable` is false |
| `set_sensitive` | `sensitive` is true |
| `member_consent_revoked` | The member is absent from a read with `membershipComplete` true, or is listed as `revoked` |
| `member_consent_rejected` | The member is listed as `rejected` |
| `account_moved`, `account_deleted`, `verification_lost`, `source_disappeared`, `provider_capability_lost` | Not derivable from a set read. No attestation |
| Member consent (plan member binding) | State `accepted`, same account id and URI, and `consentSetSourceId` and `consentObservedAt` equal to the receipt's |
| Provenance entry | Kind `curated_account_set`, `sourceId` and `observedAt` matching the receipt, and `sourceItemId` equal to the set's own id (as on the starter pack candidate) or to an accepted member's account id. The read must list at least one accepted member |

Derivation can never raise strength. Mechanism (`https_origin`), authority (`protocol_native`), `verifiedAt` and verifier id come from the receipt and never from the caller, and the content digest is computed over the exact item being attested. An event also has to carry the receipt's set source id and the read's observation time as its `occurredAt`. An item the read does not imply gets no attestation and no error.

`diffRecommendationCuratedAccountSet` takes an optional `freshReceipt`. It must be an issued receipt for the same set, with the same outcome and the same content as `fresh`, or the call throws. The report then carries `attestations` for the events it produced. Without a receipt the report is unchanged.

## 4. The default flip: decision

**Recommendation: do not flip `minimumAttestation` to a default yet.**

Today `evidenceVerifier` is optional. When it is absent, `onboarding-lifecycle.ts` passes `undefined` (around line 460), attestations are ignored and results say `unverified`.

Reasons:

1. **v0.4.0 shipped no curated-set transport.** Every v0.4.0 caller supplies its own transport or builds events by hand, and none of those can carry an origin attestation. A default of `origin` would break every caller of `reportCandidateEvents`, `assessPlan` and `refresh`, and every plan assessment, that has no `evidenceVerifier` configured. Each would throw `RecommendationEvidenceVerificationError` with failure `rejected`.
2. **Some legitimate events have no origin path.** `account_moved`, `account_deleted`, `verification_lost`, `source_disappeared`, `provider_capability_lost` and app-generated events cannot be derived from a set read. A caller on the shipped transport would still be refused real events. The only default that would not refuse them is `app_observed`, which in effect is the same as off.
3. **"Only where attestations exist" changes labels, not enforcement.** A variant that checks attestations when present and passes the rest is what the policy already does when it is on and the caller supplies them. It would add no protection.

Preconditions that would make a flip reasonable:

- shipped provider-fetch paths for the other event kinds, or an agreed reason they stay app-observed;
- a decision on how `app_observed` is handled by default;
- a written migration. Any flip would have to keep a way to opt out, because leaving `evidenceVerifier` unset is the state a flip removes.

Breaking-change list a flip would carry:

- Calls without attestations fail with `RecommendationEvidenceVerificationError` (`rejected`) for all three kinds.
- Hand-built events, caller-transport reads and the five non-derivable event kinds are refused.
- Results change from `unverified` to `verified` or `partial` where attestations are present.
- `tests/recommendation-attestation-default.test.ts` would need to change on purpose.
- A `Breaking changes` entry in the changelog, and a major or minor version decision for the owner (0.x).

Migration steps for callers if it ever flips:

1. Move reads to the library's curated-set transport and pass the derived attestations in each call.
2. For events the library cannot attest, set `evidenceVerifier: { minimumAttestation: "app_observed" }`. This is the explicit equivalent of today's behavior with honest labelling.
3. Callers who want the old behavior unchanged need an explicit opt-out. Today that is leaving `evidenceVerifier` unset, which a flip would remove, so the flip has to provide another setting.

**Decision recorded:** the default stays off. No flip branch was built. The breaking-change list above is what a flip would carry, and the preconditions are what to build first.

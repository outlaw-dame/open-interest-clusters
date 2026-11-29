# Phase 9 (proposed): consuming federated categories (FEP-2fa1)

**Status: PROPOSED. Design approved by the maintainer; implementation not started. Nothing here is implemented, and no code, dependency or version change comes with it.**

This page proposes a consumer-only Phase 9 built on [FEP-2fa1, Federated Categories](https://codeberg.org/fediverse/fep/raw/branch/main/fep/2fa1/fep-2fa1.md). I read the main branch text, status DRAFT, `dateReceived` 2026-11-04 (tracking issue: [fediverse/fep#974](https://codeberg.org/fediverse/fep/issues/974)). No version number exists, so the details below can change. Where I paraphrase a MUST or SHOULD, check the FEP itself before coding.

## Goals and non-goals

Goals:

- Read `Category` objects in the `tag` array of public ActivityPub objects, next to `Hashtag`.
- Turn them into bounded, typed, untrusted claims, and let them support topic candidates for onboarding and cold start.
- Use categories for positive affinity only.

Non-goals:

- Publishing vocabularies, and serving 410 Gone tombstones for retired categories.
- Category as Actor (Appendix C) and Category as Collection (Appendix D).
- Filtering, moderation, access control or content warnings. The FEP forbids a category from acting as any of these, and we will not add them.
- Fetching anything by default. Network access stays opt-in and goes through the existing fetcher.

## Where ingestion plugs in

The repo already has hashtag handling in `mastodon-hashtag-signals.ts`, `protocol-source-normalizers.ts` and `activitypub-public-outbox-source-adapter.ts`. A `Category` tag would be parsed by a new normalizer beside the `Hashtag` path.

Shape of a claim after normalization (field names are a sketch):

- `categoryIri`: the `id`, https, validated.
- `publisherOrigin`: the origin of the object that carried the tag. The claim is bound to it, so "object X's publisher says category Y" is the unit of trust, never "Y exists".
- `labels`: `nameMap` entries (BCP 47 keys), or `name`.
- `scheme`: `inScheme`, kept for display only (the FEP says consumers MAY ignore it).
- `exactMatch`, `closeMatch`, `broader`: bounded lists of IRIs.

A new provenance kind, for example `public_object_category`, would be added to `RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS` in `candidate-domain.ts`. This is additive, but it widens a union, so any exhaustive `switch` over provenance kinds will stop compiling until it handles the new member. Step 1 below includes finding those places. I have not yet searched for all of them. Earlier phases added kinds such as `instance_directory_metadata` the same way, and I would follow that precedent.

The candidate itself would have kind `topic`. Its verification state would be `source_asserted` at most, and `unverified_hint` when the claim's origin is not authenticated. Nothing in the engine reaches `authority_verified` or `canonical` from a tag. The structured explanation would gain one additive reason code (for example `from_object_category`), with no IRIs in the output, as today.

`metadata.tags` stays as it is: normalized hashtag strings. A category with a label we cannot map is only allowed to enter `metadata.tags` the way a hashtag would, because the FEP allows using the label like a Hashtag name. That path goes through `normalizeHashtag`, so existing hashtag matching is unchanged. The category IRI is never put in `metadata.tags`.

## Matching rules, mapped to the FEP

| FEP requirement | Proposed behavior |
| --- | --- |
| MUST NOT require categories | Objects without categories are processed exactly as today. |
| MUST treat categories as claims by the publisher | Claims carry `publisherOrigin`. No claim is a fact about the category. |
| MUST NOT require dereferenceable IRIs | No fetch is needed to accept an object or a claim. |
| MUST NOT change protocol processing, replace `type`, or act as access control or content warning | Categories feed only topic candidates. They are not read by eligibility, safety or moderation code. |
| MUST NOT auto-add a remote category to local categories | The engine has no local category list to write to. Relating a remote category to an existing local topic is allowed. |
| Same category if same IRI, or a trusted `exactMatch` links them | See the trust model. Only locally trusted mappings count. |
| SHOULD NOT apply `closeMatch` / `broader` automatically | Kept as suggestions in the claim. Applied only via a locally trusted mapping. |
| SHOULD NOT rank or hide objects for lacking categories | Missing categories change nothing. |
| SHOULD limit counts and depth | See bounds. |
| MAY use the label like a hashtag name | Yes, for unmapped remote categories, through the hashtag normalizer. |

Mapping to the catalog: a Wikidata IRI (`https://www.wikidata.org/entity/Q638`) would be reduced to a Q-id and matched with the `{source, id}` lookup in `catalog-entity-resolution.ts` (pattern `^Q[1-9][0-9]{0,15}$`), which can reach dataset entities through their `wikidata_id` and `same_as` fields. The FEP's own examples use both `http://` and `https://` for Wikidata, so the normalizer must accept both, and the rewrite to https is for matching only. Other IRIs are treated as opaque and compared exactly.

## Trust model (the key decision)

The question: who may assert that a remote category equals a category we trust? A hostile instance can claim `exactMatch` to anything.

Rule that applies to every option: **a trust decision comes from local configuration, never from the object being classified.**

- **Option A, fail-closed.** No trust is configured, so no `exactMatch` is ever trusted. Only same-IRI matches and the label-as-hashtag fallback work. Safe, and weak on interoperability.
- **Option B, trusted origins and targets.** Config lists trusted vocabulary origins and trusted hub targets such as Wikidata. An `exactMatch` counts only if the claiming category's own origin is on the list, so claiming a link is not enough. The allowlist maps to `explicit_integration` authority in the provider-discovery vocabulary. The claim's origin should also be attested at least at `protocol_native` with an `https_origin` proof (see [`proof-verification.md`](proof-verification.md) and the attestation mechanisms in `evidence-attestation.ts`). That proves who said it, not that the mapping is right.
- **Option C, local mapping tables.** An operator or user loads an SSSOM-style TSV ([SSSOM](https://mapping-commons.github.io/sssom/), mentioned in the FEP's Appendix B). Both ends of every mapping are named by the table. Object claims never create trust.

**Recommendation:** ship A as the default. Offer B and C as opt-in, sharing one local trusted-mapping store (B and C both just fill the store). Further rules:

- "Both categories `exactMatch` the same IRI" requires both claimants to be trusted, or the shared IRI to be a locally trusted hub. Otherwise two hostile categories could merge with each other or into a trusted one.
- A trusted `exactMatch` is directional until it is reciprocated or configured on the other side.
- Equivalence is not transitive beyond one configured hop, and cycles are cut by a visited set.

## Bounds and security

All numbers are proposals for review.

| Limit | Proposal |
| --- | --- |
| Categories examined per object | 16, extras ignored in a deterministic order |
| `exactMatch` / `closeMatch` / `broader` values per category | 8 each |
| `broader` depth | default 0, hard cap 3, only through locally trusted data |
| IRI | https only, at most 2048 chars, no userinfo, no fragment (except the FEP scheme IRIs), no IP literals or internal names (reuse the checks in `public-json-fetcher.ts`) |
| Label | 128 chars after normalization, control and bidi characters stripped (reuse `control-characters.ts` if it fits; it exposes `hasUnsafeControlCharacter`, so a strip helper may need adding) |
| `nameMap` entries | 8, keys must be valid BCP 47 |
| Duplicates | rejected deterministically, first by sorted order wins |
| Ordering | sorted by IRI, then label, so output never depends on input order |

Flood protection: a cap per source per time window, and a per-category fan-out cap. A category seen on more than N unrelated objects from one origin is downweighted or ignored, which answers the FEP's warning about popular categories attached to unrelated objects. N is open (see questions).

Network: none by default. If an opt-in step ever fetches a third-party IRI, it must use `public-json-fetcher.ts` (https only, one origin, no redirects, size and depth bounds, backoff). That fetcher checks names, not resolved addresses, so DNS rebinding protection needs an injected `fetchImpl`, as documented in [`mastodon-public-directory-source.md`](mastodon-public-directory-source.md).

## Privacy

Categories come from public objects only, in line with [`public-only-signal-policy.md`](public-only-signal-policy.md). Nothing about the viewer's profile is sent to anyone while reading them. Any state derived from categories (for example fan-out counters) follows the placement rules in [`privacy-model.md`](privacy-model.md): device-owned by default, aggregate-only if server-side.

## API shape sketch (additive, no breaking change to 0.4.0)

- `normalizeActivityPubCategoryTag(value, { publisherOrigin })` returning a frozen claim or a rejection reason.
- `createCategoryTrustStore(config)` with `fromAllowlist` and `fromMappingTable` constructors. Default is empty, meaning Option A.
- `resolveCategoryClaims(claims, store, catalog)` returning topic matches, pure and deterministic.
- A new provenance kind and one new explanation reason code.
- A method on the Mastodon/ActivityPub candidate source that emits category candidates, behind an opt-in option.

Existing exports, field names and defaults stay as they are.

## Delivery plan

1. **Claim normalizer and bounds.** New module and the provenance kind. Find and fix exhaustive switches. Done when: all limits above are enforced, output is deterministic, and the FEP examples parse.
2. **Trust store and matching.** Option A default, B and C opt-in. Done when: untrusted `exactMatch` never merges categories, and both-same-IRI works only with trusted claimants.
3. **Catalog mapping.** Wikidata Q-id reduction (http and https), lookup into the catalog. Done when: `Q638` and `Q8341` examples resolve, malformed Q-ids are refused.
4. **Candidate source wiring and explanation.** Opt-in category candidates, `source_asserted` at most, the new reason code. Done when: no category gives a higher state, and explanations carry no IRIs.
5. **Docs and status.** Update this page and the roadmap with what was actually built.

Test plan, applied to every step:

- Determinism: shuffled input gives identical output.
- Bounds: one test per limit at the limit and just over it.
- Adversarial inputs: hostile `exactMatch` to a trusted IRI, popular category on unrelated objects, cycles in `broader`, huge arrays, bidi and control characters, `javascript:` and `file:` IRIs, userinfo, IP literals, prototype-pollution keys.
- No network by default: tests run with a `fetch` that fails if called.
- Guards are mutation-checked: remove each guard, confirm a test fails.
- Fixtures taken from the FEP examples: the "Jazz evening" Event (instance.example, `exactMatch` to Wikidata Q638, an app IRI, a `closeMatch`); the LAUTI embedded example (`https://lauti.example/events/8010`, Form category "concert" with `nameMap` de/en, Topic category "jazz", plus Hashtags `#Saxophone` and `#Jazz`); the video-application Music category; the instance Jazz category (`exactMatch` Wikidata Q8341, `broader` Q638). The Appendix A HOWTO instance stub has a trailing comma in the FEP text, which is invalid JSON. Repair it in the fixture and say so in a comment, do not copy it.

## Compatibility with hashtags

Hashtag parsing is untouched. An object with both (as in the LAUTI example) yields hashtag signals as today plus separate category claims, and they dedupe at the topic level only when a trusted mapping or the label fallback says so. `metadata.tags` keeps its meaning. Account candidates still leave it empty.

## Open questions

1. **Which trust option ships first?** Recommendation: A by default, with B and C in the same release behind explicit config, since they share one store.
2. **Allow `http://` IRIs?** Recommendation: no, except normalizing known Wikidata `http` to `https` for matching.
3. **Fan-out cap N?** Recommendation: start at 20 unrelated objects per origin per window, make it configurable, and revisit with real data.
4. **Is the label-as-hashtag fallback on by default?** Recommendation: yes, because it only reuses the existing hashtag path and adds no new trust.
5. **Support SSSOM TSV directly or a simpler JSON table?** Recommendation: a plain JSON table first, SSSOM import later, since SSSOM is only mentioned in an appendix.
6. **Wait for the FEP to leave DRAFT?** Recommendation: build steps 1 to 3 now, since they are small and isolated. Hold step 4 until the claim shape settles or the doc is re-checked against the FEP.

### Update after Mastodon 5.0

Mastodon's `FEDERATION.md` on main now documents v5.0. It lists `FeaturedCollection` federated Collection objects with limits (name 256 characters, description 2048 characters; see its "Size limits" table). The v5.0.0-beta.2 notes say "Fix missing featuredCollections definition to JSON-LD context" and "Add collection limits to /api/v2/instance". The v5.0.0-rc.1 notes say "Remove deprecated collection alpha routes". The stable `/api/v1/collections/:id` route that this repo uses looks unaffected, but I have not verified that against a running 5.0 server. `FEDERATION.md` says names and descriptions past those limits are truncated, which is why the 256 and 4096 caps in `activitypub-curated-account-sets` were left as they are (see [`mastodon-public-directory-source.md`](mastodon-public-directory-source.md#mastodon-collections-and-50)).

Mastodon Collections are a different mechanism from FEP-2fa1 categories. A Collection is a curated set of accounts, while a category classifies objects. Open question 6 and the rest of this design must not conflate the two.

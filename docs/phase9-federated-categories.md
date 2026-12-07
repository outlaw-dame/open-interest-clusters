# Phase 9 (approved; steps 1 to 3 implemented, step 4 held): consuming federated categories (FEP-2fa1)

**Status: steps 1 to 3 IMPLEMENTED (unreleased), step 4 HELD. The design was approved by the maintainer. The new code is additive: new exports, no new dependency, no version bump, and no existing output changes. Step 4 (wiring into the live ActivityPub and Mastodon sources, and the new explanation reason code) is not built, on purpose, until FEP-2fa1 leaves DRAFT (open question 6).**

What exists, by step:

| Step | State | Where |
| --- | --- | --- |
| 1. Claim normalizer and bounds | Done | `federated-category-claims.ts`, new provenance kind `public_object_category` |
| 2. Trust store and matching | Done | `federated-category-trust.ts` |
| 3. Catalog mapping, and candidate and signal builders | Done, as pure opt-in builders | `federated-category-catalog.ts`, `federated-category-candidates.ts` |
| 4. Live source wiring and the explanation reason code | **Held** | nothing |
| 5. Docs | This page, README, roadmap, changelog | |

The rest of this page is the approved design, written before the code. "What was built" near the end lists where the code differs from it. In particular, the design sections below still mention the attestation check for Option B and the per-origin fan-out cap as if they were planned work. Neither is built.

This page describes a consumer-only Phase 9 built on [FEP-2fa1, Federated Categories](https://codeberg.org/fediverse/fep/raw/branch/main/fep/2fa1/fep-2fa1.md). I read the main branch text, status DRAFT, `dateReceived` 2026-11-04 (tracking issue: [fediverse/fep#974](https://codeberg.org/fediverse/fep/issues/974)), on 2026-11-30 for the design and again on 2026-12-07 before finishing steps 1 to 3. Between the two reads, the only difference is one added sentence under the tagging rules: a category meaning "uncategorized" SHOULD NOT be used in `tag`, and a publisher MAY federate the category its context implies instead. Nothing in the claim shape, the consumer rules or the examples changed, and that sentence needs no consumer code. No version number exists, so the details below can change. Where I paraphrase a MUST or SHOULD, check the FEP itself before coding.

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

A new provenance kind, `public_object_category`, was added to `RECOMMENDATION_CANDIDATE_PROVENANCE_KINDS` in `candidate-domain.ts`. This is additive, but it widens a union, so any exhaustive `switch` over provenance kinds will stop compiling until it handles the new member. Step 1 included finding those places. There were none: the kind list is only read through the shared set, and `tsc` has no exhaustive switch over it, so nothing needed a new case. Earlier phases added kinds such as `instance_directory_metadata` the same way, and I would follow that precedent.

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
| Ordering | output is sorted by IRI, so it never depends on input order. What is cut at a limit is decided by evidence and fair share, see "Limits and what gets cut" |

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

## What was built (steps 1 to 3), and where it differs from the design

Modules (all in `src/recommendation/`, exported from the root):

- `federated-category-claims.ts`: `normalizeActivityPubCategoryTag` and `normalizeActivityPubCategoryTags`, `normalizeFederatedCategoryIri`, `getFederatedCategoryWikidataId`, the limits and the fixed refusal reasons. A claim is frozen, branded (a clone or parsed JSON is not a claim) and bound to a `publisherOrigin`. That origin must be the origin the object was fetched from, never the object's own `id` or `attributedTo`, because the object picks those itself.
- `federated-category-trust.ts`: `createFederatedCategoryTrustStore`, `getTrustedFederatedCategoryExactMatches`, `getFederatedCategoryRelations`, `areFederatedCategoryClaimsSame`. The default store is empty and trusts nothing. Options B and C fill the same store.
- `federated-category-catalog.ts`: `resolveFederatedCategoryClaimsToCatalog`, which reduces Wikidata IRIs to Q-ids and uses the entity lookup hashtags already use.
- `federated-category-candidates.ts`: `resolveFederatedCategoryAffinity`, `buildFederatedCategoryTopicCandidates` and `getFederatedCategoryInterestTargets`. Pure, opt-in, and called by nothing else in the package.

Differences from the design, so nobody has to find them in the code:

- **IRIs.** A category `id` must be https. Relation values and mapping rows may be `http://www.wikidata.org/entity/Q...`, which is rewritten to https, and no other http IRI is accepted. No port at all is accepted (stricter than the table above, because it reuses `normalizePublicHttpsOrigin`). A fragment is accepted only on `inScheme`. Any other IRI on the Wikidata host that is not a plain entity IRI is refused. The result is the WHATWG URL form, so an internationalized host appears as punycode and a look-alike host stays a different IRI.
- **Bounds.** 16 claims per object (extras dropped in sorted IRI order and counted), 8 values per relation and 8 `nameMap` entries (over the limit refuses that claim), 128 characters per label, 2048 per IRI, 35 per language tag, and 256 tag entries scanned (over that refuses the whole array). Refusals are one of nine fixed reasons with a count, never caller text.
- **Rule 3 is stricter.** The design allowed "both trusted, or the shared IRI is a locally trusted hub". The code needs both claimants to have their own trusted edge, or the operator's table to say so. A hub on its own does not make an untrusted claim trusted, because that is the attack the FEP warns about.
- **Option B** needs the claim's publisher origin on the trusted list, marked authenticated by the caller, and the category `id` on that same origin. The design also suggested requiring an attestation at `protocol_native` with an `https_origin` proof. That is not checked here. The caller's authenticated flag stands in for it, so the caller owns that decision.
- **Matching.** Only a one-hop table lookup follows trusted identities. A claim's own `closeMatch` and `broader` are never read. `broader` from the operator's table is off by default and capped at depth 3.
- **Not implemented: the per-origin fan-out cap** (open question 3). It needs counters over time, and where those live is a placement decision under `privacy-model.md`. The per-object and per-call caps are in. The candidate builder reads at most 1024 claims and returns at most 64 categories per call (see "Limits and what gets cut").
- **Candidates.** One `topic` candidate per category IRI, `nativeId` is that IRI, and the IRI is never put in `metadata.tags`. Verification is `unverified_hint`, or `source_asserted` when a publisher origin was marked authenticated and the category IRI is on that same origin, and never higher. An authenticated origin that names someone else's IRI (a Wikidata entity, or one the operator mapped) as its own category `id` stays a hint, because it vouches for nothing about that IRI and a table row does not change who is speaking. Provenance has one `public_object_category` entry per publisher origin. `languages` stays empty, because the language of a label says nothing about the language of the content.
- **Label fallback** is on by default (open question 4), only for categories the catalog does not match, and only for labels that are already a single hashtag-shaped word after `normalizeHashtag`. "Live music" is not turned into `livemusic`. Each claim contributes one label, the closest language entry of its `nameMap` (or `name`), as the FEP says. `preferredLanguages` (at most 8 BCP 47 tags, default `["en"]`) sets the order: an exact tag, then a parent tag (`en` for `en-GB`), then a more specific one, then the same primary language, then `und`, then the first label in sorted order. The `displayName` follows the same rule.
- **Signals.** `getFederatedCategoryInterestTargets` returns entity, canonical interest and hashtag targets with no polarity, weight or action. It creates no signal, so the caller's consent path decides. Nothing here reads a profile, and categories are used for positive affinity only.
- **Explanations.** The existing structured explanation already accepts these candidates and shows only the provenance kind and trust boundary, with no IRI, origin or label (tested). The `from_object_category` reason code is held with step 4.
- **Fixtures** are the FEP's own examples in `tests/fixtures/fep-2fa1-examples.json`. The Appendix A stub is repaired (its trailing comma removed) and says so in the file. Other tests use adversarial inputs: wrong types, oversized maps, language-tag abuse, bidi and control characters, userinfo, IDN look-alikes, `javascript:` and `data:` IRIs, cycles and long `broader` chains, and `__proto__` keys.

### Limits and what gets cut

- **Work per claim does not grow with the table.** The table is indexed once when the store is built. For one claim, `same` takes at most 64 rows from the table (`maxRelationResults`), `close` and `broader` are capped at 64 each, and at most 64 rows are read from any one IRI, so a hub with 10,000 rows costs the same as one with 100. When a cap cuts something, `getFederatedCategoryRelations` returns `truncated: true`, and the catalog and affinity results carry it. The cut inside a hub follows the sorted IRI order of the operator's own rows, which a publisher cannot influence. The catalog resolver asks the store once per distinct category IRI and set of trusted targets, and reads at most 1,024 claims (`maxClaims`). A claims array may hold at most 16,384 elements, and a longer one is refused before it is read.
- **What stays when a limit cuts.** The 1,024 claims, the 128 lookups and 64 matches in the catalog, and the 64 categories returned are never cut by IRI order, because a publisher chooses its own IRIs. The order is: first the evidence route (a trusted `exactMatch`, then an operator-mapped IRI claimed by the origin that owns it, then an IRI that already is a Wikidata entity, then everything else; for categories, "the catalog matched it" before "label only"), then fair share, where each origin takes one place per round inside a tier, then a SHA-256 spread with a fixed public salt inside one origin, then the text itself. The salt is public, so the spread is not a defence: a publisher can grind IRIs that sort early. What limits a flood is the turn order, which caps one origin's share. Many fake origins (a Sybil flood) can still take places in the lower tiers. They cannot displace a trusted route, or a mapped IRI claimed by its own origin, because a claim that only names a mapped IRI on someone else's origin gets no better tier than any other IRI. One limit remains: in the catalog's match order, a match reached through an operator mapping row ranks with trusted routes, and several claims on one mapped IRI collapse into one candidate, so a flood can use at most one place per mapped IRI the operator wrote. Output is sorted by IRI after the cut and does not depend on input order. The per-object cut of 16 claims is still in sorted IRI order, since one object can only displace its own other categories.
- **Snapshots.** Every option and every caller array is read once at entry, including the `exactMatch`, `closeMatch`, `broader` and `type` arrays inside a tag entry. Arrays are copied by reading the length once and then each index once, so a getter that appends to the live array cannot grow what is read or get past a limit.

### Mutation checks, and corrections

Each guard was removed in turn and the tests rerun; a guard whose removal changes nothing is either covered by a new test or explained here. Corrections to the earlier equivalence claims:

- The scheme check in IRI parsing (anything but https, or the one Wikidata http rewrite, is refused) is not redundant with the origin check. `blob:https://a.example/x` has the origin `https://a.example`, so without the scheme check it would pass. Tests now cover `blob:`, `ws:`, `wss:`, `ftp:`, `file:`, `data:`, `javascript:` and plain `http:`.
- The IRI length check before parsing is not only a speed measure: `normalizePublicHttpsOrigin` caps the origin and not the path, so removing it lets a longer IRI through. A test pins the limit and one past it.
- The label length check before cleaning does change results: a label of more than 1,024 characters that would shrink under cleaning (zero-width characters, for instance) is refused. That is intended, as a bound on work, and a test pins both sides.
- The early claim check in `resolveFederatedCategoryAffinity` is not redundant. Without it a forged object sorted past the claim limit is silently dropped instead of refused, and a non-claim raises a different error. A test puts a forged claim past the limit.
- The `[...array]` copies that were once listed as equivalent did not fully protect: a getter on an element could append to the array while the spread was running. They are replaced by one helper that reads the length once, and each snapshot has a test with a growing array.
- The copy of each label object before freezing was redundant (the objects are created fresh a few lines earlier) and was removed, so there is nothing left to mutate there.
- The per-call memo of relations for repeated claims changes speed only. No test can see it from the output, so it is not mutation-tested.

### What step 4 will do, and why it waits

Step 4 would call these builders from the ActivityPub public outbox adapter and the Mastodon directory source (a new method behind an opt-in option, as `mastodon-public-directory-source.md` describes), and add the `from_object_category` reason code. Held, because it changes served output and the reason code list, and the FEP is still a DRAFT. Re-read the FEP before starting it.

### Update after Mastodon 5.0

Mastodon's `FEDERATION.md` on main now documents v5.0. It lists `FeaturedCollection` federated Collection objects with limits (name 256 characters, description 2048 characters; see its "Size limits" table). The v5.0.0-beta.2 notes say "Fix missing featuredCollections definition to JSON-LD context" and "Add collection limits to /api/v2/instance". The v5.0.0-rc.1 notes say "Remove deprecated collection alpha routes". The stable `/api/v1/collections/:id` route that this repo uses looks unaffected, but I have not verified that against a running 5.0 server. `FEDERATION.md` says names and descriptions past those limits are truncated, which is why the 256 and 4096 caps in `activitypub-curated-account-sets` were left as they are (see [`mastodon-public-directory-source.md`](mastodon-public-directory-source.md#mastodon-collections-and-50)).

Mastodon Collections are a different mechanism from FEP-2fa1 categories. A Collection is a curated set of accounts, while a category classifies objects. Open question 6 and the rest of this design must not conflate the two.

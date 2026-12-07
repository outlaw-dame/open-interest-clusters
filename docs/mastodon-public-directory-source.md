# Mastodon public directory source

`createRecommendationMastodonPublicDirectoryCandidateSourceAdapter` is the first candidate source that does real network reads. It reads two public, unauthenticated endpoints on one Mastodon instance you name and returns account and hashtag candidates.

| Endpoint | Candidate kind | Provenance kind |
| --- | --- | --- |
| `GET /api/v1/directory?local=true&order=…&limit=…&offset=…` | `account` | `instance_directory_metadata` |
| `GET /api/v1/trends/tags?limit=…` | `hashtag` | `public_trend` |

## Why this path

The repo already models Mastodon accounts, hashtags, curated sets and `instance_directory_metadata` / `public_trend` provenance, and `activitypub` is already a protocol. These two endpoints are documented, need no login, and take no user-derived parameters, so they can be read without sending anything about the person. The authenticated timelines (`mastodon-timeline-source-adapter.ts`) and the hashtag timeline `/api/v1/timelines/tag/:tag` were not chosen. The first needs user authorization. The second puts a topic in the URL, which can reveal a private interest.

## What it sends

Only fixed public parameters: `local=true`, `order` (`active` or `new`), `limit`, `offset`. There is no interest id, language, request id, subject id, profile field, cookie, token or `User-Agent`. The candidate source engine already strips interests and languages from queries to remote adapters and hashes the request id, and the adapter ignores everything except candidate kinds, cursor, limit and abort signal on top of that. The instance still learns that someone fetched its public directory, and sees the caller's network address. Choose the instance the way you would choose any other provider.

If you later add a topic-specific lookup (a hashtag timeline for a tag the user picked), it must not be added to this adapter as is. A topic can be private. It needs a consent check through the existing consent enforcement first.

## What it claims

- `authority: "untrusted_hint"`, and the capability list has `returns_untrusted_hints` but not `returns_authority_verified_identity`.
- Every candidate is `unverified_hint`, with `remote_provider` trust boundary.
- No signature, HTTP signature, WebFinger or actor fetch is checked. The directory's say-so is all there is.
- No attestation is issued. If you fetch the account's own actor document and want to record that, use `createRecommendationEvidenceAttestation` yourself with the `https_origin` mechanism. This adapter will not do it for you, because it did not check anything beyond "this instance listed it". It also feeds no lifecycle evidence, so there is nothing for an attestation to cover (see [`attestation-adapter-wiring.md`](attestation-adapter-wiring.md)).
- Candidates carry no interest metadata (`canonicalInterestIds`, `tags` for accounts and `languages` are empty). The directory does not publish them, and the adapter does not guess.

Account candidate ids use the same inputs as the curated account set source (`account`, `activitypub`, actor URI, host), so the same actor found in both gets the same `candidateId`.

## What it drops

Accounts are skipped, not partly kept, when they have `discoverable: false`, `noindex`, `suspended`, `limited`, `bot` or `moved` set, when the actor URI or profile URL is not https on the instance origin, when the username is not a plain handle, or when the entry is not an object. Display names with markup characters, control or bidi characters or more than 200 characters are replaced with `@user@host`. The HTML bio is never read. Hashtag names must be plain letters, numbers and underscores. A hashtag or account URL on another origin is dropped (hashtags keep the candidate but lose the URL).

A response with more entries than the requested limit, or that is not an array, fails the whole read.

## Pagination

The cursor is `offset:N` with `N` up to 1000, built by the adapter. A full page of accounts returns a cursor and a short page ends the directory. Any other cursor shape is refused before a request is made. Hashtags are one page per read. A read that asks for both kinds splits the limit (hashtags get at most half and at most 20).

## Transport rules

All requests go through `createPublicJsonFetcher` (`src/fetch/public-json-fetcher.ts`), which you can also pass your own `fetchImpl` or `fetcher` to.

- https only, no credentials, no explicit port, no IP literals (IPv4 in any spelling, IPv6), no single-label names, no `localhost`, `.local`, `.internal`, `.lan`, `.home`, `.corp`, `.intranet`, `.private`, `.arpa`, `.onion` or `.invalid` names. The same rules apply to the `instanceOrigin` you pass in.
- Each request URL must be on that origin. Redirects are not followed at all (`redirect: "manual"`), and any 3xx is an error that is not retried.
- Only `application/json` in UTF-8. Body capped at 1 MiB (checked from `Content-Length` and again while streaming). Parsed JSON capped at depth 12 and 20,000 values.
- Per-attempt timeout (10 s) and the caller's `AbortSignal` both apply, including while the body is streaming and while waiting to retry.
- Retries are for GET only: network errors, timeouts and HTTP 408, 425, 429, 500, 502, 503, 504. Up to 3 attempts, exponential backoff from 250 ms with jitter, capped at 4 s. `Retry-After` (seconds or date) is honoured up to 15 s. A longer one ends the call with `retry_after_too_long` and no further requests.
- Errors are `PublicJsonFetchError` with a `code`. Messages do not repeat the URL or the response body.

### Known limit: DNS

The fetcher checks names, not resolved addresses. A public-looking name that resolves to a private address is not stopped by this code. If that matters in your deployment, pass a `fetchImpl` that checks the address at connect time (for example an undici dispatcher with a connect hook, or an egress proxy).

## What was tested, and what was not

Tested with a fake `fetch` and synthetic responses (no network): header and URL shape, no profile or signal content on the wire, capability honesty, hostile entries and names, cursors, limit splitting, server errors, redirects to an internal address, wrong content type, malformed and invalid UTF-8 JSON, deep and wide JSON, oversize bodies (declared and streamed), exponential backoff and jitter bounds, `Retry-After` handling, abort before, during and between attempts, timeouts, and determinism. Time is controlled through the injectable `sleep`, `random` and `now`.

Not tested: a live Mastodon instance. The response shapes follow the Mastodon API documentation for `Account` and `Tag` entities, and I have not compared them with a current server release. Servers that disable the directory or trends return an error (typically 404 or 403), which fails the read for that source. `AbortSignal.any` needs Node 20.3 or later (the package declares 20.11).

## Mastodon Collections and 5.0

This page is about the directory and trends endpoints. Mastodon Collections (curated sets of accounts) are read by a different adapter, `activitypub-curated-account-sets`, and the notes here are only to keep the two apart.

- Collections arrived with the Mastodon 4.6.0 REST API, which is what this repo's earlier docs and tests assume. Mastodon 5.0 changes things around it. The 5.0.0-beta.2 notes add collection limits to `/api/v2/instance` (#41680) and fix a missing `featuredCollections` definition in the JSON-LD context (#41728). The 5.0.0-rc.1 notes remove the deprecated collection alpha routes (#41870) and fix the REST API serving a suspended user's collections (#41869).
- Mastodon's `FEDERATION.md` lists a federated `FeaturedCollection` object with a name limit of 256 and a description (`summary`) limit of 2048. Longer values are truncated. A serialized JSON-LD limit of 1 MB applies to the whole activity.
- The adapter caps names at 256 and descriptions at 4096, and the 4096 is shared with the Loops and Pixelfed starter kit readers. A Mastodon server that truncates at 2048 can never send more than that, so the looser cap only costs a little extra room and accepts nothing unsafe. I left the constants alone. Splitting the description limit per provider would be a code change that the 5.0 notes do not call for.
- Whether `/api/v1/collections/:id` and the shape the adapter reads are unchanged on a real 5.0 server is unverified. Nothing here was run against a live server. As of this writing the stable 5.0.0 release could not be confirmed (see [`ld-signatures-assessment.md`](ld-signatures-assessment.md#update-after-mastodon-50)).

## Extension point (not built)

Category-tag candidates (FEP-2fa1) are not read by this source. Their building blocks exist as pure functions (`normalizeActivityPubCategoryTags`, `resolveFederatedCategoryAffinity`, `buildFederatedCategoryTopicCandidates`; see [`phase9-federated-categories.md`](phase9-federated-categories.md)), and nothing here calls them. The directory and trends endpoints do not return `Category` objects, so the seam is a status or object source that does: it would pass each public object's `tag` and its fetch origin to the normalizer, then hand the claims to the builders, as a new method behind an explicit option. That wiring is step 4 of the Phase 9 plan and is held until the FEP leaves DRAFT. Account candidates currently leave `metadata.tags` empty so a later enrichment step can fill them without changing the candidate id, and a category candidate has its own id (the category IRI), so it can never collide with an account or hashtag candidate.

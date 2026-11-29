# ATProto whole-repo, firehose and DID document verification

This page covers three additions next to the single-record check in [`proof-verification.md`](proof-verification.md): `verifyRecommendationAtprotoRepo` (a whole `com.atproto.sync.getRepo` CAR), `verifyRecommendationAtprotoFirehoseFrame` (one `com.atproto.sync.subscribeRepos` frame) and `createRecommendationAtprotoDidResolver` (`did:plc` and `did:web` documents). It also covers how a result becomes a signature-class attestation. All of it uses `node:crypto` and the codec already in the package. Nothing in the recommendation path calls any of it. You call it, and you decide what to do with the answer.

The single-record verifier, the HTTP signature check and the object proof check are described in [`proof-verification.md`](proof-verification.md). Labels are in [`atproto-label-verification.md`](atproto-label-verification.md).

## What is built

| Piece | Entry point |
| --- | --- |
| Whole-repo verification of a `getRepo` CAR | `verifyRecommendationAtprotoRepo` |
| Firehose frame routing without verifying anything | `inspectRecommendationAtprotoFirehoseFrame` |
| Firehose frame verification (`#commit`, `#sync`, and shape checks for the rest) | `verifyRecommendationAtprotoFirehoseFrame` |
| `did:plc` and `did:web` document resolution | `createRecommendationAtprotoDidResolver` |
| Resolve, verify, and retry once after a key change | `verifyWithRecommendationAtprotoDidReresolve` |
| Attesting one record from a verified repo or commit | `createRecommendationProofAttestation` with `select` |

Each has `DEFAULT_` and `HARD_` limit objects (repo and firehose) or a failure list (`RECOMMENDATION_ATPROTO_REPO_VERIFICATION_FAILURES`, `RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES`, `RECOMMENDATION_ATPROTO_DID_RESOLUTION_FAILURES`). Limits can be tightened and never raised past the `HARD_` values. Every failure is a fixed code, and bad input does not throw (the resolver throws a `TypeError` for bad options or a clock that is not a finite number, which is a programming error and not input).

## Whole-repo verification

```ts
const result = verifyRecommendationAtprotoRepo({ car, did, didDocument, now, maxCommitAgeMs });
if (result.verified) {
  for (const record of result.records()) { /* { path, collection, rkey, cid, record } in key order */ }
}
```

`car` is the response body of `com.atproto.sync.getRepo`, `didDocument` is the account's DID document (you resolve it), and `now` is your clock as an RFC 3339 string. The function is synchronous. It copies the CAR once, reads each input field and each limit once before using any of them, and checks the size from the buffer's real byte count, so a getter or a `Uint8Array` subclass that lies about its length does not change what is verified.

What it checks, from the bytes:

1. The CAR header (version 1) and every block's SHA-256 against its CID. A CAR with more than one root is refused (`malformed_car`). The repository spec allows extra roots after the first, so this is stricter than the spec.
2. The commit: exactly `did`, `version` (3), `data`, `rev`, `prev` and `sig`, its `did` equal to yours, `rev` a TID, and not dated more than five minutes ahead of your clock. With `maxCommitAgeMs` set, also not older than that (`stale_commit`). Off by default, for the reason given in `proof-verification.md`: a quiet account has an old head commit.
3. The signature over the DAG-CBOR bytes of the commit without `sig`, against the `#atproto` key in your DID document (secp256k1 or P-256). High-S signatures are refused.
4. The whole tree, not just one path. Every node's shape and prefix compression, strictly increasing keys across the whole tree, every key on the layer its SHA-256 says, each child exactly one layer below its parent, empty intermediate nodes allowed only where the spec keeps them and empty nodes at the top or bottom refused, no node reachable twice, and a missing block is `incomplete_repo`. Every record block is read, must be a DAG-CBOR map that converts to the ATProto JSON form, and must carry a dag-cbor CID.
5. Every key is a valid `collection/rkey` path. A key that is not one refuses the whole repo (`invalid_record_path`). That is deliberate (fail closed) but it means an old repo with odd legacy keys would be refused. This was not tested against any such repo.

Blocks in the CAR that the commit, the tree and the records do not reach are skipped and counted in `unreferencedBlocks`, because the spec says implementations should ignore unlinked blocks. Set `rejectUnreferencedBlocks` to refuse them (`unreferenced_blocks`). Duplicate blocks are accepted. Two blocks with the same CID and different content cannot occur, because the hash check refuses one of them.

Defaults and hard ceilings:

| Limit | Default | Hard ceiling |
| --- | --- | --- |
| CAR bytes | 32 MiB | 256 MiB |
| Blocks | 200,000 | 1,000,000 |
| One block | 256 KiB | 1 MiB |
| Records | 100,000 | 1,000,000 |
| MST depth | 32 | 130 |
| Entries in one MST node | 256 | 4,096 |

The result is frozen and reports `did`, `commitCid`, `dataCid`, `rev`, `revTime` (from the TID), `keyType`, `recordCount`, `nodeCount`, `unreferencedBlocks`, `recordsDigest` (SHA-256 over every `path` and `cid` in key order) and `verifiedAt` (your clock). `records()` returns a fresh iterator each call and decodes one record at a time from a private copy of the CAR. **The result keeps that copy, up to `maxCarBytes`, for as long as the result is reachable.** If you only need the digest or a few records, take them and drop the result.

What it does not do:

- It checks one commit's signature. It does not walk commit history and does not check `prev`.
- It does not resolve or audit the DID document. See "What is not proven" below.
- It does not validate records against lexicons and does not check `$type` against the collection.
- It does not check blobs. A record that refers to a blob verifies whether or not the blob exists or matches.
- Freshness is only what `maxCommitAgeMs` gives you. A deleted record still verifies against an older commit, and the result only says what that commit held.

Measured: a real repo with 1,906 records (884 KB) verifies in about 130 ms. Larger repos were only tested with synthetic data (3,000 records on both curves).

## Firehose frame verification

A firehose consumer does two steps for each binary WebSocket message. `inspectRecommendationAtprotoFirehoseFrame(frame)` reads the header and the event's `repo` (or `did`) and `seq` so you know which account's DID document and stored state to load. It verifies nothing. Then `verifyRecommendationAtprotoFirehoseFrame({ frame, did, didDocument, now, stream, repo })` does the checking.

```ts
const result = verifyRecommendationAtprotoFirehoseFrame({
  frame, did, didDocument, now,
  stream: { lastSeq },                 // optional, per connection
  repo: { rev, dataCid }               // optional, per account
});
```

The result has an `outcome`:

| `outcome` | `verified` | Meaning |
| --- | --- | --- |
| `verified`, `event: "commit"` | true | Signature, commit and operations checked (below). Carries `operations`, `nextStream`, `nextRepo`, `continuity` |
| `verified`, `event: "sync"` | true | The signed commit is valid for this account and the account's state resets to it. There are no operations, so the caller has to fetch the repo |
| `shape_only` | false | `#identity` or `#account` with a valid shape. Nothing in it is trusted, and `requiresRevalidation` is always true |
| `unverifiable` | false | The event says `tooBig`. The spec calls that field deprecated and tells consumers to ignore it. Here it is never verified, and you should re-fetch the repo |
| `unsupported` | false | Unknown header `op` or `t`, which the event stream spec says to ignore. The legacy types `#handle`, `#migrate`, `#tombstone` and `#info` land here |
| `stream_error` | false | An error frame (`op: -1`). The spec closes the connection after one, and the result says `closeConnection: true` |
| `refused` | false | Something was wrong. `reason` is one of the `RECOMMENDATION_ATPROTO_FIREHOSE_FAILURES` codes. Treat framing, CBOR and trailing-byte failures as a reason to drop the connection |

For a `#commit` it checks:

1. Framing: a header and a payload as two DAG-CBOR items with nothing after them, a frame under 5 MiB, and canonical DAG-CBOR. Unknown fields in the header or payload are ignored, as the event stream spec says, and never copied into the result.
2. The event: required fields and their types, `seq` in range, `repo` equal to the DID you passed, a valid `rev` and `since`, at most 200 operations, `blocks` at most 2,000,000 bytes, and `prevData` present. A commit without `prevData` is refused, because the spec calls it effectively required for inverting the tree. That means frames from before Sync 1.1 are refused. The deprecated `blobs` field must be an array and is otherwise ignored.
3. The `blocks` CAR: one root, which must be the event's `commit` CID, every block hashed, and no more blocks than the limit.
4. The commit: the same rules as the repo verifier (fields, version 3, `did`, `rev` a TID not far in the future, `rev` equal to the event's `rev`, signature by the `#atproto` key with low-S enforced).
5. The operations. Each is `create`, `update` or `delete` on a valid `collection/rkey` path, with no duplicate paths, and update and delete must carry `prev`. The verifier then inverts the operations on the partial tree in the CAR (the "proof" blocks the event carries) and requires the result to hash to `prevData`. A block that the inversion needs and the CAR lacks is `missing_mst_node`. A create or update whose record block is not in the CAR is `record_missing`. An `update` whose `cid` equals its `prev` is accepted and marked `unchanged: true` on the operation. The PDS builds `ops` from the writes it was given, and `applyWrites` does not drop a write that rewrites a record with identical bytes (only `putRecord` skips it), so real traffic can contain one. It is not refused, but the commit did not change that record, so it cannot be attested (`record_absent`), in `chained` mode as well.

Sequence and chain checks use state you pass in, so nothing is hidden in the library:

- `stream: { lastSeq }`: `seq` must be strictly greater than `lastSeq`. Gaps are allowed, since the spec allows arbitrary gaps. A repeated or lower value is `seq_replayed` or `seq_out_of_order`.
- `repo: { rev, dataCid }`: `rev` must be greater than the stored one, `since` must equal the stored `rev`, and `prevData` must equal the stored data CID. With that state the result says `continuity: "chained"`. Without it the result says `"unchained"` and only the event's own consistency was checked.
- The result carries `nextStream` and `nextRepo` as new frozen objects. **Persisting both is the application's job**, per connection and per account. The library keeps no state between calls, so a restart that loses it loses the chain.

What it does not do:

- No sockets, no reconnect, no backoff, no cursor handling. The transport is yours.
- No DID resolution, and no retry after a refresh when a signature fails. `verifyWithRecommendationAtprotoDidReresolve` below is one way to do that.
- No check that the frame came from the host that hosts the account, and no account status tracking.
- Records are checked only as DAG-CBOR maps that convert to JSON. No lexicon validation (the spec does not ask relays to).
- `#identity` and `#account` are never verified, and handles are not verified.
- Live testing was a single window: 400 `#commit` frames from `bsky.network` on one day. No `#sync`, `#identity` or `#account` frame from a public relay was captured, so those paths are tested with synthetic frames.

Defaults and ceilings: frame 5 MiB (the spec says "5 MBytes", which could mean 5,000,000, so the larger reading was used), `blocks` 2,000,000 bytes, one block 1,000,000 bytes, 200 operations, 20,000 blocks by default and at most 100,000, MST depth 32 (at most 130), 256 entries per node (at most 4,096). The block count, depth and fan-out limits are this library's own choice, not the spec's.

## DID document resolution

```ts
const resolver = createRecommendationAtprotoDidResolver({ plcDirectoryOrigin, fetchImpl, allowDidWebPaths });
const resolved = await resolver.resolve("did:plc:...", { signal });
if (resolved.resolved) {
  // resolved.didDocument can be passed straight to either verifier
}
```

It is built on `createPublicJsonFetcher`, so it inherits that fetcher's rules: https only, one declared origin per fetcher, no redirects, size and JSON shape limits, and retries with exponential backoff and jitter for safe failures. One fetcher is built per call, and nothing is cached.

- `did:plc`: `GET <directory>/<did>` on `https://plc.directory` unless you pass another origin. The identifier must be 24 lower-case base32 characters. plc.directory serves `application/did+ld+json`, so that type is accepted along with `application/json`.
- `did:web`: only a host name, as atproto specifies. Ports, percent encoding, IP literals, internal-looking names, upper case and user info are refused, and so is `localhost`. Paths (`did:web:host:a:b`) are refused unless `allowDidWebPaths` is set (at most 8 segments of `[A-Za-z0-9._-]`, no dot segments). It fetches `/.well-known/did.json` (or `<path>/did.json`) and accepts `application/json`, `application/did+ld+json` and `application/did+json`.
- The document's `id` must equal the DID. The `#atproto` verification method (there must be exactly one, a `Multikey`; a duplicate is refused as `signing_key_missing`) must have the DID as its `controller`, which is stricter than the spec. The key must be secp256k1 or P-256, so older key formats such as `EcdsaSecp256k1VerificationKey2019` are refused (`signing_key_unsupported`). The first `#atproto_pds` service must be an `AtprotoPersonalDataServer` with an https endpoint that is only a scheme, host and optional port.
- The result reports `signingKey`, `pdsOrigin` (not contacted), `claimedHandle` (the first well-formed `at://` handle in `alsoKnownAs`, with `handleVerified: false` always), `fetchedAt`, `sourceUrl` and `caching: "none"`.
- A failure is `{ resolved: false, reason }`, with `fetchErrorCode` or HTTP `status` (404 or 410 for a missing or deactivated DID) when there is one.

`createPublicJsonFetcher` gained a narrow option for this, `additionalContentTypes` (up to 4 exact lower-case `type/subtype` strings, no wildcards, advertised in `Accept` only when set). With it unset the fetcher behaves as before.

`verifyWithRecommendationAtprotoDidReresolve({ resolver, did, verify, shouldReresolve })` resolves, runs your `verify`, and if `shouldReresolve(result)` is true (for example `signature_mismatch`), fetches once more and verifies again, but only when the second fetch succeeds and serves a different signing key. At most two fetches happen per call. Someone who can send you a bad signature can trigger the second fetch, so rate limit it per DID.

## Attestation wiring

`createRecommendationProofAttestation` now accepts the two new proof types, `atproto_repo` and `atproto_firehose_commit`. These results cover many records, so you choose one with `select: { path: "collection/rkey" }`, and the attestation binds a snapshot of that one record, not the whole repo or commit:

- Whole repo: `{ proofType: "atproto_repo", did, path, recordCid, rev, commitCid, record }`, with the record decoded on demand from the result's private CAR copy.
- Firehose commit: `{ proofType: "atproto_firehose_commit", did, action, continuity, path, recordCid, rev, commitCid, record }`. `continuity` is the result's own. `prevData` is not signed, so an `"unchained"` attestation says the record is in the signed tree at that revision, and does not say this commit created or changed it. Only `"chained"` ties `action` to the account's earlier state.

Refusals: `selection_required` when you left out `select` for these two types, `record_absent` for a path the result does not hold or a firehose delete, and `invalid_attestation_input` for a malformed path or for `select` on any other proof type. A `#sync` result is not registered and cannot be attested. Everything else about attestations (the registry, the digest, `evidence`, what an attestation proves) is in `proof-verification.md` and applies unchanged.

## What is not proven

- **The DID document.** The resolver trusts the PLC directory (or the `did:web` host over https) to serve the current document. It does not check the PLC operation log or its signatures, does not look at rotation keys, and does not detect a forked or rolled back log.
- **Handles.** A handle claimed in a document is returned unverified. No DNS or `/.well-known/atproto-did` check exists.
- **Blobs.** No blob is fetched or hashed.
- **Network behavior.** The verifiers do no I/O, and the resolver only checks host names. A name that resolves to a private address is not caught, so a deployment that must stop DNS rebinding needs a `fetchImpl` that checks the connected address.
- **History.** One commit signature, no prior commits.
- **Freshness.** Only `maxCommitAgeMs` and the firehose `seq` and `rev` checks, and the latter only as far as the state you persist.
- **Which host serves an account.** Not checked for repos or frames.

## Spec pages read

All fetched from atproto.com on 2026-11-29. The pages carry a "CC-BY Bluesky Social PBC 2026" footer and no revision date, so the fetch date is the only version marker.

- `/specs/repository` (repo format version 3, including the MST rules, commit fields, CAR slices and operation inversion). It notes that the streamable block order is not deployed broadly as of February 2026, so no block order is assumed.
- `/specs/sync`: Repository Event Stream (`#commit`, `#sync`, `#identity`, `#account`, size limits), Reliable Repository Synchronization, Message Validation Checklist.
- `/specs/event-stream`: Streaming Wire Protocol v0 (framing, sequence numbers, unknown fields).
- `/specs/did`, `/specs/cryptography` and `/specs/data-model`.
- The did:plc specification at web.plc.directory (v0.3.0, resolution is a GET on the directory) and the W3C CCG did:web method text.

Where the specs and the older plan disagreed, the spec won: unknown frame fields are ignored, not refused. Where this library is stricter than the spec, it says so above.

## Dependencies

No dependency, optional peer dependency or subpath export was added. `package.json` and `pnpm-lock.yaml` are unchanged. The evidence:

- **Whole repo.** A real 1,906-record repo (atproto.com) and the 7-record vector verify with only `node:crypto` and the existing codec. In a scratch install outside the repo, `@atproto/repo` 0.11.8 (`verifyRepo`) listed the same records, order and CIDs for both.
- **Firehose.** `@atproto/repo` 0.11.8 and `@atproto/sync` 0.4.32 have no operation inversion to depend on. Its `MST` class was used as an independent oracle in scratch: it inverted the operations of 399 of 400 frames captured live from `bsky.network` (one frame had no resolvable `did:plc` document) to the same `prevData`, and this verifier accepted the same 399. The 399 frames held 796 creates, 14 deletes, 2 updates and 6 multi-operation frames.
- **Interop vectors.** The `firehose/commit-proof-fixtures.json` file from [atproto-interop-tests](https://github.com/bluesky-social/atproto-interop-tests) (CC0, commit 056e574) is copied into `tests/fixtures/atproto-interop-firehose-commit-proofs.json`. It publishes keys, adds, deletes and root CIDs, so the tests rebuild the trees from the keys, check they reproduce the published roots, and invert over exactly the published proof blocks.
- **Real fixtures.** `tests/fixtures/atproto-repo-full-vector.json` (a `getRepo` CAR and its DID document) and `tests/fixtures/atproto-firehose-frames.json` (four byte-exact frames) are public network data. Provenance is in `tests/fixtures/README.md`.

The scratch comparisons are not part of CI and live outside the repository. The tests also flip every byte and truncate every prefix of the real repo CAR and real frames, and none verifies.

## Running the tests

```
pnpm test
```

The relevant files are `tests/recommendation-atproto-repo-verification.test.ts`, `tests/recommendation-atproto-firehose-verification.test.ts`, `tests/recommendation-atproto-mst-inversion.test.ts`, `tests/recommendation-atproto-did-resolution.test.ts` and `tests/recommendation-proof-attestation-atproto.test.ts`. They are offline.

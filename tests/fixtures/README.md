# Test fixtures

Data files that the tests read. Everything here is small, and each file says where it came from.

## atproto-repo-full-vector.json

A whole ATProto repo as `com.atproto.sync.getRepo` returns it (2380 bytes, 11 blocks, 7 records), with the DID document that held the signing key.

- Fetched on 2026-11-29 (UTC).
- DID document: https://plc.directory/did:plc:xnrekaoj4gfrtqs37zajmhiz
- Repo: `https://enoki.us-east.host.bsky.network/xrpc/com.atproto.sync.getRepo?did=did:plc:xnrekaoj4gfrtqs37zajmhiz`
- The account is public and the records are a profile, likes, posts and a follow. They are repository data that the network serves to anyone, kept here unmodified. There is no separate license for it; do not read this as granting one.
- Cross-checked with `@atproto/repo` `verifyRepo` in a scratch install outside this repo. It returned the same 7 records in the same order with the same CIDs, which are listed in the file under `records`.

## atproto-firehose-frames.json

Four real `#commit` frames from the public firehose (`com.atproto.sync.subscribeRepos`), each as the base64 of one binary WebSocket message, with the DID document of the account that signed it. They are a create, a delete, an update and a delete plus a create.

- Captured on 2026-11-29 (UTC), about 04:01, from `wss://bsky.network/xrpc/com.atproto.sync.subscribeRepos` without a cursor, 400 frames in one connection. The four were picked by size and by operation type (small, and no post text); the file keeps them byte for byte.
- DID documents: `https://plc.directory/<did>`, fetched the same day.
- `capturedAt` is a minute after the newest commit in the file. The tests use it as the clock so the `future_commit` check does not depend on when they run.
- The records involved are likes, a follow and a heartbeat record from a third-party lexicon. They are public repository data that the network serves to anyone, kept here unmodified. There is no separate license for them; do not read this as granting one.
- `expectedOps`, `expectedCommit`, `expectedPrevData` and `expectedSince` come from `@atproto/common`'s `cborDecodeMulti` in a scratch install outside this repo, not from the code under test.
- Cross-check: with `@atproto/repo` 0.11.8's `MST` (scratch install, never a dependency), the operations of all 399 captured `#commit` frames whose DID document could be fetched were inverted over the frame's blocks. All 399 reached the frame's `prevData`, and this package's verifier accepted the same 399. The frames hold 796 creates, 14 deletes and 2 updates; six have more than one operation. This is a check on the verifier, not something the tests can repeat without that package.

## atproto-interop-firehose-commit-proofs.json

Copied unchanged from `firehose/commit-proof-fixtures.json` in https://github.com/bluesky-social/atproto-interop-tests (CC0 1.0, checked on 2026-11-29; the file is identical to the one at commit 056e574, dated 2026-07-01). Six cases of keys, added and deleted keys, the root CID before and after, and the CIDs of the blocks a commit slice needs. They carry CIDs only, so the tests rebuild the trees from the keys.

## atproto-repo-proof-vectors.json

Two `getRecord` CARs for the atproto.com account and their DID document. The provenance is recorded inside the file.

## atproto-interop-mst-key-heights.json, atproto-interop-data-model-fixtures.json

Copied unchanged from https://github.com/bluesky-social/atproto-interop-tests, which is released under CC0 1.0 (checked against the repository's license on 2026-11-29).

## Other files

`http-signature-vectors.json`, `data-integrity-eddsa-jcs-2022-vectors.json` and `public-api-surface.json` are described in the tests that use them. `public-api-surface.json` is generated: see `tests/public-api-surface.test.ts`.

## fep-2fa1-examples.json

The JSON examples from FEP-2fa1 (Federated Categories, status DRAFT, no version number, `dateReceived` 2026-11-04), read from the main branch on 2026-11-30. The FEP is CC0. Each entry is copied as written, with one repair: the Appendix A stub has a trailing comma in the FEP text, which is invalid JSON, so the comma is removed. The `summaryEvent` and `lautiEvent` keys are the embedded-category examples, `videoApplicationCategory` and `instanceJazzCategory` are the full category objects, and `appendixAStub` is the HOWTO stub. The text was read again on 2026-12-07: the JSON examples are the same, and the only change in the file is one added sentence about an "uncategorized" category. If the FEP text changes, these may no longer match it.

## hashtag-golden-no-category.json

What the Mastodon featured and trending hashtag readers and `normalizeHashtag` return for a fixed set of inputs that carry no `Category` tag. It was generated from the code at `704a93e` (main, before the federated category modules existed) and from the Phase 9 branch, and the two outputs are byte-identical. The test compares against it so that adding category handling cannot change hashtag behavior unnoticed.

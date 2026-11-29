# Test fixtures

Data files that the tests read. Everything here is small, and each file says where it came from.

## atproto-repo-full-vector.json

A whole ATProto repo as `com.atproto.sync.getRepo` returns it (2380 bytes, 11 blocks, 7 records), with the DID document that held the signing key.

- Fetched on 2026-11-29 (UTC).
- DID document: https://plc.directory/did:plc:xnrekaoj4gfrtqs37zajmhiz
- Repo: `https://enoki.us-east.host.bsky.network/xrpc/com.atproto.sync.getRepo?did=did:plc:xnrekaoj4gfrtqs37zajmhiz`
- The account is public and the records are a profile, likes, posts and a follow. They are repository data that the network serves to anyone, kept here unmodified. There is no separate license for it; do not read this as granting one.
- Cross-checked with `@atproto/repo` `verifyRepo` in a scratch install outside this repo. It returned the same 7 records in the same order with the same CIDs, which are listed in the file under `records`.

## atproto-repo-proof-vectors.json

Two `getRecord` CARs for the atproto.com account and their DID document. The provenance is recorded inside the file.

## atproto-interop-mst-key-heights.json, atproto-interop-data-model-fixtures.json

Copied unchanged from https://github.com/bluesky-social/atproto-interop-tests, which is released under CC0 1.0 (checked against the repository's license on 2026-11-29).

## Other files

`http-signature-vectors.json`, `data-integrity-eddsa-jcs-2022-vectors.json` and `public-api-surface.json` are described in the tests that use them. `public-api-surface.json` is generated: see `tests/public-api-surface.test.ts`.

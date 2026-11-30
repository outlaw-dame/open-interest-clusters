# Proof verification: HTTP signatures, object proofs and ATProto repo records

This page covers the three proof checks added after the ATProto label check (whole-repo, firehose and DID document verification came later and have their own page, [`atproto-repo-verification.md`](atproto-repo-verification.md)), what each one proves, how each was tested, and what is still not done. All three use only `node:crypto`. No dependency was added, and nothing in the recommendation path calls them. You call them, then hand the result to `createRecommendationProofAttestation` if you want a signature-class evidence attestation.

Read [`atproto-label-verification.md`](atproto-label-verification.md) for the label check and [`phase7-onboarding-lifecycle.md`](phase7-onboarding-lifecycle.md) for how attestations reach the lifecycle.

## Status at a glance

| Piece | Status | Entry point |
| --- | --- | --- |
| HTTP message signatures, RFC 9421 | Delivered, for requests and `@status` responses, four asymmetric algorithms | `verifyRecommendationHttpMessageSignature` |
| HTTP signatures, draft-cavage-12 (the Mastodon style `Signature` header) | Delivered, same function | same |
| FEP-8b32 object integrity proofs, `eddsa-jcs-2022` | Delivered for that one cryptosuite | `verifyRecommendationObjectIntegrityProof` |
| ATProto repo record proof (CAR, signed commit, MST path) | Delivered for one record from a `getRecord` style CAR | `verifyRecommendationAtprotoRepoRecordProof` |
| ATProto whole-repo, firehose frame and `did:plc` / `did:web` document verification | Delivered, see [`atproto-repo-verification.md`](atproto-repo-verification.md) for what it proves and what it does not | `verifyRecommendationAtprotoRepo`, `verifyRecommendationAtprotoFirehoseFrame`, `createRecommendationAtprotoDidResolver` |
| Signature-class attestation from a verified proof | Delivered | `createRecommendationProofAttestation` |
| Fetching actor documents and keys for HTTP and object proofs | Not done, on purpose. The caller supplies them. (DID documents for ATProto can be fetched with the resolver above) | see "What you have to supply" |
| `ml-dsa-44` HTTP signatures, `mldsa44-jcs-2024` proofs (Mastodon 5.0 verifies them) | Not supported. Refused with a fixed reason, see "Post-quantum ML-DSA-44" | see below |
| `eddsa-rdfc-2022`, Linked Data Signatures (`RsaSignature2017`), proof sets and chains | Not done. They need RDF canonicalization or a different algorithm | see "Remaining work" |
| PLC audit log verification, handle and blob verification | Not done | see "Remaining work" |
| `minimumAttestation` on by default | Not changed. Left off on purpose, see "The attestation default" | see "The attestation default" |

## What a verified result means

A `verified: true` result says one narrow thing: the bytes that were checked are signed by the key you supplied (or resolved), within the time rules you set. It does not say the key belongs to the identity you care about (your resolver or DID document decided that), that the content is true, or that it is current. A deleted post still verifies against an older commit. A signature can be sent again within its freshness window.

Every verifier returns a frozen object and never throws on bad input. A failure is `{ verified: false, reason }` with a fixed reason from an exported list (`RECOMMENDATION_HTTP_SIGNATURE_FAILURES`, `RECOMMENDATION_OBJECT_INTEGRITY_PROOF_FAILURES`, `RECOMMENDATION_ATPROTO_REPO_PROOF_FAILURES`). Reasons never carry request content, keys or resolver error text.

## What you have to supply

The verifiers do no network I/O. You provide:

- **The key.** For HTTP signatures and object proofs this is an injected resolver function: `resolveKey({ keyId, standard })` and `resolveVerificationMethod(url)`. It may be async. A throw or rejection becomes `key_resolution_failed`. Fetching an actor document to read its key needs an SSRF-safe fetcher (no private address ranges, bounded size and time, a redirect policy, a response type check). The verifiers do not fetch anything themselves. A read-only public JSON fetcher with those limits, `createPublicJsonFetcher`, is now on main, but nothing here is connected to it yet. It accepts `application/json` responses only, so it will refuse actor documents served as `application/activity+json` until that is decided, and its limit is that it checks names, not resolved addresses (see its changelog entry). Fetching keys and actor documents for the verifiers is a follow-up. Until then, supply your own resolver.
- **The DID document** for repo proofs, passed as `didDocument`. The verifier checks that its `id` is the DID and that exactly one `#atproto` Multikey method exists. It does not fetch it, check the PLC audit log or follow key rotation.
- **The clock** (`now`, RFC 3339) and your freshness limits.
- **The identity the object claims** for object proofs (`expectedController`). Without that check anyone could sign with their own key and point `verificationMethod` at it.

Keep the key lookup honest. For HTTP signatures the usual mistake is resolving `keyId` to a key from a document the attacker controls. Resolve it against the actor you expect, and compare the key's owner to the actor the activity claims.

## HTTP message signatures

```ts
const result = await verifyRecommendationHttpMessageSignature(
  { kind: "request", method: "POST", url: "https://my.server/inbox", headers: rawHeaderPairs, body },
  {
    now: new Date().toISOString(),
    standards: ["rfc9421", "cavage"],
    requiredComponents: {
      rfc9421: ["@method", "@target-uri", "content-digest"],
      cavage: ["(request-target)", "host", "date", "digest"]
    },
    requireBodyDigest: true,
    resolveKey: async ({ keyId }) => lookUpActorKey(keyId) // your code, SSRF-safe
  }
);
```

What it enforces:

- **Algorithms.** Only `ed25519`, `ecdsa-p256-sha256`, `rsa-pss-sha512` and `rsa-v1_5-sha256`. HMAC, `none`, SHA-1 and anything else are refused. The algorithm used is the one the resolved key declares. A signature's own `alg` (RFC 9421) or `algorithm` (cavage) must agree with it and is never used to pick the verification method, which is what stops the RSA-key-as-HMAC-secret trick. RSA keys must be declared `rsa-pss-sha512` or `rsa-v1_5-sha256` by your resolver because the key type does not say which. A key passed as a KeyObject has to be a real `node:crypto` `KeyObject` (`instanceof`), not an object with the right-looking fields. Secret keys and private keys, as KeyObjects, PEM text or JWKs, are refused. RSA below 2048 bits is refused (`minRsaModulusBits` can go down to 1024, for old test vectors only).
- **Cavage `hs2019`** leaves the choice to the key, as the draft says, so it verifies with whatever algorithm your resolver declares for that key (for an RSA key, `rsa-v1_5-sha256` or `rsa-pss-sha512`). `rsa-sha256` needs an RSA key declared `rsa-v1_5-sha256`. `rsa-sha1`, `hmac-sha256`, `ecdsa-sha256` and a missing `algorithm` are refused.
- **Covered components.** Your `requiredComponents` list per standard must be present, must not be empty, and an empty covered set is refused. Components are lower case. Variants such as `;sf`, `;key`, `;bs`, `;tr` and `;req`, unknown derived components and `@signature-params` as a component are refused, not skipped.
- **Headers.** Every header line is passed in, so duplicates are visible. A covered header that appears twice (any case), or a duplicated `Signature` or `Signature-Input`, is `duplicate_header`. Duplicates of headers nobody covers are ignored. Values with control characters or non-ASCII bytes are refused.
- **Structured fields.** `Signature-Input`, `Signature` and `Content-Digest` are read by a strict RFC 8941 subset reader. Duplicate dictionary keys or parameters, decimals, unpadded base64, bare keys and anything else outside the subset fail closed. The signature base uses a canonical re-serialization of the parsed parameters, so odd spacing in the received header cannot change what was signed.
- **Time.** RFC 9421 needs `created` (set `requireCreated: false` to waive it). Cavage uses `(created)` only when the signature covers it, and otherwise the covered `Date` header. A `created` that sits outside the signed bytes is ignored on purpose, since anyone could edit it. `created` and `expires` have to be plain digits (no sign, fraction, exponent, blanks or text, at most 15 digits, and still a safe integer in milliseconds). Anything else is `malformed_signature`. An earlier version let a quoted cavage value such as `"abc"` through as `NaN`, which made every age comparison false. Default window is 5 minutes (at most 24 hours) plus 60 seconds of skew (at most 5 minutes). `expires` is honoured.
- **Body.** If `content-digest` (RFC 9421) or `digest` (cavage) is covered and a `body` is supplied, `sha-256` and `sha-512` values are checked in constant time and any mismatch is `digest_mismatch`. The result's `bodyBound` is true only then, and `bodySha256` carries the SHA-256 of the body that was compared. A digest header that names no algorithm this verifier knows (`md5=...`, `sha-1=...`) is `digest_mismatch`, not a pass, so it can never set `bodyBound`. `signatureBaseSha256` is the SHA-256 of the exact signature base that verified. `requireBodyDigest: true` refuses anything else.
- **Nonce and replay.** `requireNonce` and `acceptNonce` are optional hooks. `acceptNonce` is called only after the signature verified, so unsigned input cannot fill your store. A throwing store counts as a refusal. Supplying `acceptNonce` implies `requireNonce`: a signature with no nonce is refused as `missing_nonce`, since it could never be checked against the store. Cavage signatures carry no nonce, so a policy with `acceptNonce` refuses all of them, and peers that sign that way need a policy of their own. Without a store, a captured request can be replayed inside the window. If you act on a delivery that changes state, keep your own seen-set keyed on key id and nonce, or on the activity id.
- **Downgrade.** If `Signature-Input` is present the cavage header is not looked at. Name only the standards your peers use in `standards`.

Not done: the `;req` response form, ECDSA P-384, Ed25519ph, multiple signatures verified together (you pick one label), the `Authorization: Signature` header form, and any HMAC. The authority is normalised (lower case, default port dropped) and `url` must be absolute with no userinfo or fragment. Build it from your configured scheme and host, not from the `Host` header.

### HTTP signature test vectors

| Vector | Source | How it got into the repo |
| --- | --- | --- |
| RFC 9421 Appendix B.2.2 and B.2.3 (RSA-PSS SHA-512), B.2.4 (response, ECDSA P-256), B.2.6 (Ed25519), plus the B.2.1 minimal case which must be refused | [RFC 9421 text](https://www.rfc-editor.org/rfc/rfc9421.txt) | Fetched and extracted by script into `tests/fixtures/http-signature-vectors.json`. Not typed from memory |
| draft-cavage-12 Appendix C.1 (default headers) and C.2 (basic) | [the draft](https://datatracker.ietf.org/doc/html/draft-cavage-http-signatures-12) | Same, same file. The key is 1024-bit RSA, so those tests set `minRsaModulusBits: 1024` |
| draft-cavage-12 Appendix C.3 | same | Included as a case that must not verify. Checked directly with `node:crypto`: the published signature covers a string without the `(created)` and `(expires)` lines that its own `headers` list names. The draft says its vectors are old and possibly wrong. This verifier follows the normative text |

B.2.5 (HMAC) is intentionally not used. Tests also cover wrong key, tampered method, path, host, header and body, a swapped body with a recomputed digest, a body digest that was covered but not supplied, a key id edited to select another key, Ed25519 `S + L` re-encoding, `alg` confusion (`hmac-sha256`, `none`, a different real algorithm), RSA-PSS against v1.5, private and secret keys, weak RSA, a throwing resolver, empty or missing required components, duplicate and case-variant headers, unsupported component forms, query parameter edge cases, authority tricks, clock skew in both directions, expiry, nonce replay, malformed structured fields and oversized input.

## Object integrity proofs (FEP-8b32, `eddsa-jcs-2022`)

`verifyRecommendationObjectIntegrityProof({ document, now, expectedController, resolveVerificationMethod })` follows the W3C cryptosuite: remove `proof`, apply the proof's `@context` (the document's context must start with it, in order), canonicalize with RFC 8785, hash the proof configuration and the document with SHA-256, and check an Ed25519 signature over the two hashes joined. It then requires:

- `type` is `DataIntegrityProof`, `cryptosuite` is `eddsa-jcs-2022`, `proofPurpose` equals the purpose you expect (default `assertionMethod`, which FEP-8b32 requires). Another suite or an unknown proof field is refused, never ignored. A proof array (a set or chain) is refused as `multiple_proofs`.
- The resolver returns `{ publicKeyMultibase, controller, relationships }`. `controller` has to equal `expectedController`, and `relationships` has to list the proof purpose. That is how key substitution and "listed under the wrong relationship" are caught. Your resolver is responsible for reading these from the controller's own actor or DID document.
- `created` is not in the future (beyond skew), `expires` has not passed, and `maxAgeMs` is an optional age limit. Signed objects are meant to be checkable later, so there is no default age limit.
- **Domain and challenge.** A proof can be signed for one audience (`domain`) and one request (`challenge`). Both are covered by the signature, so a proof made for another site is genuine and would otherwise verify anywhere. The check fails closed in both directions, with `expectedDomain` and `expectedChallenge`: a proof that carries a `domain` is refused (`domain_mismatch`) when you gave no `expectedDomain`, a given value has to equal the proof's exactly (no case folding or trailing slash tolerance), and a proof with no `domain` is refused when you expected one. The same rules apply to `challenge` (`challenge_mismatch`). A proof that carries neither is unaffected when you expect neither. The matched values are on the result as `domain` and `challenge`. These fields have to be one bounded string, otherwise the proof is `malformed_proof`. A `domain` that is an array, which newer Data Integrity drafts allow, is refused for the same reason: comparing a list to one expected value needs a rule (any entry, or all of them) that the audience check should not guess, and refusing fails closed. Use a proof with one `domain` string.
- **Nonce.** Same pattern as the HTTP verifier. `requireNonce` refuses a proof without one (`missing_nonce`). `acceptNonce({ verificationMethod, nonce })` runs only after the signature verified, returns false for a nonce seen before (`replayed`), counts a throw as a refusal, and implies `requireNonce`. A proof that carries a nonce, with no `acceptNonce` supplied, still verifies and reports `nonce` on the result: the same proof can then be presented again, as with HTTP signatures. If the nonce is what protects you from replay, supply the store.

The document has to be plain JSON: no getters, class instances, `undefined`, `NaN`, lone surrogates, more than 32 levels, 100,000 values or 1 MiB. An own `__proto__` key is data. The verifier works on a private copy, so changes made to your object while an async resolver runs cannot alter what was checked or what comes back in `document`.

Vector: the W3C Data Integrity EdDSA Cryptosuites, [Appendix B.3](https://www.w3.org/TR/vc-di-eddsa/), extracted by script into `tests/fixtures/data-integrity-eddsa-jcs-2022-vectors.json`. The tests reproduce the canonical forms, both hashes, the combined hash and the signature, then verify the signed credential. FEP-8b32 publishes no signed example of its own (`proofValue` is `...`), so the ActivityPub shaped documents in the tests are signed with a generated key. They test the handling around the suite (controller, purpose, context, time), not the suite.

## Post-quantum ML-DSA-44 (not supported)

Mastodon's `FEDERATION.md` says Mastodon 5.0 verifies HTTP message signatures that use `ml-dsa-44` ([c2sp httpsig-pq v1.0.0](https://c2sp.org/httpsig-pq@v1.0.0)) and top-level object proofs with the `mldsa44-jcs-2024` cryptosuite. (Its bullet list of FEPs names only `eddsa-jcs-2022` for 4.7, while its embedded signatures table lists both suites for 4.7 and 5.0. I took the table.) This library does neither, and does not pretend to:

- An HTTP signature whose `alg` or `algorithm` is `ml-dsa-44` is refused. For RFC 9421 the refusal is `algorithm_mismatch`, because a signature's own claim has to agree with the algorithm the resolved key declares and none of the supported key types is ML-DSA. For draft-cavage it is `unsupported_algorithm`. A resolver that declares `ml-dsa-44` for a key is refused the same way.
- A proof with `cryptosuite: "mldsa44-jcs-2024"` is refused as `unsupported_cryptosuite` before any key lookup. The reason is a fixed string and never echoes the name the sender supplied.
- Nothing is skipped or downgraded, so a message that carries only an ML-DSA signature is unverified, never accepted.

Tests: "an RFC 9421 signature claiming ml-dsa-44 ...", "a cavage signature naming ml-dsa-44 ..." and "an mldsa44-jcs-2024 proof ..." in the two test files named at the bottom of this page. I removed each guard in turn and each of those tests failed, then I restored it.

What supporting them would take: a verifier for ML-DSA-44 keys and signatures (FIPS 204), the key encodings (`publicKeyMultibase` for the cryptosuite, and the key format in the httpsig-pq spec), and the signature base and proof hashing rules those two specs define, plus test vectors from them. I did not read either spec closely, so this is a list of what to check, not an estimate.

Can `node:crypto` do it? I ran `crypto.generateKeyPairSync("ml-dsa-44")`, then `crypto.sign(null, ...)` and `crypto.verify(...)`, on each Node version installed in the sandbox:

| Node | OpenSSL | Result |
| --- | --- | --- |
| 18.20.8 | 3.0.16 | `ERR_INVALID_ARG_VALUE`, key type not supported |
| 20.20.2 | 3.0.19 | `ERR_INVALID_ARG_VALUE`, key type not supported |
| 22.23.4 | 3.5.9 | `ERR_INVALID_ARG_VALUE`, key type not supported |
| 24.22.1 | 3.5.9 | Works. Signature 2420 bytes, verify returned true, `asymmetricKeyType` is `ml-dsa-44` |

The package declares Node 20.11 or later, so the supported range cannot rely on `node:crypto` for ML-DSA today. Support would need either a Node 24 floor, a feature-detected optional path, or a dependency, and the last is the decision this project has avoided so far. Not built, and not decided.

## ATProto repo record proofs

`verifyRecommendationAtprotoRepoRecordProof({ car, did, collection, rkey, didDocument, now })` takes the CAR that `com.atproto.sync.getRecord` returns: the signed commit, the MST nodes on the path to the record, and the record block. It checks, from the bytes up:

1. The CAR header (version 1, exactly one root), and every block's SHA-256 against its CID, with limits on file size (1 MiB), block count (256) and block size (256 KiB). You can tighten them. They cannot go past 8 MiB, 4096 blocks and 1 MiB.
2. The commit: exactly `did`, `version` (3), `data`, `rev`, `prev` and `sig`, its `did` equal to yours, `rev` a TID, and not dated more than five minutes ahead of your clock. With `maxCommitAgeMs` set, also not older than that (`stale_commit`). There is no default limit, on purpose: a repo that has not changed lately has an old head commit and is still valid, so a default would refuse honest accounts. Set it when the answer has to reflect recent state. It bounds the commit's own timestamp, so it does not prove the record is unchanged since, only that the signer vouched for the repo state recently.
3. The signature over the DAG-CBOR bytes of the commit without `sig`, against the `#atproto` key in your DID document (secp256k1 or P-256, compressed). High-S signatures are refused, since each signature has exactly one valid encoding in ATProto.
4. The tree path from the commit's `data` CID down to `collection/rkey`: node shape, prefix compression, strictly increasing keys, every key in a node on one layer (leading zero bit pairs of SHA-256 of the key), and each child exactly one layer below its parent. Reaching the key gives `present` with the record CID and the decoded record. Reaching an empty slot gives `absent`. A block the path needs that the CAR does not carry is `incomplete_proof`.

The DAG-CBOR decoder is strict and bounded: shortest-form integers, definite lengths only, text map keys in length-then-bytewise order with no duplicates, valid UTF-8, no floats, no `undefined`, no tags except 42, CIDs only as CIDv1 sha2-256 with the dag-cbor or raw codec, a depth limit and a node limit, and nothing after the last item. Records come back in the ATProto JSON form (`$link`, `$bytes`) and deep-frozen. The record's CID has to use the dag-cbor codec (a raw-codec CID is `malformed_record` even when the hash matches), and a record map that has a `$link` or `$bytes` key anywhere is `malformed_record`, because rendered as JSON it would look the same as a real CID or byte string.

What this does **not** do: it checks the tree only along the path (the signer is trusted for canonical shape elsewhere, the same way `@atproto/repo`'s own proof check works), does not validate the record against its lexicon or check that `$type` matches the collection, does not walk a full repo CAR (`getRepo`) or read firehose events (the separate verifiers in [`atproto-repo-verification.md`](atproto-repo-verification.md) do), does not check that `prev` links to the previous commit or that `rev` only goes forward (that needs state), and does not verify the DID document itself (PLC operations, `did:web` hosting, key rotation).

A result is only as fresh as the CAR. A commit that is a year old and still the head verifies, and so does a commit from before a delete. Fetch the CAR yourself, just now, from the account's PDS, and treat `verifiedAt` as "when I checked these bytes".

Vectors and checks:

| Check | Source |
| --- | --- |
| MST key heights | `mst/key_heights.json` from [atproto-interop-tests](https://github.com/bluesky-social/atproto-interop-tests), commit 056e5741, copied unchanged into `tests/fixtures/atproto-interop-mst-key-heights.json` |
| DAG-CBOR decode, re-encode and CID | `data-model/data-model-fixtures.json` from the same repository, copied unchanged into `tests/fixtures/atproto-interop-data-model-fixtures.json` |
| A real `getRecord` CAR for a present record and one for an absent record | Fetched from the live network for the public account atproto.com, with the DID document from plc.directory, saved in `tests/fixtures/atproto-repo-proof-vectors.json`. Both were also checked with `@atproto/repo`'s `verifyProofs` in a scratch install outside this repo (not a dependency), which agreed on the present claim and the absent claim and refused a false absence claim |
| Every byte of the real CAR | The test flips each byte in turn. None may verify |
| Synthetic repos (secp256k1 and P-256), built in the tests with `node:crypto` and the codec under test | Used for bad commits, high-S, wrong key, unsorted or mislayered trees, missing blocks, limits and header problems. These prove structural handling, not agreement with the official library |

Fixtures pin the DID document that matched the CAR. The account may rotate its key later, and the tests stay offline.

The `@atproto/repo`, `@ipld/dag-cbor` and `multiformats` packages were **not** needed for this scope and are not imported anywhere.

## Signature-class attestations

`createRecommendationProofAttestation({ proof, subjectId, sourceIds, kind, claim, verifierId, evidence, select })` issues a `protocol_signature` attestation (authority `protocol_native`, proof class `signature`) and only when `proof` is a `verified: true` result that one of the verifiers (the three above, the whole-repo verifier or the firehose commit verifier) returned in this process. The check is a `WeakMap` keyed by the result object, so a copy, a JSON round trip, a `structuredClone`, a `Proxy` or a hand-written object is refused with `not_a_verified_proof`. Origin-only fetches have no path to this function.

- **The content is bound to the proof.** Each verifier takes a snapshot of the content it checked, at verification time, and the attestation's `contentDigest` is the digest of that snapshot, not of whatever the caller passes. The snapshot is a copy or a frozen value that nothing outside the verifier can reach: changing your buffer, your input object or the document you passed in after verification does not change it. `evidence` is optional. If you give it, it has to digest (`recommendationEvidenceContentDigest`) to the same value, otherwise the call is refused as `evidence_mismatch`. The digest of `evidence` is taken during the call, so changing the evidence object afterwards has no effect on the attestation. A getter, a `toJSON` function, a class instance or anything else that is not plain data is refused (`invalid_attestation_input`) rather than read. The snapshot is:
  - Object proofs: the verified `document` (the signed document without its `proof`), a deep-frozen copy. The same object is returned as `result.document`.
  - Repo proofs: `{ did, collection, rkey, commitCid, recordCid, record }`, so the attestation also names the signed commit. `did`, `collection` and `rkey` are read from your input once, before anything is checked, and the record is the deep-frozen record on the result. An `absent` result is refused (`record_absent`), since an attestation reads as a positive claim.
  - Whole-repo and firehose commit results: one record, chosen with `select: { path }`. `{ proofType, did, path, recordCid, rev, commitCid, record }` (a firehose commit adds `action` and `continuity`; an `unchained` commit does not authenticate `action`, see the continuity notes in that page). `select` is required for these two and refused for every other proof. See [`atproto-repo-verification.md`](atproto-repo-verification.md).
  - HTTP signatures: the body, parsed as JSON from UTF-8, but only when a covered digest header matched the supplied body (`bodyBound: true`). The verifier copies your `Uint8Array` before it hashes it, and the digest check and the attestation both use that copy. A signature over headers alone, or over a digest with no body supplied, is refused (`body_not_bound`). A body that is not JSON, or is too large to digest, is refused as `invalid_attestation_input`. Evidence derived from the body some other way is refused too, because the library cannot see how it was derived. If you need other derived evidence, check it yourself and use `createRecommendationEvidenceAttestation` with the origin class.
- **Memory.** A verified result keeps its snapshot until the result is garbage collected (the registry is weak, so it never keeps a result alive). For HTTP that is a copy of the body, kept even if nobody attests. The verifier checks the size from the buffer's real byte count (a subclass that reports a smaller `length` does not get past it) before it copies, so a body over 8 MiB is refused and the copy a result keeps is at most 8 MiB. For repo proofs it is a few strings plus the record, which is already on the result. It does not hold your CAR bytes, DID document or input object. The exception is a whole-repo result, which keeps a private copy of the CAR (up to `maxCarBytes`) so it can decode records later. For object proofs it is the document, which is also on the result. If you keep many verified HTTP results around, drop them when you are done.
- **JSON bodies and duplicate keys.** The body is read with `JSON.parse`, which keeps the last of two members with the same name. The attestation therefore binds one reading of a body, and another parser may read `{"a":1,"a":2}` as `a = 1`. If the signed body can come from a party you do not trust, check it for duplicate keys before you rely on its content.
- **What an attestation proves.** This process verified a signature, by a key your resolver supplied, over exactly the content whose digest it carries, as that content stood when the verifier ran. Time (`verifiedAt`, `expiresAt`) comes from the verified result. Subject, source ids, kind and claim are your statement about what the content is for, and nothing checks them against the content. One verified result can back several attestations. It does not show that the key belongs to the identity you care about, or that the state is still current.
- `verifiedAt` is the clock you gave the verifier. The attestation expires when the proof's `expires` does. The lifecycle's own freshness window (15 minutes by default) still applies.
- Refusals are `not_a_verified_proof`, `record_absent`, `body_not_bound`, `selection_required`, `evidence_mismatch` and `invalid_attestation_input`. Nothing throws. `selection_required` is new, so a caller with an exhaustive `switch` over `RecommendationProofAttestationRefusal` needs a new case to compile.

No new attestation mechanism was added: `protocol_signature` already existed and is not issued by anything else in the library, so a v0.4.0 caller's `switch` over `RecommendationEvidenceAttestationMechanism` still compiles.

What is issuable now, by evidence:

| Evidence | Attestation | Issuer |
| --- | --- | --- |
| ATProto label | `atproto_label_signature` | `createRecommendationAtprotoLabelAttestation` (unchanged) |
| ActivityPub delivery with a covered, matching body digest | `protocol_signature` | `createRecommendationProofAttestation` after `verifyRecommendationHttpMessageSignature` |
| ActivityPub object with an `eddsa-jcs-2022` proof | `protocol_signature` | `createRecommendationProofAttestation` after `verifyRecommendationObjectIntegrityProof` |
| ATProto record present in a signed repo | `protocol_signature` | `createRecommendationProofAttestation` after `verifyRecommendationAtprotoRepoRecordProof` |
| One record from a verified whole repo, or one operation from a verified firehose commit | `protocol_signature` | `createRecommendationProofAttestation` with `select`, after `verifyRecommendationAtprotoRepo` or `verifyRecommendationAtprotoFirehoseFrame` |
| Anything fetched over HTTPS without a signature | `https_origin` or `authenticated_fetch` only | `createRecommendationEvidenceAttestation`, origin class, never signature |

## The attestation default

`minimumAttestation` is still off by default and this change does not turn it on. `tests/recommendation-attestation-default.test.ts` pins that: a lifecycle with no `evidenceVerifier` accepts events without attestations and reports `unverified`, and it ignores attestations that were passed in. The same file shows the whole path with the policy on, from a signed HTTP request through the verifier and `createRecommendationProofAttestation` to a `verified` lifecycle result.

Turning it on by default makes every call that does not carry attestations fail with `RecommendationEvidenceVerificationError`, so it breaks every v0.4.0 caller that uses the lifecycle. The precondition is that a shipped adapter issues attestations end to end, so a caller who just wires up the adapters gets accepted evidence. That is still not met. One path now does part of it: a curated-set read through `createRecommendationPublicJsonCuratedAccountSetTransport` produces an origin read receipt, and the library derives `https_origin` attestations from it. That covers only the events a set read can show (set deleted, set not discoverable, set sensitive, member revoked or rejected), member consent and curated-set provenance, and it is origin class, not signature. Moved, deleted and lost-verification accounts, disappeared sources, lost provider capabilities and app-generated events have no such path, and the other adapters still drop the signature, the headers and the CAR before the event reaches the lifecycle (see the adapter table in `phase7-onboarding-lifecycle.md`). A default of `signature` would refuse all of it, and a default of `origin` would still refuse most hand-built events. [`attestation-adapter-wiring.md`](attestation-adapter-wiring.md) records the decision to leave the default off and the exact list of what a flip would break. For signature-class evidence, something has to verify a proof while it still has it and carry the attestation along. The verifiers and the issuer exist, so that wiring is possible, and it is the next step.

When that exists, the change is in `src/recommendation/onboarding-lifecycle.ts` where the option is normalized (the `evidenceVerifier` constant around line 460). Today:

```ts
options.evidenceVerifier === undefined ? undefined : normalizeRecommendationEvidenceVerificationOptions(options.evidenceVerifier)
```

It becomes a default of `{ minimumAttestation: "signature" }` when the option is absent. A real flip also needs a way to opt out (for example `evidenceVerifier: null`) so that callers who cannot attest are not locked out, a "Breaking changes" entry in the changelog, and the default test above changed on purpose. The decision to leave it off for now is recorded in [`attestation-adapter-wiring.md`](attestation-adapter-wiring.md).

## Remaining work

Done is not the same as complete, so here is what is still open.

**HTTP signatures**

- A key fetcher for actor documents and `publicKeyPem` that is SSRF-safe, plus a cache with a short TTL and a key rotation story. The public JSON fetcher from the Mastodon source work is on main and is the likely base, but it is not wired to the verifiers, and it needs a decision on accepting `application/activity+json` and `application/did+json` responses.
- Mastodon-style Linked Data Signatures (`RsaSignature2017`, still sent by older servers) and `eddsa-rdfc-2022` need RDF Dataset Canonicalization, which means a JSON-LD processor and a safe context loader. That is a dependency decision. It was not attempted. [`ld-signatures-assessment.md`](ld-signatures-assessment.md) covers who needs these, what verifying them takes and when it would be worth building.
- The RFC 9421 pieces listed under "Not done" above.
- A shared nonce or activity-id replay store. The hook is there and the store is yours.

**Object proofs**

- Proof sets and chains, `eddsa-rdfc-2022`, and other cryptosuites.
- Fetching the controller document, checking `assertionMethod` membership, and the FEP-fe34 origin checks. The resolver contract says what to return. Writing it is application work.

**ATProto repo proofs**

- Whole-repo and firehose verification, and `did:plc` / `did:web` document fetching, are built (see [`atproto-repo-verification.md`](atproto-repo-verification.md)). Still open: a PLC audit log check, handle verification, a connect-time address check against DNS rebinding, and keeping `seq` and `rev` state and any caching, which belong to the application.
- Lexicon validation of the record, and blob reference checks.
- Wiring a verifier into the `protocol-source-*` adapters so they keep the CAR and attach an attestation.

**Dependency decision for the repo items**: none was needed. The whole-repo and firehose verifiers are in core with no new dependency, and the evidence (cross-checks against `@atproto/repo` in a scratch install) is in the Dependencies section of [`atproto-repo-verification.md`](atproto-repo-verification.md).

## Running the tests

```
pnpm test
```

The relevant files are `tests/recommendation-http-message-signature.test.ts`, `tests/recommendation-object-integrity-proof.test.ts`, `tests/recommendation-atproto-repo-proof.test.ts`, `tests/recommendation-proof-attestation.test.ts` and `tests/recommendation-attestation-default.test.ts`. They are offline.

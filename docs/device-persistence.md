# Device persistence backends

This page covers where a user's profile and candidate events can be stored on their own device, what the library checks for you, and what is still open. It is about the `device_owned` + `local_only` placement described in [`local-first-state-placement.md`](local-first-state-placement.md).

## What exists

| Piece | Where | Shipped in the package |
| --- | --- | --- |
| `RecommendationDeviceRecordStore`, the storage shape a backend implements | `src/recommendation/device-record-store.ts` | Yes, exported from the entry point |
| `createRecommendationDeviceProfilePersistenceAdapter`, `createRecommendationDeviceCandidateEventStore`, `exportRecommendationDeviceSubjectData` | same file | Yes |
| `createInMemoryRecommendationDeviceRecordStore` | same file | Yes (ephemeral, for tests and as the behavioral reference) |
| Conformance suite `runRecommendationDeviceStoreConformance` | `examples/device-persistence/device-persistence-conformance.ts` | No |
| File store (`node:fs`) and SQLite store (`node:sqlite`) | `examples/device-persistence/` | No |

Everything in the package is pure TypeScript with no I/O and no new dependency. The disk and SQLite code sits under `examples/`, which `package.json` leaves out of the tarball (`!dist/examples`). A boundary test (`tests/phase8-reference-boundaries.test.ts`) checks that the package file does not import `node:fs`, `node:sqlite` or an IndexedDB global, and that the example backends use no network module.

## The storage shape

A backend implements three methods over string values:

```ts
interface RecommendationDeviceRecordStore {
  readonly storageManifest: RecommendationStateStorageAdapterManifest;
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expected: string | null }): Promise<void>;
  delete(key: string): Promise<void>;
}
```

`put` with `expected` is the compare-and-set. In one atomic step it checks that the stored value is exactly `expected` (`null` meaning nothing stored) and otherwise throws `RecommendationDeviceRecordConflictError` without writing. `delete` has to remove the data for real, and a later `get` must not find it, including after a restart.

Keys are always `profile:<64 hex>` or `events:<64 hex>`. The profile key is the library's existing hashed subject key. The event key is a SHA-256 of the subject id (`createRecommendationDeviceEventKey`). A backend must not build a file name, SQL text or object-store name from anything else. `assertRecommendationDeviceRecordKey` is exported for that.

## What the wrappers check

These checks sit in the wrappers so a new backend cannot forget them.

- **Placement.** Both wrappers refuse a manifest that is not `device_owned` and `local_only`, that needs the network, cannot work offline, is not exportable or deletable, is publicly readable, or lacks the domain the wrapper stores. The manifest is checked before the store is touched.
- **Subject binding.** A record read back must name the subject it was asked for. A record copied under another subject's key is refused, not returned.
- **Size.** Values are limited to 1 MiB (`MAX_RECOMMENDATION_DEVICE_RECORD_BYTES`) on write and on read.
- **Damage.** Unparseable, wrongly shaped or oversized stored data throws. It is never treated as "no record", because that would make a damaged consent or event record look like a clean slate. Deleting the key clears it.
- **Compare-and-set for events.** `supportsCompareAndSet` is `true`. The digest comparison runs in the wrapper, and the write goes through the backend's atomic `put` with the exact string that was read, so two writers that read the same record cannot both succeed.
- **Export.** `exportRecommendationDeviceSubjectData` reads exactly two keys derived from the subject. A damaged record makes it throw instead of returning a short export.

## What it does not do

- `encryptedAtRest` stays whatever the backend declares, and the library cannot check it. The reference backends say `false`.
- The file store is for one process. Two processes on one directory are not coordinated. The SQLite store takes the database write lock for each compare-and-set, so it is safe across connections, but the example has not been used under real multi-process load.
- Deletion removes the record through the backend. It cannot promise that flash storage, file system journals or backups no longer hold the bytes. The SQLite store turns on `secure_delete` so freed pages are overwritten.
- Retention and expiry are the engine's job, not the backend's.
- Nothing here syncs between devices. Keep the store out of any sync service the app operates itself, or it stops being device-owned.

## Testing a backend

Copy `examples/device-persistence/device-persistence-conformance.ts` next to your backend's tests and call it with a harness factory:

```ts
runRecommendationDeviceStoreConformance("my backend", async () => ({
  open: (manifest) => createMyStore({ ...(manifest ? { storageManifest: manifest } : {}) }), // new object, same data
  tamperAll: async (value) => { /* make every stored value read back as `value`, bypassing the store */ },
  breakStorage: async () => { /* optional: damage the backend's own format */ },
  dispose: async () => { /* remove the data */ }
}));
```

`open` has to behave like a restart: nothing may survive in memory between calls. The suite covers stale-write refusal, read-your-writes, delete then read, deletion across a restart, one winner among concurrent compare-and-set writers, no lost updates under retry, key and value bounds, hostile subject ids (`../`, `__proto__`, SQL text, very long ids, control characters, case and Unicode look-alikes), records swapped between subjects, corrupted data, export isolation, consent revocation clearing the profile and events for one subject only, and refusal of 14 non-device manifests. `tests/device-persistence-conformance.test.ts` runs it against the in-memory, file and SQLite stores. I checked that it has teeth by breaking the stores on purpose (ignoring the expected value, skipping the delete, dropping the subject check) and seeing tests fail.

## Plan for IndexedDB

Status: **not built.** Node has no IndexedDB, so the backend cannot run in this repository's CI without a browser or a fake.

The design is small. One database, one object store named `records` with out-of-line string keys, and each call is one transaction.

- `get`: a `readonly` transaction.
- `put` without `expected`: a `readwrite` transaction and `store.put`.
- `put` with `expected`: one `readwrite` transaction that does `store.get`, compares in the request callback, then `store.put` or aborts with a conflict. Do not `await` anything else inside it, or the transaction commits early. This makes the compare-and-set atomic across tabs.
- `delete`: a `readwrite` transaction and `store.delete`, resolved on the transaction's `complete` event, not the request's `success`.
- `open()` in the harness opens a new connection. `tamperAll` rewrites values through a second connection.

Open points to decide before building:

1. **How to run the suite.** Either a browser runner (Playwright or Vitest browser mode) or `fake-indexeddb` as a dev dependency. A fake does not prove real browser behavior, so a browser run should still gate a release.
2. **Eviction.** Browsers can clear origin storage under pressure. The app should ask for `navigator.storage.persist()` and tell the user when it is refused.
3. **Deletion.** IndexedDB deletes logically and the bytes can stay in the browser's own files for a while. Say so in the app's privacy text.
4. **Where it lives.** See the decision below.

## Plan for SQLite

Status: **built for `node:sqlite` only, as an example** (`examples/device-persistence/sqlite-device-record-store.ts`). It passes the full suite here.

- `node:sqlite` arrived in Node 22.5 and prints an experimental warning (checked on Node 22.23 here, no flag needed). It does not exist on Node 20, and this package's `engines` field is `>=20.11.0`. The test loads it with a dynamic import and skips by name on older Node, so `pnpm test` still passes there.
- The example never imports `node:sqlite` at runtime. It takes an open `DatabaseSync` from the caller and uses `import type` only.
- Because the module is experimental, its API can change between Node releases. That is the main reason it stays an example.
- For a browser or a mobile app, SQLite means SQLite WASM with OPFS, `better-sqlite3`, `expo-sqlite` or similar. Each is a dependency and a different API. The shape and the suite stay the same, and only the harness changes.

## Decisions for the maintainer

1. **Where backends ship.** Options: (a) examples only, which is the current state, with no support promise; (b) a separate optional subpath such as `open-interest-clusters/device-stores` that is not imported by the main entry point and carries any optional peer dependency; (c) separate packages per backend. My suggestion is (a) until someone needs a backend in production, then (b) for IndexedDB, because it needs no dependency and is the one browser apps will use. A subpath needs a `package.json` `exports` entry, a change to the entrypoint check script and the API-surface test, so it is a release decision.
2. **Whether to export the conformance suite.** It imports `node:test`, so it cannot live in the main entry point. It would have to be a subpath too (b above), or stay copy-and-paste.
3. **Node SQLite support.** Decide whether to keep `node:sqlite` as an example, wait until it leaves experimental status, or document `better-sqlite3` instead. Adding either needs a dependency decision and was not done.
4. **How to run the IndexedDB suite.** Browser runner, `fake-indexeddb`, or both, as above.
5. **Encryption at rest.** The manifests say `encryptedAtRest: false`. Whether to offer an optional encrypting wrapper (Web Crypto, with the key kept by the platform) is open.

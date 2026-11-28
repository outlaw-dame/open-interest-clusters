// A conformance suite for device-owned persistence backends (IndexedDB, SQLite, files, or anything else
// that can implement `RecommendationDeviceRecordStore`). Call `runRecommendationDeviceStoreConformance`
// from a test file with a factory for your backend and it registers node:test cases. It checks the
// behavior the consent contract depends on: refused stale writes, durable deletion, subject isolation,
// failing closed on damage, and refusing a store that is not private to the device.
// Copy this file next to your backend's tests. It is not part of the published package.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RECOMMENDATION_DEVICE_RECORD_BYTES,
  RecommendationCandidateEventConflictError,
  RecommendationDeviceRecordConflictError,
  buildRecommendationCandidateEventRecord,
  checkRecommendationCandidateEventStoreCompareAndSet,
  createEmptyRecommendationProfileSnapshot,
  createRecommendationCandidateEventDeletionInvalidator,
  createRecommendationDerivedDataDeletionIntent,
  createRecommendationDeviceCandidateEventStore,
  createRecommendationDeviceEventKey,
  createRecommendationDeviceProfilePersistenceAdapter,
  createRecommendationProfileSubjectKey,
  deleteRecommendationProfileStoreRecord,
  exportRecommendationDeviceSubjectData,
  readRecommendationProfileStoreRecord,
  recommendationCandidateEventRecordDigest,
  writeRecommendationProfileStoreRecord,
  type RecommendationCandidateEventRecord,
  type RecommendationDeviceRecordStore,
  type RecommendationStateStorageAdapterManifest
} from "../../src/index.js";

export interface DeviceStoreHarness {
  /**
   * A store object over the same underlying data. Every call must behave like a fresh start of the app:
   * nothing from an earlier store object may be carried in memory. Pass a manifest to replace the default.
   */
  open(storageManifest?: RecommendationStateStorageAdapterManifest): RecommendationDeviceRecordStore;
  /** Rewrites every stored value so it reads back as `value`, going around the store object. */
  tamperAll(value: string): Promise<void>;
  /** Optional. Damages the backend's own format (a truncated file, a broken row) so reads hit the backend's parser. */
  breakStorage?(): Promise<void>;
  dispose(): Promise<void>;
}

const at = (index: number): string => new Date(Date.UTC(2030, 0, 1, 0, 0, index)).toISOString();
const MAX = MAX_RECOMMENDATION_DEVICE_RECORD_BYTES;

/** Valid subject ids that an attacker would try to use as another subject's key or as an injection. */
export const HOSTILE_SUBJECT_IDS: readonly string[] = Object.freeze([
  "../", "../../etc/passwd", "..\\..\\windows", "%2e%2e%2f", "__proto__", "constructor", "prototype", "toString",
  "a/b", "' OR '1'='1", "\"; DROP TABLE records; --", "alice", "Alice", "ALICE", "\u0430lice" /* Cyrillic a */,
  "\u00e1lice", "a\u0301lice" /* same letters, different code points */, "\u{1F600}", "x".repeat(512),
  "profile:" + "0".repeat(64), "events:" + "0".repeat(64)
]);

/** Subject ids the library refuses. A backend must never see a key made from one. */
export const INVALID_SUBJECT_IDS: readonly string[] = Object.freeze([
  "", " ", " lead", "trail ", "x".repeat(513), "a\u0000b", "a\nb", "a\tb", "a\u007fb", "a\u0085b"
]);

const BAD_KEYS: readonly unknown[] = Object.freeze([
  "", "../x", "profile:../../x", "__proto__", "profile:" + "A".repeat(64), "profile:" + "0".repeat(63),
  "profile:" + "0".repeat(65), "other:" + "0".repeat(64), "profile:" + "0".repeat(64) + "\n", "profile:" + "0".repeat(64) + "/x",
  "x".repeat(100_000), "profile:\u0000", 42, null, undefined, {}, ["profile:" + "0".repeat(64)]
]);

const GARBAGE: readonly string[] = Object.freeze([
  "not json", "[]", "null", "\"text\"", "{}", "{\"schemaVersion\":\"x\"}", "{\"subjectKey\":1}",
  "{\"__proto__\":{\"polluted\":true}}", "x".repeat(MAX + 1)
]);

function manifestWith(overrides: Record<string, unknown>): RecommendationStateStorageAdapterManifest {
  return {
    adapterId: "conformance-device",
    domains: ["interest_profile", "candidate_lifecycle_events"],
    authority: "device_owned",
    processingBoundary: "local_only",
    persistence: "persistent",
    requiresNetwork: false,
    supportsOffline: true,
    userExportable: true,
    userDeletable: true,
    encryptedAtRest: false,
    ...overrides
  } as RecommendationStateStorageAdapterManifest;
}

type Wrapper = "profile" | "events" | "export";
const ALL_WRAPPERS: readonly Wrapper[] = ["profile", "events", "export"];
// A store that only declares one domain is fine for that wrapper, so those two cases name what they refuse.
const BAD_MANIFESTS: ReadonlyArray<readonly [string, RecommendationStateStorageAdapterManifest] | readonly [string, RecommendationStateStorageAdapterManifest, readonly Wrapper[]]> = Object.freeze([
  ["user_owned pod", manifestWith({ authority: "user_owned", processingBoundary: "server_allowed", requiresNetwork: true, supportsOffline: false })],
  ["device_owned but server_allowed", manifestWith({ processingBoundary: "server_allowed" })],
  ["user_owned but local_only", manifestWith({ authority: "user_owned" })],
  ["provider_owned", manifestWith({ authority: "provider_owned" })],
  ["shared_operator", manifestWith({ authority: "shared_operator" })],
  ["needs the network", manifestWith({ requiresNetwork: true })],
  ["not offline", manifestWith({ supportsOffline: false })],
  ["not exportable", manifestWith({ userExportable: false })],
  ["not deletable", manifestWith({ userDeletable: false })],
  ["publicly readable", manifestWith({ publiclyReadable: true })],
  ["no profile domain", manifestWith({ domains: ["candidate_lifecycle_events"] }), ["profile", "export"]],
  ["no event domain", manifestWith({ domains: ["interest_profile"] }), ["events", "export"]],
  ["unknown authority", manifestWith({ authority: "anyone" })],
  ["malformed", { adapterId: "x" } as unknown as RecommendationStateStorageAdapterManifest]
]);

async function rejectsWith(work: () => Promise<unknown>, type: new (...args: never[]) => Error, message: string): Promise<void> {
  await assert.rejects(work, (error: unknown) => error instanceof type, message);
}

export function runRecommendationDeviceStoreConformance(label: string, createHarness: () => Promise<DeviceStoreHarness> | DeviceStoreHarness): void {
  const named = (name: string) => `${label}: ${name}`;
  const withHarness = (name: string, body: (harness: DeviceStoreHarness) => Promise<void>) => {
    test(named(name), async () => {
      const harness = await createHarness();
      try { await body(harness); } finally { await harness.dispose(); }
    });
  };
  const profileRecord = (subjectId: string, index: number) => ({
    subjectId, writtenAt: at(index), profile: createEmptyRecommendationProfileSnapshot(at(index))
  });
  const eventRecord = (subjectId: string, index: number): RecommendationCandidateEventRecord =>
    buildRecommendationCandidateEventRecord(subjectId, [], at(index));
  const key = (subjectId: string) => createRecommendationProfileSubjectKey({ subjectId });

  // Raw store contract

  withHarness("read-your-writes, and a missing key reads as null", async (harness) => {
    const store = harness.open();
    const k = key("raw-a");
    assert.equal(await store.get(k), null);
    await store.put(k, "one");
    assert.equal(await store.get(k), "one");
    await store.put(k, "two");
    assert.equal(await store.get(k), "two");
    assert.equal(await store.get(key("raw-b")), null);
  });

  withHarness("compare-and-set refuses a stale write and leaves the stored value alone", async (harness) => {
    const store = harness.open();
    const k = key("cas");
    await store.put(k, "v1", { expected: null });
    await rejectsWith(() => store.put(k, "late", { expected: null }), RecommendationDeviceRecordConflictError, "expected null but a value exists");
    await rejectsWith(() => store.put(k, "late", { expected: "v0" }), RecommendationDeviceRecordConflictError, "wrong expected value");
    assert.equal(await store.get(k), "v1");
    await store.put(k, "v2", { expected: "v1" });
    await rejectsWith(() => store.put(k, "v3", { expected: "v1" }), RecommendationDeviceRecordConflictError, "old expected value");
    assert.equal(await store.get(k), "v2");
    await rejectsWith(() => store.put(key("cas-missing"), "x", { expected: "something" }), RecommendationDeviceRecordConflictError, "expected a value on a missing key");
    assert.equal(await store.get(key("cas-missing")), null, "a refused write must not create the key");
  });

  withHarness("concurrent writers are serialized: one compare-and-set winner, no lost updates", async (harness) => {
    const store = harness.open();
    const k = key("race");
    const first = await Promise.allSettled(Array.from({ length: 24 }, (_, index) => store.put(k, `writer-${index}`, { expected: null })));
    assert.equal(first.filter((result) => result.status === "fulfilled").length, 1);
    assert.ok(first.filter((result) => result.status === "rejected").every((result) => (result as PromiseRejectedResult).reason instanceof RecommendationDeviceRecordConflictError));
    assert.match((await store.get(k)) ?? "", /^writer-\d+$/u);

    // Each writer increments a counter with read, compare-and-set and retry. Any lost update shows in the total.
    const counter = key("counter");
    await store.put(counter, "0");
    await Promise.all(Array.from({ length: 24 }, async () => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const held = await store.get(counter);
        try { await store.put(counter, String(Number(held) + 1), { expected: held }); return; } catch (error) {
          if (!(error instanceof RecommendationDeviceRecordConflictError)) throw error;
        }
      }
      throw new Error("writer starved");
    }));
    assert.equal(await store.get(counter), "24");
  });

  withHarness("delete then read returns nothing, and deleting twice is fine", async (harness) => {
    const store = harness.open();
    const k = key("del");
    await store.put(k, "value");
    await store.delete(k);
    assert.equal(await store.get(k), null);
    await store.delete(k);
    await store.delete(key("never-existed"));
    await store.put(k, "again", { expected: null });
    assert.equal(await store.get(k), "again", "after a delete the key is empty, so expecting null works");
  });

  withHarness("data and deletion are durable across a simulated restart", async (harness) => {
    const k = key("durable");
    const gone = key("durable-gone");
    const first = harness.open();
    await first.put(k, "kept");
    await first.put(gone, "secret");
    await first.put(k, "kept-2", { expected: "kept" });
    await first.delete(gone);
    const second = harness.open();
    assert.equal(await second.get(k), "kept-2");
    assert.equal(await second.get(gone), null, "a deleted record does not come back after a restart");
    await second.delete(k);
    assert.equal(await harness.open().get(k), null);
  });

  withHarness("keys that do not have the exact expected shape are refused everywhere, and nothing is stored", async (harness) => {
    const store = harness.open();
    for (const bad of BAD_KEYS) {
      await assert.rejects(() => store.get(bad as string), TypeError, `get ${String(bad).slice(0, 20)}`);
      await assert.rejects(() => store.put(bad as string, "x"), TypeError, `put ${String(bad).slice(0, 20)}`);
      await assert.rejects(() => store.delete(bad as string), TypeError, `delete ${String(bad).slice(0, 20)}`);
    }
    const good = key("after-bad-keys");
    assert.equal(await store.get(good), null);
  });

  withHarness("values are bounded: empty, non-string and oversized values are refused and the old value stays", async (harness) => {
    const store = harness.open();
    const k = key("bounded");
    await store.put(k, "small");
    for (const bad of ["", 7, null, undefined, {}, "x".repeat(MAX + 1), "\u{1F600}".repeat(Math.floor(MAX / 4) + 1)]) {
      await assert.rejects(() => store.put(k, bad as string), TypeError);
    }
    assert.equal(await store.get(k), "small");
    const atLimit = "y".repeat(MAX);
    await store.put(k, atLimit);
    assert.equal(await harness.open().get(k), atLimit, "a value exactly at the limit round-trips");
  });

  // Profile persistence through the library's own entry points

  withHarness("profile: write, read back, replace, and restart", async (harness) => {
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    assert.equal(await readRecommendationProfileStoreRecord(adapter, { subjectId: "p1" }), null);
    await writeRecommendationProfileStoreRecord(adapter, profileRecord("p1", 1));
    assert.equal((await readRecommendationProfileStoreRecord(adapter, { subjectId: "p1" }))?.writtenAt, at(1));
    await writeRecommendationProfileStoreRecord(adapter, profileRecord("p1", 2));
    const reopened = createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    assert.equal((await readRecommendationProfileStoreRecord(reopened, { subjectId: "p1" }))?.writtenAt, at(2));
  });

  withHarness("profile: hostile subject ids stay in their own slot, in both directions", async (harness) => {
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    // Reading ids that were never written must find nothing, even when they look like written ones.
    for (const id of HOSTILE_SUBJECT_IDS) assert.equal(await readRecommendationProfileStoreRecord(adapter, { subjectId: id }), null, id.slice(0, 20));
    for (const [index, id] of HOSTILE_SUBJECT_IDS.entries()) await writeRecommendationProfileStoreRecord(adapter, profileRecord(id, index));
    const reopened = createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    for (const [index, id] of HOSTILE_SUBJECT_IDS.entries()) {
      const record = await readRecommendationProfileStoreRecord(reopened, { subjectId: id });
      assert.equal(record?.writtenAt, at(index), `${id.slice(0, 20)} reads its own record`);
      assert.equal(record?.subjectKey, key(id));
    }
    assert.equal(new Set(HOSTILE_SUBJECT_IDS.map(key)).size, HOSTILE_SUBJECT_IDS.length, "no two ids share a key");
    // A salt or namespace is a different keyspace, so it cannot read the unsalted records.
    assert.equal(await readRecommendationProfileStoreRecord(reopened, { subjectId: "alice", salt: "s" }), null);
    assert.equal(await readRecommendationProfileStoreRecord(reopened, { subjectId: "alice", namespace: "other.v1" }), null);
    // Deleting one id leaves the look-alikes alone.
    await deleteRecommendationProfileStoreRecord(reopened, { intent: createRecommendationDerivedDataDeletionIntent("alice", at(100), ["profile"]) });
    assert.equal(await readRecommendationProfileStoreRecord(reopened, { subjectId: "alice" }), null);
    for (const id of ["Alice", "ALICE", "\u0430lice", "\u00e1lice", "a\u0301lice", "../"]) {
      assert.ok(await readRecommendationProfileStoreRecord(reopened, { subjectId: id }), `${id} survives`);
    }
  });

  withHarness("profile: invalid subject ids are refused before the backend sees them", async (harness) => {
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    for (const id of INVALID_SUBJECT_IDS) {
      await assert.rejects(() => writeRecommendationProfileStoreRecord(adapter, profileRecord(id, 1)), TypeError, JSON.stringify(id.slice(0, 10)));
      await assert.rejects(() => readRecommendationProfileStoreRecord(adapter, { subjectId: id }), TypeError);
      await assert.rejects(async () => deleteRecommendationProfileStoreRecord(adapter, { intent: createRecommendationDerivedDataDeletionIntent(id, at(1), ["profile"]) }), TypeError);
    }
    // The adapter itself only takes the exact key shape, so a caller cannot skip the hashing step.
    for (const bad of ["alice", "../x", "profile:" + "G".repeat(64), "events:" + "0".repeat(64)]) {
      await assert.rejects(() => adapter.readProfileRecord(bad), TypeError);
      await assert.rejects(() => adapter.deleteProfileRecord(bad), TypeError);
    }
  });

  withHarness("profile: a record moved under another subject's key is refused, not returned", async (harness) => {
    const store = harness.open();
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(store);
    await writeRecommendationProfileStoreRecord(adapter, profileRecord("victim", 1));
    await writeRecommendationProfileStoreRecord(adapter, profileRecord("attacker", 2));
    await store.put(key("attacker"), (await store.get(key("victim")))!);
    await assert.rejects(() => readRecommendationProfileStoreRecord(adapter, { subjectId: "attacker" }), TypeError);
    assert.equal((await readRecommendationProfileStoreRecord(adapter, { subjectId: "victim" }))?.writtenAt, at(1));
  });

  withHarness("profile: damaged data fails closed and is never read as an empty profile", async (harness) => {
    const adapter = () => createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    for (const garbage of GARBAGE) {
      await writeRecommendationProfileStoreRecord(adapter(), profileRecord("damaged", 1));
      await harness.tamperAll(garbage);
      await assert.rejects(() => readRecommendationProfileStoreRecord(adapter(), { subjectId: "damaged" }), TypeError, garbage.slice(0, 30));
    }
    // A damaged record can still be deleted, which is how a user clears it.
    await deleteRecommendationProfileStoreRecord(adapter(), { intent: createRecommendationDerivedDataDeletionIntent("damaged", at(5), ["profile"]) });
    assert.equal(await readRecommendationProfileStoreRecord(adapter(), { subjectId: "damaged" }), null);
    // Last, because a backend whose whole file is broken may not be usable afterwards.
    if (harness.breakStorage !== undefined) {
      await writeRecommendationProfileStoreRecord(adapter(), profileRecord("damaged", 1));
      await harness.breakStorage();
      // Opening may fail in the backend itself, so the whole sequence sits inside the assertion.
      await assert.rejects(async () => readRecommendationProfileStoreRecord(adapter(), { subjectId: "damaged" }));
    }
  });

  withHarness("profile: a record with expired entries or a bad timestamp is not written", async (harness) => {
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(harness.open());
    await assert.rejects(() => writeRecommendationProfileStoreRecord(adapter, { ...profileRecord("bad-time", 1), writtenAt: "yesterday" }), TypeError);
    await assert.rejects(() => writeRecommendationProfileStoreRecord(adapter, { ...profileRecord("bad-snapshot", 1), profile: { schemaVersion: "x" } as never }), TypeError);
    assert.equal(await readRecommendationProfileStoreRecord(adapter, { subjectId: "bad-time" }), null);
    assert.equal(await readRecommendationProfileStoreRecord(adapter, { subjectId: "bad-snapshot" }), null);
  });

  // Candidate events

  withHarness("events: the library's compare-and-set probe passes, including after a restart", async (harness) => {
    assert.deepEqual(await checkRecommendationCandidateEventStoreCompareAndSet(createRecommendationDeviceCandidateEventStore(harness.open())), { status: "passed" });
    assert.deepEqual(await checkRecommendationCandidateEventStoreCompareAndSet(createRecommendationDeviceCandidateEventStore(harness.open())), { status: "passed" });
  });

  withHarness("events: stale saves conflict, current saves land, and the record survives a restart", async (harness) => {
    const events = createRecommendationDeviceCandidateEventStore(harness.open());
    assert.equal(events.supportsCompareAndSet, true);
    assert.equal(await events.load("e1"), undefined);
    const first = eventRecord("e1", 1);
    const second = eventRecord("e1", 2);
    await events.save("e1", first, { expectedDigest: null });
    await rejectsWith(() => events.save("e1", second, { expectedDigest: null }), RecommendationCandidateEventConflictError, "stale null");
    await rejectsWith(() => events.save("e1", second, { expectedDigest: "0".repeat(64) }), RecommendationCandidateEventConflictError, "unknown digest");
    assert.equal(recommendationCandidateEventRecordDigest(await events.load("e1")), first.digest);
    await events.save("e1", second, { expectedDigest: first.digest });
    const reopened = createRecommendationDeviceCandidateEventStore(harness.open());
    assert.equal(recommendationCandidateEventRecordDigest(await reopened.load("e1")), second.digest);
  });

  withHarness("events: concurrent savers that read the same record cannot both win, and no update is lost", async (harness) => {
    const events = createRecommendationDeviceCandidateEventStore(harness.open());
    const results = await Promise.allSettled(Array.from({ length: 16 }, (_, index) => events.save("race", eventRecord("race", index + 1), { expectedDigest: null })));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.ok(results.filter((result) => result.status === "rejected").every((result) => (result as PromiseRejectedResult).reason instanceof RecommendationCandidateEventConflictError));

    // Sixteen writers each add one step with reload-and-retry. Every step must start from a different digest.
    const startedFrom: Array<string | null> = [];
    let tick = 100;
    await Promise.all(Array.from({ length: 16 }, async () => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const digest = recommendationCandidateEventRecordDigest(await events.load("chain"));
        const next = eventRecord("chain", tick += 1);
        try { await events.save("chain", next, { expectedDigest: digest }); startedFrom.push(digest); return; } catch (error) {
          if (!(error instanceof RecommendationCandidateEventConflictError)) throw error;
        }
      }
      throw new Error("writer starved");
    }));
    assert.equal(startedFrom.length, 16);
    assert.equal(new Set(startedFrom).size, 16, "no two saves replaced the same record");
  });

  withHarness("events: a record for one subject cannot be saved under another, and ids stay isolated", async (harness) => {
    const events = createRecommendationDeviceCandidateEventStore(harness.open());
    await assert.rejects(() => events.save("mallory", eventRecord("victim", 1)), TypeError);
    await assert.rejects(() => events.save("mallory", eventRecord("victim", 1), { expectedDigest: null }), TypeError);
    assert.equal(await events.load("victim"), undefined);
    assert.equal(await events.load("mallory"), undefined);
    for (const id of HOSTILE_SUBJECT_IDS) assert.equal(await events.load(id), undefined, id.slice(0, 20));
    for (const [index, id] of HOSTILE_SUBJECT_IDS.entries()) await events.save(id, eventRecord(id, index + 1), { expectedDigest: null });
    const reopened = createRecommendationDeviceCandidateEventStore(harness.open());
    for (const [index, id] of HOSTILE_SUBJECT_IDS.entries()) {
      assert.equal((await reopened.load(id) as RecommendationCandidateEventRecord).updatedAt, at(index + 1), id.slice(0, 20));
    }
    assert.equal(new Set(HOSTILE_SUBJECT_IDS.map(createRecommendationDeviceEventKey)).size, HOSTILE_SUBJECT_IDS.length);
    await reopened.delete("alice");
    assert.equal(await reopened.load("alice"), undefined);
    assert.ok(await reopened.load("Alice"));
    for (const id of INVALID_SUBJECT_IDS) {
      await assert.rejects(() => events.load(id), TypeError);
      await assert.rejects(() => events.save(id, eventRecord("x", 1)), TypeError);
      await assert.rejects(() => events.delete(id), TypeError);
    }
  });

  withHarness("events: a record moved under another subject is refused, and damage fails closed", async (harness) => {
    const store = harness.open();
    const events = createRecommendationDeviceCandidateEventStore(store);
    await events.save("victim", eventRecord("victim", 1));
    await events.save("attacker", eventRecord("attacker", 2));
    await store.put(createRecommendationDeviceEventKey("attacker"), (await store.get(createRecommendationDeviceEventKey("victim")))!);
    await assert.rejects(() => events.load("attacker"), TypeError);
    for (const garbage of GARBAGE) {
      await events.save("victim", eventRecord("victim", 1));
      await harness.tamperAll(garbage);
      await assert.rejects(() => createRecommendationDeviceCandidateEventStore(harness.open()).load("victim"), TypeError, garbage.slice(0, 30));
    }
    await events.delete("victim");
    assert.equal(await events.load("victim"), undefined, "damage is cleared by deleting");
    if (harness.breakStorage !== undefined) {
      await events.save("victim", eventRecord("victim", 1));
      await harness.breakStorage();
      await assert.rejects(async () => createRecommendationDeviceCandidateEventStore(harness.open()).load("victim"));
    }
  });

  withHarness("events: oversized records are refused and the stored record stays", async (harness) => {
    const events = createRecommendationDeviceCandidateEventStore(harness.open());
    const held = eventRecord("big", 1);
    await events.save("big", held, { expectedDigest: null });
    const oversized = { ...eventRecord("big", 2), padding: "x".repeat(MAX) } as unknown as RecommendationCandidateEventRecord;
    await assert.rejects(() => events.save("big", oversized, { expectedDigest: held.digest }), TypeError);
    assert.equal(recommendationCandidateEventRecordDigest(await events.load("big")), held.digest);
  });

  // Export, consent revocation, placement

  withHarness("export returns only the owner's records and nothing of anyone else's", async (harness) => {
    const store = harness.open();
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(store);
    const events = createRecommendationDeviceCandidateEventStore(store);
    await writeRecommendationProfileStoreRecord(adapter, profileRecord("owner", 1));
    await events.save("owner", eventRecord("owner", 2), { expectedDigest: null });
    await writeRecommendationProfileStoreRecord(adapter, profileRecord("neighbor", 7));
    await events.save("neighbor", eventRecord("neighbor", 8), { expectedDigest: null });
    const exported = await exportRecommendationDeviceSubjectData(harness.open(), { subjectId: "owner" });
    assert.equal(exported.subjectId, "owner");
    assert.equal(exported.profile?.writtenAt, at(1));
    assert.equal(exported.candidateEvents?.subjectId, "owner");
    const text = JSON.stringify(exported);
    assert.ok(!text.includes(at(7)) && !text.includes(at(8)) && !text.includes("neighbor"), "no trace of the other subject");
    const empty = await exportRecommendationDeviceSubjectData(harness.open(), { subjectId: "nobody" });
    assert.deepEqual({ profile: empty.profile, candidateEvents: empty.candidateEvents }, { profile: null, candidateEvents: null });
    const traversal = await exportRecommendationDeviceSubjectData(harness.open(), { subjectId: "../" });
    assert.deepEqual({ profile: traversal.profile, candidateEvents: traversal.candidateEvents }, { profile: null, candidateEvents: null });
    for (const id of INVALID_SUBJECT_IDS) await assert.rejects(() => exportRecommendationDeviceSubjectData(harness.open(), { subjectId: id }), TypeError);
    await harness.tamperAll("{}");
    await assert.rejects(() => exportRecommendationDeviceSubjectData(harness.open(), { subjectId: "owner" }), TypeError, "a damaged record is an error, not a short export");
  });

  withHarness("consent revocation clears the profile and the events for that subject only, durably", async (harness) => {
    const store = harness.open();
    const adapter = createRecommendationDeviceProfilePersistenceAdapter(store);
    const events = createRecommendationDeviceCandidateEventStore(store);
    for (const [index, id] of ["revoker", "bystander"].entries()) {
      await writeRecommendationProfileStoreRecord(adapter, profileRecord(id, index + 1));
      await events.save(id, eventRecord(id, index + 3), { expectedDigest: null });
    }
    const deleted = await deleteRecommendationProfileStoreRecord(adapter, { intent: createRecommendationDerivedDataDeletionIntent("revoker", at(10)) });
    assert.equal(deleted.entries.length, 0);
    await createRecommendationCandidateEventDeletionInvalidator(events).invalidate({
      subjectId: "revoker", target: "candidate_cache", reason: "deletion_requested", profileDigest: "none", occurredAt: at(10)
    });
    const restarted = harness.open();
    const gone = await exportRecommendationDeviceSubjectData(restarted, { subjectId: "revoker" });
    assert.deepEqual({ profile: gone.profile, candidateEvents: gone.candidateEvents }, { profile: null, candidateEvents: null });
    const kept = await exportRecommendationDeviceSubjectData(restarted, { subjectId: "bystander" });
    assert.ok(kept.profile && kept.candidateEvents, "another subject is untouched");
  });

  withHarness("a store that is not private to the device is refused by both wrappers, with no I/O", async (harness) => {
    for (const entry of BAD_MANIFESTS) {
      const [name, manifest] = entry;
      const refuses: readonly Wrapper[] = entry[2] ?? ALL_WRAPPERS;
      let touched = 0;
      const inner = harness.open(manifest);
      const spy = new Proxy({ storageManifest: manifest } as unknown as RecommendationDeviceRecordStore, {
        get: (target, property) => property === "storageManifest" ? manifest : (...args: unknown[]) => { touched += 1; return (inner as never as Record<string, (...a: unknown[]) => unknown>)[property as string]?.(...args); }
      });
      if (refuses.includes("profile")) assert.throws(() => createRecommendationDeviceProfilePersistenceAdapter(spy), TypeError, `profile: ${name}`);
      if (refuses.includes("events")) assert.throws(() => createRecommendationDeviceCandidateEventStore(spy), TypeError, `events: ${name}`);
      if (refuses.includes("export")) await assert.rejects(() => exportRecommendationDeviceSubjectData(spy, { subjectId: "x" }), TypeError, `export: ${name}`);
      assert.equal(touched, 0, `${name}: the store was not touched`);
    }
    for (const broken of [null, undefined, {}, { get() {}, put() {}, delete() {} }]) {
      assert.throws(() => createRecommendationDeviceProfilePersistenceAdapter(broken as never), TypeError);
      assert.throws(() => createRecommendationDeviceCandidateEventStore(broken as never), TypeError);
    }
  });
}

/**
 * The storage shape for device-owned persistence backends such as IndexedDB or SQLite.
 *
 * A backend implements `RecommendationDeviceRecordStore`, a tiny string key/value store with one
 * atomic compare-and-set write. The wrappers in this file turn it into the profile persistence
 * adapter and the candidate event store the engine already takes. The wrappers do the checks that must
 * not depend on a backend author getting them right: placement, key shape, size limits, subject
 * binding, and refusing damaged data. This file has no I/O and no platform dependency.
 *
 * Test a backend with the conformance suite in `examples/device-persistence-conformance.ts`.
 */
import { sha256Hex } from "../runtime/hash.js";
import {
  RecommendationCandidateEventConflictError,
  recommendationCandidateEventRecordDigest,
  type RecommendationCandidateEventRecord,
  type RecommendationCandidateEventStore
} from "./candidate-event-store.js";
import {
  assertValidRecommendationProfileSubjectId,
  assertValidRecommendationProfileSubjectKey,
  createRecommendationProfileSubjectKey
} from "./profile-store-persistence-key.js";
import { serializeRecommendationProfileStoreRecord } from "./profile-store-persistence-record.js";
import type {
  RecommendationProfilePersistenceAdapter,
  RecommendationProfileStoreRecord,
  RecommendationProfileSubjectKeyInput
} from "./profile-store-persistence.js";
import {
  assertRecommendationStateStorageManifest,
  evaluateRecommendationStatePlacement,
  type RecommendationStateStorageAdapterManifest
} from "./state-placement-policy.js";

/** Largest value, in UTF-8 bytes, a device store will accept or return. */
export const MAX_RECOMMENDATION_DEVICE_RECORD_BYTES = 1024 * 1024;

const DEVICE_RECORD_KEY_PATTERN = /^(?:profile|events):[0-9a-f]{64}$/u;

/** Thrown by `put` when `expected` no longer matches what the store holds. */
export class RecommendationDeviceRecordConflictError extends Error {
  constructor() {
    super("Device record changed since it was read.");
    this.name = "RecommendationDeviceRecordConflictError";
  }
}

/**
 * What a backend has to provide. Values are the serialized JSON strings the wrappers produce, and a
 * backend must store and return them unchanged.
 *
 * - `get` returns `null` when nothing is stored.
 * - `put` without `expected` replaces the value. With `expected` it must, in one atomic step, check
 *   that the stored value is exactly `expected` (`null` meaning nothing stored) and otherwise throw
 *   `RecommendationDeviceRecordConflictError` without writing.
 * - `delete` must remove the value for real, and a later `get` must not find it, including after a restart.
 * - Keys always match `assertRecommendationDeviceRecordKey`. A backend must not build file paths,
 *   SQL or object-store names from anything else.
 */
export interface RecommendationDeviceRecordStore {
  readonly storageManifest: RecommendationStateStorageAdapterManifest;
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expected: string | null }): Promise<void>;
  delete(key: string): Promise<void>;
}

export function assertRecommendationDeviceRecordKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !DEVICE_RECORD_KEY_PATTERN.test(key)) {
    throw new TypeError("Invalid device record key.");
  }
}

export function assertRecommendationDeviceRecordValue(value: unknown): asserts value is string {
  // Length in UTF-16 units times three is an upper bound on UTF-8 bytes, so most values skip the encode.
  if (
    typeof value !== "string" || value.length === 0 ||
    (value.length * 3 > MAX_RECOMMENDATION_DEVICE_RECORD_BYTES &&
      new TextEncoder().encode(value).length > MAX_RECOMMENDATION_DEVICE_RECORD_BYTES)
  ) {
    throw new TypeError("Invalid device record value.");
  }
}

/**
 * Refuses any manifest that is not a local, offline, exportable and deletable device store that
 * nobody else can read. The same rule applies to every wrapper below.
 */
export function assertRecommendationDeviceStoreManifest(
  input: RecommendationStateStorageAdapterManifest,
  domain: "interest_profile" | "candidate_lifecycle_events"
): RecommendationStateStorageAdapterManifest {
  const manifest = assertRecommendationStateStorageManifest(input);
  if (
    manifest.authority !== "device_owned" || manifest.processingBoundary !== "local_only" ||
    manifest.requiresNetwork || !manifest.supportsOffline || !manifest.userExportable ||
    !manifest.userDeletable || manifest.publiclyReadable === true || !manifest.domains.includes(domain) ||
    evaluateRecommendationStatePlacement(manifest, domain).decision !== "allow"
  ) {
    throw new TypeError("Device persistence requires a device_owned, local_only, offline, exportable, deletable and private store manifest.");
  }
  return manifest;
}

function assertDeviceRecordStore(store: RecommendationDeviceRecordStore): void {
  if (
    store === null || typeof store !== "object" || typeof store.get !== "function" ||
    typeof store.put !== "function" || typeof store.delete !== "function" || store.storageManifest === undefined
  ) {
    throw new TypeError("Invalid device record store.");
  }
}

/** Reads and bounds one value. Anything but a string within the size limit is treated as damage. */
async function readValue(store: RecommendationDeviceRecordStore, key: string): Promise<string | null> {
  assertRecommendationDeviceRecordKey(key);
  const value = await store.get(key);
  if (value === null || value === undefined) return null;
  try {
    assertRecommendationDeviceRecordValue(value);
  } catch {
    throw new TypeError("Stored device record is damaged.");
  }
  return value;
}

function parseStored(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError("Stored device record is damaged.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("Stored device record is damaged.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * The key an event record lives under. The subject id is hashed, so it never reaches a file name,
 * SQL text or object-store key, and ids that only look alike get different keys.
 */
export function createRecommendationDeviceEventKey(subjectId: string): string {
  assertValidRecommendationProfileSubjectId(subjectId);
  return `events:${sha256Hex(JSON.stringify(["recommendation-device-event-key.v1", subjectId]))}`;
}

/** Profile persistence on a device store. Reads fail closed on a record stored under another subject's key. */
export function createRecommendationDeviceProfilePersistenceAdapter(
  store: RecommendationDeviceRecordStore
): RecommendationProfilePersistenceAdapter {
  assertDeviceRecordStore(store);
  const storageManifest = assertRecommendationDeviceStoreManifest(store.storageManifest, "interest_profile");
  return Object.freeze({
    storageManifest,
    async readProfileRecord(subjectKey: string) {
      assertValidRecommendationProfileSubjectKey(subjectKey);
      const value = await readValue(store, subjectKey);
      if (value === null) return null;
      const record = parseStored(value);
      // A record filed under the wrong key is someone else's data. Refuse it instead of returning it.
      if (record.subjectKey !== subjectKey) throw new TypeError("Stored device record is damaged.");
      return record;
    },
    async writeProfileRecord(record: RecommendationProfileStoreRecord) {
      // Validates the record and drops anything it should not carry before it is stored.
      const serialized = serializeRecommendationProfileStoreRecord(record);
      assertRecommendationDeviceRecordValue(serialized);
      await store.put(record.subjectKey, serialized);
    },
    async deleteProfileRecord(subjectKey: string) {
      assertValidRecommendationProfileSubjectKey(subjectKey);
      await store.delete(subjectKey);
    }
  });
}

/**
 * Candidate event storage on a device store. It supports compare-and-set: the expected digest is
 * checked against the stored record, and the write itself is guarded by the backend's atomic `put`,
 * so two writers that read the same record cannot both win.
 */
export function createRecommendationDeviceCandidateEventStore(
  store: RecommendationDeviceRecordStore
): RecommendationCandidateEventStore {
  assertDeviceRecordStore(store);
  const manifest = assertRecommendationDeviceStoreManifest(store.storageManifest, "candidate_lifecycle_events");
  return Object.freeze({
    manifest,
    supportsCompareAndSet: true,
    async load(subjectId: string) {
      const value = await readValue(store, createRecommendationDeviceEventKey(subjectId));
      if (value === null) return undefined;
      const record = parseStored(value);
      if (record.subjectId !== subjectId) throw new TypeError("Stored device record is damaged.");
      return record;
    },
    async save(subjectId: string, record: RecommendationCandidateEventRecord, options?: { expectedDigest: string | null }) {
      const key = createRecommendationDeviceEventKey(subjectId);
      if (record === null || typeof record !== "object" || record.subjectId !== subjectId) {
        throw new TypeError("Candidate event record does not belong to this subject.");
      }
      const serialized = JSON.stringify(record);
      assertRecommendationDeviceRecordValue(serialized);
      if (options === undefined) {
        await store.put(key, serialized);
        return;
      }
      const held = await readValue(store, key);
      const heldDigest = held === null ? null : recommendationCandidateEventRecordDigest(parseStored(held));
      if (heldDigest !== options.expectedDigest) throw new RecommendationCandidateEventConflictError();
      try {
        await store.put(key, serialized, { expected: held });
      } catch (error) {
        if (error instanceof RecommendationDeviceRecordConflictError) throw new RecommendationCandidateEventConflictError();
        throw error;
      }
    },
    async delete(subjectId: string) {
      await store.delete(createRecommendationDeviceEventKey(subjectId));
    }
  });
}

export interface RecommendationDeviceSubjectExport {
  subjectId: string;
  profile: RecommendationProfileStoreRecord | null;
  candidateEvents: RecommendationCandidateEventRecord | null;
}

/**
 * Everything the store holds for one subject, for the user's export. It looks up exactly two keys
 * derived from the subject, so it cannot return another subject's records. A damaged record throws
 * instead of being skipped, so an export is never quietly incomplete.
 */
export async function exportRecommendationDeviceSubjectData(
  store: RecommendationDeviceRecordStore,
  input: RecommendationProfileSubjectKeyInput
): Promise<RecommendationDeviceSubjectExport> {
  assertDeviceRecordStore(store);
  assertRecommendationDeviceStoreManifest(store.storageManifest, "interest_profile");
  assertRecommendationDeviceStoreManifest(store.storageManifest, "candidate_lifecycle_events");
  const profileKey = createRecommendationProfileSubjectKey(input);
  const eventKey = createRecommendationDeviceEventKey(input.subjectId);
  const profileText = await readValue(store, profileKey);
  const eventText = await readValue(store, eventKey);
  let profile: RecommendationProfileStoreRecord | null = null;
  if (profileText !== null) {
    const parsed = parseStored(profileText);
    if (parsed.subjectKey !== profileKey) throw new TypeError("Stored device record is damaged.");
    profile = parsed as unknown as RecommendationProfileStoreRecord;
  }
  let candidateEvents: RecommendationCandidateEventRecord | null = null;
  if (eventText !== null) {
    const parsed = parseStored(eventText);
    if (parsed.subjectId !== input.subjectId) throw new TypeError("Stored device record is damaged.");
    candidateEvents = parsed as unknown as RecommendationCandidateEventRecord;
  }
  return Object.freeze({ subjectId: input.subjectId, profile, candidateEvents });
}

/**
 * A device store that keeps values in process memory. It is ephemeral, so its default manifest says
 * `persistence: "ephemeral"`. It is the reference for backend behavior and is fine for tests.
 * Pass the same `backing` map to a second store to simulate reopening after a restart.
 */
export function createInMemoryRecommendationDeviceRecordStore(
  options: { storageManifest?: RecommendationStateStorageAdapterManifest; backing?: Map<string, string> } = {}
): RecommendationDeviceRecordStore {
  const backing = options.backing ?? new Map<string, string>();
  const storageManifest = options.storageManifest ?? IN_MEMORY_DEVICE_MANIFEST;
  return Object.freeze({
    storageManifest,
    async get(key: string) {
      assertRecommendationDeviceRecordKey(key);
      return backing.get(key) ?? null;
    },
    async put(key: string, value: string, putOptions?: { expected: string | null }) {
      assertRecommendationDeviceRecordKey(key);
      assertRecommendationDeviceRecordValue(value);
      if (putOptions !== undefined && (backing.get(key) ?? null) !== putOptions.expected) {
        throw new RecommendationDeviceRecordConflictError();
      }
      backing.set(key, value);
    },
    async delete(key: string) {
      assertRecommendationDeviceRecordKey(key);
      backing.delete(key);
    }
  });
}

const IN_MEMORY_DEVICE_MANIFEST: RecommendationStateStorageAdapterManifest = Object.freeze({
  adapterId: "in-memory-device-record-store",
  domains: Object.freeze(["interest_profile", "candidate_lifecycle_events"] as const),
  authority: "device_owned",
  processingBoundary: "local_only",
  persistence: "ephemeral",
  requiresNetwork: false,
  supportsOffline: true,
  userExportable: true,
  userDeletable: true,
  encryptedAtRest: false
}) as RecommendationStateStorageAdapterManifest;

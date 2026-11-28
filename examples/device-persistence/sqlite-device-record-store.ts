// A device record store on node:sqlite. Node ships it from 22.5 and still marks it experimental, so this
// lives in examples and takes an open database from the caller. Nothing in the package imports
// node:sqlite. The statements use bound parameters only, and keys are checked to a fixed shape first.
import type { DatabaseSync } from "node:sqlite";
import {
  RecommendationDeviceRecordConflictError,
  assertRecommendationDeviceRecordKey,
  assertRecommendationDeviceRecordValue,
  type RecommendationDeviceRecordStore,
  type RecommendationStateStorageAdapterManifest
} from "../../src/index.js";
import { FILE_DEVICE_MANIFEST } from "./file-device-record-store.js";

export const SQLITE_DEVICE_MANIFEST: RecommendationStateStorageAdapterManifest = Object.freeze({
  ...FILE_DEVICE_MANIFEST,
  adapterId: "reference-sqlite-device"
}) as RecommendationStateStorageAdapterManifest;

export function createSqliteRecommendationDeviceRecordStore(options: {
  database: DatabaseSync;
  storageManifest?: RecommendationStateStorageAdapterManifest;
}): RecommendationDeviceRecordStore {
  const db = options.database;
  // Wait for another connection's write instead of failing at once. Deleted content is overwritten
  // on disk, since deletion is part of the consent contract.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
  db.exec("CREATE TABLE IF NOT EXISTS device_records (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL) WITHOUT ROWID");
  const select = db.prepare("SELECT v FROM device_records WHERE k = ?");
  const upsert = db.prepare("INSERT OR REPLACE INTO device_records (k, v) VALUES (?, ?)");
  const remove = db.prepare("DELETE FROM device_records WHERE k = ?");

  const read = (key: string): string | null => {
    const row = select.get(key) as { v?: unknown } | undefined;
    if (row === undefined) return null;
    if (typeof row.v !== "string") throw new TypeError("Stored device record is damaged.");
    return row.v;
  };

  return Object.freeze({
    storageManifest: options.storageManifest ?? SQLITE_DEVICE_MANIFEST,
    async get(key: string) {
      assertRecommendationDeviceRecordKey(key);
      return read(key);
    },
    async put(key: string, value: string, putOptions?: { expected: string | null }) {
      assertRecommendationDeviceRecordKey(key);
      assertRecommendationDeviceRecordValue(value);
      if (putOptions === undefined) {
        upsert.run(key, value);
        return;
      }
      // IMMEDIATE takes the write lock before the read, so a writer in another connection cannot slip in between.
      db.exec("BEGIN IMMEDIATE");
      try {
        if (read(key) !== putOptions.expected) throw new RecommendationDeviceRecordConflictError();
        upsert.run(key, value);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async delete(key: string) {
      assertRecommendationDeviceRecordKey(key);
      remove.run(key);
    }
  });
}

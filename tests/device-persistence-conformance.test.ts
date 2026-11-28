import test from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInMemoryRecommendationDeviceRecordStore } from "../src/index.js";
import { runRecommendationDeviceStoreConformance } from "../examples/device-persistence/device-persistence-conformance.js";
import { createFileRecommendationDeviceRecordStore } from "../examples/device-persistence/file-device-record-store.js";
import { createSqliteRecommendationDeviceRecordStore } from "../examples/device-persistence/sqlite-device-record-store.js";

// The in-memory store restarts by sharing one backing map. Nothing else is carried between store objects.
runRecommendationDeviceStoreConformance("in-memory device store", () => {
  const backing = new Map<string, string>();
  return {
    open: (storageManifest) => createInMemoryRecommendationDeviceRecordStore({ backing, ...(storageManifest === undefined ? {} : { storageManifest }) }),
    async tamperAll(value) { for (const key of backing.keys()) backing.set(key, value); },
    async dispose() { backing.clear(); }
  };
});

// The file store is the one that proves durability: each open() is a new object reading the directory.
runRecommendationDeviceStoreConformance("file device store", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "oic-device-store-"));
  const files = async () => (await readdir(directory)).filter((name) => name.endsWith(".json"));
  return {
    open: (storageManifest) => createFileRecommendationDeviceRecordStore({ directory, ...(storageManifest === undefined ? {} : { storageManifest }) }),
    async tamperAll(value) {
      for (const name of await files()) {
        const file = path.join(directory, name);
        const envelope = JSON.parse(await readFile(file, "utf8")) as { key: string };
        await writeFile(file, JSON.stringify({ key: envelope.key, value }));
      }
    },
    async breakStorage() {
      for (const name of await files()) await writeFile(path.join(directory, name), "{\"key\":");
    },
    dispose: () => rm(directory, { recursive: true, force: true })
  };
});

// node:sqlite exists from Node 22.5. On older Node the suite is skipped by name rather than failing the run.
const sqlite = await import("node:sqlite").catch(() => null);
if (sqlite === null) {
  test("sqlite device store: node:sqlite is not available on this Node version", { skip: true }, () => undefined);
} else {
  runRecommendationDeviceStoreConformance("sqlite device store", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "oic-sqlite-store-"));
    const file = path.join(directory, "device.sqlite");
    const open: Array<InstanceType<typeof sqlite.DatabaseSync>> = [];
    const connect = () => { const database = new sqlite.DatabaseSync(file); open.push(database); return database; };
    const closeAll = () => { for (const database of open.splice(0)) { try { database.close(); } catch { /* already closed */ } } };
    return {
      // Each open is a new connection, so nothing carries over except the file.
      open: (storageManifest) => createSqliteRecommendationDeviceRecordStore({ database: connect(), ...(storageManifest === undefined ? {} : { storageManifest }) }),
      async tamperAll(value) {
        const database = connect();
        database.prepare("UPDATE device_records SET v = ?").run(value);
        database.close();
        open.pop();
      },
      async breakStorage() { closeAll(); await writeFile(file, "this is not a database file at all, ".repeat(200)); },
      async dispose() { closeAll(); await rm(directory, { recursive: true, force: true }); }
    };
  });
}

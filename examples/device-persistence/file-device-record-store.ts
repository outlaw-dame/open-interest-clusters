// A device record store that keeps one small file per record. It shows what a backend has to do and is
// what the conformance suite runs against for real durability. It uses node:fs, so it lives here and not
// in the package. It is for one process at a time. A second process on the same directory is not
// coordinated, and that is a limit of this example, not something to ship.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  RecommendationDeviceRecordConflictError,
  assertRecommendationDeviceRecordKey,
  assertRecommendationDeviceRecordValue,
  type RecommendationDeviceRecordStore,
  type RecommendationStateStorageAdapterManifest
} from "../../src/index.js";

export const FILE_DEVICE_MANIFEST: RecommendationStateStorageAdapterManifest = Object.freeze({
  adapterId: "reference-file-device",
  domains: Object.freeze(["interest_profile", "candidate_lifecycle_events"] as const),
  authority: "device_owned",
  processingBoundary: "local_only",
  persistence: "persistent",
  requiresNetwork: false,
  supportsOffline: true,
  userExportable: true,
  userDeletable: true,
  encryptedAtRest: false
}) as RecommendationStateStorageAdapterManifest;

// Operations on one directory run one at a time, across every store object that points at it.
const tails = new Map<string, Promise<unknown>>();
const queue = {
  run<T>(directory: string, work: () => Promise<T>): Promise<T> {
    const result = (tails.get(directory) ?? Promise.resolve()).catch(() => undefined).then(work);
    const tail = result.catch(() => undefined);
    tails.set(directory, tail);
    void tail.then(() => { if (tails.get(directory) === tail) tails.delete(directory); });
    return result;
  }
};

function fileNameFor(key: string): string {
  // The key is already restricted to a fixed shape. Hashing it again keeps the file name free of any
  // input even if that check were ever loosened.
  return `${createHash("sha256").update(key).digest("hex")}.json`;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

export function createFileRecommendationDeviceRecordStore(options: {
  directory: string;
  storageManifest?: RecommendationStateStorageAdapterManifest;
}): RecommendationDeviceRecordStore {
  if (typeof options.directory !== "string" || options.directory.length === 0 || options.directory.includes("\0")) {
    throw new TypeError("Invalid device record directory.");
  }
  const directory = path.resolve(options.directory);
  let prepared: Promise<void> | undefined;

  // Creates the directory and removes temp files a crash may have left. A temp file is never read as data.
  const prepare = (): Promise<void> => {
    prepared ??= (async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const name of await readdir(directory)) {
        if (name.endsWith(".tmp")) await unlink(path.join(directory, name)).catch(() => undefined);
      }
    })().catch((error) => { prepared = undefined; throw error; });
    return prepared;
  };

  async function readHeld(key: string): Promise<string | null> {
    let text: string;
    try {
      text = await readFile(path.join(directory, fileNameFor(key)), "utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new TypeError("Stored device record is damaged."); }
    const envelope = parsed as { key?: unknown; value?: unknown } | null;
    if (envelope === null || typeof envelope !== "object" || envelope.key !== key || typeof envelope.value !== "string") {
      throw new TypeError("Stored device record is damaged.");
    }
    return envelope.value;
  }

  async function writeFileAtomically(key: string, value: string): Promise<void> {
    const target = path.join(directory, fileNameFor(key));
    const temp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ key, value }), "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  return Object.freeze({
    storageManifest: options.storageManifest ?? FILE_DEVICE_MANIFEST,
    async get(key: string) {
      assertRecommendationDeviceRecordKey(key);
      await prepare();
      return queue.run(directory, () => readHeld(key));
    },
    async put(key: string, value: string, putOptions?: { expected: string | null }) {
      assertRecommendationDeviceRecordKey(key);
      assertRecommendationDeviceRecordValue(value);
      await prepare();
      await queue.run(directory, async () => {
        if (putOptions !== undefined && (await readHeld(key)) !== putOptions.expected) {
          throw new RecommendationDeviceRecordConflictError();
        }
        await writeFileAtomically(key, value);
      });
    },
    async delete(key: string) {
      assertRecommendationDeviceRecordKey(key);
      await prepare();
      await queue.run(directory, async () => {
        try {
          await unlink(path.join(directory, fileNameFor(key)));
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      });
    }
  });
}

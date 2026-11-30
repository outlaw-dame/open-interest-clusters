import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A static look at the compiled files, not a bundler run: esbuild is not a dependency of this package.
// (The bundler measurement is in docs/crypto-provider.md, with the command that produced it.) The test
// follows `import`/`export ... from` and literal `import("...")` specifiers from dist/src/index.js, and
// records every specifier that is not a relative file. Type-only imports are gone from the output, and
// an import whose specifier is built at run time is invisible here on purpose: that is how the Node
// provider keeps `node:crypto` out of the static graph, and it is covered by its own tests.

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const SPECIFIER = /(?:^|[\n;])\s*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|(?:^|[\n;])\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gu;

interface Graph { files: Map<string, string[]>; externals: Map<string, string[]> }

function specifiersOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(SPECIFIER)].map((m) => (m[1] ?? m[2] ?? m[3]) as string);
}

function crawl(entry: string): Graph {
  const files = new Map<string, string[]>();
  const externals = new Map<string, string[]>();
  const queue = [resolve(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    const imports = specifiersOf(file);
    files.set(file, imports);
    for (const specifier of imports) {
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        assert.ok(existsSync(target), `${relative(SRC, file)} imports a missing file ${specifier}`);
        queue.push(target);
      } else {
        const name = relative(SRC, file);
        externals.set(specifier, [...(externals.get(specifier) ?? []), name]);
      }
    }
  }
  return { files, externals };
}

const isNodeBuiltin = (specifier: string): boolean => specifier.startsWith("node:") || ["crypto", "fs", "fs/promises", "path", "url", "module", "timers/promises", "buffer", "os", "stream", "util", "events", "http", "https", "net", "zlib", "child_process"].includes(specifier);
const rel = (file: string): string => relative(SRC, file);

const ROOT = crawl("index.js");

// Modules whose own and transitive static imports must contain no Node built-in at all.
const NODE_FREE_CLOSURES = [
  "runtime/hash.js",
  "runtime/sync-crypto.js",
  "runtime/crypto-provider.js",
  "runtime/crypto-provider-node.js",
  "runtime/crypto-provider-webcrypto.js",
  "runtime/crypto-provider-default.js",
  "recommendation/http-message-signature.js",
  "recommendation/evidence-attestation.js",
  "recommendation/atproto-dag-cbor.js",
  "embedding/refresh.js",
  "signals/activitypub.js",
  "recommendation/candidate-event-store.js"
];

for (const entry of NODE_FREE_CLOSURES) {
  test(`${entry} and everything it imports statically names no Node built-in`, () => {
    const graph = crawl(entry);
    const offenders = [...graph.externals].filter(([specifier]) => isNodeBuiltin(specifier)).map(([specifier, from]) => `${specifier} <- ${[...new Set(from)].join(", ")}`);
    assert.deepEqual(offenders, []);
  });
}

test("these modules are all reachable from the package entrypoint, so the lists above are about the real graph", () => {
  const reachable = new Set([...ROOT.files.keys()].map(rel));
  for (const entry of NODE_FREE_CLOSURES) assert.ok(reachable.has(entry), entry);
});

test("the files that still import node:crypto from the package entrypoint are exactly the synchronous signature verifiers", () => {
  const importers = [...new Set(ROOT.externals.get("node:crypto") ?? [])].sort();
  // Each of these verifies a signature in a function whose public return type is not a Promise. They move
  // only with an async variant or a synchronous pure-JS verifier, see docs/crypto-provider.md.
  assert.deepEqual(importers, [
    "recommendation/atproto-label-verification.js",
    "recommendation/atproto-multikey.js",
    "recommendation/atproto-repo-core.js",
    "recommendation/object-integrity-proof.js"
  ]);
});

test("no other crypto module slipped into the root graph under another name", () => {
  const crypto = [...ROOT.externals].filter(([specifier]) => specifier === "crypto" || specifier === "node:crypto" || specifier.startsWith("crypto/"));
  assert.deepEqual(crypto.map(([specifier]) => specifier), ["node:crypto"]);
});

test("the static scanner sees the kinds of import statements the compiler emits", () => {
  const sample = [
    'import { a } from "node:crypto";',
    'export { b } from "node:path";',
    'export * from "./x.js";',
    'import "node:url";',
    'const m = await import("node:fs/promises");',
    'import {\n  c,\n  d\n} from "node:module";'
  ].join("\n");
  const found = [...sample.matchAll(SPECIFIER)].map((m) => m[1] ?? m[2] ?? m[3]);
  assert.deepEqual(found, ["node:crypto", "node:path", "./x.js", "node:url", "node:fs/promises", "node:module"]);
});

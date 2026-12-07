import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeOnly, crawl, findNodeGlobalUses, isNodeBuiltin, rel, SRC } from "./import-graph-helper.js";

// The runtime-neutral subpaths of the package ("./portable", "./crypto-provider"). Three things are
// checked: the compiled files they reach name no Node built-in and no Node-only global, every name they
// export is the very same object the package root exports, and the entry files are plain re-exports.

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const packageJson = JSON.parse(readFileSync(resolve(REPO, "package.json"), "utf8")) as { exports: Record<string, unknown> };

// Every subpath whose target is compiled code (an object with import and types, like "."), except "." itself.
const SUBPATHS = Object.entries(packageJson.exports)
  .filter(([key, value]) => key !== "." && typeof value === "object" && value !== null && "import" in value)
  .map(([key, value]) => ({ key, file: (value as { import: string }).import }));

// Files that may read `globalThis.process`, and what they may read it for. Both do it only to probe for
// `process.getBuiltinModule` inside try/catch with typeof checks, and fall back when it is missing, so a
// browser or worker never needs a `process`. Nothing else is allowed: a new entry here needs a reason.
const GUARDED_PROCESS_PROBES: ReadonlySet<string> = new Set([
  "runtime/sync-crypto.js",
  "runtime/crypto-provider-node.js"
]);

const entryOf = (file: string): string => rel(resolve(REPO, file));

test("there are portable subpaths to check", () => {
  assert.deepEqual(SUBPATHS.map((s) => s.key), ["./portable", "./crypto-provider"]);
});

for (const { key, file } of SUBPATHS) {
  const entry = entryOf(file);

  test(`${key}: its emitted declarations need no Node types`, () => {
    // A consumer with skipLibCheck off and no @types/node type-checks these files, so none may import a Node
    // module or name a Node-only type. Comments are ignored; the declaration entry is the one next to the code.
    const { files, externals } = crawl(entry.replace(/\.js$/u, ".d.ts"), true);
    const imports = [...externals].filter(([specifier]) => isNodeBuiltin(specifier)).map(([specifier, from]) => `${specifier} <- ${[...new Set(from)].join(", ")}`);
    assert.deepEqual(imports, [], `${key} declarations import a Node module`);
    const offenders: string[] = [];
    for (const path of files.keys()) {
      const code = codeOnly(readFileSync(path, "utf8"));
      const names = [...code.matchAll(/\b(NodeJS\.\w+|Buffer\w*|KeyObject)\b/gu)].map((m) => m[0]);
      if (names.length > 0) offenders.push(`${rel(path)}: ${[...new Set(names)].join(", ")}`);
    }
    assert.deepEqual(offenders, [], `${key} declarations name a Node type`);
  });

  test(`${key}: nothing it imports statically names a Node built-in`, () => {
    const { externals } = crawl(entry);
    const offenders = [...externals]
      .filter(([specifier]) => isNodeBuiltin(specifier))
      .map(([specifier, from]) => `${specifier} <- ${[...new Set(from)].join(", ")}`);
    assert.deepEqual(offenders, [], `${key} reaches a Node built-in`);
  });

  test(`${key}: no module it reaches uses a Node-only global`, () => {
    const { files } = crawl(entry);
    const offenders: string[] = [];
    for (const path of files.keys()) {
      const name = rel(path);
      const uses = findNodeGlobalUses(readFileSync(path, "utf8"));
      const allowed = GUARDED_PROCESS_PROBES.has(name) ? uses.filter((use) => use !== "globalThis.process") : uses;
      if (allowed.length > 0) offenders.push(`${name}: ${[...new Set(allowed)].join(", ")}`);
    }
    assert.deepEqual(offenders, [], `${key} reaches a module that uses a Node-only global`);
  });

  test(`${key}: only the two allowlisted modules read globalThis.process, and only when they are reached`, () => {
    const { files } = crawl(entry);
    for (const path of files.keys()) {
      const name = rel(path);
      const probes = findNodeGlobalUses(readFileSync(path, "utf8")).includes("globalThis.process");
      assert.equal(probes, GUARDED_PROCESS_PROBES.has(name), `${name} globalThis.process use does not match the allowlist`);
    }
  });

  test(`${key}: the entry file is plain named re-exports and every export is the root's own object`, async () => {
    const source = readFileSync(resolve(REPO, file), "utf8");
    const code = codeOnly(source, true);
    assert.ok(!/\bexport\s*\*/u.test(code), `${key} must list its exports by name`);
    // Besides the "use strict"-style prologue and the sourceMappingURL comment, only `export { ... } from "..."`.
    const statements = code.split(";").map((s) => s.trim()).filter((s) => s !== "" && !/^["']use strict["']$/u.test(s));
    for (const statement of statements) assert.match(statement, /^export\s*\{[^}]*\}\s*from\s*["']\.\/[^"']+["']$/u, `${key} has a statement that is not a re-export: ${statement.slice(0, 80)}`);

    const sub = await import(pathToFileURL(resolve(REPO, file)).href) as Record<string, unknown>;
    const root = await import(pathToFileURL(resolve(SRC, "index.js")).href) as Record<string, unknown>;
    const names = Object.keys(sub);
    assert.ok(names.length > 0, `${key} exports nothing`);
    for (const name of names) {
      assert.ok(name in root, `${name} from ${key} is not exported by the package root`);
      assert.strictEqual(sub[name], root[name], `${name} from ${key} is a different object than the root's`);
    }
  });
}

test("portable includes the groups it is meant to, and leaves the Node-only ones out", async () => {
  const portable = await import(pathToFileURL(resolve(SRC, "portable.js")).href) as Record<string, unknown>;
  for (const name of ["createInMemoryRecommendationProfileStore", "createRecommendationOnboardingLifecycle", "createWebCryptoProvider", "sha256Bytes", "verifyRecommendationHttpMessageSignature"]) {
    assert.ok(name in portable, `${name} should be in ./portable`);
  }
  for (const name of ["createNodeCryptoProvider", "resolveDefaultCryptoProvider", "loadDataset", "createFileBackedFeedbackStore"]) {
    assert.ok(!(name in portable), `${name} must not be in ./portable`);
  }
});

test("the crypto-provider subpath leaves the Node provider and the default resolver out", async () => {
  const sub = await import(pathToFileURL(resolve(SRC, "crypto-provider-entry.js")).href) as Record<string, unknown>;
  assert.ok("createWebCryptoProvider" in sub && "guardCryptoProvider" in sub && "sha256Bytes" in sub);
  assert.ok(!("createNodeCryptoProvider" in sub) && !("resolveDefaultCryptoProvider" in sub));
});

test("the global scanner finds real uses and ignores words in comments, strings and property names", () => {
  const hit = (code: string): string[] => [...new Set(findNodeGlobalUses(code))];
  assert.deepEqual(hit("const b = Buffer.from(x);"), ["Buffer"]);
  assert.deepEqual(hit("if (typeof process !== 'undefined') run();"), ["process"]);
  assert.deepEqual(hit("const fs = require('fs');"), ["require"]);
  assert.deepEqual(hit("const b = Buffer(x);"), ["Buffer"]);
  assert.deepEqual(hit("const b = Buffer (x);"), ["Buffer"]);
  assert.deepEqual(hit("const b = new Buffer(x);"), ["Buffer"]);
  assert.deepEqual(hit("const b = obj.Buffer(x); const c = this.Buffer(y);"), []);
  assert.deepEqual(hit("const d = __dirname + __filename;").sort(), ["__dirname", "__filename"]);
  assert.deepEqual(hit("module.exports = x;"), ["module.exports"]);
  assert.deepEqual(hit("const p = globalThis.process;"), ["globalThis.process"]);
  assert.deepEqual(hit("const p = globalThis['process'];"), ["globalThis.process"]);
  assert.deepEqual(hit("const text = `${Buffer.from(a)} tail`;"), ["Buffer"]);
  assert.deepEqual(hit("const t = `a ${`b ${process.env.X}`} c`;"), ["process"]);
  assert.deepEqual(hit("// Buffer process require(x)\nconst a = 1;"), []);
  assert.deepEqual(hit("/* Buffer\n process */ const a = 1;"), []);
  assert.deepEqual(hit("throw new Error('cannot process Buffer require(x)');"), []);
  assert.deepEqual(hit("const t = `cannot process the Buffer`;"), []);
  assert.deepEqual(hit("const r = /process|Buffer/u.test(x);"), []);
  assert.deepEqual(hit("const o = { process: 1, Buffer: 2 }; o.process; o.Buffer;"), []);
  assert.deepEqual(hit("class A { async process(x) { return x; } }"), []);
  assert.deepEqual(hit("const s = 'it\\'s a Buffer'; const b = new Uint8Array(1);"), []);
  assert.deepEqual(hit("const q = a / 2; const w = process.cwd() / 3;"), ["process"]);
});

test("the comment and literal stripper keeps code that follows tricky literals", () => {
  assert.equal(codeOnly("a = 'x//y'; b = 1; // tail"), "a = '    '; b = 1; ");
  assert.equal(codeOnly("a = `x${b}y`;"), "a = ` ${b} `;");
  assert.match(codeOnly("a = /[/]/.test(s) && Buffer;"), /Buffer/u);
  assert.match(codeOnly("a = x /* c */ / y; Buffer;"), /Buffer/u);
});

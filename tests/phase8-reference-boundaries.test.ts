import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const EXAMPLES = path.join(ROOT, "examples");

function exampleSources(): { file: string; text: string }[] {
  return readdirSync(EXAMPLES, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => ({ file: entry.name, text: readFileSync(path.join(EXAMPLES, entry.name), "utf8") }));
}

/** Every module specifier in `import ... from "x"`, `export ... from "x"` and `import("x")`. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/gu)) found.push(match[1] ?? "");
  return found;
}

/** Ways to load code that the specifier check above cannot see. Empty when there are none. */
function hiddenLoads(text: string): string[] {
  const found: string[] = [];
  if (/\brequire\s*\(|\bcreateRequire\b|\bmodule\.require\b/u.test(text)) found.push("require");
  for (const match of text.matchAll(/\bimport\s*\(\s*([^)]*)\)/gu)) {
    // import("x") is fine when it holds one plain string literal. A variable, template or built string is not.
    if (!/^(["'])[^"'`$+]*\1\s*$/u.test(match[1] ?? "")) found.push(`import(${match[1]})`);
  }
  if (/\bprocess\.(?:env|binding|dlopen)|\bBun\.|\bDeno\./u.test(text)) found.push("host runtime");
  return found;
}

test("examples use no require, no computed import specifier and no host runtime globals", () => {
  for (const { file, text } of exampleSources()) assert.deepEqual(hiddenLoads(text), [], file);
});

test("the hidden-load check catches require, computed specifiers and runtime globals", () => {
  for (const sample of ['const m = require("node:fs");', "await import(name);", 'await import("node:" + "fs");', "await import(`node:fs`);", "Bun.file(x)", "process.env.KEY"]) {
    assert.notDeepEqual(hiddenLoads(sample), [], sample);
  }
  assert.deepEqual(hiddenLoads('const m = await import("./fakes.js");'), []);
});

test("examples import only the public entrypoint, other examples and node built-ins", () => {
  const sources = exampleSources();
  assert.ok(sources.length >= 4, "the examples are there to be checked");
  const outside: string[] = [];
  for (const { file, text } of sources) {
    for (const specifier of specifiers(text)) {
      const sibling = specifier.startsWith("./") && !specifier.slice(2).includes("/");
      if (specifier !== "../src/index.js" && !sibling && !specifier.startsWith("node:")) outside.push(`${file}: ${specifier}`);
    }
  }
  assert.deepEqual(outside, []);
});

test("examples do not reach the network or the disk, and do not add dependencies", () => {
  for (const { file, text } of exampleSources()) {
    assert.doesNotMatch(text, /\bfetch\s*\(|XMLHttpRequest|WebSocket|node:(?:http|https|net|dgram|fs|child_process)/u, file);
    assert.doesNotMatch(text, /\bdocument\.|\bwindow\.|\bindexedDB\b/u, `${file} must not touch a DOM or a browser store`);
  }
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ["ajv", "ajv-formats"]);
});

test("the published file list leaves out the compiled examples", () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { files: string[] };
  assert.ok(manifest.files.includes("dist"));
  assert.ok(manifest.files.includes("!dist/examples"));
  assert.ok(manifest.files.indexOf("!dist/examples") > manifest.files.indexOf("dist"), "the exclusion comes after the pattern it trims");
});

test("pnpm pack lists the library and none of the compiled examples", (context) => {
  let listing: string;
  try {
    // Scripts are skipped on purpose. package.json runs `pnpm build` on prepare, and tsc would rewrite dist/
    // while node --test is loading other test files from it in parallel. That race broke CI once.
    listing = execFileSync("pnpm", ["--config.ignore-scripts=true", "pack", "--dry-run"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { context.skip("pnpm is not on the PATH here. CI runs the same check."); return; }
    throw error;
  }
  assert.match(listing, /dist\/src\/index\.js/u);
  assert.doesNotMatch(listing, /dist\/examples\//u);
});

// The device persistence backends need the disk, so they sit in their own folder and get their own rules.
// They may use node:fs, node:path, node:crypto, node:os and node:sqlite (types only). They may not use the
// network, child processes or workers, a computed import, or a browser store.
test("the device persistence examples use the disk but nothing else beyond the library", () => {
  const dir = path.join(EXAMPLES, "device-persistence");
  const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
  assert.ok(files.length >= 3, "the backends and the suite are there to be checked");
  const allowed = new Set(["../../src/index.js", "node:test", "node:assert/strict", "node:crypto", "node:fs/promises", "node:path", "node:sqlite"]);
  for (const name of files) {
    const text = readFileSync(path.join(dir, name), "utf8");
    assert.deepEqual(hiddenLoads(text), [], name);
    for (const specifier of specifiers(text)) {
      const sibling = specifier.startsWith("./") && !specifier.slice(2).includes("/");
      assert.ok(allowed.has(specifier) || sibling, `${name}: ${specifier}`);
    }
    assert.doesNotMatch(text, /\bfetch\s*\(|XMLHttpRequest|WebSocket|node:(?:http|https|http2|net|tls|dgram|dns|child_process|worker_threads|cluster)/u, name);
    assert.doesNotMatch(text, /\bdocument\.|\bwindow\.|\bindexedDB\b/u, name);
  }
  // node:sqlite is only ever a type import here, so loading the module never loads it.
  const sqliteSource = readFileSync(path.join(dir, "sqlite-device-record-store.ts"), "utf8");
  assert.match(sqliteSource, /^import type \{ DatabaseSync \} from "node:sqlite";$/mu);
  assert.doesNotMatch(sqliteSource, /^import (?!type)[^\n]*node:sqlite/mu);
});

test("the package source does not import node:fs, node:sqlite or an IndexedDB global for device storage", () => {
  const source = readFileSync(path.join(ROOT, "src", "recommendation", "device-record-store.ts"), "utf8");
  assert.doesNotMatch(source, /from\s+["']node:(?!crypto)/u);
  assert.doesNotMatch(source, /\bindexedDB\b|\bIDBFactory\b|node:sqlite|node:fs/u);
});

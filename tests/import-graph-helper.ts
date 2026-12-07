import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by the import graph guards. This is a static look at the compiled files, not a bundler run:
// esbuild is not a dependency of this package. Type-only imports are gone from the output, and an import
// whose specifier is built at run time is invisible here on purpose.

export const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

export const SPECIFIER = /(?:^|[\n;])\s*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|(?:^|[\n;])\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gu;

export interface Graph { files: Map<string, string[]>; externals: Map<string, string[]> }

export function specifiersIn(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].map((m) => (m[1] ?? m[2] ?? m[3]) as string);
}

/**
 * Follows relative specifiers from an entry (a path under dist/src) and records every non-relative one.
 * With `declarations` set it walks the `.d.ts` files instead (the entry names a `.d.ts`, and a `./x.js`
 * specifier means `./x.d.ts`), which is what a TypeScript consumer type-checks.
 */
export function crawl(entry: string, declarations = false): Graph {
  const files = new Map<string, string[]>();
  const externals = new Map<string, string[]>();
  const queue = [resolve(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    assert.ok(existsSync(file), `${rel(file)} does not exist`);
    const imports = specifiersIn(readFileSync(file, "utf8"));
    files.set(file, imports);
    for (const specifier of imports) {
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), declarations ? specifier.replace(/\.js$/u, ".d.ts") : specifier);
        assert.ok(existsSync(target), `${rel(file)} imports a missing file ${specifier}`);
        queue.push(target);
      } else {
        const name = rel(file);
        externals.set(specifier, [...(externals.get(specifier) ?? []), name]);
      }
    }
  }
  return { files, externals };
}

const BUILTINS = new Set(["assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2", "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib"]);

/** True for `node:` specifiers and bare built-in names, with or without a subpath such as `fs/promises`. */
export function isNodeBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || BUILTINS.has(specifier.split("/")[0] as string);
}

export const rel = (file: string): string => relative(SRC, file);

/**
 * Returns the source with comments removed and the contents of string and regex literals blanked, so a
 * word inside an error message or a doc comment cannot match. Template literal text is blanked too, but
 * the code inside `${ ... }` is kept, because that is real code.
 */
export function codeOnly(source: string, keepLiterals = false): string {
  const blank = (text: string): string => (keepLiterals ? text : text.replace(/[^\n]/gu, " "));
  let out = "";
  let i = 0;
  // Each open template literal remembers how many braces its current ${ } holds.
  const templates: number[] = [];
  let lastSignificant = "";
  const regexAllowedAfter = /[(,=:[!&|?{};+\-*%<>~^]/u;
  const wordBefore = (): string => /([A-Za-z_$][\w$]*)$/u.exec(out)?.[1] ?? "";
  const readTemplateText = (): void => {
    // Positioned just after a backtick or just after the closing brace of a ${ }.
    while (i < source.length) {
      const c = source[i] as string;
      if (c === "\\") { out += blank(source.slice(i, i + 2)); i += 2; continue; }
      if (c === "`") { out += "`"; i += 1; templates.pop(); lastSignificant = "`"; return; }
      if (c === "$" && source[i + 1] === "{") { out += "${"; i += 2; templates[templates.length - 1] = 0; lastSignificant = "{"; return; }
      out += blank(c); i += 1;
    }
  };
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") { while (i < source.length && source[i] !== "\n") i += 1; continue; }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/gu, " ");
      i = stop; continue;
    }
    if (c === "\"" || c === "'") {
      out += c; i += 1;
      while (i < source.length && source[i] !== c && source[i] !== "\n") { if (source[i] === "\\") { out += blank(source[i] as string); i += 1; } out += blank(source[i] as string); i += 1; }
      out += c; i += 1; lastSignificant = c; continue;
    }
    if (c === "`") { out += "`"; i += 1; templates.push(-1); readTemplateText(); continue; }
    if (templates.length > 0 && templates[templates.length - 1] !== -1) {
      const depth = templates[templates.length - 1] as number;
      if (c === "{") templates[templates.length - 1] = depth + 1;
      if (c === "}") {
        if (depth === 0) { out += "}"; i += 1; templates[templates.length - 1] = -1; readTemplateText(); continue; }
        templates[templates.length - 1] = depth - 1;
      }
    }
    if (c === "/") {
      const keywordBefore = ["return", "typeof", "case", "in", "of", "throw", "void", "delete", "await", "yield"].includes(wordBefore());
      if (lastSignificant === "" || regexAllowedAfter.test(lastSignificant) || keywordBefore) {
        out += "/"; i += 1;
        let inClass = false;
        while (i < source.length && source[i] !== "\n") {
          const r = source[i] as string;
          if (r === "\\") { out += blank(source.slice(i, i + 2)); i += 2; continue; }
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
          out += blank(r); i += 1;
        }
        out += "/"; i += 1; lastSignificant = "/";
        while (i < source.length && /[a-z]/u.test(source[i] as string)) { out += source[i]; i += 1; }
        continue;
      }
    }
    out += c; i += 1;
    if (!/\s/u.test(c)) lastSignificant = c;
  }
  return out;
}

const NODE_GLOBALS = ["Buffer", "process", "require", "__dirname", "__filename"];

/**
 * Finds uses of Node-only globals in compiled code. A bare `process` or `Buffer`, `require(`,
 * `__dirname`, `__filename`, `module.exports`, `exports.x =` and `globalThis.<name>` / `globalThis["name"]`
 * reads all count. A property named like a global (`obj.process`, `{ process: ... }`, a method
 * `process(...)`) does not, since that is not the global.
 */
export function findNodeGlobalUses(source: string): string[] {
  const code = codeOnly(source);
  const withLiterals = codeOnly(source, true);
  const hits: string[] = [];
  for (const name of NODE_GLOBALS) {
    const bare = new RegExp(`(?<![.\\w$])${name}\\b(?!\\s*:)`, "gu");
    for (const m of code.matchAll(bare)) {
      const after = code.slice(m.index + name.length).match(/^\s*\(/u);
      // `process(` can only be a method definition or a call of a user function named like the global.
      // A call of the real `require(` or the legacy `Buffer(` is exactly what must be caught.
      if (name !== "require" && name !== "Buffer" && after !== null && !/\bnew\s+$/u.test(code.slice(0, m.index))) continue;
      hits.push(name);
    }
    const viaGlobalThis = new RegExp(`\\bglobalThis\\s*(?:\\.\\s*${name}\\b|\\[\\s*["'\`]${name}["'\`]\\s*\\])`, "gu");
    for (const _ of withLiterals.matchAll(viaGlobalThis)) hits.push(`globalThis.${name}`);
  }
  if (/\bmodule\s*\.\s*exports\b/u.test(code)) hits.push("module.exports");
  if (/(?<![.\w$])exports\s*(?:\.|\[)/u.test(code)) hits.push("exports");
  return hits;
}

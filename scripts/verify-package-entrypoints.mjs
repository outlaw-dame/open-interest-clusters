import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const packageJsonPath = path.join(ROOT, "package.json");
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
const metadataOnly = process.argv.includes("--metadata-only");

function assertRelativeFilePath(value, label) {
  if (typeof value !== "string" || value.length === 0 || !value.startsWith("./")) {
    throw new Error(`Invalid ${label} in package.json: expected relative file path.`);
  }

  const resolved = path.resolve(ROOT, value);
  if (!resolved.startsWith(ROOT + path.sep)) {
    throw new Error(`Invalid ${label} in package.json: path escapes project root.`);
  }

  if (!metadataOnly) {
    if (!fs.existsSync(resolved)) {
      throw new Error(`Missing ${label} target: ${value}`);
    }

    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Invalid ${label} target: ${value} is not a file.`);
    }
  }

  return { value, resolved };
}

function collectExportPathTargets(exportValue, exportKey) {
  const targets = [];

  if (typeof exportValue === "string") {
    targets.push({ label: `exports['${exportKey}']`, value: exportValue });
    return targets;
  }

  if (exportValue !== null && typeof exportValue === "object") {
    for (const [conditionKey, conditionValue] of Object.entries(exportValue)) {
      if (typeof conditionValue === "string") {
        targets.push({
          label: `exports['${exportKey}'].${conditionKey}`,
          value: conditionValue
        });
      }
    }

    return targets;
  }

  throw new Error(`Invalid exports['${exportKey}'] in package.json.`);
}

const mainEntry = assertRelativeFilePath(packageJson.main, "main");
const typesEntry = assertRelativeFilePath(packageJson.types, "types");

const rootExport = packageJson.exports?.["."];
if (rootExport === undefined || typeof rootExport !== "object") {
  throw new Error("Invalid exports['.'] in package.json.");
}

const exportImportEntry = assertRelativeFilePath(rootExport.import, "exports['.'].import");
const exportTypesEntry = assertRelativeFilePath(rootExport.types, "exports['.'].types");

if (mainEntry.resolved !== exportImportEntry.resolved) {
  throw new Error("package.json main and exports['.'].import must point to the same file.");
}

if (typesEntry.resolved !== exportTypesEntry.resolved) {
  throw new Error("package.json types and exports['.'].types must point to the same file.");
}

if (!metadataOnly) {
  await import(pathToFileURL(mainEntry.resolved).href);
}

const exportObject = packageJson.exports;
if (exportObject === undefined || exportObject === null || typeof exportObject !== "object") {
  throw new Error("Invalid exports field in package.json.");
}

const codeSubpaths = [];
for (const [exportKey, exportValue] of Object.entries(exportObject)) {
  if (exportKey === ".") {
    continue;
  }

  const targets = collectExportPathTargets(exportValue, exportKey);
  const resolvedTargets = targets.map((target) => ({ ...target, ...assertRelativeFilePath(target.value, target.label) }));

  // A code subpath (an object with conditions, like ".") needs both a types file and an import file,
  // and in the full check the import file must load and export something.
  if (typeof exportValue === "object") {
    const importTarget = resolvedTargets.find((target) => target.label.endsWith(".import"));
    const typesTarget = resolvedTargets.find((target) => target.label.endsWith(".types"));
    if (importTarget === undefined || typesTarget === undefined) {
      throw new Error(`Invalid exports['${exportKey}'] in package.json: expected both import and types.`);
    }
    if (!metadataOnly) {
      const loaded = await import(pathToFileURL(importTarget.resolved).href);
      if (Object.keys(loaded).length === 0) {
        throw new Error(`exports['${exportKey}'].import loads but exports nothing: ${importTarget.value}`);
      }
      codeSubpaths.push(exportKey);
    }
  }
}

console.log(metadataOnly ? "Verified package entrypoint metadata:" : "Verified package entrypoints:");
console.log(`- main: ${mainEntry.value}`);
console.log(`- types: ${typesEntry.value}`);
for (const subpath of codeSubpaths) {
  console.log(`- subpath: ${subpath}`);
}

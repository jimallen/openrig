#!/usr/bin/env node
// Reproducible build script for packages/daemon/native/darwin-held-dir prebuilt N-API v8 binaries.
// Compiles darwin-arm64 by default (pass --include-x64 when x64/Rosetta verification is available) and writes manifest.json.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

if (process.platform !== "darwin") {
  console.error("build.mjs must run on macOS (darwin) with Apple clang.");
  process.exit(1);
}

const rootDir = import.meta.dirname;
const sourcePath = path.join(rootDir, "darwin_held_dir.c");
const manifestPath = path.join(rootDir, "manifest.json");

/** @param {string} filePath */
function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function findNodeIncludeDir() {
  const override = process.env["NODE_INCLUDE_DIR"];
  const candidates = [
    ...(override ? [override] : []),
    path.resolve(process.execPath, "../../include/node"),
    "/opt/homebrew/include/node",
    "/usr/local/include/node",
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "node_api.h"))) return dir;
  }
  throw new Error(`Could not locate node_api.h; checked: ${candidates.join(", ")}`);
}

const includeDir = findNodeIncludeDir();
const compiler = "/usr/bin/cc";
const compilerVersion = execFileSync(compiler, ["--version"], { encoding: "utf8" }).split("\n")[0]?.trim() ?? "unknown";
const baseFlags = [
  "-mmacosx-version-min=13.0",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-bundle",
  "-undefined",
  "dynamic_lookup",
  "-fno-ident",
];

const includeX64 = process.argv.includes("--include-x64");
const targets = [
  { key: "darwin-arm64", arch: "arm64", rel: "prebuilt/darwin-arm64/darwin_held_dir.node" },
  ...(includeX64 ? [{ key: "darwin-x64", arch: "x86_64", rel: "prebuilt/darwin-x64/darwin_held_dir.node" }] : []),
];

/** @type {Record<string, { path: string, sha256: string, bytes: number }>} */
const binaries = {};
for (const target of targets) {
  const outPath = path.join(rootDir, target.rel);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync(
    compiler,
    ["-arch", target.arch, ...baseFlags, `-I${includeDir}`, sourcePath, "-o", outPath],
    { stdio: "inherit" },
  );
  const bytes = fs.statSync(outPath).size;
  binaries[target.key] = {
    path: target.rel,
    sha256: sha256File(outPath),
    bytes,
  };
}

const manifest = {
  schemaVersion: 1,
  napiVersion: 8,
  sourceFile: "darwin_held_dir.c",
  sourceSha256: sha256File(sourcePath),
  toolchain: {
    compiler,
    compilerVersion,
    minMacos: "13.0",
    flags: baseFlags,
  },
  binaries,
};

fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(JSON.stringify(manifest, null, 2));

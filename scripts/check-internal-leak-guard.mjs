#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
/** @import { LeakRules } from "./internal-leak-scanner.mjs" */
import {
  buildInternalLeakMessage,
  scanInternalLeaks,
} from "./internal-leak-scanner.mjs";
import { withShippedKernelAddresses } from "./shipped-kernel-addresses.mjs";

/**
 * @typedef {"full" | "staged" | "range" | "tree"} GuardMode
 */

/**
 * @typedef {object} GuardOptions
 * @property {string} repo
 * @property {string} rules
 * @property {GuardMode} mode
 * @property {string} [from]
 * @property {string} [to]
 * @property {string} [tree]
 * @property {string} [filesManifest]
 * @property {string} [report]
 */

/**
 * @typedef {object} ScannedFile
 * @property {string} path
 * @property {Uint8Array} bytes
 */

/**
 * @param {readonly string[]} [argv]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  const rules = withShippedKernelAddresses(readRules(options.rules), options.repo);
  const files = selectFiles(options);
  const findings = files.flatMap(({ path, bytes }) =>
    scanInternalLeaks({ path, bytes, rules }),
  );

  if (options.report) {
    mkdirSync(dirname(options.report), { recursive: true });
    writeFileSync(options.report, `${JSON.stringify({
      mode: options.mode,
      scannedFiles: files.map(({ path }) => path),
      findingCount: findings.length,
    }, null, 2)}\n`);
  }

  if (findings.length > 0) {
    process.stderr.write(`${buildInternalLeakMessage(findings)}\n`);
    return 1;
  }
  return 0;
}

/**
 * @param {string} value
 * @returns {value is GuardMode}
 */
function isGuardMode(value) {
  return ["full", "staged", "range", "tree"].includes(value);
}

/**
 * @param {readonly string[]} argv
 * @returns {GuardOptions}
 */
function parseArguments(argv) {
  /** @type {Record<string, string>} */
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`Invalid argument near ${key ?? "<end>"}`);
    }
    values[key.slice(2)] = value;
  }
  const repo = values["repo"];
  const rules = values["rules"];
  const mode = values["mode"];
  const from = values["from"];
  const to = values["to"];
  const tree = values["tree"];
  const filesManifest = values["files-manifest"];
  const report = values["report"];
  if (!repo || !rules || !mode) {
    throw new Error("--repo, --rules, and --mode are required");
  }
  if (!isGuardMode(mode)) {
    throw new Error(`Unknown mode: ${mode}`);
  }
  if (mode === "range" && (!from || !to)) {
    throw new Error("--from and --to are required for range mode");
  }
  if (mode === "tree" && !tree) {
    throw new Error("--tree is required for tree mode");
  }
  if (filesManifest && (mode !== "full" || !tree)) {
    throw new Error("--files-manifest requires --mode full and --tree");
  }
  return {
    ...values,
    mode,
    repo: resolve(repo),
    rules: resolve(rules),
    ...(tree ? { tree: resolve(tree) } : {}),
    ...(filesManifest ? { filesManifest: resolve(filesManifest) } : {}),
    ...(report ? { report: resolve(report) } : {}),
  };
}

/**
 * @param {string} path
 * @returns {LeakRules}
 */
function readRules(path) {
  if (!existsSync(path)) throw new Error(`Rules file not found: ${path}`);
  try {
    /** @type {unknown} */
    const rules = JSON.parse(readFileSync(path, "utf8"));
    validateRules(rules, path);
    return rules;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith(`Invalid rules file ${path}:`)) throw error;
    throw new Error(`Invalid rules file ${path}: ${message}`, { cause: error });
  }
}

/**
 * @param {GuardOptions} options
 * @returns {ScannedFile[]}
 */
function selectFiles(options) {
  if (options.mode === "tree") {
    const { tree } = options;
    if (tree === undefined) throw new Error("--tree is required for tree mode");
    if (!existsSync(tree)) {
      throw new Error(`Tree not found: ${tree}`);
    }
    return walkTree(tree).map((path) => ({
      path: relative(options.repo, path).replaceAll("\\", "/"),
      bytes: readFileSync(path),
    }));
  }

  if (options.mode === "full") {
    if (options.filesManifest) {
      const { tree } = options;
      if (tree === undefined) throw new Error("--files-manifest requires --mode full and --tree");
      return readFilesManifest(options.filesManifest).map((path) => {
        const absolutePath = resolve(tree, path);
        if (absolutePath !== tree && !absolutePath.startsWith(`${tree}/`)) {
          throw new Error(`Artifact path escapes scan tree: ${path}`);
        }
        if (!existsSync(absolutePath)) throw new Error(`Artifact file not found under scan tree: ${path}`);
        return { path, bytes: readFileSync(absolutePath) };
      });
    }
    return splitNul(git(options.repo, ["ls-files", "-z"]))
      .filter((path) => existsSync(resolve(options.repo, path)))
      .map((path) => ({
        path,
        bytes: readFileSync(resolve(options.repo, path)),
      }));
  }

  if (options.mode === "staged") {
    return splitNul(
      git(options.repo, [
        "diff",
        "--cached",
        "--name-only",
        "--diff-filter=ACMR",
        "-z",
      ]),
    ).map((path) => ({
      path,
      bytes: git(options.repo, ["show", `:${path}`]),
    }));
  }

  const commits = git(options.repo, [
    "rev-list",
    "--reverse",
    `${options.from}..${options.to}`,
  ])
    .toString("utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  return commits.flatMap((commit) =>
    changedPathsAtCommit(options.repo, commit).map((path) => ({
      path,
      bytes: git(options.repo, ["show", `${commit}:${path}`]),
    })),
  );
}

/**
 * @param {string} path
 * @returns {string[]}
 */
function readFilesManifest(path) {
  if (!existsSync(path)) throw new Error(`Files manifest not found: ${path}`);
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const files = Array.isArray(parsed)
    ? parsed
    : (typeof parsed === "object" && parsed !== null && "files" in parsed ? parsed.files : undefined);
  if (!isStringArray(files) || files.some((file) => file === "")) {
    throw new Error(`Files manifest ${path} must be a JSON array or an object with a string files array`);
  }
  return [...new Set(files.map((file) => file.replaceAll("\\", "/")))].sort().map((file) => {
    if (isAbsolute(file) || file.split("/").includes("..")) {
      throw new Error(`Files manifest ${path} contains unsafe path: ${file}`);
    }
    return file;
  });
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function walkTree(root) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir */
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() || entry.isSymbolicLink()) files.push(path);
    }
  };
  visit(root);
  return files;
}

/**
 * @param {string} repo
 * @param {string} commit
 * @returns {string[]}
 */
function changedPathsAtCommit(repo, commit) {
  const ancestry = git(repo, ["rev-list", "--parents", "-n", "1", commit])
    .toString("utf8")
    .trim()
    .split(/\s+/);
  const parents = ancestry.slice(1);
  if (parents.length === 0) {
    return splitNul(git(repo, ["ls-tree", "-r", "--name-only", "-z", commit]));
  }
  return [
    ...new Set(
      parents.flatMap((parent) =>
        splitNul(
          git(repo, [
            "diff",
            "--name-only",
            "--diff-filter=ACMR",
            "-z",
            parent,
            commit,
          ]),
        ),
      ),
    ),
  ].sort();
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} rules
 * @param {string} path
 * @returns {asserts rules is LeakRules}
 */
function validateRules(rules, path) {
  if (!isRecord(rules)) {
    throw new Error(`Invalid rules file ${path}: rules must be an object`);
  }
  for (const field of [
    "path_prefixes",
    "seat_and_rig_patterns",
    "host_patterns",
    "charged_terms",
    "internal_path_globs",
    "allowed_context_substrings",
  ]) {
    const entry = rules[field];
    if (
      !Array.isArray(entry) ||
      entry.length === 0 ||
      entry.some((value) => typeof value !== "string" || value === "")
    ) {
      throw new Error(
        `Invalid rules file ${path}: ${field} must be a nonempty string array`,
      );
    }
  }
  const contextLines = "allowed_context_lines" in rules ? rules["allowed_context_lines"] : undefined;
  if (Object.hasOwn(rules, "allowed_context_lines") && (
    !Array.isArray(contextLines) ||
    contextLines.some((value) =>
      typeof value !== "string" || value === "" || /[\r\n]/.test(value))
  )) {
    throw new Error(
      `Invalid rules file ${path}: allowed_context_lines must be an array of nonempty single-line strings`,
    );
  }
}

/**
 * @param {string} repo
 * @param {readonly string[]} args
 * @returns {Buffer}
 */
function git(repo, args) {
  return execFileSync("git", args, { cwd: repo });
}

/**
 * @param {Buffer} bytes
 * @returns {string[]}
 */
function splitNul(bytes) {
  return bytes
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort();
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === `file://${resolve(entryPoint)}`) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

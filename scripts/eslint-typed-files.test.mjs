// workspaces-5773m: every tracked TypeScript module file (.mts, .cts) is linted with type information and type-checked. At release-7
// 3d00a1821 eslint.config.mjs's TYPED_FILES named only .ts and .tsx, so the repo's .mts files ran none of the type-aware rules, and
// scripts/seat-path.d.mts was in no tsconfig a project service or a type check could find.
//
// Positional: the files are what `git ls-files` lists with those extensions, never a hand list. For each one:
//   1. the config ESLint computes for it turns a type-aware rule on (asked of ESLint itself, so a pattern that silently misses fails);
//   2. its nearest tsconfig.json (the one typescript-eslint's project service opens) includes it by name, not only through an import;
//   3. that tsconfig, or the one it extends, is a project the lint's type check runs (scripts/run-typechecks.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import ts from "typescript";
import { DEFAULT_PROJECTS, TEST_TYPECHECK_PROJECTS } from "./run-typechecks.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TYPE_AWARE_RULE = "@typescript-eslint/no-floating-promises";
/** Every project the lint's type check runs: run-typechecks.mjs's defaults and test projects, and its daemon-tests job's project. */
const TYPE_CHECKED = new Set([...DEFAULT_PROJECTS, ...TEST_TYPECHECK_PROJECTS.map((p) => p.project), "packages/daemon/tsconfig.test.json"]);

function trackedModuleFiles() {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "ls-files", "--", "*.mts", "*.cts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n").filter(Boolean).sort();
}

/**
 * @param {ESLint} eslint
 * @param {string} file
 * @returns {Promise<boolean>}
 */
async function typeAware(eslint, file) {
  const config = await eslint.calculateConfigForFile(join(ROOT, file));
  const rule = config?.rules?.[TYPE_AWARE_RULE];
  const severity = Array.isArray(rule) ? rule[0] : rule;
  return severity === 2 || severity === "error";
}

/**
 * The nearest tsconfig.json above `file`, the project it extends (if any), and whether its parsed file list names `file`.
 * @param {string} file
 * @returns {{ config: string | null, extendsProject: string | null, includes: boolean }}
 */
function nearestProject(file) {
  const abs = join(ROOT, file);
  const config = ts.findConfigFile(dirname(abs), ts.sys.fileExists, "tsconfig.json");
  if (!config) return { config: null, extendsProject: null, includes: false };
  const read = ts.readConfigFile(config, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(config));
  const ext = typeof read.config?.extends === "string" ? relative(ROOT, resolve(dirname(config), read.config.extends)) : null;
  return { config: relative(ROOT, config), extendsProject: ext, includes: parsed.fileNames.map((f) => resolve(f)).includes(abs) };
}

test("every tracked .mts/.cts file is linted with type information, by the config ESLint computes for it", async () => {
  const files = trackedModuleFiles();
  // Positive controls: the population is not empty, and the probe sees a type-aware rule on a file the typed set has always covered.
  assert.ok(files.length > 0, "no tracked .mts/.cts file: the census filters nothing");
  const eslint = new ESLint({ cwd: ROOT });
  assert.equal(await typeAware(eslint, "packages/daemon/src/startup.ts"), true, "control: a typed .ts file must read as typed");
  const untyped = [];
  for (const file of files) if (!(await typeAware(eslint, file))) untyped.push(file);
  assert.deepEqual(untyped, [], `${String(files.length)} tracked .mts/.cts files; these run no type-aware rule (widen TYPED_FILES)`);
});

test("every tracked .mts/.cts file is named by its nearest tsconfig.json, and that project is type-checked", () => {
  const files = trackedModuleFiles();
  assert.ok(files.length > 0, "no tracked .mts/.cts file: the census filters nothing");
  const problems = [];
  for (const file of files) {
    const p = nearestProject(file);
    if (!p.config) { problems.push(`${file}: no tsconfig.json above it`); continue; }
    if (!p.includes) problems.push(`${file}: ${p.config} does not include it`);
    if (!TYPE_CHECKED.has(p.config) && !(p.extendsProject && TYPE_CHECKED.has(p.extendsProject))) {
      problems.push(`${file}: ${p.config} is not a project the lint's type check runs`);
    }
  }
  assert.deepEqual(problems, []);
});

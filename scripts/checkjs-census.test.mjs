// workspaces-oi4t.23.519.21 (checkJs cohort U, saturation): every tracked JavaScript file is type-checked. tsconfig.checkjs.json
// names its files by include globs, so a new file is checked from the commit that adds it; this census compares the files git
// tracks with the root files the compiler resolves for that project and refuses any tracked file outside it, except the ones
// named below with their reason. Every exclude entry is either one of those files or a path a .gitignore rule covers.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

const repo = fileURLToPath(new URL("..", import.meta.url));
const PROJECT = "tsconfig.checkjs.json";

/** Tracked JavaScript the project leaves out, each with the reason. Nothing else may be outside it. */
const OUTSIDE = new Map([
  ["packages/daemon/assets/plugins/openrig-core/hooks/scripts/vendor/acorn.cjs", "vendored third-party parser, kept byte-identical to its release"],
  ["packages/test-system/evals/fixtures/paired-repos/edg-exploratory-debug/src/scorer.mjs", "eval fixture whose type defect is what the eval measures (Jim, 2026-12-22, option A)"],
  ["packages/test-system/evals/fixtures/paired-repos/edg-exploratory-debug/test/scorer.test.mjs", "sha-pinned by the fixture's check-acceptance, and imports scorer.mjs (Jim, 2026-12-22, option A)"],
]);

/** @param {string} file */
const fromRepo = (file) => relative(repo, file).split(sep).join("/");

function trackedJs() {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, "ls-files", "--", "*.js", "*.mjs", "*.cjs"], { encoding: "utf8" })
    .split("\n").filter(Boolean).sort();
}

function project() {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(repo, PROJECT), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  assert.ok(parsed, PROJECT + " could not be read");
  assert.deepEqual(parsed.errors, [], PROJECT + " reported config diagnostics");
  return { options: parsed.options, roots: new Set(parsed.fileNames.map(fromRepo)), raw: /** @type {Record<string, unknown>} */ (parsed.raw) };
}

test("the project checks JavaScript and names its files by include globs, not a list", () => {
  const { options, raw } = project();
  assert.equal(options.checkJs, true);
  assert.equal(options.allowJs, true);
  assert.equal(raw["files"], undefined, PROJECT + " must not carry a files list: a list leaves every new file unchecked");
  assert.ok(Array.isArray(raw["include"]) && raw["include"].length > 0, PROJECT + " must name its files by include globs");
});

test("every tracked JavaScript file is a root of the project, or named with its reason", () => {
  const tracked = trackedJs();
  const { roots } = project();
  // Positive control: the census reads a population, and the project resolves this file, which is tracked JavaScript too.
  assert.ok(tracked.length > 200, "only " + String(tracked.length) + " tracked JavaScript files: the census is not reading the repo");
  const unchecked = tracked.filter((file) => !roots.has(file) && !OUTSIDE.has(file));
  assert.deepEqual(unchecked, [], "tracked JavaScript outside " + PROJECT + " (add it to the project and fix its errors)");
  assert.ok(roots.has("scripts/checkjs-census.test.mjs"), PROJECT + " does not resolve the census itself");
});

test("each named file is tracked and still outside the project", () => {
  const tracked = new Set(trackedJs());
  const { roots } = project();
  for (const file of OUTSIDE.keys()) {
    assert.ok(tracked.has(file), "named exception for a file git does not track: " + file);
    assert.ok(!roots.has(file), "named exception for a file the project now checks: " + file);
  }
});

test("no git-ignored file (build output, a generated mirror) is a root of the project", () => {
  const { roots } = project();
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, "check-ignore", "--stdin"], { input: [...roots].join("\n") + "\n", encoding: "utf8" });
  // check-ignore exits 1 when no path is ignored, 0 when some are, and 128 on a failure.
  assert.equal(result.status, 1, "ignored roots of " + PROJECT + ":\n" + result.stdout + result.stderr);
});

test("every exclude entry is a git-ignored path or a named exception", () => {
  const { raw } = project();
  const exclude = raw["exclude"];
  assert.ok(Array.isArray(exclude) && exclude.length > 0, PROJECT + " must name its exclusions");
  const entries = exclude.map(String);
  const others = entries.filter((entry) => !OUTSIDE.has(entry));
  // Asked of git without the files: git must ignore the excluded path itself, a directory written with its trailing slash, so a
  // rule that covers only some of a directory's children (tui/*.js) does not justify hiding the rest from the type check. git reads a
  // leading **/ as a directory of that name, which an unanchored rule (node_modules, dist/) matches at any depth.
  const probes = new Map(others.map((entry) => [/\.[cm]?js$/.test(entry) ? entry : entry + "/", entry]));
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, "check-ignore", "--no-index", "--stdin"], { input: [...probes.keys()].join("\n") + "\n", encoding: "utf8" });
  assert.ok(result.status === 0 || result.status === 1, "git check-ignore failed: " + result.stderr);
  const ignored = new Set(result.stdout.split("\n").filter(Boolean));
  const unexplained = [...probes].filter(([probe]) => !ignored.has(probe)).map(([, entry]) => entry);
  assert.deepEqual(unexplained, [], PROJECT + " excludes paths no .gitignore rule covers and the census does not name");
  for (const file of OUTSIDE.keys()) assert.ok(entries.includes(file), "named exception missing from the exclude list: " + file);
});

// workspaces-oi4t.23.519.21 (checkJs cohort U, saturation): every tracked JavaScript file is type-checked. tsconfig.checkjs.json
// names its files by include globs, so a new file is checked from the commit that adds it; this census compares the files git
// tracks with the root files the compiler resolves for that project and refuses any tracked file outside it, except the ones
// named below with their reason. Every exclude entry is either one of those files or a path a .gitignore rule covers.
// workspaces-11f4m: a node program without a JavaScript extension is invisible to those globs and to ESLint, so any tracked file
// whose first line runs node is refused too, unless it is TypeScript (its own projects check it) or named below with its reason.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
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

const FROZEN_FIXTURE = "packages/daemon/test/helpers/relay-of229.fixture";
const FROZEN_FIXTURE_SHA256 = "c5885930c3340188f078f7da21e471fe854c01a9e04c479b7289964b3c337940";

const LAUNCHER = "packages/cli/scripts/seat-tasks-bd";

/** Tracked node programs with no JavaScript extension that the project leaves out, each with the reason. Nothing else may be. */
const PROGRAMS_OUTSIDE = new Map([
  [FROZEN_FIXTURE, "frozen copy of the d05bcda2 activity relay that the delivery tests replay as it was; its sha256 is held below"],
  [LAUNCHER, "shipped command whose path has no extension; it only imports the checked module beside it, which is held below"],
]);

/** @param {string} file */
const fromRepo = (file) => relative(repo, file).split(sep).join("/");

function trackedJs() {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, "ls-files", "--", "*.js", "*.mjs", "*.cjs"], { encoding: "utf8" })
    .split("\n").filter(Boolean).sort();
}

/**
 * Whether a first line hands the file to a JavaScript runtime: a word of the shebang (a path, or an argument of env, also env's
 * attached -Snode) whose last path part is the runtime's name, with or without a version. Another tool's path that only contains
 * the word, such as /opt/node-tools/sh, does not count.
 * @param {string} line
 */
function runsNode(line) {
  if (!line.startsWith("#!")) return false;
  return line.slice(2).split(/\s+/).some((word) => /^(?:-S)?(?:node|nodejs|tsx|bun|deno)[\d.]*$/.test(basename(word)));
}

/** @param {string} path */
function firstLine(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(256); // the kernel reads no more of a shebang line than this
    return buffer.toString("latin1", 0, readSync(fd, buffer, 0, buffer.length, 0)).split("\n")[0] ?? "";
  } finally {
    closeSync(fd);
  }
}

/** Every tracked regular file that runs as node JavaScript by its first line: TypeScript is left to its own projects. */
function trackedPrograms() {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0").filter((file) => file !== "" && !/\.[cm]?tsx?$/.test(file))
    .filter((file) => lstatSync(join(repo, file), { throwIfNoEntry: false })?.isFile() === true && runsNode(firstLine(join(repo, file))));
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

test("a first line that runs node is read in each of its spellings, and no other shebang is", () => {
  for (const line of ["#!/usr/bin/env node", "#!/usr/bin/node", "#! /usr/bin/env node", "#!/usr/bin/env -S node --no-warnings", "#!/usr/bin/env -Snode --no-warnings", "#!/usr/bin/env -S NODE_ENV=test node", "#!/usr/local/bin/node22", "#!/usr/bin/nodejs", "#!/usr/bin/env tsx", "#!/usr/bin/env node\r"]) {
    assert.equal(runsNode(line), true, line);
  }
  for (const line of ["#!/usr/bin/env bash", "#!/bin/sh", "#!/opt/node-tools/sh", "#!/usr/bin/env python3", "// #!/usr/bin/env node", "node", ""]) {
    assert.equal(runsNode(line), false, line);
  }
});

test("every tracked node program is a root of the project, or named with its reason, whatever its extension", () => {
  const programs = trackedPrograms();
  const { roots } = project();
  // Positive control: the census reads programs the project does check, so an empty answer below is not an empty population.
  assert.ok(programs.filter((file) => roots.has(file)).length > 10, "only " + String(programs.length) + " tracked node programs: the census is not reading the repo");
  const unchecked = programs.filter((file) => !roots.has(file) && !OUTSIDE.has(file) && !PROGRAMS_OUTSIDE.has(file));
  assert.deepEqual(unchecked, [], "tracked node programs neither type-checked nor linted (put the code in a .mjs the program imports)");
  for (const file of PROGRAMS_OUTSIDE.keys()) assert.ok(programs.includes(file), "named exception that is not a tracked node program: " + file);
});

test("the shipped launcher holds one import of a module the project checks, and no other code", () => {
  const source = ts.createSourceFile(LAUNCHER, readFileSync(join(repo, LAUNCHER), "utf8"), ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
  assert.deepEqual(source.statements.map((statement) => statement.getText(source)), ['import "./seat-tasks-bd.mjs";'], "code in " + LAUNCHER + " is neither type-checked nor linted: put it in " + LAUNCHER + ".mjs");
  assert.ok(project().roots.has(LAUNCHER + ".mjs"), PROJECT + " does not check " + LAUNCHER + ".mjs");
});

test("the frozen fixture is still the bytes its exception was given for", () => {
  assert.equal(createHash("sha256").update(readFileSync(join(repo, FROZEN_FIXTURE))).digest("hex"), FROZEN_FIXTURE_SHA256);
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

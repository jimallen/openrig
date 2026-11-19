// workspaces-wwb: the repo's ESLint setup. The full run is what `npm run lint` does (scripts/lint-eslint.mjs); these
// rows pin the parts where the linter could silently stop biting: a rule turned off in the config, inline directives
// taking effect again, a file left out of every group, a stale, ignored or raised debt record, a killed run read as a pass.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import config from "../eslint.config.mjs";
import {
  BASE_ENV, GROUPS, SUPPRESSIONS_FILE, baseRef, checkRecord, eslintExtraArgs, exitOf, groupRuns, integrationBranch, lintableFiles,
  recordRaises, ruleTotals, staleEntries,
} from "./lint-eslint.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OFF = new Set(["off", 0]);
// Assembled from parts, as in gate-tiers.mjs, so this file's own lines never read as a suppression.
const DISABLE_NEXT_LINE = ["eslint", "disable", "next", "line"].join("-");
const severity = (value) => (Array.isArray(value) ? value[0] : value);

test("no config block turns a rule off, except typescript-eslint's own swap of core rules it covers", () => {
  // A preset block keeps its shipped name; one pulled in through `extends` is named "<our block> > <preset block>".
  const shipped = Object.values(tseslint.configs).flatMap((c) => (Array.isArray(c) ? c : [c]));
  const typeCheckerCovers = tseslint.configs.eslintRecommended;
  let swaps = 0;
  for (const block of config) {
    const rules = block.rules ?? {};
    const off = Object.keys(rules).filter((rule) => OFF.has(severity(rules[rule])));
    if (off.length === 0) continue;
    const presetName = block.name?.split(" > ").at(-1);
    assert.ok(
      shipped.some((s) => s.name === presetName && isDeepStrictEqual(s.rules, rules)),
      `${block.name ?? "an unnamed block"} turns ${off.join(", ")} off and is not a block typescript-eslint ships`,
    );
    for (const rule of off) {
      swaps += 1;
      assert.ok(!rule.includes("/"), `${rule}: only a core rule may be swapped out`);
      // typescript-eslint's own metadata names the core rule each of its rules replaces (true: the same name).
      const replacedBy = Object.entries(rules).filter(([name, value]) => {
        const extendsBase = tseslint.plugin.rules[name.replace(/^@typescript-eslint\//, "")]?.meta?.docs?.extendsBaseRule;
        const base = extendsBase === true ? name.replace(/^@typescript-eslint\//, "") : extendsBase;
        return name.startsWith("@typescript-eslint/") && base === rule && !OFF.has(severity(value));
      });
      const covered = presetName === typeCheckerCovers.name || replacedBy.length > 0;
      assert.ok(covered, `${rule} is off in ${block.name} with neither its replacement on nor the type checker covering it`);
    }
  }
  assert.ok(swaps > 0, "control: the preset's swap blocks are present and were inspected");
  for (const block of config.filter((b) => b.name?.startsWith("openrig/") && !b.name.includes(" > "))) {
    assert.equal(block.rules, undefined, `${block.name} sets rules of its own`);
  }
});

test("inline directives have no effect: noInlineConfig is on and a disable comment does not silence", async () => {
  assert.ok(config.some((b) => b.linterOptions?.noInlineConfig === true));
  const eslint = new ESLint({ cwd: ROOT });
  const filePath = join(ROOT, "scripts", "__wwb-inline-directive.mjs");
  const [silenced] = await eslint.lintText(`// ${DISABLE_NEXT_LINE} no-unused-vars\nconst unused = 1;\n`, { filePath });
  const [plain] = await eslint.lintText("const unused = 1;\n", { filePath });
  const rules = (r) => r.messages.map((m) => m.ruleId).filter(Boolean);
  assert.deepEqual(rules(plain), ["@typescript-eslint/no-unused-vars"], "control: the finding exists without a directive");
  assert.deepEqual(rules(silenced), rules(plain));
  assert.ok(silenced.messages.some((m) => m.ruleId === null && /noInlineConfig/.test(m.message)));
});

test("type-aware rules run on package sources (a floating promise in packages/tui/src is found)", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const filePath = join(ROOT, "packages", "tui", "src", "index.ts");
  const original = readFileSync(filePath, "utf8");
  const floating = async (code) =>
    (await eslint.lintText(code, { filePath }))[0].messages.filter((m) => m.ruleId === "@typescript-eslint/no-floating-promises").length;
  const before = await floating(original);
  assert.equal(await floating(`${original}\nexport async function wwbProbe(): Promise<void> {}\nwwbProbe();\n`), before + 1);
});

test("every file goes to exactly one group, by folder, the rest to `rest`; a group with no files is not run", () => {
  const files = ["packages/daemon/src/a.ts", "packages/daemon/test/b.test.ts", "packages/daemon/scripts/c.mjs",
    "packages/cli/src/d.ts", "packages/tui/src/e.ts", "packages/cli-extra/f.ts", "scripts/g.mjs"];
  const runs = groupRuns(files, ["--max-warnings", "0"]);
  const filesOf = (run) => run.args.slice(run.args.indexOf("--") + 1);
  for (const run of runs) assert.deepEqual(run.args.slice(0, 3), ["--max-warnings", "0", "--"]);
  assert.deepEqual(Object.fromEntries(runs.map((r) => [r.name, filesOf(r)])), {
    "daemon-src": ["packages/daemon/src/a.ts"],
    "daemon-test": ["packages/daemon/test/b.test.ts"],
    cli: ["packages/cli/src/d.ts"],
    tui: ["packages/tui/src/e.ts"],
    rest: ["packages/daemon/scripts/c.mjs", "packages/cli-extra/f.ts", "scripts/g.mjs"],   // cli-extra is not in packages/cli/
  });
  assert.deepEqual(runs.flatMap(filesOf).sort(), [...files].sort());
  assert.ok(GROUPS.some((g) => g.name === "ui") && !runs.some((r) => r.name === "ui"), "control: ui has no file here and is not run");
});

test("the linted files are the ones git sees: an untracked new file is in, git-ignored build output is out", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-lintable-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    for (const [path, text] of [["src/a.ts", "x"], ["src/new.mjs", "x"], ["dist/out.js", "x"], ["notes.md", "x"]]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "src/a.ts", ".gitignore");
    assert.deepEqual(lintableFiles(repo), ["src/a.ts", "src/new.mjs"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("every group run fails on a warning, and only --prune lets ESLint change the record", () => {
  assert.deepEqual(eslintExtraArgs(false), ["--max-warnings", "0", "--no-warn-ignored"]);
  assert.deepEqual(eslintExtraArgs(true), ["--max-warnings", "0", "--no-warn-ignored", "--prune-suppressions"]);
});

test("a record entry for a missing file is stale; per-rule totals add up", () => {
  const record = { "a.ts": { r1: { count: 2 }, r2: { count: 1 } }, "gone.ts": { r1: { count: 3 } } };
  assert.deepEqual(staleEntries(record, "/root", (p) => p === "/root/a.ts"), ["gone.ts"]);
  assert.deepEqual(ruleTotals(record), { r1: 5, r2: 1 });
});

test("the committed debt record names only files that exist", () => {
  const record = JSON.parse(readFileSync(join(ROOT, SUPPRESSIONS_FILE), "utf8"));
  assert.ok(Object.keys(record).length > 0, "control: the record is not empty");
  assert.deepEqual(staleEntries(record, ROOT), []);
});

test("the record may only fall: any count above the base's, and any file or rule the base lacks, is a raise", () => {
  const base = { "a.ts": { r1: { count: 2 }, r2: { count: 1 } }, "b.ts": { r1: { count: 3 } } };
  assert.deepEqual(recordRaises(base, base), [], "control: the same record raises nothing");
  // Lowered, dropped (rule and file) and equal entries are not raises.
  assert.deepEqual(recordRaises(base, { "a.ts": { r1: { count: 1 } } }), []);
  assert.deepEqual(recordRaises(base, {
    "a.ts": { r1: { count: 3 }, r2: { count: 1 }, r3: { count: 1 } },
    "b.ts": { r1: { count: 3 } },
    "c.ts": { r1: { count: 1 } },
  }), [
    { file: "a.ts", rule: "r1", base: 2, now: 3 },
    { file: "a.ts", rule: "r3", base: null, now: 1 },
    { file: "c.ts", rule: "r1", base: null, now: 1 },
  ]);
});

test("the base is --base, else the environment variable, else the highest release-<N>, else origin/main", () => {
  const branches = ["main", "release-3", "release-10", "release-7", "release-5-pre-rebase", "workspaces-wwb/linter"];
  assert.equal(integrationBranch(branches), "release-10", "by number, not by name: release-10 is above release-7");
  assert.equal(integrationBranch(["main", "release-5-pre-rebase"]), "origin/main");
  assert.equal(baseRef([], {}, branches), "release-10");
  assert.equal(baseRef([], { [BASE_ENV]: "abc123" }, branches), "abc123");
  assert.equal(baseRef(["--base", "def456"], { [BASE_ENV]: "abc123" }, branches), "def456");
  assert.throws(() => baseRef(["--base"], {}, branches), /--base needs a ref/);
  assert.throws(() => baseRef(["--base", "--prune"], {}, branches), /--base needs a ref/);
});

test("a change that adds a finding and raises its record entry fails against the record committed at the merge base", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-base-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
      { cwd: repo, encoding: "utf8" });
    const write = (path, text) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    const recorded = { "src/a.ts": { "no-floating-promises": { count: 1 } } };
    git("init", "-q", "-b", "trunk");
    write("src/a.ts", "x\n");
    git("add", "."); git("commit", "-q", "-m", "before the linter");
    const preLinter = git("rev-parse", "HEAD").trim();
    write("scripts/lint-eslint.mjs", "x\n"); write(SUPPRESSIONS_FILE, JSON.stringify(recorded));
    git("add", "."); git("commit", "-q", "-m", "the linter");
    git("branch", "release-1");
    git("checkout", "-q", "-b", "unit");
    // The paired change: a new finding in src/a.ts, and its entry raised to match, committed together.
    const raised = { "src/a.ts": { "no-floating-promises": { count: 2 } } };
    write("src/a.ts", "x\ny\n"); write(SUPPRESSIONS_FILE, JSON.stringify(raised));
    git("add", "."); git("commit", "-q", "-m", "a finding and a raised record");
    // The integration branch moves on after the unit was cut: the merge base, not its tip, is the base.
    git("checkout", "-q", "release-1");
    write(SUPPRESSIONS_FILE, JSON.stringify({ "src/a.ts": { "no-floating-promises": { count: 5 } } }));
    git("commit", "-q", "-am", "the integration branch moves"); git("checkout", "-q", "unit");

    const failed = checkRecord(repo, raised, [], {});
    assert.equal(failed.code, 1);
    assert.match(failed.lines.join("\n"), /src\/a\.ts {2}no-floating-promises {2}1 -> 2/);
    assert.equal(checkRecord(repo, recorded, [], {}).code, 0, "control: the base's own record passes");
    assert.equal(checkRecord(repo, {}, [], {}).code, 0, "a record that fell passes");
    // A base that predates the linter has no record: the range adds it.
    const introduced = checkRecord(repo, raised, ["--base", preLinter], {});
    assert.equal(introduced.code, 0);
    assert.match(introduced.lines[0], /predates the linter/);
    // No base, or a base with the linter and no record, refuses the run (exit 2): never skipped.
    assert.equal(checkRecord(repo, raised, ["--base", "no-such-ref"], {}).code, 2);
    assert.equal(checkRecord(repo, raised, [], { [BASE_ENV]: "no-such-ref" }).code, 2);
    git("branch", "-q", "-D", "release-1");
    assert.equal(checkRecord(repo, raised, [], {}).code, 2, "no release branch and no origin/main");
    git("checkout", "-q", "-b", "broken", preLinter);
    write("scripts/lint-eslint.mjs", "x\n"); git("add", "."); git("commit", "-q", "-m", "linter without a record");
    // HEAD on that commit, so the merge base is the commit itself.
    const refused = checkRecord(repo, raised, ["--base", "broken"], {});
    assert.equal(refused.code, 2);
    assert.match(refused.lines[0], /has scripts\/lint-eslint\.mjs but no eslint-suppressions\.json/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the run stops on a raised record (exit 1) and on no base (exit 2) before ESLint starts", () => {
  const repo = mkdtempSync(join(tmpdir(), "wwb-run-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args],
      { cwd: repo, encoding: "utf8" });
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, "scripts", "lint-eslint.mjs"), readFileSync(join(ROOT, "scripts", "lint-eslint.mjs")));
    writeFileSync(join(repo, "src.ts"), "x\n");
    const record = (count) => writeFileSync(join(repo, SUPPRESSIONS_FILE), JSON.stringify({ "src.ts": { "no-empty": { count } } }));
    record(1);
    git("init", "-q", "-b", "release-1"); git("add", "."); git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "unit");
    record(2);
    // No eslint is installed here: a run that gets past the record check fails to resolve it (and an uncaught throw also
    // exits 1), so each stop is checked by its message as well as its exit.
    const pastTheCheck = /Cannot find module 'eslint\/package\.json'/;
    const run = (...args) => spawnSync(process.execPath, ["scripts/lint-eslint.mjs", ...args], { cwd: repo, encoding: "utf8" });
    const raised = run();
    assert.equal(raised.status, 1, raised.stderr);
    assert.match(raised.stderr, /rises above the base release-1/);
    assert.doesNotMatch(raised.stderr, pastTheCheck);
    const refused = run("--base", "no-such-ref");
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /REFUSED: no base/);
    assert.doesNotMatch(refused.stderr, pastTheCheck);
    record(1);
    const passed = run();
    assert.match(passed.stderr, pastTheCheck, "control: past the check, the copy has no eslint to run");
    assert.match(passed.stdout, /holds no count above the base release-1/);
    assert.doesNotMatch(passed.stderr, /rises above|REFUSED/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a run that was killed, could not start or exited non-zero is never read as a pass", () => {
  assert.equal(exitOf({ status: 0, signal: null }), 0);
  assert.equal(exitOf({ status: 2, signal: null }), 2);
  assert.equal(exitOf({ status: null, signal: "SIGKILL" }), 1);
  assert.equal(exitOf({ status: null, signal: null, error: new Error("ENOENT") }), 1);
});

test("npm run lint ends with the ESLint run", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.match(scripts.lint, /&& npm run lint:eslint$/);
  assert.equal(scripts["lint:eslint"], "node scripts/lint-eslint.mjs");
});

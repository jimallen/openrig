// workspaces-wwb: the repo's ESLint setup. The full run is what `npm run lint` does (scripts/lint-eslint.mjs); these
// rows pin the parts where the linter could silently stop biting: a rule turned off in the config, inline directives
// taking effect again, a file left out of every group, a stale or ignored debt record, a killed run read as a pass.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import config from "../eslint.config.mjs";
import { GROUPS, SUPPRESSIONS_FILE, eslintExtraArgs, exitOf, groupArgs, ruleTotals, staleEntries } from "./lint-eslint.mjs";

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

test("every group runs once, and the root group ignores exactly the other groups' folders", () => {
  const runs = groupArgs(["--max-warnings", "0"]);
  assert.deepEqual(runs.map((r) => r.name), [...GROUPS.map((g) => g.name), "rest"]);
  for (const run of runs) assert.deepEqual(run.args.slice(-2), ["--max-warnings", "0"]);
  const rest = runs.at(-1).args;
  assert.equal(rest[0], ".");
  const ignored = rest.flatMap((arg, i) => (rest[i - 1] === "--ignore-pattern" ? [arg] : []));
  assert.deepEqual(ignored, GROUPS.flatMap((g) => g.paths.map((p) => `${p}/**`)));
});

test("every group run fails on a warning, and only --prune lets ESLint change the record", () => {
  assert.deepEqual(eslintExtraArgs(false), ["--max-warnings", "0"]);
  assert.deepEqual(eslintExtraArgs(true), ["--max-warnings", "0", "--prune-suppressions"]);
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

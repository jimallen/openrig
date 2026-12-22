import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
// OF-78: the ratchet that keeps daemon test type errors from growing. The end-to-end behaviour (a real
// tsc run over packages/daemon/tsconfig.test.json) is what `npm run lint` exercises; these rows pin the
// counting and the comparison rule, which are where a ratchet can silently stop biting.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NO_FILE,
  compareToBaseline,
  countCastEscapesByFile,
  countErrorsByFile,
  evaluatePackageCastEscapes,
  isExcludedCastPath,
  listPackageCastSources,
  tighten,
  tscRunProblem,
  unrecognisedErrorLines,
} from "./check-daemon-test-types.mjs";

scrubInheritedGitEnv();

/** @param {string} dir */
function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: dir });
}

const OUTPUT = [
  "test/a.test.ts(10,5): error TS2322: Type 'null' is not assignable to type 'string'.",
  "test/a.test.ts(11,5): error TS18046: 'x' is of type 'unknown'.",
  "  Continuation line that is not an error",
  "../cli/src/client.ts(3,29): error TS6059: File is not under rootDir.",
  "test/b.test.ts(1,1): error TS2304: Cannot find name 'q'.",
  "Found 4 errors in 3 files.",
].join("\n");

test("counts error lines per file and ignores continuation and summary lines", () => {
  assert.deepEqual(countErrorsByFile(OUTPUT), { "test/a.test.ts": 2, "../cli/src/client.ts": 1, "test/b.test.ts": 1 });
  assert.deepEqual(countErrorsByFile(""), {});
});

test("a file above its baseline count is a regression", () => {
  const { regressions } = compareToBaseline({ "test/a.test.ts": 3 }, { "test/a.test.ts": 2 });
  assert.deepEqual(regressions, [{ file: "test/a.test.ts", allowed: 2, count: 3 }]);
});

test("a file with errors and no baseline entry is a regression (new test files start at zero)", () => {
  const { regressions } = compareToBaseline({ "test/new.test.ts": 1 }, {});
  assert.deepEqual(regressions, [{ file: "test/new.test.ts", allowed: 0, count: 1 }]);
});

test("at baseline is clean; below baseline is an improvement, never a regression", () => {
  const same = compareToBaseline({ "test/a.test.ts": 2 }, { "test/a.test.ts": 2 });
  assert.deepEqual(same, { regressions: [], improvements: [] });
  const better = compareToBaseline({ "test/a.test.ts": 1 }, { "test/a.test.ts": 2, "test/gone.test.ts": 4 });
  assert.deepEqual(better.regressions, []);
  assert.deepEqual(better.improvements, [
    { file: "test/a.test.ts", allowed: 2, count: 1 },
    { file: "test/gone.test.ts", allowed: 4, count: 0 },
  ]);
});

test("one file shrinking does not pay for another growing", () => {
  const { regressions } = compareToBaseline({ "test/a.test.ts": 1, "test/b.test.ts": 5 }, { "test/a.test.ts": 9, "test/b.test.ts": 4 });
  assert.deepEqual(regressions, [{ file: "test/b.test.ts", allowed: 4, count: 5 }]);
});

// OF-127: errors without a file position were ignored once positioned errors existed.
test("errors with no file position count under (no file) instead of vanishing", () => {
  const out = [
    "error TS5083: Cannot read file '/x/tsconfig.json'.",
    "tsconfig.test.json: error TS18003: No inputs were found.",
    "test/a.test.ts(1,1): error TS2304: Cannot find name 'q'.",
  ].join("\n");
  assert.deepEqual(countErrorsByFile(out), { [NO_FILE]: 1, "tsconfig.test.json": 1, "test/a.test.ts": 1 });
});

test("an error line in a shape the parser does not know is surfaced, not dropped", () => {
  assert.deepEqual(unrecognisedErrorLines(OUTPUT), []);
  assert.deepEqual(unrecognisedErrorLines("weird <stdin> :: error TS9999: something new"), ["weird <stdin> :: error TS9999: something new"]);
});

test("a file-less error is a regression against an empty baseline", () => {
  const { regressions } = compareToBaseline({ [NO_FILE]: 1 }, {});
  assert.deepEqual(regressions, [{ file: NO_FILE, allowed: 0, count: 1 }]);
});

// OF-127: a file that improved must tighten the baseline, never loosen it.
test("tighten lowers improved entries, drops zeros, and never raises or adds an entry", () => {
  const next = tighten({ "a": 5, "b": 2, "c": 1 }, { "a": 3, "b": 0, "c": 4, "new": 9 });
  assert.deepEqual(next, { a: 3, c: 1 });
});

// OF-127: no new cast escapes.
test("counts `as any` per file, whole word only, and omits files with none", () => {
  const counts = countCastEscapesByFile({
    "test/a.test.ts": "const x = y as any; const z = (w as any).q; const k = v as anyThing;",
    "test/b.test.ts": "const ok = y as Foo;",
  });
  assert.deepEqual(counts, { "test/a.test.ts": 2 });
});

test("`as unknown as`, a `<any>x` assertion and ts-ignore / ts-expect-error each count; annotations do not", () => {
  const counts = countCastEscapesByFile({
    "test/c.test.ts": "const a = b as unknown as Foo;",
    "test/d.test.ts": "const a = <any>b; const c = <any>(d);",
    "test/e.test.ts": "// @ts-ignore\nx(); // @ts-expect-error: why\ny();",
    "test/f.test.ts": "const a: Array<any> = []; const b: Promise<any> = p; const c = vi.fn<any>(); const d = e as unknown;",
  });
  assert.deepEqual(counts, { "test/c.test.ts": 1, "test/d.test.ts": 2, "test/e.test.ts": 2 });
});

// workspaces-o9o.167: `as never` is assignable to every type, so it hides a fixture's shape exactly as `as any` does (two drifted
// restore fixtures hid behind it in o9o.162). It counts; `never` as a type, a `satisfies never` check and `as unknown as never` (counted
// once) do not add escapes of their own.
test("`as never` counts as a cast escape; `never` in a type position does not, and `as unknown as never` counts once", () => {
  const counts = countCastEscapesByFile({
    "test/g.test.ts": "f({ ok: false } as never); const h = (x as never)[0]; const v = w as never;",
    "test/h.test.ts": "function fail(): never { throw new Error(); } const n: never[] = []; const s = v satisfies never; type T = Promise<never>;",
    "test/i.test.ts": "const a = b as unknown as never; const c = d as neverMind;",
  });
  assert.deepEqual(counts, { "test/g.test.ts": 3, "test/i.test.ts": 1 });
});

// OF-127 review: a killed or truncated tsc run must not be read as the errors it managed to print.
test("a tsc run that errored, was killed, or exited other than 0 or 2 is a problem; 0 and 2 are not", () => {
  assert.equal(tscRunProblem({ status: 0, signal: null }), undefined);
  assert.equal(tscRunProblem({ status: 2, signal: null }), undefined);
  assert.match(tscRunProblem({ status: null, signal: "SIGKILL" }) ?? "", /killed by SIGKILL/);
  assert.match(tscRunProblem({ status: null, signal: null, error: new Error("spawnSync ENOBUFS") }) ?? "", /ENOBUFS/);
  assert.match(tscRunProblem({ status: 1, signal: null }) ?? "", /status 1/);
  assert.match(tscRunProblem({ status: null, signal: null }) ?? "", /status null/);
});

test("a new `as any` in a file with no allowance is a regression; fewer is an improvement", () => {
  assert.deepEqual(compareToBaseline({ "test/n.test.ts": 1 }, {}).regressions, [{ file: "test/n.test.ts", allowed: 0, count: 1 }]);
  assert.deepEqual(compareToBaseline({ "test/a.test.ts": 1 }, { "test/a.test.ts": 3 }).improvements, [{ file: "test/a.test.ts", allowed: 3, count: 1 }]);
});

// workspaces-r83t: cast-escape ratchet covers every packages/* src and test tree (cli, tui, ui, daemon, and future packages).
test("multiline `as unknown\\n as` and multi-space casts are counted", () => {
  const counts = countCastEscapesByFile({
    "packages/cli/test/m.test.ts": "const a = x as unknown\n  as Foo; const b = y as  any; const c = z as\tnever;",
  });
  assert.deepEqual(counts, { "packages/cli/test/m.test.ts": 3 });
});

// workspaces-p0nhf: widening Hono's typed `c.set` setter (via as-cast with any parameter names, bound or not,
// or via Reflect.apply / .call / .apply) hides partial, mistyped test doubles from the type checker.
test("counts widened c.set.bind(...) casts under any parameter names (including multiline and nested parens)", () => {
  const counts = countCastEscapesByFile({
    "packages/daemon/test/kv-bind.test.ts": "const set = c.set.bind(c) as (k: string, v: unknown) => void;",
    "packages/daemon/test/keyval-bind.test.ts": "const set = c.set.bind(c) as (key: string, value: unknown) => void;",
    "packages/daemon/test/multiline.test.ts": "const s = (ctx.set\n  .bind(ctx)) as (a: string, b: unknown) => unknown;",
    "packages/daemon/test/double-parens.test.ts": "const s = ((c.set.bind(c))) as (k: string, v: unknown) => void;",
  });
  assert.deepEqual(counts, {
    "packages/daemon/test/kv-bind.test.ts": 1,
    "packages/daemon/test/keyval-bind.test.ts": 1,
    "packages/daemon/test/multiline.test.ts": 1,
    "packages/daemon/test/double-parens.test.ts": 1,
  });
});

test("counts bare widened c.set as-casts (any parameter names, parenthesized arrow, rest readonly unknown[], angle-bracket)", () => {
  const counts = countCastEscapesByFile({
    "packages/daemon/test/bare-cast.test.ts": '(c.set as (k: string, v: unknown) => void)("queueRepo", repo);',
    "packages/cli/test/bare-keyval.test.ts": '(c.set as (key: string, value: unknown) => void)("hostRegistryLoader", loader);',
    "packages/daemon/test/paren-arrow.test.ts": "const s = c.set as ((...args: readonly unknown[]) => void);",
    "packages/daemon/test/angle-cast.test.ts": "const s = <(k: string, v: unknown) => void>c.set;",
    "packages/daemon/test/fn-type.test.ts": "const s = c.set as Function;",
  });
  assert.deepEqual(counts, {
    "packages/daemon/test/bare-cast.test.ts": 1,
    "packages/cli/test/bare-keyval.test.ts": 1,
    "packages/daemon/test/paren-arrow.test.ts": 1,
    "packages/daemon/test/angle-cast.test.ts": 1,
    "packages/daemon/test/fn-type.test.ts": 1,
  });
});

test("counts complex widened c.set parameter types (tuple rest, Record<string, unknown>, union with unknown, call-signature object, param any, local type/interface alias)", () => {
  const counts = countCastEscapesByFile({
    "packages/daemon/test/tuple-rest.test.ts": "const s = c.set as (...args: [string, unknown]) => void;",
    "packages/daemon/test/record-unknown.test.ts": "const s = c.set.bind(c) as (k: string, v: Record<string, unknown>) => void;",
    "packages/daemon/test/union-unknown.test.ts": "const s = c.set.bind(c) as (k: string, v: string | unknown) => void;",
    "packages/daemon/test/call-sig.test.ts": "const s = c.set as { (k: string, v: unknown): void };",
    "packages/daemon/test/param-any.test.ts": "const s = c.set.bind(c) as (k: string, v: any) => void;",
    "packages/daemon/test/type-alias.test.ts": "type WideSet = (k: string, v: unknown) => void; const s = c.set.bind(c) as WideSet;",
    "packages/daemon/test/iface-alias.test.ts": "interface WideSet { (k: string, v: unknown): void } const s = c.set as WideSet;",
  });
  assert.deepEqual(counts, {
    "packages/daemon/test/tuple-rest.test.ts": 1,
    "packages/daemon/test/record-unknown.test.ts": 1,
    "packages/daemon/test/union-unknown.test.ts": 1,
    "packages/daemon/test/call-sig.test.ts": 1,
    "packages/daemon/test/param-any.test.ts": 1,
    "packages/daemon/test/type-alias.test.ts": 1,
    "packages/daemon/test/iface-alias.test.ts": 1,
  });
});

test("counts Reflect.apply on c.set (bare, bound, and via globalThis.Reflect)", () => {
  const counts = countCastEscapesByFile({
    "packages/daemon/test/reflect-apply.test.ts": "Reflect.apply(c.set, c, [k, v]);",
    "packages/daemon/test/reflect-bound.test.ts": "Reflect.apply(c.set.bind(c), c, [k, v]);",
    "packages/daemon/test/reflect-global.test.ts": "globalThis.Reflect.apply(c.set, c, [k, v]);",
  });
  assert.deepEqual(counts, {
    "packages/daemon/test/reflect-apply.test.ts": 1,
    "packages/daemon/test/reflect-bound.test.ts": 1,
    "packages/daemon/test/reflect-global.test.ts": 1,
  });
});

test("counts c.set.call and c.set.apply (bare and chained after .bind(...))", () => {
  const counts = countCastEscapesByFile({
    "packages/daemon/test/call-apply.test.ts": 'c.set.call(c, "rigRepo", fake); c.set.apply(c, ["rigRepo", fake]);',
    "packages/daemon/test/bind-call-apply.test.ts": 'c.set.bind(c).call(c, "rigRepo", fake); c.set.bind(c).apply(c, ["rigRepo", fake]);',
  });
  assert.deepEqual(counts, {
    "packages/daemon/test/call-apply.test.ts": 2,
    "packages/daemon/test/bind-call-apply.test.ts": 2,
  });
});

test("does not flag typed c.set, Map.set with callback cast, narrowed c.set cast, comments, helper arrow, or unrelated Reflect.apply", () => {
  const counts = countCastEscapesByFile({
    "packages/daemon/test/clean.test.ts": [
      'c.set("queueRepo", repo);',
      'pending.set(id, { resolve: resolve as (v: unknown) => void, reject });',
      'const narrowed = c.set as (k: "queueRepo", v: QueueRepo) => void;',
      'type NarrowSet = (k: "queueRepo", v: QueueRepo) => void; const n2 = c.set as NarrowSet;',
      "// c.set.bind(c) as (k: string, v: unknown) => void",
      "const helper = (k: string, v: unknown) => { map.set(k, v); };",
      "Reflect.apply(otherFn, target, [k, v]);",
    ].join("\n"),
    "packages/daemon/test/no-double-count.test.ts": "const s = c.set.bind(c) as unknown as (k: string, v: unknown) => void;",
  });
  assert.deepEqual(counts, {
    "packages/daemon/test/no-double-count.test.ts": 1,
  });
});

test("catches planted cast escapes in every package src and test tree (cli, tui, ui, daemon, new package, .mts)", () => {
  /** @type {[relPath: string, content: string][]} */
  const cases = [
    ["packages/cli/src/planted.ts", "export const a = ({} as unknown as { ok: true });\n"],
    ["packages/cli/test/planted.test.ts", "export const a = ({} as unknown as { ok: true });\n"],
    ["packages/tui/src/planted.tsx", "export const a = ({} as any);\n"],
    ["packages/tui/test/planted.test.tsx", "export const a = ({} as never);\n"],
    ["packages/ui/src/planted.ts", "export const a = ({} as unknown as string);\n"],
    ["packages/ui/test/planted.test.tsx", "export const a = ({} as any);\n"],
    ["packages/ui/twin/planted.ts", "export const a = ({} as never);\n"],
    ["packages/daemon/src/planted.ts", "export const a = ({} as unknown as number);\n"],
    ["packages/daemon/test/planted.test.ts", "export const a = ({} as never);\n"],
    ["packages/daemon/test/planted.mts", "export const a = ({} as any);\n"],
    ["packages/future/src/planted.ts", "export const a = ({} as unknown as boolean);\n"],
  ];

  for (const [relPath, content] of cases) {
    const tmp = mkdtempSync(join(tmpdir(), "openrig-r83t-"));
    try {
      initGitRepo(tmp);
      const full = join(tmp, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
      const result = evaluatePackageCastEscapes(tmp, {});
      assert.deepEqual(result.regressions, [{ file: relPath, allowed: 0, count: 1 }], `must catch planted cast in ${relPath}`);
      assert.equal(result.total, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("skips only anchored package-level build outputs, assembled CLI copies, generated projections, and vendored scripts", () => {
  const tmp = mkdtempSync(join(tmpdir(), "openrig-r83t-skip-"));
  try {
    initGitRepo(tmp);
    /** @type {[relPath: string, content: string][]} */
    const files = [
      ["packages/cli/src/clean.ts", "export const ok = 1;\n"],
      ["packages/cli/dist/built.ts", "export const a = x as any;\n"],
      ["packages/cli/node_modules/dep/index.ts", "export const a = x as any;\n"],
      ["packages/cli/daemon/copied.ts", "export const a = x as unknown as Foo;\n"],
      ["packages/cli/ui/copied.ts", "export const a = x as never;\n"],
      ["packages/cli/tui/copied.ts", "export const a = x as any;\n"],
      ["packages/ui/twin-out/bundle.ts", "export const a = x as any;\n"],
      ["packages/ui/coverage/report.ts", "export const a = x as any;\n"],
      ["packages/daemon/context-packs/gen.ts", "export const a = x as any;\n"],
      ["packages/daemon/assets/skills/rigs/gen.ts", "export const a = x as any;\n"],
      ["packages/daemon/assets/plugins/openrig-core/hooks/scripts/vendor/v.ts", "export const a = x as any;\n"],
    ];
    for (const [relPath, content] of files) {
      const full = join(tmp, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    const sources = listPackageCastSources(tmp);
    assert.deepEqual(Object.keys(sources), ["packages/cli/src/clean.ts"]);
    assert.deepEqual(evaluatePackageCastEscapes(tmp, {}).regressions, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// N1 (verify-sec review): directory skips are anchored to package roots, never bare names inside src/ or test/.
test("scans nested folders named coverage/, dist/, twin-out/, or node_modules/ inside src/ and test/", () => {
  const nestedPaths = [
    "packages/cli/src/coverage/report.ts",
    "packages/cli/src/dist/helper.ts",
    "packages/daemon/test/coverage/fixture.ts",
    "packages/tui/src/twin-out/panel.ts",
    "packages/ui/src/node_modules/fake.ts",
  ];
  for (const relPath of nestedPaths) {
    assert.equal(isExcludedCastPath(relPath), false, `must not exclude nested source path ${relPath}`);
  }
  const tmp = mkdtempSync(join(tmpdir(), "openrig-r83t-nested-"));
  try {
    initGitRepo(tmp);
    writeFileSync(join(tmp, ".gitignore"), "dist/\nnode_modules/\n", "utf8");
    for (const relPath of nestedPaths) {
      const full = join(tmp, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, "export const leaked = ({} as any);\n", "utf8");
    }
    // Force-track the ones matching broad .gitignore rules, mirroring tracked source files under git ls-files.
    execFileSync("git", ["add", "-f", "packages/cli/src/dist/helper.ts", "packages/ui/src/node_modules/fake.ts"], { env: hermeticGitEnv(), cwd: tmp });
    const result = evaluatePackageCastEscapes(tmp, {});
    assert.deepEqual(
      result.regressions.map((r) => r.file).sort(),
      [...nestedPaths].sort(),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// N2 (verify-sec review): enumeration uses git ls-files (tracked + untracked non-ignored; skips git-ignored files and missing staged deletes).
test("uses git ls-files: scans tracked and untracked non-ignored files, skips git-ignored scratch files and deleted tracked paths", () => {
  const tmp = mkdtempSync(join(tmpdir(), "openrig-r83t-git-"));
  try {
    initGitRepo(tmp);
    writeFileSync(join(tmp, ".gitignore"), "ignored-scratch.ts\n", "utf8");
    /** @type {[relPath: string, content: string][]} */
    const files = [
      ["packages/cli/src/tracked.ts", "export const a = 1;\n"],
      ["packages/cli/src/untracked.ts", "export const b = ({} as never);\n"],
      ["packages/cli/src/ignored-scratch.ts", "export const c = ({} as any);\n"],
      ["packages/cli/src/deleted.ts", "export const d = ({} as any);\n"],
    ];
    for (const [relPath, content] of files) {
      const full = join(tmp, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    execFileSync("git", ["add", "packages/cli/src/tracked.ts", "packages/cli/src/deleted.ts"], { env: hermeticGitEnv(), cwd: tmp });
    unlinkSync(join(tmp, "packages/cli/src/deleted.ts"));
    const sources = listPackageCastSources(tmp);
    assert.deepEqual(Object.keys(sources).sort(), ["packages/cli/src/tracked.ts", "packages/cli/src/untracked.ts"]);
    assert.deepEqual(evaluatePackageCastEscapes(tmp, {}).regressions, [
      { file: "packages/cli/src/untracked.ts", allowed: 0, count: 1 },
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("fails closed when not a git repo, or when packages/ is missing or has zero TypeScript files", () => {
  const nonGit = mkdtempSync(join(tmpdir(), "openrig-r83t-nongit-"));
  const missing = mkdtempSync(join(tmpdir(), "openrig-r83t-missing-"));
  const empty = mkdtempSync(join(tmpdir(), "openrig-r83t-empty-"));
  try {
    initGitRepo(missing);
    initGitRepo(empty);
    mkdirSync(join(empty, "packages", "cli", "src"), { recursive: true });
    writeFileSync(join(empty, "packages", "cli", "src", "readme.md"), "# none\n", "utf8");
    assert.throws(() => listPackageCastSources(nonGit));
    assert.throws(() => listPackageCastSources(missing), /no TypeScript files found/i);
    assert.throws(() => listPackageCastSources(empty), /no TypeScript files found/i);
  } finally {
    rmSync(nonGit, { recursive: true, force: true });
    rmSync(missing, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

test("repo baseline covers all 4 packages (cli, daemon, tui, ui) with repo-relative keys, matches git tracked count, and passes cleanly", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const baseline = JSON.parse(readFileSync(join(root, "scripts", "daemon-test-cast-baseline.json"), "utf8"));
  for (const [key, val] of Object.entries(baseline)) {
    assert.ok(key.startsWith("packages/"), `expected repo-relative packages/* key, got ${key}`);
    assert.ok(Number.isInteger(val) && val > 0, `expected positive integer baseline for ${key}, got ${val}`);
  }
  const trackedTs = execFileSync("git", ["ls-files", "-z", "--", "packages"], { env: hermeticGitEnv(), cwd: root, maxBuffer: 64 * 1024 * 1024 })
    .toString("utf8")
    .split("\0")
    .filter((f) => /\.[cm]?tsx?$/.test(f) && !isExcludedCastPath(f));
  const sources = listPackageCastSources(root);
  assert.ok(Object.keys(sources).length >= trackedTs.length, "live scan must cover at least every tracked TS file under packages/");
  const { current, regressions } = evaluatePackageCastEscapes(root, baseline);
  assert.deepEqual(regressions, []);
  for (const key of Object.keys(current)) {
    assert.ok(key in sources, `expected counted file ${key} to come from live scan`);
  }
  for (const prefix of ["packages/cli/", "packages/daemon/", "packages/tui/", "packages/ui/"]) {
    assert.ok(
      Object.keys(sources).some((k) => k.startsWith(prefix)),
      `expected live scan to cover ${prefix}`,
    );
  }
});

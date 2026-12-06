// OF-78: the ratchet that keeps daemon test type errors from growing. The end-to-end behaviour (a real
// tsc run over packages/daemon/tsconfig.test.json) is what `npm run lint` exercises; these rows pin the
// counting and the comparison rule, which are where a ratchet can silently stop biting.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  listPackageCastSources,
  tighten,
  tscRunProblem,
  unrecognisedErrorLines,
} from "./check-daemon-test-types.mjs";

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
  assert.match(tscRunProblem({ status: null, signal: "SIGKILL" }), /killed by SIGKILL/);
  assert.match(tscRunProblem({ status: null, signal: null, error: new Error("spawnSync ENOBUFS") }), /ENOBUFS/);
  assert.match(tscRunProblem({ status: 1, signal: null }), /status 1/);
  assert.match(tscRunProblem({ status: null, signal: null }), /status null/);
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

test("catches planted cast escapes in every package src and test tree (cli, tui, ui, daemon, new package, .mts)", () => {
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

test("skips build outputs, assembled CLI copies, generated projections, and vendored scripts", () => {
  const tmp = mkdtempSync(join(tmpdir(), "openrig-r83t-skip-"));
  try {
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

test("fails closed when packages/ is missing or has zero TypeScript files", () => {
  const missing = mkdtempSync(join(tmpdir(), "openrig-r83t-missing-"));
  const empty = mkdtempSync(join(tmpdir(), "openrig-r83t-empty-"));
  try {
    mkdirSync(join(empty, "packages", "cli", "src"), { recursive: true });
    writeFileSync(join(empty, "packages", "cli", "src", "readme.md"), "# none\n", "utf8");
    assert.throws(() => listPackageCastSources(missing), /ENOENT/);
    assert.throws(() => listPackageCastSources(empty), /no TypeScript files found/i);
  } finally {
    rmSync(missing, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

test("repo baseline covers all 4 packages (cli, daemon, tui, ui) with repo-relative keys and passes cleanly", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const baseline = JSON.parse(readFileSync(join(root, "scripts", "daemon-test-cast-baseline.json"), "utf8"));
  for (const [key, val] of Object.entries(baseline)) {
    assert.ok(key.startsWith("packages/"), `expected repo-relative packages/* key, got ${key}`);
    assert.ok(Number.isInteger(val) && val > 0, `expected positive integer baseline for ${key}, got ${val}`);
  }
  const { current, regressions } = evaluatePackageCastEscapes(root, baseline);
  assert.deepEqual(regressions, []);
  for (const prefix of ["packages/cli/", "packages/daemon/", "packages/tui/", "packages/ui/"]) {
    assert.ok(
      Object.keys(current).some((k) => k.startsWith(prefix)),
      `expected live scan to cover ${prefix}`,
    );
  }
});

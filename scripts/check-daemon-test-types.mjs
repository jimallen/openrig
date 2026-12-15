#!/usr/bin/env node
// OF-78: the daemon tsconfig excludes test/, so `npm run lint` never type-checked a daemon test.
// packages/daemon/tsconfig.test.json covers src + test; this script runs it and compares the
// per-file error counts with scripts/daemon-test-type-baseline.json.
//
// A ratchet, not a gate on zero: the baseline records the type errors that existed when the check
// was added, and it can only shrink. A test file with more errors than its baseline entry (or any
// error when it has no entry) fails. OF-127:
//  - a file that improved is tightened automatically (the baseline is rewritten down, never up);
//    `--no-tighten` only reports it, and `--update` still rewrites on demand and REFUSES a rise;
//  - an error with no file position (`error TS5083: ...`, `tsconfig.json: error TS...`) counts under
//    "(no file)" instead of being ignored once positioned errors exist, and any line that says
//    `error TSnnnn:` but fits none of the recognised shapes fails the check loudly;
//  - type-system escape hatches across EVERY package under `packages/*` (`src`, `test`, `twin`, etc.)
//    are ratcheted the same way against scripts/daemon-test-cast-baseline.json (repo-relative keys,
//    e.g. `packages/cli/test/...`, `packages/daemon/src/...`): `as any`, `as unknown as`, `as never`
//    (assignable to every type, so it hides a fixture's shape the same way; workspaces-o9o.167,
//    workspaces-r83t), a `<any>x` assertion, and `@ts-ignore` / `@ts-expect-error` each hide exactly
//    the signal this check exists for. (Plain `!` is not counted: it asserts one fact and is erased;
//    `Record<string, any>` style annotations are not casts.)
//  - a tsc run that was killed, could not start, or exited with anything but 0 or 2 fails the check
//    instead of being read as whatever it managed to print.
//
// Counts are per file, not per line, so unrelated edits that move lines do not disturb the baseline.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Key for errors tsc reports without a source file (config and option errors). */
export const NO_FILE = "(no file)";

const POSITIONED = /^(.+?)\(\d+,\d+\): error TS\d+:/;
const FILE_ONLY = /^([^\s(][^:]*?): error TS\d+:/;
const FILELESS = /^error TS\d+:/;
const ANY_ERROR = /\berror TS\d+:/;

/** Count `path(line,col): error TSnnnn:` lines per file in tsc's plain output; fileless errors count under NO_FILE. */
export function countErrorsByFile(tscOutput) {
  const counts = {};
  for (const line of tscOutput.split("\n")) {
    const key = POSITIONED.exec(line)?.[1] ?? FILE_ONLY.exec(line)?.[1] ?? (FILELESS.test(line) ? NO_FILE : undefined);
    if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Lines that claim `error TSnnnn:` yet match none of the shapes countErrorsByFile recognises. */
export function unrecognisedErrorLines(tscOutput) {
  return tscOutput.split("\n").filter((line) => ANY_ERROR.test(line) && Object.keys(countErrorsByFile(line)).length === 0);
}

// `<any>x` only as a prefix assertion: not preceded by an identifier, `]`, `)` or `>` (that is `Array<any>`,
// `vi.fn<any>(`), and followed by the start of an operand.
// `.set(.bind(...))? as (...: unknown...) =>`, `Reflect.apply(*.set, ...)`, and `.set.{call,apply}(` catch
// widening Hono's typed `c.set` setter, which hides partial, mistyped test doubles from the type checker (workspaces-p0nhf).
const CAST_ESCAPE = /\bas\s+any\b|\bas\s+unknown\s+as\b|\bas\s+never\b|(?<![\w\])>])<any>(?=\s*[\w([{"'`!])|@ts-(?:ignore|expect-error)\b|\.set(?:\s*\.\s*bind\s*\([^)]*\))?\)?\s+as\s*\(?\s*\([^)]*:\s*(?:readonly\s+)?unknown\b[^)]*\)\s*=>|\bReflect\s*\.\s*apply\s*\(\s*[^,)]*\.set\b|\.set\s*\.\s*(?:call|apply)\s*\(/g;

/** Count type-system escape hatches per file for { relativePath: sourceText }. */
export function countCastEscapesByFile(sources) {
  const counts = {};
  for (const [file, text] of Object.entries(sources)) {
    const n = (text.match(CAST_ESCAPE) ?? []).length;
    if (n > 0) counts[file] = n;
  }
  return counts;
}

/** Compare current per-file counts to the baseline. `regressions` fail the check; `improvements` do not. */
export function compareToBaseline(current, baseline) {
  const regressions = [];
  const improvements = [];
  for (const [file, count] of Object.entries(current)) {
    const allowed = baseline[file] ?? 0;
    if (count > allowed) regressions.push({ file, allowed, count });
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    const count = current[file] ?? 0;
    if (count < allowed) improvements.push({ file, allowed, count });
  }
  return { regressions, improvements };
}

/** The baseline after tightening: every entry lowered to its current count, zeros dropped, nothing raised. */
export function tighten(baseline, current) {
  const next = {};
  for (const [file, allowed] of Object.entries(baseline)) {
    const count = Math.min(allowed, current[file] ?? 0);
    if (count > 0) next[file] = count;
  }
  return next;
}

/** Why a finished tsc run cannot be trusted, or undefined when it ran to a normal 0/2 exit. */
export function tscRunProblem(run) {
  if (run.error) return `tsc could not run to completion: ${run.error.message}`;
  if (run.signal) return `tsc was killed by ${run.signal}`;
  if (run.status !== 0 && run.status !== 2) return `tsc exited with status ${run.status} (expected 0 or 2)`;
  return undefined;
}

// Anchored ONLY to real package-level build/output roots (`packages/<pkg>/{node_modules,dist,twin-out,coverage}/...`)
// and the exact generated/vendored paths below, never matching bare names like `src/coverage/` or `src/dist/` at arbitrary depth.
const PACKAGE_OUTPUT_ROOT = /^packages\/[^/]+\/(?:node_modules|dist|twin-out|coverage)\//;
const GENERATED_OR_VENDORED_ROOTS = [
  // Build artifacts assembled into packages/cli/ by scripts/build-package.sh & prepare-workspace-build.mjs
  "packages/cli/daemon/",
  "packages/cli/ui/",
  "packages/cli/tui/",
  // Generated projections & vendored third-party scripts
  "packages/daemon/context-packs/",
  "packages/daemon/assets/skills/rigs/",
  "packages/daemon/assets/plugins/openrig-core/hooks/scripts/vendor/",
];
const TS_SOURCE_FILE = /\.[cm]?tsx?$/;

/** Whether a repo-relative POSIX path under `packages/` sits in a build-output, generated, or vendored root. */
export function isExcludedCastPath(rel) {
  return PACKAGE_OUTPUT_ROOT.test(rel) || GENERATED_OR_VENDORED_ROOTS.some((prefix) => rel.startsWith(prefix));
}

/** Read every TypeScript source/test file git sees under `packages/` (tracked, or untracked and not git-ignored,
 *  matching scripts/lint-eslint.mjs), keyed by repo-relative POSIX path. Fails closed if git fails or yields zero files. */
export function listPackageCastSources(root) {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages"], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const paths = [...new Set(out.toString("utf8").split("\0"))].filter(Boolean).sort();
  const sources = {};
  for (const rel of paths) {
    if (!TS_SOURCE_FILE.test(rel) || isExcludedCastPath(rel)) continue;
    const full = join(root, rel);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    sources[rel] = readFileSync(full, "utf8");
  }
  if (Object.keys(sources).length === 0) {
    throw new Error(`cast-escape check: no TypeScript files found under ${join(root, "packages")}`);
  }
  return sources;
}

/** Count cast escapes across every package tree under `root/packages` and compare to `baseline`. */
export function evaluatePackageCastEscapes(root, baseline) {
  const current = countCastEscapesByFile(listPackageCastSources(root));
  const { regressions, improvements } = compareToBaseline(current, baseline);
  return { current, regressions, improvements, total: sum(current) };
}

const sortedJson = (counts) =>
  `${JSON.stringify(Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`;

const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const daemonDir = join(root, "packages", "daemon");
  const typesBaselinePath = join(root, "scripts", "daemon-test-type-baseline.json");
  const castBaselinePath = join(root, "scripts", "daemon-test-cast-baseline.json");
  const update = process.argv.includes("--update");
  const tightenAuto = !process.argv.includes("--no-tighten");
  const tsc = createRequire(join(root, "package.json")).resolve("typescript/bin/tsc");
  const run = spawnSync(process.execPath, [tsc, "-p", join(daemonDir, "tsconfig.test.json")], {
    cwd: daemonDir,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  // A killed, truncated (maxBuffer) or crashed run may have printed some errors; its partial count must
  // neither pass nor tighten the baseline.
  const problem = tscRunProblem(run);
  if (problem) {
    console.error(`daemon test type-check: ${problem}\n${output.slice(0, 2000)}`);
    process.exit(1);
  }
  const current = countErrorsByFile(output);
  const total = sum(current);
  // tsc exits 2 when it reports type errors. A non-zero exit with nothing parsed is a crash or a
  // config error, not a clean check: do not let it pass.
  if (run.status !== 0 && total === 0) {
    console.error(`daemon test type-check: tsc failed without reporting type errors (status ${run.status})\n${output.slice(0, 2000)}`);
    process.exit(1);
  }
  // The parser must account for every error line tsc printed; otherwise a new line shape is being ignored.
  const unrecognised = unrecognisedErrorLines(output);
  if (unrecognised.length > 0) {
    console.error(`daemon test type-check: ${unrecognised.length} error line(s) in a shape the parser does not recognise:\n${unrecognised.slice(0, 10).join("\n")}`);
    process.exit(1);
  }
  const typesBaseline = JSON.parse(readFileSync(typesBaselinePath, "utf8"));
  const castBaseline = JSON.parse(readFileSync(castBaselinePath, "utf8"));
  const types = compareToBaseline(current, typesBaseline);
  const { current: currentCasts, regressions: castRegressions, improvements: castImprovements } =
    evaluatePackageCastEscapes(root, castBaseline);
  const casts = { regressions: castRegressions, improvements: castImprovements };
  if (update) {
    if (types.regressions.length > 0 || casts.regressions.length > 0) {
      console.error("daemon test type-check: refusing --update; the baselines can only shrink. Fix these first:");
      for (const r of types.regressions) console.error(`  ${r.file}: ${r.count} errors, baseline ${r.allowed}`);
      for (const r of casts.regressions) console.error(`  ${r.file}: ${r.count} cast escapes, baseline ${r.allowed}`);
      process.exit(1);
    }
    writeFileSync(typesBaselinePath, sortedJson(current));
    writeFileSync(castBaselinePath, sortedJson(currentCasts));
    console.log(`daemon test type-check: baselines rewritten, ${total} errors in ${Object.keys(current).length} files, ${sum(currentCasts)} cast escapes in ${Object.keys(currentCasts).length} files`);
    return;
  }
  if (types.regressions.length > 0 || casts.regressions.length > 0) {
    if (types.regressions.length > 0) {
      console.error("daemon test type-check: new type errors in daemon tests (packages/daemon/tsconfig.test.json):");
      for (const r of types.regressions) console.error(`  ${r.file}: ${r.count} errors, baseline allows ${r.allowed}`);
      console.error("Fix them; the baseline (scripts/daemon-test-type-baseline.json) can only shrink.");
    }
    if (casts.regressions.length > 0) {
      console.error("cast-escape check: new cast escapes (`as any`, `as unknown as`, `as never`, `<any>`, `@ts-ignore`, widened `c.set` casts/Reflect.apply/.call/.apply) in packages/*; narrow the type or fix the fixture instead:");
      for (const r of casts.regressions) console.error(`  ${r.file}: ${r.count} cast escapes, baseline allows ${r.allowed}`);
      console.error("The allowance (scripts/daemon-test-cast-baseline.json) can only shrink.");
    }
    process.exit(1);
  }
  const improved = [
    ...types.improvements.map((i) => ({ ...i, what: "errors" })),
    ...casts.improvements.map((i) => ({ ...i, what: "cast escapes" })),
  ];
  if (improved.length > 0 && tightenAuto) {
    writeFileSync(typesBaselinePath, sortedJson(tighten(typesBaseline, current)));
    writeFileSync(castBaselinePath, sortedJson(tighten(castBaseline, currentCasts)));
  }
  for (const i of improved) {
    console.log(`  improved: ${i.file} ${i.what} ${i.allowed} -> ${i.count}${tightenAuto ? " (baseline tightened; commit it)" : " (run: node scripts/check-daemon-test-types.mjs --update)"}`);
  }
  console.log(`daemon test type-check: ${total} errors, none above baseline (${Object.keys(typesBaseline).length} files allowlisted); ${sum(currentCasts)} cast escapes, none above baseline`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

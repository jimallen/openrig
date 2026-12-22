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
import ts from "typescript";

/** @typedef {Record<string, number>} FileCounts A count per file. */
/** @typedef {{ file: string, allowed: number, count: number }} CountChange A file whose count differs from its baseline entry. */

/** Key for errors tsc reports without a source file (config and option errors). */
export const NO_FILE = "(no file)";

const POSITIONED = /^(.+?)\(\d+,\d+\): error TS\d+:/;
const FILE_ONLY = /^([^\s(][^:]*?): error TS\d+:/;
const FILELESS = /^error TS\d+:/;
const ANY_ERROR = /\berror TS\d+:/;

/** Count `path(line,col): error TSnnnn:` lines per file in tsc's plain output; fileless errors count under NO_FILE.
 * @param {string} tscOutput
 * @returns {FileCounts} */
export function countErrorsByFile(tscOutput) {
  /** @type {FileCounts} */
  const counts = {};
  for (const line of tscOutput.split("\n")) {
    const key = POSITIONED.exec(line)?.[1] ?? FILE_ONLY.exec(line)?.[1] ?? (FILELESS.test(line) ? NO_FILE : undefined);
    if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Lines that claim `error TSnnnn:` yet match none of the shapes countErrorsByFile recognises.
 * @param {string} tscOutput */
export function unrecognisedErrorLines(tscOutput) {
  return tscOutput.split("\n").filter((line) => ANY_ERROR.test(line) && Object.keys(countErrorsByFile(line)).length === 0);
}

// `<any>x` only as a prefix assertion: not preceded by an identifier, `]`, `)` or `>` (that is `Array<any>`,
// `vi.fn<any>(`), and followed by the start of an operand.
const CAST_ESCAPE = /\bas\s+any\b|\bas\s+unknown\s+as\b|\bas\s+never\b|(?<![\w\])>])<any>(?=\s*[\w([{"'`!])|@ts-(?:ignore|expect-error)\b/g;

// Sound fast-path prefilters before parsing with TypeScript's AST (workspaces-p0nhf):
// every in-scope widened `.set` cast, `Reflect.apply`, `.call`, or `.apply` contains `.set` (or `?.set`)
// and at least one of `as`, `<`, `Reflect`, `.call`, or `.apply`.
const MAY_TOUCH_SET = /\??\.\s*set\b/;
const MAY_WIDEN_SET = /\bas\b|<|\bReflect\b|\??\.\s*(?:call|apply)\b/;

/**
 * @param {ts.Expression} expr
 * @returns {ts.Expression}
 */
function unwrapExpr(expr) {
  let e = expr;
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

/** True for `*.set` or any chain of `*.set.bind(...)` (through arbitrary parens / non-null assertions).
 * @param {ts.Expression} expr
 * @returns {boolean} */
function isSetOrBoundSet(expr) {
  const e = unwrapExpr(expr);
  if (ts.isPropertyAccessExpression(e) && e.name.text === "set") return true;
  if (ts.isCallExpression(e)) {
    const callee = unwrapExpr(e.expression);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "bind") {
      return isSetOrBoundSet(callee.expression);
    }
  }
  return false;
}

/** @param {ts.Expression} expr */
function isReflectExpr(expr) {
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e) && e.text === "Reflect") return true;
  if (ts.isPropertyAccessExpression(e) && e.name.text === "Reflect") return true;
  return false;
}

/**
 * @param {ts.Node} node
 * @returns {boolean}
 */
function typeContainsUnknownOrAny(node) {
  if (node.kind === ts.SyntaxKind.UnknownKeyword || node.kind === ts.SyntaxKind.AnyKeyword) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && typeContainsUnknownOrAny(child)) found = true;
  });
  return found;
}

/** @param {ts.NodeArray<ts.ParameterDeclaration>} parameters */
function parametersWiden(parameters) {
  return parameters.some((p) => p.type === undefined || typeContainsUnknownOrAny(p.type));
}

/**
 * @param {ts.TypeNode} typeNode
 * @param {ReadonlySet<string>} localWidening
 * @returns {boolean}
 */
function isWideningFunctionType(typeNode, localWidening) {
  let t = typeNode;
  while (ts.isParenthesizedTypeNode(t)) t = t.type;
  if (ts.isFunctionTypeNode(t)) return parametersWiden(t.parameters);
  if (ts.isTypeLiteralNode(t)) {
    return t.members.some((m) => ts.isCallSignatureDeclaration(m) && parametersWiden(m.parameters));
  }
  if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
    return t.typeName.text === "Function" || t.typeName.text === "CallableFunction" || localWidening.has(t.typeName.text);
  }
  if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) {
    return t.types.some((member) => isWideningFunctionType(member, localWidening));
  }
  return false;
}

/** @param {ts.SourceFile} sf */
function collectLocalWideningTypeNames(sf) {
  /** @type {Map<string, ts.TypeNode>} */
  const aliasDecls = new Map();
  /** @type {Map<string, ts.NodeArray<ts.TypeElement>>} */
  const ifaceDecls = new Map();
  /** @param {ts.Node} node */
  function scan(node) {
    if (ts.isTypeAliasDeclaration(node)) aliasDecls.set(node.name.text, node.type);
    else if (ts.isInterfaceDeclaration(node)) ifaceDecls.set(node.name.text, node.members);
    ts.forEachChild(node, scan);
  }
  scan(sf);
  /** @type {Set<string>} */
  const widening = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, typeNode] of aliasDecls) {
      if (!widening.has(name) && isWideningFunctionType(typeNode, widening)) {
        widening.add(name);
        changed = true;
      }
    }
    for (const [name, members] of ifaceDecls) {
      if (!widening.has(name) && members.some((m) => ts.isCallSignatureDeclaration(m) && parametersWiden(m.parameters))) {
        widening.add(name);
        changed = true;
      }
    }
  }
  return widening;
}

/**
 * AST count of in-scope Hono `c.set` widening escapes (workspaces-p0nhf):
 *   - `as` or `<T>` cast of `*.set` (or `*.set.bind(...)`) to any function / call-signature type taking
 *     an `unknown` or `any` value (directly, in a tuple rest, generic such as `Record<string, unknown>`,
 *     union, array, or untyped parameter), a same-file type/interface alias to one, or `Function` / `CallableFunction`;
 *   - `Reflect.apply` (or `globalThis.Reflect.apply`) on `*.set` or `*.set.bind(...)`;
 *   - `.call(...)` or `.apply(...)` on `*.set` or `*.set.bind(...)`.
 *
 * @param {string} file
 * @param {string} text
 */
export function countWidenedSetEscapes(file, text) {
  if (!MAY_TOUCH_SET.test(text) || !MAY_WIDEN_SET.test(text)) return 0;
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  const localWidening = collectLocalWideningTypeNames(sf);
  let count = 0;
  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      if (isSetOrBoundSet(node.expression) && isWideningFunctionType(node.type, localWidening)) count++;
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        if (callee.name.text === "apply" && isReflectExpr(callee.expression)) {
          const [target] = node.arguments;
          if (target && isSetOrBoundSet(target)) count++;
        } else if ((callee.name.text === "call" || callee.name.text === "apply") && isSetOrBoundSet(callee.expression)) {
          count++;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return count;
}

/** Count type-system escape hatches per file for { relativePath: sourceText }.
 * @param {Record<string, string>} sources */
export function countCastEscapesByFile(sources) {
  /** @type {FileCounts} */
  const counts = {};
  for (const [file, text] of Object.entries(sources)) {
    const n = (text.match(CAST_ESCAPE) ?? []).length + countWidenedSetEscapes(file, text);
    if (n > 0) counts[file] = n;
  }
  return counts;
}

/** Compare current per-file counts to the baseline. `regressions` fail the check; `improvements` do not.
 * @param {FileCounts} current
 * @param {FileCounts} baseline */
export function compareToBaseline(current, baseline) {
  /** @type {CountChange[]} */
  const regressions = [];
  /** @type {CountChange[]} */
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

/** The baseline after tightening: every entry lowered to its current count, zeros dropped, nothing raised.
 * @param {FileCounts} baseline
 * @param {FileCounts} current */
export function tighten(baseline, current) {
  /** @type {FileCounts} */
  const next = {};
  for (const [file, allowed] of Object.entries(baseline)) {
    const count = Math.min(allowed, current[file] ?? 0);
    if (count > 0) next[file] = count;
  }
  return next;
}

/** Why a finished tsc run cannot be trusted, or undefined when it ran to a normal 0/2 exit.
 * @param {{ status: number | null, signal: NodeJS.Signals | null, error?: Error | undefined }} run
 * @returns {string | undefined} */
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

/** Whether a repo-relative POSIX path under `packages/` sits in a build-output, generated, or vendored root.
 * @param {string} rel */
export function isExcludedCastPath(rel) {
  return PACKAGE_OUTPUT_ROOT.test(rel) || GENERATED_OR_VENDORED_ROOTS.some((prefix) => rel.startsWith(prefix));
}

/** Read every TypeScript source/test file git sees under `packages/` (tracked, or untracked and not git-ignored,
 *  matching scripts/lint-eslint.mjs), keyed by repo-relative POSIX path. Fails closed if git fails or yields zero files.
 *  @param {string} root */
export function listPackageCastSources(root) {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages"], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const paths = [...new Set(out.toString("utf8").split("\0"))].filter(Boolean).sort();
  /** @type {Record<string, string>} */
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

/** Count cast escapes across every package tree under `root/packages` and compare to `baseline`.
 * @param {string} root
 * @param {FileCounts} baseline */
export function evaluatePackageCastEscapes(root, baseline) {
  const current = countCastEscapesByFile(listPackageCastSources(root));
  const { regressions, improvements } = compareToBaseline(current, baseline);
  return { current, regressions, improvements, total: sum(current) };
}

/** @param {FileCounts} counts */
const sortedJson = (counts) =>
  `${JSON.stringify(Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`;

/** @param {FileCounts} counts */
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
  /** @type {FileCounts} */
  const typesBaseline = JSON.parse(readFileSync(typesBaselinePath, "utf8"));
  /** @type {FileCounts} */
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

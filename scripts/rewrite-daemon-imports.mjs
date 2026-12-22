#!/usr/bin/env node
// Packaging step (build-package.sh): point the CLI's and TUI's compiled imports of
// `@openrig/daemon/<subpath>` at the daemon copy the CLI package already ships in
// `daemon/dist`, so the published package has no dependency on the unpublished
// `@openrig/daemon` and any package manager can install it (#66).
//
// Files are parsed with the TypeScript compiler the build already uses, and only real
// module specifiers are rewritten: import and export declarations, and `import()` or
// `require()` calls with a literal argument. Comments and strings are left alone.
// Targets come from packages/daemon/package.json `exports`. The step fails on a parse
// error, on a specifier with no exports entry, on a target that was not staged, on a
// non-literal `import()`/`require()` argument naming the package, and on any daemon
// import left afterwards. Running it twice is a no-op. Source imports and development
// resolution are unchanged.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGE = "@openrig/daemon";
/** @param {string} value */
const isDaemonSpecifier = (value) => value === PACKAGE || value.startsWith(`${PACKAGE}/`);

/**
 * The parse diagnostics the TypeScript parser attached to a source file. The property is
 * internal to the compiler, so it is read through a runtime check instead of a declared type.
 * @param {ts.SourceFile} source
 * @returns {readonly unknown[]}
 */
function parseDiagnosticsOf(source) {
  if ("parseDiagnostics" in source && Array.isArray(source.parseDiagnostics)) return source.parseDiagnostics;
  return [];
}

/**
 * @param {unknown} diagnostic
 * @returns {unknown}
 */
function messageTextOf(diagnostic) {
  if (typeof diagnostic === "object" && diagnostic !== null && "messageText" in diagnostic) return diagnostic.messageText;
  return undefined;
}

/**
 * The daemon module specifiers in one file, from its syntax tree.
 * @param {string} text
 * @param {string} file
 * @returns {{ value: string, start: number, end: number }[]}
 */
function daemonSpecifiers(text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const diagnostics = parseDiagnosticsOf(source);
  if (diagnostics.length > 0) {
    throw new Error(`${file}: cannot parse (${String(messageTextOf(diagnostics[0]))})`);
  }
  /** @type {{ value: string, start: number, end: number }[]} */
  const found = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    /** @type {ts.Expression | undefined} */
    let literal;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      literal = node.moduleSpecifier;
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) literal = argument;
      else if (argument && argument.getText(source).includes(PACKAGE)) {
        throw new Error(`${file}: cannot rewrite non-literal module argument ${argument.getText(source)}`);
      }
    }
    if (literal && ts.isStringLiteralLike(literal) && isDaemonSpecifier(literal.text)) {
      found.push({ value: literal.text, start: literal.getStart(source), end: literal.getEnd() });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * @param {string} daemonPackageJsonPath
 * @returns {Map<string, string>}
 */
export function loadSubpathTargets(daemonPackageJsonPath) {
  /** @type {{ exports?: Record<string, string | { import?: unknown } | null> }} */
  const daemonPackage = JSON.parse(readFileSync(daemonPackageJsonPath, "utf8"));
  const exportsMap = daemonPackage.exports ?? {};
  /** @type {Map<string, string>} */
  const targets = new Map();
  for (const [key, value] of Object.entries(exportsMap)) {
    const target = typeof value === "string" ? value : value?.import;
    if (typeof target === "string") targets.set(key, target);
  }
  return targets;
}

/**
 * Rewrites one file's text. `targetFor(subpath)` returns the absolute target path or throws.
 * @param {string} text
 * @param {string} file
 * @param {(subpath: string, file: string) => string} targetFor
 * @returns {{ output: string, count: number }}
 */
export function rewriteSource(text, file, targetFor) {
  const found = daemonSpecifiers(text, file);
  let output = text;
  // Replace from the end so earlier offsets stay valid; keep each literal's own quotes.
  for (const { value, start, end } of [...found].reverse()) {
    const target = targetFor(value.slice(PACKAGE.length), file);
    let specifier = relative(dirname(file), target).split(sep).join("/");
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    output = `${output.slice(0, start + 1)}${specifier}${output.slice(end - 1)}`;
  }
  return { output, count: found.length };
}

/**
 * @param {string} text
 * @param {string} [file]
 * @returns {string[]}
 */
export function remainingDaemonImports(text, file = "<input>") {
  return daemonSpecifiers(text, file).map(({ value }) => value);
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function javascriptFiles(root) {
  if (!existsSync(root)) return [];
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) files.push(...javascriptFiles(path));
    else if (path.endsWith(".js")) files.push(path);
  }
  return files;
}

/**
 * @param {{ cliDir: string, daemonPackageJsonPath: string }} options
 * @returns {{ rewritten: number, files: number }}
 */
export function rewriteDaemonImports({ cliDir, daemonPackageJsonPath }) {
  const targets = loadSubpathTargets(daemonPackageJsonPath);
  const stagedDaemon = join(cliDir, "daemon");
  /**
   * @param {string} subpath
   * @param {string} file
   * @returns {string}
   */
  const targetFor = (subpath, file) => {
    const target = targets.get(`.${subpath}`);
    if (!target) {
      throw new Error(`${file}: @openrig/daemon${subpath} has no entry in the daemon exports map`);
    }
    const absolute = resolve(stagedDaemon, target);
    if (!existsSync(absolute)) {
      throw new Error(`${file}: @openrig/daemon${subpath} maps to ${target}, which is not staged at ${absolute}`);
    }
    return absolute;
  };

  let rewritten = 0;
  let files = 0;
  const roots = [join(cliDir, "dist"), join(cliDir, "tui", "dist")];
  for (const file of roots.flatMap(javascriptFiles)) {
    const text = readFileSync(file, "utf8");
    const { output, count } = rewriteSource(text, file, targetFor);
    if (count === 0) continue;
    writeFileSync(file, output);
    rewritten += count;
    files += 1;
  }

  const left = roots.flatMap(javascriptFiles).flatMap((file) =>
    remainingDaemonImports(readFileSync(file, "utf8"), file).map((found) => `${file}: ${found}`));
  if (left.length > 0) throw new Error(`daemon imports left after rewrite:\n${left.join("\n")}`);
  return { rewritten, files };
}

// Run only when executed directly. Compare real file paths, not a hand-built URL:
// import.meta.url is percent-encoded (spaces, "#") and names the symlink-resolved file.
function invokedDirectly() {
  try {
    const entry = process.argv[1];
    return entry !== undefined && entry !== "" && fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false; // argv[1] is not an existing file, so this module was imported, not run
  }
}

if (invokedDirectly()) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const { rewritten, files } = rewriteDaemonImports({
      cliDir: join(repoRoot, "packages", "cli"),
      daemonPackageJsonPath: join(repoRoot, "packages", "daemon", "package.json"),
    });
    console.log(`Rewrote ${rewritten} @openrig/daemon import(s) in ${files} file(s) to the shipped daemon/dist.`);
  } catch (error) {
    console.error(`rewrite-daemon-imports: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

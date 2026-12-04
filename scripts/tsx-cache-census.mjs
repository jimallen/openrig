import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const literal = (node) => ts.isStringLiteralLike(node) ? node.text : null;
const EXEC_NAMES = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'execute'];
const SHELLS = new Set(['sh', 'bash', '/bin/sh', '/bin/bash']);
const hasUnquotedTsx = (command) => /(?:^|[\s;&|=])(?:[^/\s]*\/)*tsx(?:\/[^\s;&|]+)?(?:\s|$|[;&|])/.test(command);

/** Literal test-process launches only; dynamically assembled argv and terminal routes are outside this guard. */
export function literalTsxLaunches(file, source) {
  // Python and shell test helpers are rare here. Conservatively review each literal token,
  // including prose, rather than silently miss a launch in those languages.
  if (/\.(?:py|sh)$/.test(file)) return [...source.matchAll(/(?:^|[^\w.])tsx(?=$|[^\w])/gm)].map((match) => match[0]);
  const kind = /\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JS : /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const found = [];
  const aliases = new Set(EXEC_NAMES);
  function collectAliases(node) {
    if (ts.isImportSpecifier(node) && aliases.has((node.propertyName ?? node.name).text)) aliases.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isIdentifier(node.initializer)
      && aliases.has(node.initializer.text)) aliases.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        const source = element.propertyName ?? element.name;
        if (ts.isIdentifier(source) && aliases.has(source.text) && ts.isIdentifier(element.name)) aliases.add(element.name.text);
      }
    }
    ts.forEachChild(node, collectAliases);
  }
  collectAliases(tree);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && callee.argumentExpression ? literal(callee.argumentExpression)
        : ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'promisify'
          && callee.arguments.length === 1 && ts.isIdentifier(callee.arguments[0]) ? callee.arguments[0].text : null;
      if (!name || !aliases.has(name)) { ts.forEachChild(node, visit); return; }
      const first = node.arguments[0] && literal(node.arguments[0]);
      const command = first && hasUnquotedTsx(first);
      const shellCommand = first && SHELLS.has(first) && node.arguments.some((arg) => ts.isArrayLiteralExpression(arg)
        && arg.elements.some((element, index) => literal(element) === '-c'
          && arg.elements[index + 1] && hasUnquotedTsx(literal(arg.elements[index + 1]) ?? '')));
      const argv = node.arguments.some((arg) => ts.isArrayLiteralExpression(arg) && arg.elements.some((element, index) => {
        const value = literal(element);
        return (value !== null && /^--import=tsx(?:\/.+)?$/.test(value)) || (value === 'tsx' && first && /(?:^|\/)npx$/.test(first))
          || (value === '--import' && arg.elements[index + 1] && /^tsx(?:\/.+)?$/.test(literal(arg.elements[index + 1]) ?? ''));
      }));
      if (command || shellCommand || argv) found.push(node.getText(tree));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}

export function unreviewedLaunches(actual, reviewed) {
  const remaining = new Map();
  for (const entry of reviewed) remaining.set(entry, (remaining.get(entry) ?? 0) + 1);
  const unreviewed = [];
  for (const entry of actual) {
    const count = remaining.get(entry) ?? 0;
    if (count === 0) unreviewed.push(entry);
    else remaining.set(entry, count - 1);
  }
  return unreviewed;
}

/** Test source and test helpers, including untracked files; generated and dependency trees are excluded. */
export function listTestSources(root) {
  const files = [];
  const extensions = /(?:\.[cm]?[jt]sx?|\.(?:py|sh))$/;
  function walk(dir, relative) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const inTestTree = /(^|\/)(test|tests|__tests__|test-helpers)(\/|$)/.test(relative);
      if (entry.name === 'node_modules' || (!inTestTree && ['dist', 'coverage', 'build'].includes(entry.name))) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && extensions.test(entry.name) && !entry.name.endsWith('.d.ts')
        && (/(^|\/)(test|tests|__tests__|test-helpers)\//.test(rel) || /\.(test|spec)\.(?:[cm]?[jt]sx?|py|sh)$/.test(rel))) files.push(rel);
    }
  }
  for (const name of ['packages', 'test', 'scripts']) walk(path.join(root, name), name);
  return files.sort();
}

export function literalTsxInventory(root) {
  return listTestSources(root).flatMap((file) => literalTsxLaunches(file, fs.readFileSync(path.join(root, file), 'utf8'))
    .map((launch) => `${file}:${createHash('sha256').update(launch).digest('hex')}`)).sort();
}

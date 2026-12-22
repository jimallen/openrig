import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** @param {ts.Node | undefined} node */
const literal = (node) => node && ts.isStringLiteralLike(node) ? node.text : null;
const EXEC_NAMES = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'execute'];
const SHELLS = new Set(['sh', 'bash', '/bin/sh', '/bin/bash']);
/** @typedef {{ text: string, quoted: boolean, dynamic: boolean }} ShellWord */

// Tokenize literal shell words without evaluating shell expansions or executing the text.
// This intentionally handles words and command separators, not dynamic shell programs.
/**
 * @param {string} command
 * @returns {(ShellWord | null)[]} null marks a command separator
 */
function shellWords(command) {
  /** @type {(ShellWord | null)[]} */
  const words = [];
  let text = '', quote = null, quoted = false, dynamic = false, active = false;
  const flush = () => {
    if (active) words.push({ text, quoted, dynamic });
    text = ''; quoted = false; dynamic = false; active = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i);
    if (quote === "'") {
      if (c === "'") quote = null;
      else text += c;
      continue;
    }
    if (c === '"') { quote = quote === '"' ? null : '"'; quoted = true; active = true; continue; }
    if (quote === null && c === "'") { quote = "'"; quoted = true; active = true; continue; }
    if (c === '\\') {
      quoted = true; active = true;
      if (++i >= command.length) return [];
      const next = command.charAt(i);
      if (next !== '\n') text += quote === '"' && !'"\\$`'.includes(next) ? '\\' + next : next;
      continue;
    }
    if (quote === null && !active && c === '#') {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      continue;
    }
    if (quote === null && (' \t\n;&|()<>'.includes(c))) {
      flush();
      if ('\n;&|()'.includes(c)) words.push(null);
      continue;
    }
    if (c === '$' || c === '`') dynamic = true;
    text += c; active = true;
  }
  if (quote !== null) return [];
  flush();
  return words;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isTsxWord(text) {
  const components = text.split('/');
  const index = components.lastIndexOf('tsx');
  return index !== -1 && (index === components.length - 1 || components.slice(index + 1).every(Boolean));
}

/**
 * @param {string} command
 * @returns {boolean}
 */
function hasLiteralTsx(command) {
  const words = shellWords(command);
  /** @type {ShellWord[]} */
  let commandWords = [];
  for (const word of [...words, null]) {
    if (word !== null) { commandWords.push(word); continue; }
    const hasNode = commandWords.some((part) => !part.dynamic && (part.text === 'node' || part.text.endsWith('/node')));
    for (const [i, part] of commandWords.entries()) {
      if (part.dynamic) continue;
      const value = part.text.includes('=') ? part.text.slice(part.text.indexOf('=') + 1) : part.text;
      if (!isTsxWord(part.text) && !isTsxWord(value)) continue;
      // Preserve the existing conservative unquoted census. A quoted word counts when
      // it is the executable or the literal --import operand of a node command.
      if (!part.quoted || i === 0 || (hasNode && (commandWords[i - 1]?.text === '--import' || part.text.startsWith('--import=')))) return true;
    }
    commandWords = [];
  }
  return false;
}

/** Literal test-process launches only; dynamically assembled argv and terminal routes are outside this guard.
 * Shell comments and here-document bodies may be over-reported: classify such inventory entries as not a launch,
 * with the reason, before adding them to the reviewed baseline.
 * @param {string} file
 * @param {string} source
 * @returns {string[]} */
export function literalTsxLaunches(file, source) {
  // Python and shell test helpers are rare here. Conservatively review each literal token,
  // including prose, rather than silently miss a launch in those languages.
  if (/\.(?:py|sh)$/.test(file)) return [...source.matchAll(/(?:^|[^\w.])tsx(?=$|[^\w])/gm)].map((match) => match[0]);
  const kind = /\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JS : /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  /** @type {string[]} */
  const found = [];
  const aliases = new Set(EXEC_NAMES);
  /** @param {ts.Node} node */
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
  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && callee.argumentExpression ? literal(callee.argumentExpression)
        : ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'promisify'
          && callee.arguments.length === 1 && callee.arguments[0] && ts.isIdentifier(callee.arguments[0]) ? callee.arguments[0].text : null;
      if (!name || !aliases.has(name)) { ts.forEachChild(node, visit); return; }
      const first = node.arguments[0] && literal(node.arguments[0]);
      const command = first && hasLiteralTsx(first);
      const shellCommand = first && SHELLS.has(first) && node.arguments.some((arg) => ts.isArrayLiteralExpression(arg)
        && arg.elements.some((element, index) => literal(element) === '-c'
          && arg.elements[index + 1] && hasLiteralTsx(literal(arg.elements[index + 1]) ?? '')));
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

/**
 * @param {readonly string[]} actual
 * @param {readonly string[]} reviewed
 * @returns {string[]}
 */
export function unreviewedLaunches(actual, reviewed) {
  /** @type {Map<string, number>} */
  const remaining = new Map();
  for (const entry of reviewed) remaining.set(entry, (remaining.get(entry) ?? 0) + 1);
  /** @type {string[]} */
  const unreviewed = [];
  for (const entry of actual) {
    const count = remaining.get(entry) ?? 0;
    if (count === 0) unreviewed.push(entry);
    else remaining.set(entry, count - 1);
  }
  return unreviewed;
}

/** Test source and test helpers, including untracked files; generated and dependency trees are excluded.
 * @param {string} root
 * @returns {string[]} */
export function listTestSources(root) {
  /** @type {string[]} */
  const files = [];
  const extensions = /(?:\.[cm]?[jt]sx?|\.(?:py|sh))$/;
  /**
   * @param {string} dir
   * @param {string} relative
   */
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

/**
 * @param {string} root
 * @returns {string[]}
 */
export function literalTsxInventory(root) {
  return listTestSources(root).flatMap((file) => literalTsxLaunches(file, fs.readFileSync(path.join(root, file), 'utf8'))
    .map((launch) => `${file}:${createHash('sha256').update(launch).digest('hex')}`)).sort();
}

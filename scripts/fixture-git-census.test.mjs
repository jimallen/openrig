import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

function unsafeFixtureCalls(source, file) {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  let createsFixture = false;
  const calls = [];
  const assignments = [];
  const unsafeNames = new Set();
  function unsafeValue(value) {
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "hermeticGitEnv") return false;
    if (value.getText(syntax) === "process.env") return true;
    if (ts.isPropertyAccessExpression(value) && value.expression.getText(syntax) === "process.env") return value.name.text.startsWith("GIT_");
    if (ts.isElementAccessExpression(value) && value.expression.getText(syntax) === "process.env") return !ts.isStringLiteral(value.argumentExpression) || value.argumentExpression.text.startsWith("GIT_");
    if (ts.isIdentifier(value) && unsafeNames.has(value.text)) return true;
    return ts.forEachChild(value, unsafeValue) === true;
  }
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) assignments.push([node.name.text, node.initializer]);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) assignments.push([node.left.text, node.right]);
    if (ts.isCallExpression(node)) {
      const args = node.arguments;
      if (ts.isIdentifier(node.expression) && /git/i.test(node.expression.text) && args.some(arg => (ts.isStringLiteral(arg) && ["init", "clone"].includes(arg.text)) || (ts.isArrayLiteralExpression(arg) && arg.elements.some(item => ts.isStringLiteral(item) && ["init", "clone"].includes(item.text))))) createsFixture = true;
      if (args.length >= 2 && /^(?:execFileSync|execFile|spawnSync|spawn)$/.test(ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "") && ((ts.isStringLiteral(args[0]) && args[0].text === "git") || (ts.isIdentifier(args[0]) && /^(?:git|realGit|gitBin|gitExe|gitExecutable|gitPath)$/.test(args[0].text)) || (ts.isCallExpression(args[0]) && args[0].arguments.some(arg => ts.isStringLiteral(arg) && arg.text === "git")))) calls.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
  createsFixture ||= calls.some(call => {
    const argv = call.arguments[1];
    const literals = ts.isArrayLiteralExpression(argv) ? argv.elements.filter(ts.isStringLiteral).map(arg => arg.text) : [];
    return (literals.includes("init") && !literals.includes("commit")) || literals.includes("clone");
  });
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, value] of assignments) {
      if (!unsafeNames.has(name) && unsafeValue(value)) { unsafeNames.add(name); changed = true; }
    }
  }
  const issues = [];
  if (/^scripts\/.+\.(?:test|spec)\.(?:mjs|js|cjs|ts|tsx)$/.test(file)) {
    const importsScrub = syntax.statements.some(statement => ts.isImportDeclaration(statement)
      && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === "./hermetic-fixture-git-env.mjs"
      && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)
      && statement.importClause.namedBindings.elements.some(element => element.name.text === "scrubInheritedGitEnv"));
    const callsScrub = syntax.statements.some(statement => ts.isExpressionStatement(statement)
      && ts.isCallExpression(statement.expression) && ts.isIdentifier(statement.expression.expression)
      && statement.expression.expression.text === "scrubInheritedGitEnv" && statement.expression.arguments.length === 0);
    if (!importsScrub || !callsScrub) issues.push(`${file}:missing-standalone-scrub`);
  }
  issues.push(...calls.flatMap(call => {
    const args = call.arguments;
    const argv = args[1];
    const literals = ts.isArrayLiteralExpression(argv) ? argv.elements.filter(ts.isStringLiteral).map(arg => arg.text) : [];
    const init = literals.includes("init") && !literals.includes("commit");
    if (!createsFixture && !init && !literals.includes("clone")) return [];
    const options = args[2];
    const env = options && ts.isObjectLiteralExpression(options) ? options.properties.find(property => property.name?.getText(syntax) === "env") : undefined;
    const value = env && ts.isPropertyAssignment(env) ? env.initializer : env && ts.isShorthandPropertyAssignment(env) ? env.name : undefined;
    if (value && !unsafeValue(value)) return [];
    return [`${file}:${syntax.getLineAndCharacterOfPosition(call.getStart(syntax)).line + 1}`];
  }));
  return issues;
}

test("fixture Git census detects inherited process environments", () => {
  assert.deepEqual(unsafeFixtureCalls('execFileSync("git", ["init"], { cwd: dir });', "bad.mjs"), ["bad.mjs:1"]);
  assert.deepEqual(unsafeFixtureCalls('execFileSync("git", ["init"], { env: process.env });', "bad.mjs"), ["bad.mjs:1"]);
  assert.deepEqual(unsafeFixtureCalls('const env = process.env; execFileSync("git", ["init"], { env });', "alias.mjs"), ["alias.mjs:1"]);
  assert.deepEqual(unsafeFixtureCalls('execFileSync("git", ["init"], { env: hermeticGitEnv() });', "good.mjs"), []);
  assert.deepEqual(unsafeFixtureCalls('const runGit = (args) => execFileSync("git", args); runGit(["init"]);', "wrapper.mjs"), ["wrapper.mjs:1"]);
  assert.deepEqual(unsafeFixtureCalls('execFileSync("git", ["init"], { env: hermeticGitEnv() });', "scripts/example.test.mjs"), ["scripts/example.test.mjs:missing-standalone-scrub"]);
  assert.deepEqual(unsafeFixtureCalls('import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs"; scrubInheritedGitEnv(); execFileSync("git", ["init"], { env: hermeticGitEnv() });', "scripts/example.test.mjs"), []);
  assert.deepEqual(unsafeFixtureCalls('execFileSync("git", ["commit", "-m", "init"]);', "message.mjs"), []);
});

test("fixture Git calls do not implicitly inherit the test process environment", () => {
  const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "scripts", "packages", "test"], { encoding: "utf8", env: hermeticGitEnv() });
  const files = tracked.split("\0").filter(file => /(?:\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)|\/test\/helpers\/.+\.(?:ts|tsx|js|mjs|cjs))$/.test(file));
  const issues = files.flatMap(file => unsafeFixtureCalls(readFileSync(file, "utf8"), file));
  assert.ok(files.length > 0, "census must inspect test files");
  console.log(`fixture Git census: ${files.length} test and helper files`);
  assert.deepEqual(issues, []);
});

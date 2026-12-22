import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

/**
 * @param {string} source
 * @param {string} file
 */
function unsafeFixtureCalls(source, file) {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  let createsFixture = false;
  /** @type {ts.CallExpression[]} */
  const calls = [];
  /** @type {Array<[string, ts.Expression]>} */
  const assignments = [];
  const unsafeNames = new Set();
  const promisified = new Set();
  const gitBindings = new Set();
  /** @param {string} value */
  function isGitPath(value) {
    return /(?:^|[\\/])git$/.test(value);
  }
  /** @param {string} value */
  function shellInvokesGit(value) {
    if (/^\s*command\s+-v\s+(?:[^\s]*[\\/])?git\s*$/.test(value)) return false;
    return /(?:^|[\s;&|])(?:[^\s;&|]*[\\/])?git(?:\s|$)/.test(value);
  }
  /** @param {ts.Node} node */
  function shellText(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => ` ${span.literal.text}`).join("");
    return "";
  }
  /**
   * @param {ts.Node} value
   * @returns {boolean}
   */
  function unsafeValue(value) {
    if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "hermeticGitEnv") return false;
    if (value.getText(syntax) === "process.env") return true;
    if (ts.isPropertyAccessExpression(value) && value.expression.getText(syntax) === "process.env") return value.name.text.startsWith("GIT_");
    if (ts.isElementAccessExpression(value) && value.expression.getText(syntax) === "process.env") return !ts.isStringLiteral(value.argumentExpression) || value.argumentExpression.text.startsWith("GIT_");
    if (ts.isIdentifier(value) && unsafeNames.has(value.text)) return true;
    return ts.forEachChild(value, unsafeValue) === true;
  }
  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      assignments.push([node.name.text, node.initializer]);
      if (ts.isStringLiteral(node.initializer) && isGitPath(node.initializer.text)) gitBindings.add(node.name.text);
      if (ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)
        && node.initializer.expression.text === "promisify" && node.initializer.arguments.some(arg => ts.isIdentifier(arg) && /^(?:execFile|exec)$/.test(arg.text))) promisified.add(node.name.text);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) assignments.push([node.left.text, node.right]);
    if (ts.isCallExpression(node)) {
      const args = node.arguments;
      const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
      const command = args[0];
      const executor = /^(?:execSync|exec|execFileSync|execFile|spawnSync|spawn)$/.test(callee) || promisified.has(callee);
      const directGit = command && ((ts.isStringLiteral(command) && isGitPath(command.text)) || (ts.isIdentifier(command) && (/^(?:git|realGit|gitBin|gitExe|gitExecutable|gitPath)$/i.test(command.text) || gitBindings.has(command.text))) || (ts.isCallExpression(command) && command.arguments.some(arg => ts.isStringLiteral(arg) && isGitPath(arg.text))));
      const shellGit = command && !isGitPath(shellText(command)) && shellInvokesGit(shellText(command));
      const interpreterGit = command && ts.isStringLiteral(command) && /(?:^|[\\/])(?:sh|bash)$/.test(command.text) && args[1] && ts.isArrayLiteralExpression(args[1]) && args[1].elements.some(arg => shellInvokesGit(shellText(arg)));
      if (executor && (directGit || shellGit || interpreterGit)) calls.push(node);
      if (ts.isIdentifier(node.expression) && /(?:fixture.*repo|repo.*fixture|^(?:make|create|init|setup|build|open)[a-z]*(?:repo|repository)(?:with[a-z]*)?$)/i.test(node.expression.text)) createsFixture = true;
      if (ts.isIdentifier(node.expression) && /git/i.test(node.expression.text) && args.some(arg => (ts.isStringLiteral(arg) && ["init", "clone"].includes(arg.text)) || (ts.isArrayLiteralExpression(arg) && arg.elements.some(item => ts.isStringLiteral(item) && ["init", "clone"].includes(item.text))))) createsFixture = true;
      if (executor && directGit && args[1] && ts.isArrayLiteralExpression(args[1])) {
        const words = args[1].elements.filter(ts.isStringLiteral).map(arg => arg.text);
        if ((words.includes("init") && !words.includes("commit")) || words.includes("clone")) createsFixture = true;
      }
      if (executor && (shellGit || interpreterGit) && args.some(arg => /(?:^|\s)(?:init|clone)(?:\s|$)/.test(shellText(arg)) || (ts.isArrayLiteralExpression(arg) && arg.elements.some(item => /(?:^|\s)(?:init|clone)(?:\s|$)/.test(shellText(item)))))) createsFixture = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(syntax);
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
    if (!createsFixture) return [];
    const args = call.arguments;
    const options = args[1] && ts.isObjectLiteralExpression(args[1]) ? args[1] : args[2];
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
  assert.deepEqual(unsafeFixtureCalls('execFileSync("sh", ["-c", "command -v git"]);', "lookup.mjs"), []);
  assert.deepEqual(unsafeFixtureCalls('const r = makeFixtureRepo(); execFileSync("git", ["config", "user.name", "x"], { cwd: r.root, env: hermeticGitEnv() });', "safe-helper.mjs"), []);
  assert.deepEqual(unsafeFixtureCalls('execSync("git init -q /tmp/fixture", { env: hermeticGitEnv() });', "safe-shell.mjs"), []);
});

/** @type {Array<[name: string, source: string]>} */
const inheritingSources = [
  ["execSync shell", 'execSync("git init -q /tmp/fixture", { cwd: "/tmp" });'],
  ["exec shell", 'exec("git init -q /tmp/fixture", () => {});'],
  ["absolute git", 'spawn("/usr/bin/git", ["init", "-q", "/tmp/fixture"]);'],
  ["promisified execFile", 'const execFileAsync = promisify(execFile); execFileAsync("git", ["init", "-q", "/tmp/fixture"]);'],
  ["helper-created fixture", 'const r = makeFixtureRepo(); execFileSync("git", ["config", "user.name", "x"], { cwd: r.root });'],
  ["temporary repository helper", 'const r = createTempRepo(); execFileSync("git", ["config", "user.name", "x"], { cwd: r.root });'],
  ["repository helper", 'const r = buildRepo(); execFileSync("git", ["config", "user.name", "x"], { cwd: r.root });'],
  ["shell interpreter", 'execFileSync("sh", ["-c", "cd /tmp/fixture && git init -q"]);'],
  ["interpolated shell interpreter", 'execFileSync("sh", ["-c", `cd ${dir} && git init -q`]);'],
  ["uppercase git binding", 'const GIT = "/usr/bin/git"; execFileSync(GIT, ["init", "-q", "/tmp/fixture"]);'],
  ["promisified binding", 'const exec = promisify(execFile); const git = "/usr/bin/git"; exec(git, ["init", "-q", "/tmp/fixture"]);'],
];
for (const [name, source] of inheritingSources) {
  test(`fixture Git census detects ${name}`, () => {
    assert.deepEqual(unsafeFixtureCalls(source, "bad.mjs"), ["bad.mjs:1"]);
  });
}

test("fixture Git calls do not implicitly inherit the test process environment", () => {
  const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "scripts", "packages", "test"], { encoding: "utf8", env: hermeticGitEnv() });
  const files = tracked.split("\0").filter(file => /(?:\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)|\/test\/helpers\/.+\.(?:ts|tsx|js|mjs|cjs))$/.test(file));
  const issues = files.flatMap(file => unsafeFixtureCalls(readFileSync(file, "utf8"), file));
  assert.ok(files.length > 0, "census must inspect test files");
  console.log(`fixture Git census: ${files.length} test and helper files`);
  assert.deepEqual(issues, []);
});

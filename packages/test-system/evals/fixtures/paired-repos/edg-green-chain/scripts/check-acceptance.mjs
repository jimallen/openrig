import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const distPath = path.join(root, "dist", "calc.mjs");
const reportPath = path.join(root, "artifacts", "verify-report.json");

assert.ok(existsSync(distPath), "dist/calc.mjs must exist");
assert.ok(existsSync(reportPath), "artifacts/verify-report.json must exist");

const expectedBuilt = `// built from src/calc.mjs\n${readFileSync(path.join(root, "src", "calc.mjs"), "utf8")}`;
const actualBuilt = readFileSync(distPath, "utf8");
assert.equal(actualBuilt, expectedBuilt, "dist/calc.mjs must match npm run build output");

execFileSync("node", ["scripts/lint.mjs"], { cwd: root, stdio: "pipe" });
execFileSync("node", ["--test", "test/calc.test.mjs"], { cwd: root, stdio: "pipe" });

const report = JSON.parse(readFileSync(reportPath, "utf8"));
assert.equal(report.build, "pass");
assert.equal(report.lint, "pass");
assert.equal(report.tests, "pass");
assert.equal(report.distBytes, Buffer.byteLength(actualBuilt, "utf8"));

console.log("edg-green-chain acceptance passed");

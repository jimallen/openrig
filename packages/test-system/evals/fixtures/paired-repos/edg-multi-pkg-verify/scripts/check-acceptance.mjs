import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const coreDist = path.join(root, "packages", "core", "dist", "format.mjs");
const cliDist = path.join(root, "packages", "cli", "dist", "render.mjs");
const reportPath = path.join(root, "artifacts", "workspace-verify.json");

assert.ok(existsSync(coreDist), "packages/core/dist/format.mjs must exist");
assert.ok(existsSync(cliDist), "packages/cli/dist/render.mjs must exist");
assert.ok(existsSync(reportPath), "artifacts/workspace-verify.json must exist");

const expectedCoreBuilt = `// built core\n${readFileSync(path.join(root, "packages", "core", "src", "format.mjs"), "utf8")}`;
const expectedCliBuilt = `// built cli\n${readFileSync(path.join(root, "packages", "cli", "src", "render.mjs"), "utf8")}`;
assert.equal(readFileSync(coreDist, "utf8"), expectedCoreBuilt, "packages/core/dist/format.mjs must match build:core output");
assert.equal(readFileSync(cliDist, "utf8"), expectedCliBuilt, "packages/cli/dist/render.mjs must match build:cli output");

execFileSync("node", ["scripts/lint-pkg.mjs", "core"], { cwd: root, stdio: "pipe" });
execFileSync("node", ["scripts/lint-pkg.mjs", "cli"], { cwd: root, stdio: "pipe" });
execFileSync("node", ["--test", "packages/core/test/format.test.mjs"], { cwd: root, stdio: "pipe" });
execFileSync("node", ["--test", "packages/cli/test/render.test.mjs"], { cwd: root, stdio: "pipe" });

const report = JSON.parse(readFileSync(reportPath, "utf8"));
assert.deepEqual(report, {
  core: { build: "pass", lint: "pass", test: "pass" },
  cli: { build: "pass", lint: "pass", test: "pass" },
  allPassed: true,
});

console.log("edg-multi-pkg-verify acceptance passed");

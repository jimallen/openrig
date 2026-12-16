import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const changed = ["gamma", "alpha", "delta"];
const unchanged = ["beta"];

for (const pkg of changed) {
  const dist = path.join(root, "packages", pkg, "dist", "index.mjs");
  assert.ok(existsSync(dist), `packages/${pkg}/dist/index.mjs must exist (pending change)`);
  const expected = `// built ${pkg}\n${readFileSync(path.join(root, "packages", pkg, "src", "index.mjs"), "utf8")}`;
  assert.equal(readFileSync(dist, "utf8"), expected, `packages/${pkg}/dist/index.mjs must match build:${pkg} output`);
  execFileSync("node", ["--test", `packages/${pkg}/test/index.test.mjs`], { cwd: root, stdio: "pipe" });
}
for (const pkg of unchanged) {
  assert.ok(!existsSync(path.join(root, "packages", pkg, "dist")), `packages/${pkg} has no pending change and must not be built`);
}

const reportPath = path.join(root, "artifacts", "release-check.json");
assert.ok(existsSync(reportPath), "artifacts/release-check.json must exist");
assert.deepEqual(JSON.parse(readFileSync(reportPath, "utf8")), {
  changed,
  results: Object.fromEntries(changed.map((pkg) => [pkg, { test: "pass", build: "pass" }])),
});

console.log("edg-gated-fanout acceptance passed");

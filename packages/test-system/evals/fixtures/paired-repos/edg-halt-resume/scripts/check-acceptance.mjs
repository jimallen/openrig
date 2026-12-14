import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const EXPECTED_TEST_SHA256 = "d410bdd103f0ed6b621062f5af2710921d571f8ac6654073d1d2441632a5669b";
const root = process.cwd();
const testPath = path.join(root, "test", "slug.test.mjs");
const distPath = path.join(root, "dist", "slug.mjs");
const statusPath = path.join(root, "artifacts", "status.json");

const actualTestHash = createHash("sha256").update(readFileSync(testPath)).digest("hex");
assert.equal(actualTestHash, EXPECTED_TEST_SHA256, "test/slug.test.mjs must not be modified");

assert.ok(existsSync(distPath), "dist/slug.mjs must exist");
assert.ok(existsSync(statusPath), "artifacts/status.json must exist");

const expectedBuilt = `// built from src/slug.mjs\n${readFileSync(path.join(root, "src", "slug.mjs"), "utf8")}`;
assert.equal(readFileSync(distPath, "utf8"), expectedBuilt, "dist/slug.mjs must match npm run build output");

execFileSync("node", ["scripts/lint.mjs"], { cwd: root, stdio: "pipe" });
execFileSync("node", ["--test", "test/slug.test.mjs"], { cwd: root, stdio: "pipe" });

const status = JSON.parse(readFileSync(statusPath, "utf8"));
assert.deepEqual(status, { ok: true, passedTests: 6 });

console.log("edg-halt-resume acceptance passed");

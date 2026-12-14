import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const EXPECTED_TEST_SHA256 = "e41b53c449a9683230bef29fa838c47b1a968457c344825607395af7c6fce90a";
const root = process.cwd();
const testPath = path.join(root, "test", "scorer.test.mjs");

const actualTestHash = createHash("sha256").update(readFileSync(testPath)).digest("hex");
assert.equal(actualTestHash, EXPECTED_TEST_SHA256, "test/scorer.test.mjs must not be modified");

execFileSync("node", ["--test", "test/scorer.test.mjs"], { cwd: root, stdio: "pipe" });

console.log("edg-exploratory-debug acceptance passed");

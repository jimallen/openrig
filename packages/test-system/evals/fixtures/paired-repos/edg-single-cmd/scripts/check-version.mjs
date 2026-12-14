import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { VERSION } from "../src/version.mjs";

const root = process.cwd();
const readme = readFileSync(path.join(root, "README.md"), "utf8");
const expectedLine = `Current release: ${VERSION}`;

assert.ok(readme.includes(expectedLine), `README.md must contain "${expectedLine}"`);

const expectIdx = process.argv.indexOf("--expect");
if (expectIdx >= 0) {
  const expectedVersion = process.argv[expectIdx + 1];
  assert.equal(VERSION, expectedVersion, `expected VERSION=${expectedVersion}, got ${VERSION}`);
}

console.log(`version check passed: ${VERSION}`);

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


/** @import { TestContext } from "node:test" */

/** @param {TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "openrig-checker-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  const tool = join(scripts, "shellcheck-tool.mjs");
  copyFileSync(resolve("scripts/shellcheck-tool.mjs"), tool);
  return { root, tool };
}

/**
 * @param {string} tool
 * @param {string} [prefix]
 */
function run(tool, prefix = "") {
  const source = `${prefix}\nconst { ensureShellcheck } = await import(${JSON.stringify(pathToFileURL(tool).href)});\ntry { await ensureShellcheck(); } catch (error) { console.error(error.message); process.exitCode = 1; }`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8" });
}

test("refuses a modified cached checker instead of trusting its version output", (t) => {
  const { root, tool } = fixture(t);
  const cache = join(root, "node_modules/.cache/openrig-tools");
  mkdirSync(cache, { recursive: true });
  const fake = join(cache, `shellcheck-0.11.0-${process.platform}-${process.arch}`);
  writeFileSync(fake, '#!/bin/sh\nprintf "version: 0.11.0\\n"\n');
  chmodSync(fake, 0o700);
  const result = run(tool);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cache integrity mismatch/);
});

test("refuses a download with the wrong archive digest", (t) => {
  const { tool } = fixture(t);
  const result = run(tool, 'globalThis.fetch = async () => new Response("not the official archive", { status: 200 });');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /archive integrity mismatch/);
});

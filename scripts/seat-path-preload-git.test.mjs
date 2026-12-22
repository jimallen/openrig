import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

test("the Node test preload keeps inherited Git routing inside the fixture", () => {
  const root = mkdtempSync(join(tmpdir(), "preload-git-isolation-"));
  try {
    const sentinel = join(root, "sentinel");
    const target = join(root, "target");
    mkdirSync(join(root, "misdirected"));
    execFileSync("git", ["init", "--quiet", sentinel], { env: hermeticGitEnv() });
    const config = join(sentinel, ".git", "config");
    const before = readFileSync(config);
    const synthetic = join(root, "synthetic.test.mjs");
    writeFileSync(synthetic, `import { execFileSync } from "node:child_process";\nexecFileSync("git", ["init", "--quiet", ${JSON.stringify(target)}]);\n`);
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...hermeticGitEnv(), HOME: root, XDG_CONFIG_HOME: root, GIT_DIR: join(sentinel, ".git"), GIT_WORK_TREE: join(root, "misdirected") };
    delete env["NODE_TEST_CONTEXT"];
    const result = spawnSync(process.execPath, ["--import", resolve("scripts/seat-path-preload.mjs"), "--test", synthetic], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(config), before, "another repository's config changed");
    assert.equal(existsSync(join(target, ".git")), true, "fixture repository was not created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Vitest setup keeps inherited Git routing inside the fixture", () => {
  const root = mkdtempSync(join(tmpdir(), "vitest-git-isolation-"));
  try {
    const sentinel = join(root, "sentinel");
    const target = join(root, "target");
    mkdirSync(join(root, "misdirected"));
    execFileSync("git", ["init", "--quiet", sentinel], { env: hermeticGitEnv() });
    const config = join(sentinel, ".git", "config");
    const before = readFileSync(config);
    writeFileSync(join(root, "synthetic.test.mjs"), `import { execFileSync } from "node:child_process";\ntest("fixture", () => execFileSync("git", ["init", "--quiet", ${JSON.stringify(target)}]));\n`);
    const setup = resolve("test/hermetic-env.setup.ts");
    writeFileSync(join(root, "vitest.config.mjs"), `export default { test: { globals: true, setupFiles: [${JSON.stringify(setup)}], include: ["synthetic.test.mjs"] } };\n`);
    const env = Object.fromEntries(Object.entries(hermeticGitEnv()).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_") && !key.startsWith("HC_") && key !== "NODE_TEST_CONTEXT"));
    Object.assign(env, { HOME: root, XDG_CONFIG_HOME: root, GIT_DIR: join(sentinel, ".git"), GIT_WORK_TREE: join(root, "misdirected") });
    const result = spawnSync(process.execPath, [resolve("node_modules/.bin/vitest"), "run", "--config", join(root, "vitest.config.mjs"), "--maxWorkers", "1"], { cwd: root, env, encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(config), before, "another repository's config changed");
    assert.equal(existsSync(join(target, ".git")), true, "fixture repository was not created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a standalone fixture scrubs Git routing without the Node preload", () => {
  const root = mkdtempSync(join(tmpdir(), "standalone-git-isolation-"));
  try {
    const sentinel = join(root, "sentinel");
    const target = join(root, "target");
    mkdirSync(join(root, "misdirected"));
    execFileSync("git", ["init", "--quiet", sentinel], { env: hermeticGitEnv() });
    const config = join(sentinel, ".git", "config");
    const before = readFileSync(config);
    const synthetic = join(root, "synthetic.test.mjs");
    const helper = new URL("./hermetic-fixture-git-env.mjs", import.meta.url).href;
    writeFileSync(synthetic, `import { scrubInheritedGitEnv } from ${JSON.stringify(helper)};\nimport { execFileSync } from "node:child_process";\nscrubInheritedGitEnv();\nexecFileSync("git", ["init", "--quiet", ${JSON.stringify(target)}]);\n`);
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...hermeticGitEnv(), HOME: root, XDG_CONFIG_HOME: root, GIT_DIR: join(sentinel, ".git"), GIT_WORK_TREE: join(root, "misdirected") };
    delete env["NODE_TEST_CONTEXT"];
    const result = spawnSync(process.execPath, ["--test", synthetic], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(config), before, "another repository's config changed");
    assert.equal(existsSync(join(target, ".git")), true, "fixture repository was not created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

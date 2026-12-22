import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { groupRuns, lintableFiles } from "./lint-eslint.mjs";

scrubInheritedGitEnv();

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("untracked tool caches do not enter lint but tracked files and new source do", () => {
  const repo = mkdtempSync(join(tmpdir(), "aqsw-lint-"));
  try {
    /** @param {...string} args */
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { env: hermeticGitEnv(), cwd: repo });
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), readFileSync(join(root, ".gitignore")));
    for (const file of ["src/tracked.js", "src/new.js", ".npm/cache.js", ".cache/cache.js", ".cache/tracked.js", ".npm/tracked.js"]) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), "cacheOnlyMissingSymbol();\n");
    }
    git("add", "src/tracked.js");
    git("add", "-f", ".cache/tracked.js", ".npm/tracked.js");
    const files = lintableFiles(repo);
    assert.deepEqual(files, [".cache/tracked.js", ".npm/tracked.js", "src/new.js", "src/tracked.js"]);
    const rest = groupRuns(files).find((run) => run.name === "rest");
    assert.ok(rest);
    assert.deepEqual(rest.args.slice(rest.args.indexOf("--") + 1), files);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

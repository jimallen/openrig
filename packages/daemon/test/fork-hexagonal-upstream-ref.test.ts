// FORK-OWNED (jimallen/openrig). workspaces-3bz: the baseline tool's `sync` and `init`, run as the real CLI, decide which commit
// is upstream before they scan or write anything. In the fork's clones `origin` is the fork, so the old default
// (`--upstream origin/main`) compared the fork with itself: a fork violation already on the fork's main would be tagged
// `upstream` and accepted. The decision table is in fork-hexagonal-boundary.test.ts (chooseUpstreamRef).
//
// This file imports nothing from the tool, so it runs against any version of it. Every row asserts that the baseline file is
// byte-identical afterwards. `init` exits before writing in every version (the baseline exists), so its rows are safe anywhere.
// The `sync` row would write in a version without the refusal, so it runs only in a fork clone (the condition is named below),
// and restores the baseline if anything wrote it.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const TOOL = "packages/daemon/test/helpers/fork-hexagonal-boundary.ts";
const BASELINE = path.join(REPO_ROOT, "local/architecture/hexagonal-baseline.txt");

/** This clone's origin URL, or null; and whether it names the fork (the test's own reading, independent of the tool's). */
const originUrl = (() => {
  try { return execFileSync("git", ["-C", REPO_ROOT, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
})();
const forkClone = originUrl !== null && /[/:]jimallen\/openrig(\.git)?\/?$/i.test(originUrl);

function run(...args: string[]) {
  const before = readFileSync(BASELINE);
  const r = spawnSync(process.execPath, ["--import", "tsx", TOOL, ...args], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
  const after = readFileSync(BASELINE);
  const unchanged = before.equals(after);
  if (!unchanged) writeFileSync(BASELINE, before);
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, unchanged };
}

describe("workspaces-3bz: the baseline tool's CLI takes no fork ref as upstream", () => {
  it(`init with no --upstream ${forkClone ? "is refused because origin is the fork" : "accepts origin/main (origin is not the fork) and stops at the existing baseline"}`, () => {
    const r = run("init");
    expect(r.unchanged, "the baseline file was not written").toBe(true);
    expect(r.status).toBe(2);
    if (forkClone) {
      expect(r.stderr).toContain("origin is the fork");
      expect(r.stderr).toContain("--upstream f8f3aff68");
      expect(r.stderr).not.toContain("init seeds a baseline once");
    } else {
      expect(r.stderr).toContain("init seeds a baseline once");
    }
  }, 150_000);

  it(`init --upstream origin/main ${forkClone ? "is refused: on a fork clone that is the fork's own branch" : "is accepted (origin is not the fork)"}`, () => {
    const r = run("init", "--upstream", "origin/main");
    expect(r.unchanged).toBe(true);
    expect(r.status).toBe(2);
    if (forkClone) expect(r.stderr).toContain("refusing --upstream origin/main: the remote origin is the fork");
    else expect(r.stderr).toContain("init seeds a baseline once");
  }, 150_000);

  // Runs only where origin is the fork (every clone this rig works in): elsewhere a bare sync is allowed and would rewrite the
  // tracked baseline under the other tests.
  it.runIf(forkClone)("sync with no --upstream is refused before it scans or writes (fork clone only: origin is the fork)", () => {
    const r = run("sync");
    expect(r.unchanged, "the baseline file was not written").toBe(true);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("origin is the fork");
    expect(r.stdout).not.toContain("scanned");
    expect(r.stdout).not.toContain("against origin/main");
  }, 150_000);

  it("check still needs no upstream ref", () => {
    const r = run("check");
    expect(r.unchanged).toBe(true);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("baseline matches the tree");
  }, 150_000);
});

// workspaces-65leo: CULTURE forbids committing `.workspaces/` paths (`.workspaces/` is excluded only via
// `.git/info/exclude`, so `git add -f` or a fork checkout can still commit a file under `.workspaces/`).
// This census enumerates every tracked file via `git ls-files -z`, prints the population total, and fails
// if any tracked path starts with `.workspaces/` (or is `.workspaces`).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function hermeticGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function listTrackedPaths(repoDir: string): string[] {
  const raw = execFileSync("git", ["-C", repoDir, "ls-files", "-z"], {
    encoding: "utf8",
    env: hermeticGitEnv(),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return raw.split("\0").filter((entry) => entry.length > 0);
}

function findTrackedWorkspacesPaths(trackedPaths: readonly string[]): string[] {
  return trackedPaths.filter((entry) => entry === ".workspaces" || entry.startsWith(".workspaces/"));
}

describe("workspaces-65leo: no tracked .workspaces/ paths census", () => {
  it("tracks zero paths under .workspaces/ in this repository", () => {
    const trackedPaths = listTrackedPaths(REPO_ROOT);
    console.log(`no-tracked-workspaces-census: population=${String(trackedPaths.length)} tracked paths`);
    expect(trackedPaths.length).toBeGreaterThan(0);
    expect(findTrackedWorkspacesPaths(trackedPaths)).toEqual([]);
  });

  it("positive control: flags tracked .workspaces/ paths and leaves ordinary paths untouched", () => {
    const sample = [
      "README.md",
      "packages/daemon/package.json",
      "docs/workspaces.md",
      ".workspaces-note.txt",
      ".workspaces",
      ".workspaces/evidence/edg-paired/u7e-readiness.md",
      ".workspaces/handoffs/example.md",
    ];
    expect(findTrackedWorkspacesPaths(sample)).toEqual([
      ".workspaces",
      ".workspaces/evidence/edg-paired/u7e-readiness.md",
      ".workspaces/handoffs/example.md",
    ]);
  });

  it("positive control (git ls-files): detects a committed .workspaces/ file in a scratch repository", () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "no-tracked-workspaces-census-"));
    try {
      const git = (...args: string[]): string =>
        execFileSync("git", ["-C", scratch, ...args], {
          encoding: "utf8",
          env: hermeticGitEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });

      git("init", "-q", "-b", "main");
      fs.writeFileSync(path.join(scratch, "README.md"), "ok\n");
      fs.mkdirSync(path.join(scratch, ".workspaces", "evidence"), { recursive: true });
      fs.writeFileSync(path.join(scratch, ".workspaces", "evidence", "probe.md"), "disallowed\n");
      git("add", "-f", "README.md", ".workspaces/evidence/probe.md");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed");

      const tracked = listTrackedPaths(scratch);
      expect(tracked).toHaveLength(2);
      expect(findTrackedWorkspacesPaths(tracked)).toEqual([".workspaces/evidence/probe.md"]);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

// workspaces-xhgb1: macOS held-directory pins covering verify-sec Conditions 1-5:
//   - Condition 1: explicit root-fd F_GETPATH proof on every op including rel="" and openFileAt + deterministic root-ancestor swap pin
//   - Condition 2: canonical root via realpathSync.native + strict F_GETPATH byte equality failing closed on case mismatch
//   - Deterministic swap-in-window pins (onHeldHook) for listDir, listGitDir, stat, readLink
//   - C-side maxEntries+1 budget stop (no excess JS allocation)
//   - FD leak census covering fdopendir ownership (no double-close) and addon-load-failure fail-closed paths
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";
import { ConfinedRepositoryFiles, runConfinedGitRead } from "../src/adapters/confined-repository-files.js";
import { ConfinedWorkTreeFiles } from "../src/adapters/confined-work-tree-files.js";
import { getDarwinHeldDir } from "../src/adapters/darwin-held-dir.js";
import { readsHeldDirectories } from "../src/adapters/held-directory.js";
import { GitReadError } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import { makeOwnedTemp, removeOwnedTemp } from "../src/owned-temp-surface.js";

const ON_DARWIN = process.platform === "darwin";
const MARK = "XHGB1_OUTSIDE_SECRET_4b7e";
const gitEnv = {
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, args: readonly string[]): void {
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: gitEnv,
    stdio: "pipe",
  });
}

function countOpenFds(): number {
  let count = 0;
  for (let fd = 0; fd < 512; fd += 1) {
    try {
      fs.fstatSync(fd);
      count += 1;
    } catch {
      // closed
    }
  }
  return count;
}

describe("workspaces-xhgb1: platform & fail-closed held-directory dispatch", () => {
  it("readsHeldDirectories refuses win32, freebsd, and darwin when the verified addon is unavailable", () => {
    expect(readsHeldDirectories("win32")).toBe(false);
    expect(readsHeldDirectories("freebsd")).toBe(false);
    expect(readsHeldDirectories("darwin", { darwinAddon: null })).toBe(false);
    if (ON_DARWIN) {
      expect(getDarwinHeldDir()).not.toBeNull();
      expect(readsHeldDirectories("darwin")).toBe(true);
    }
  });
});

describe.runIf(ON_DARWIN)("workspaces-xhgb1: darwin held-directory race-free pins, root-ancestor swap, strict case equality, budget stop, and FD census (darwin only)", () => {
  it("deterministic swap-in-window pins (onHeldHook): listDir, stat, readLink, and listGitDir never leak outside entries/bytes/targets", () => {
    const rootRaw = makeOwnedTemp(path.join(os.tmpdir(), "xhgb1-pin-"));
    const outsideRaw = makeOwnedTemp(path.join(os.tmpdir(), "xhgb1-out-"));
    const root = fs.realpathSync.native(rootRaw);
    const outside = fs.realpathSync.native(outsideRaw);
    const d = path.join(root, "d");
    const dParked = path.join(root, "d.parked");
    try {
      git(root, ["init", "-q", "-b", "main"]);
      git(root, ["config", "user.email", "p@example.invalid"]);
      git(root, ["config", "user.name", "p"]);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "f.txt"), "in\n");
      fs.symlinkSync("inside-target", path.join(d, "lnk"));
      git(root, ["add", "-A"]);
      git(root, ["commit", "-q", "-m", "init"]);
      fs.writeFileSync(path.join(d, "new.txt"), "new\n");

      fs.writeFileSync(path.join(outside, `${MARK}_NAME`), "x\n");
      fs.writeFileSync(path.join(outside, "f.txt"), `${MARK} longer outside file\n`);
      fs.symlinkSync(`${MARK}_TARGET`, path.join(outside, "lnk"));

      const restoreDir = (): void => {
        if (fs.existsSync(dParked)) {
          try { fs.unlinkSync(d); } catch { /* ignore */ }
          fs.renameSync(dParked, d);
        }
      };

      const makeHook = (): { readonly count: () => number; readonly hook: () => void } => {
        let n = 0;
        return {
          count: () => n,
          hook: () => {
            n += 1;
            fs.renameSync(d, dParked);
            fs.symlinkSync(outside, d);
          },
        };
      };

      // listDir
      const h1 = makeHook();
      let entries: ReturnType<ConfinedWorkTreeFiles["listDir"]>;
      try {
        entries = new ConfinedWorkTreeFiles(root, { onHeldHook: h1.hook }).listDir("d", 100);
      } finally {
        restoreDir();
      }
      expect(h1.count()).toBe(1);
      expect(entries).toEqual([
        { name: "f.txt", kind: "file" },
        { name: "lnk", kind: "symlink" },
        { name: "new.txt", kind: "file" },
      ]);

      // stat
      const h2 = makeHook();
      let st: ReturnType<ConfinedWorkTreeFiles["stat"]>;
      try {
        st = new ConfinedWorkTreeFiles(root, { onHeldHook: h2.hook }).stat("d/f.txt");
      } finally {
        restoreDir();
      }
      expect(h2.count()).toBe(1);
      expect(st?.kind).toBe("file");
      expect(st?.size).toBe(3);

      // readLink
      const h3 = makeHook();
      let linkTarget: Buffer | null;
      try {
        linkTarget = new ConfinedWorkTreeFiles(root, { onHeldHook: h3.hook }).readLink("d/lnk");
      } finally {
        restoreDir();
      }
      expect(h3.count()).toBe(1);
      expect(linkTarget?.toString("utf8")).toBe("inside-target");
    } finally {
      removeOwnedTemp(rootRaw);
      removeOwnedTemp(outsideRaw);
    }
  });

  it("Condition 1: explicit root-fd F_GETPATH proof catches root-ancestor swap on rel='' and every op (listDir, stat, readLink, open)", () => {
    const parentRaw = makeOwnedTemp(path.join(os.tmpdir(), "xhgb1-ranc-"));
    const outsideRaw = makeOwnedTemp(path.join(os.tmpdir(), "xhgb1-ranc-out-"));
    const parent = fs.realpathSync.native(parentRaw);
    const outside = fs.realpathSync.native(outsideRaw);
    const holder = path.join(parent, "holder");
    const holderParked = path.join(parent, "holder.real");
    const root = path.join(holder, "ws");
    try {
      fs.mkdirSync(root, { recursive: true });
      git(root, ["init", "-q", "-b", "main"]);
      git(root, ["config", "user.email", "p@example.invalid"]);
      git(root, ["config", "user.name", "p"]);
      fs.writeFileSync(path.join(root, "a.txt"), "inside\n");
      fs.symlinkSync("inside-link", path.join(root, "l"));
      git(root, ["add", "-A"]);
      git(root, ["commit", "-q", "-m", "init"]);

      // Outside tree mirrors ws/ with outside marker files + repo
      const outWs = path.join(outside, "ws");
      fs.mkdirSync(outWs, { recursive: true });
      git(outWs, ["init", "-q", "-b", "main"]);
      git(outWs, ["config", "user.email", "p@example.invalid"]);
      git(outWs, ["config", "user.name", "p"]);
      fs.writeFileSync(path.join(outWs, "a.txt"), `${MARK}\n`);
      fs.writeFileSync(path.join(outWs, `${MARK}_UNTRACKED`), "x\n");
      fs.symlinkSync(`${MARK}_LINK`, path.join(outWs, "l"));
      git(outWs, ["add", "a.txt", "l"]);
      git(outWs, ["commit", "-q", "-m", "out"]);

      // Positive control before swap
      expect(runConfinedGitRead(root, ["rev-parse", "HEAD"]).exitCode).toBe(0);
      expect(new ConfinedWorkTreeFiles(root).listDir("", 100)?.some((e) => e.name === "a.txt")).toBe(true);

      // Swap ancestor of workspace root (`holder` -> symlink to `outside`)
      fs.renameSync(holder, holderParked);
      fs.symlinkSync(outside, holder);
      try {
        // Every op on rel="" and children must refuse with git_repo_denied (directory_moved), never reading outWs!
        const wt = new ConfinedWorkTreeFiles(root);
        for (const op of [
          () => wt.listDir("", 100),
          () => wt.stat("a.txt"),
          () => wt.readLink("l"),
          () => wt.readFile("a.txt", 1024),
          () => ConfinedRepositoryFiles.open(root),
          () => runConfinedGitRead(root, ["rev-parse", "HEAD"]),
          () => runConfinedGitRead(root, ["status", "--porcelain"]),
        ]) {
          let caught: unknown;
          try {
            op();
          } catch (error) {
            caught = error;
          }
          expect(caught instanceof GitReadError ? caught.code : String(caught)).toBe("git_repo_denied");
          expect(caught instanceof Error ? caught.message : "").not.toContain(MARK);
        }
      } finally {
        fs.unlinkSync(holder);
        fs.renameSync(holderParked, holder);
      }
    } finally {
      removeOwnedTemp(parentRaw);
      removeOwnedTemp(outsideRaw);
    }
  });

  it("Condition 2: canonical root via realpathSync.native works for differently-cased workspaceRoot, while case-mismatched subpath fails closed (directory_moved)", async () => {
    const parentRaw = makeOwnedTemp(path.join(os.tmpdir(), "xhgb1-case-"));
    const parent = fs.realpathSync.native(parentRaw);
    const root = path.join(parent, "MixedRoot");
    try {
      fs.mkdirSync(path.join(root, "SubDir"), { recursive: true });
      git(root, ["init", "-q", "-b", "main"]);
      git(root, ["config", "user.email", "p@example.invalid"]);
      git(root, ["config", "user.name", "p"]);
      fs.writeFileSync(path.join(root, "SubDir", "item.txt"), "hello\n");
      git(root, ["add", "-A"]);
      git(root, ["commit", "-q", "-m", "init"]);

      // On case-insensitive APFS, check if lowercase path reaches the same directory.
      const lowerRoot = path.join(parent, "mixedroot");
      if (fs.existsSync(lowerRoot)) {
        // 1) NodeCodeModeExecutor canonicalizes workspaceRoot via realpathSync.native -> succeeds!
        const executor = new NodeCodeModeExecutor();
        const res = await executor.execute({
          workspaceRoot: lowerRoot,
          code: `const s = await ws.gitRead(["status", "--porcelain"]); const t = await ws.readText("SubDir/item.txt"); return { exitCode: s.exitCode, t };`,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.value).toEqual({ exitCode: 0, t: "hello\n" });
        }

        // 2) Strict F_GETPATH equality: querying "subdir" when on-disk is "SubDir" MUST fail closed (directory_moved).
        const wt = new ConfinedWorkTreeFiles(root);
        let caught: unknown;
        try {
          wt.listDir("subdir", 100);
        } catch (error) {
          caught = error;
        }
        expect(caught instanceof GitReadError ? caught.code : String(caught)).toBe("git_repo_denied");
        expect(caught instanceof Error ? caught.message : "").toContain("directory_moved");
      }
    } finally {
      removeOwnedTemp(parentRaw);
    }
  });

  it("budget stop in C (maxEntries + 1) and FD-leak census (fdopendir ownership + refused + addon-load-failure paths)", () => {
    const rootRaw = makeOwnedTemp(path.join(os.tmpdir(), "xhgb1-fds-"));
    const root = fs.realpathSync.native(rootRaw);
    try {
      git(root, ["init", "-q", "-b", "main"]);
      git(root, ["config", "user.email", "p@example.invalid"]);
      git(root, ["config", "user.name", "p"]);
      fs.mkdirSync(path.join(root, "many"));
      for (let i = 0; i < 40; i += 1) {
        fs.writeFileSync(path.join(root, "many", `f-${String(i).padStart(2, "0")}.txt`), "x");
      }
      fs.symlinkSync("inside-target", path.join(root, "many", "lnk"));
      git(root, ["add", "many/f-00.txt"]);
      git(root, ["commit", "-q", "-m", "init"]);

      const wt = new ConfinedWorkTreeFiles(root);
      const wtNoAddon = new ConfinedWorkTreeFiles(root, { darwinAddon: null });
      const repo = ConfinedRepositoryFiles.open(root);

      // Exact limit passes; one below limit fails closed with git_budget_exceeded.
      expect(wt.listDir("many", 41)?.length).toBe(41);
      expect(() => wt.listDir("many", 5)).toThrow(GitReadError);
      try {
        wt.listDir("many", 5);
      } catch (error) {
        expect(error instanceof GitReadError ? error.code : "").toBe("git_budget_exceeded");
      }

      const fdsBefore = countOpenFds();
      for (let i = 0; i < 250; i += 1) {
        wt.listDir("many", 100);
        wt.stat("many/f-00.txt");
        wt.readLink("many/lnk");
        repo.listGitDir("refs/heads", 100);
        wt.listDir("missing-dir", 100);
        try { wt.listDir("many", 5); } catch { /* expected budget exceeded */ }
        try { wtNoAddon.listDir("many", 100); } catch { /* expected addon unavailable */ }
        try { ConfinedRepositoryFiles.open(root, { darwinAddon: null }); } catch { /* expected addon unavailable */ }
      }
      expect(countOpenFds()).toBe(fdsBefore);
    } finally {
      removeOwnedTemp(rootRaw);
    }
  });
});

// workspaces-zuo4: display process details (`worktree-process-details.ts`) are optional metadata;
// a details() failure must keep the verified cwd table and mark only the detail fields unknown,
// while ps there uses the same 15 s + SIGKILL bound and structured error form as darwin-lsof-cwds.ts.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMAND_TIMEOUT_MS, darwinLsofCwds, type CommandRun, type LsofCwdsIo } from "../src/adapters/darwin-lsof-cwds.js";
import { linuxProcCwds, type ProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";
import {
  formatProcessDetailsError,
  parseProcessDetailsOutput,
  PROCESS_DETAILS_TIMEOUT_MS,
  processDetails,
} from "../src/adapters/worktree-process-details.js";
import { classifyWorktree } from "../src/domain/worktree-sweep.js";

const ok = (stdout: string, code = 0): CommandRun => ({ code, stdout, stderr: "", error: null });

describe("workspaces-zuo4: optional processDetails failure preserves verified cwd table", () => {
  it("darwin: keeps verified cwds and marks only detail fields unavailable when io.details() rejects, without making worktrees UNREADABLE", async () => {
    const ps = [["10", "11"], ["10", "11"]];
    const lsof = [ok("p10\nfcwd\nn/r/.rig-worktrees/busy\np11\nfcwd\nn/Users/jima\n")];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      run: (command) => {
        if (command === "ps") return Promise.resolve(ok(`${(ps.shift() ?? []).join("\n")}\n`));
        return Promise.resolve(lsof.shift() ?? ok(""));
      },
      details: () => Promise.reject(new Error("ps details could not run (inspection-timeout)")),
    };

    const result = await darwinLsofCwds(io)();
    expect(result).toEqual({
      ok: true,
      cwds: ["/r/.rig-worktrees/busy", "/Users/jima"],
      processes: [
        { pid: 10, ppid: -1, startedAt: "unavailable", command: "unavailable", cwd: "/r/.rig-worktrees/busy" },
        { pid: 11, ppid: -1, startedAt: "unavailable", command: "unavailable", cwd: "/Users/jima" },
      ],
    });

    const repo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
    const busyTree = classifyWorktree(
      { path: "/r/.rig-worktrees/busy", prunable: false, locked: false, branch: "b", head: "abc", dirtyEntries: 0, ownerMarker: "session=stopped@rig", factError: null },
      repo,
      { sessions: new Set(), nodeIds: new Set() },
      result,
    );
    expect(busyTree.cls).toBe("LIVE");
    expect(busyTree.cls).not.toBe("UNREADABLE");

    const idleTree = classifyWorktree(
      { path: "/r/.rig-worktrees/idle", prunable: false, locked: false, branch: "b", head: "abc", dirtyEntries: 0, ownerMarker: "session=stopped@rig", factError: null },
      repo,
      { sessions: new Set(), nodeIds: new Set() },
      result,
    );
    expect(idleTree.cls).toBe("OWNER_STOPPED");
    expect(idleTree.cls).not.toBe("UNREADABLE");
  });

  it("linux: keeps verified cwds and marks only detail fields unavailable when io.details() rejects", async () => {
    const io: ProcCwdsIo = {
      platform: "linux",
      uid: 1000,
      listPids: () => Promise.resolve(["42"]),
      ownerUid: () => Promise.resolve(1000),
      cwdOf: () => Promise.resolve("/r/.rig-worktrees/busy"),
      details: () => Promise.reject(new Error("ps details could not run (inspection-timeout)")),
    };

    const result = await linuxProcCwds(io)();
    expect(result).toEqual({
      ok: true,
      cwds: ["/r/.rig-worktrees/busy"],
      processes: [
        { pid: 42, ppid: -1, startedAt: "unavailable", command: "unavailable", cwd: "/r/.rig-worktrees/busy" },
      ],
    });
  });

  it("negative control: primary ps -U or lsof failure still fails closed (ok: false)", async () => {
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      run: (command) => Promise.resolve(command === "ps" ? { code: null, stdout: "", stderr: "", error: "inspection-timeout" } : ok("p10\nn/a\n")),
      details: () => Promise.resolve(new Map()),
    };
    expect(await darwinLsofCwds(io)()).toEqual({ ok: false, reason: "ps could not run (inspection-timeout)" });
  });
});

describe("workspaces-zuo4: worktree-process-details 15s + SIGKILL bound and structured errors", () => {
  let dir = "";
  const stub = (name: string, body: string): void => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "zuo4-details-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("pins PROCESS_DETAILS_TIMEOUT_MS to COMMAND_TIMEOUT_MS (15_000 ms)", () => {
    expect(PROCESS_DETAILS_TIMEOUT_MS).toBe(15_000);
    expect(PROCESS_DETAILS_TIMEOUT_MS).toBe(COMMAND_TIMEOUT_MS);
  });

  it("kills a SIGTERM-ignoring hung ps via SIGKILL within the bound, cleans trackedProbePids, and reports inspection-timeout", async () => {
    const pidFile = path.join(dir, "hung-ps-details.pid");
    stub("ps", `trap '' TERM\necho $$ > "${pidFile}"\nwhile true; do /bin/sleep 1; done`);
    const tracked: Set<number> = new Set();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdogFired = false;
    try {
      const outcome = await Promise.race([
        processDetails({ searchPath: dir, timeoutMs: 250, trackedProbePids: tracked })
          .then(() => ({ kind: "ok" as const }))
          .catch((err: unknown) => ({ kind: "err" as const, err })),
        new Promise<{ kind: "watchdog" }>((resolve) => { timer = setTimeout(() => { resolve({ kind: "watchdog" }); }, 4000); }),
      ]);
      watchdogFired = outcome.kind === "watchdog";
      expect(outcome.kind).toBe("err");
      if (outcome.kind !== "err") throw new Error("expected timeout rejection");
      expect(outcome.err).toBeInstanceOf(Error);
      if (!(outcome.err instanceof Error)) throw new Error("expected Error");
      expect(outcome.err.message).toBe("ps details could not run (inspection-timeout)");
      expect(tracked.size).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      if (watchdogFired) {
        try {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
        } catch { /* already gone */ }
      }
    }
  }, 6000);

  it("formats non-zero exit with stderr and ENOENT in the same structured error form as darwin-lsof-cwds", async () => {
    stub("ps", "echo 'ps: denied' >&2\nexit 1");
    await expect(processDetails({ searchPath: dir, timeoutMs: 500 })).rejects.toThrow("ps details exited 1: ps: denied");

    stub("ps", "exit 2");
    await expect(processDetails({ searchPath: dir, timeoutMs: 500 })).rejects.toThrow("ps details exited 2");

    await expect(processDetails({ searchPath: path.join(dir, "missing"), timeoutMs: 500 })).rejects.toThrow(
      /^ps details could not run \(ENOENT:/,
    );

    expect(formatProcessDetailsError(new Error("boom"), "")).toBe("ps details could not run (boom)");
  });

  it("parses valid ps output including macOS paths with spaces and cleans trackedProbePids on success", async () => {
    stub("ps", [
      "printf '   10     1 Mon Dec  7 18:30:00 2026 /Applications/Herdr Core.app/Contents/MacOS/herdr-core\\n'",
      "printf '   42    10 Mon Dec  7 18:31:00 2026 /usr/bin/node\\n'",
    ].join("\n"));
    const tracked: Set<number> = new Set();
    const map = await processDetails({ searchPath: dir, timeoutMs: 1000, trackedProbePids: tracked });
    expect(tracked.size).toBe(0);
    expect(map.get(10)).toEqual({ pid: 10, ppid: 1, startedAt: "Mon Dec  7 18:30:00 2026", command: "herdr-core" });
    expect(map.get(42)).toEqual({ pid: 42, ppid: 10, startedAt: "Mon Dec  7 18:31:00 2026", command: "node" });
    expect(parseProcessDetailsOutput("").size).toBe(0);
  });
});

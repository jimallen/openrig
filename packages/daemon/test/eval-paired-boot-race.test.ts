/**
 * workspaces-q0ygw.1.8: the arm's task token window opens only after the seat's startup turn has ended.
 *
 * Every member gets the session-identity paste at startup (rigspec-instantiator, `send_text` after_ready), which starts
 * an orientation turn. Before any hook arrives, `rig ps` reports the pane's structural reading, which can say `idle`
 * while that turn has not started or is still running (node-inventory: "Hook ABSENT or unknown/stale -> consult the
 * CACHED structural observation"). U7e (95f8e) measured 24/30 arms that received the task mid-turn and so counted the
 * orientation's first call inside their window. These tests drive the live arm runner against a fake `rig` whose `ps`
 * answers follow a scripted startup turn, with zero model tokens.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildPrivateArmDaemonEnv,
  canonicalPairedSeatSessionName,
  createLiveIsolatedRigArmRunner,
  type LiveRigExecFn,
} from "./helpers/eval-paired-live-arm.js";
import { buildPairedScratchRigName } from "./helpers/eval-paired-rig-driver.js";
import type { LiveArmRunContext } from "./helpers/eval-paired-rig-driver.js";

type ScriptedActivity = { readonly state: "running" | "idle" | "unknown"; readonly rawEvent?: string; readonly stale?: boolean } | null;

interface ScriptedRig {
  readonly exec: LiveRigExecFn;
  /** `ps` answers consumed before `rig send` was called (the runner's seat discovery is the first); null while no send has happened. */
  readonly bootPollsBeforeSend: () => number | null;
  readonly sendCount: () => number;
}

/** A fake `rig` whose boot `ps` answers follow `bootScript` (the last entry repeats) and whose task turn runs then ends. */
function scriptedRig(rigName: string, bootScript: readonly ScriptedActivity[], opts: { readonly sendFails?: boolean } = {}): ScriptedRig {
  const session = canonicalPairedSeatSessionName(rigName);
  let bootPolls = 0;
  let sentAt: number | null = null;
  let sends = 0;
  let pollsAfterSend = 0;
  const psRow = (activity: ScriptedActivity) => JSON.stringify([{
    rigName,
    canonicalSessionName: session,
    ...(activity === null ? {} : { agentActivity: activity }),
  }]);
  const exec: LiveRigExecFn = (args) => {
    const cmd = args[0];
    if (cmd === "up") return Promise.resolve({ code: 0, stdout: JSON.stringify({ status: "completed", rigId: `rig-${rigName}` }), stderr: "" });
    if (cmd === "whoami") return Promise.resolve({ code: 0, stdout: JSON.stringify({ identity: { occupantGeneration: "gen-boot-race" } }), stderr: "" });
    if (cmd === "ps") {
      if (sentAt === null) {
        const activity = bootScript[Math.min(bootPolls, bootScript.length - 1)] ?? null;
        bootPolls += 1;
        return Promise.resolve({ code: 0, stdout: psRow(activity), stderr: "" });
      }
      pollsAfterSend += 1;
      const state = pollsAfterSend === 1 ? { state: "running" as const, rawEvent: "UserPromptSubmit" } : { state: "idle" as const, rawEvent: "Stop" };
      return Promise.resolve({ code: 0, stdout: psRow(state), stderr: "" });
    }
    if (cmd === "send") {
      sends += 1;
      sentAt = bootPolls;
      return Promise.resolve(opts.sendFails === true ? { code: 1, stdout: "", stderr: "send refused" } : { code: 0, stdout: "", stderr: "" });
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  return { exec, bootPollsBeforeSend: () => sentAt, sendCount: () => sends };
}

function runnerFor(rig: ScriptedRig, opts: { readonly bootTimeoutMs?: number } = {}) {
  return createLiveIsolatedRigArmRunner({
    startDaemon: (openrigHome) => {
      mkdirSync(openrigHome, { recursive: true });
      return Promise.resolve({
        port: 42_101,
        baseUrl: "http://127.0.0.1:42101",
        env: buildPrivateArmDaemonEnv(openrigHome, 42_101),
        stop: () => Promise.resolve(),
      });
    },
    execRig: rig.exec,
    // waitBound reads the real clock, so the polls really sleep (5 ms): a fail-closed case gives up after its bound, not after a spin.
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    pollMs: 5,
    bootTimeoutMs: opts.bootTimeoutMs ?? 4_000,
    turnTimeoutMs: 4_000,
  });
}

function armContext(tmp: string, rigName: string): LiveArmRunContext {
  const workspaceDir = path.join(tmp, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  return {
    request: {
      caseId: "boot-race",
      prompt: "do the task",
      fixtureRepo: "repo",
      runtime: "codex",
      pinnedModel: "gpt-6.1-terra",
      arm: { id: "edg_off", includeEdgSkill: false },
      repetition: 1,
      orderIndex: 0,
      acceptance: { argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
    },
    rigName,
    workspaceDir,
    rigYaml: "",
    rigSpecPath: path.join(tmp, "rig.yaml"),
    agentYaml: "",
    openrigHome: path.join(tmp, "openrig-home"),
  };
}

async function withTmp<T>(fn: (tmp: string) => Promise<T>): Promise<T> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "q0ygw18-boot-"));
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => { return; });
  try {
    return await fn(tmp);
  } finally {
    errSpy.mockRestore();
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("workspaces-q0ygw.1.8: the token window opens after the startup turn ends", () => {
  it("RED: a structural idle before the startup turn starts does not open the window; the send waits for the turn's end", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-race", "edg_off", 1);
      // `ps` 1 is the runner's seat discovery and `ps` 2 the boot wait's first poll: the pane reads idle (no hook yet). `ps` 3-4: the
      // identity paste's turn runs. `ps` 5 on: it has ended.
      const rig = scriptedRig(rigName, [
        { state: "idle" },
        { state: "idle" },
        { state: "running", rawEvent: "UserPromptSubmit" },
        { state: "running", rawEvent: "PreToolUse" },
        { state: "idle", rawEvent: "Stop" },
      ]);
      const out = await runnerFor(rig)(armContext(tmp, rigName));
      expect(out.error).toBeNull();
      expect(rig.sendCount()).toBe(1);
      // The send comes after the turn's end was seen on two consecutive polls (`ps` 5 and 6), never at the first idle poll (`ps` 2).
      expect(rig.bootPollsBeforeSend()).toBe(6);
      expect(out.delivery).toEqual({ mode: "after_startup_turn", signal: "turn_end_hook" });
    });
  });

  it("a turn that ends between two polls is still seen: a fresh Stop hook is the positive signal, with no running poll", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-fast", "edg_off", 1);
      const rig = scriptedRig(rigName, [null, { state: "unknown", rawEvent: "SessionStart" }, { state: "idle", rawEvent: "Stop" }]);
      const out = await runnerFor(rig)(armContext(tmp, rigName));
      expect(out.error).toBeNull();
      expect(rig.bootPollsBeforeSend()).toBe(4);
      expect(out.delivery).toEqual({ mode: "after_startup_turn", signal: "turn_end_hook" });
    });
  });

  it("running then a hookless idle settles as running_then_idle", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-norawevent", "edg_off", 1);
      const rig = scriptedRig(rigName, [{ state: "idle" }, { state: "running" }, { state: "idle" }]);
      const out = await runnerFor(rig)(armContext(tmp, rigName));
      expect(out.error).toBeNull();
      expect(rig.bootPollsBeforeSend()).toBe(4);
      expect(out.delivery).toEqual({ mode: "after_startup_turn", signal: "running_then_idle" });
    });
  });

  it("a turn that starts again after one idle poll resets the count: the send waits for the second turn's end", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-twoturns", "edg_off", 1);
      const rig = scriptedRig(rigName, [
        { state: "running", rawEvent: "UserPromptSubmit" },
        { state: "idle", rawEvent: "Stop" },
        { state: "running", rawEvent: "UserPromptSubmit" },
        { state: "idle", rawEvent: "Stop" },
      ]);
      const out = await runnerFor(rig)(armContext(tmp, rigName));
      expect(out.error).toBeNull();
      expect(rig.bootPollsBeforeSend()).toBe(5);
    });
  });

  it("a stale Stop is not a positive signal", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-stale", "edg_off", 1);
      const rig = scriptedRig(rigName, [{ state: "idle", rawEvent: "Stop", stale: true }]);
      const out = await runnerFor(rig, { bootTimeoutMs: 1_000 })(armContext(tmp, rigName));
      expect(rig.sendCount()).toBe(0);
      expect(out.error).toContain("startup turn");
    });
  });

  it("fails closed when the startup turn's end is never seen: no send, the arm errors, delivery is unverified", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-never", "edg_off", 1);
      const rig = scriptedRig(rigName, [{ state: "idle" }]);
      const out = await runnerFor(rig, { bootTimeoutMs: 1_000 })(armContext(tmp, rigName));
      expect(rig.sendCount()).toBe(0);
      expect(out.error).toContain("startup turn");
      expect(out.delivery).toEqual({ mode: "unverified", reason: "startup_turn_end_not_observed" });
    });
  });

  it("two structural idle polls before the startup turn starts are still not its end: a hold of 2 polls is not fooled", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-idle2", "edg_off", 1);
      // `ps` 1 discovery, `ps` 2-3 structural idle (no hook), `ps` 4 the turn runs, `ps` 5 on it has ended.
      const rig = scriptedRig(rigName, [{ state: "idle" }, { state: "idle" }, { state: "idle" }, { state: "running" }, { state: "idle", rawEvent: "Stop" }]);
      const out = await runnerFor(rig)(armContext(tmp, rigName));
      expect(out.error).toBeNull();
      expect(rig.bootPollsBeforeSend()).toBe(6);
    });
  });

  it("a SessionEnd after running is not the startup turn's end (verify-qa N1): no send, delivery unverified", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-sessend", "edg_off", 1);
      const rig = scriptedRig(rigName, [{ state: "idle" }, { state: "running", rawEvent: "UserPromptSubmit" }, { state: "idle", rawEvent: "SessionEnd" }]);
      const out = await runnerFor(rig, { bootTimeoutMs: 1_000 })(armContext(tmp, rigName));
      expect(rig.sendCount()).toBe(0);
      expect(out.error).toContain("last activity idle/SessionEnd");
      expect(out.delivery).toEqual({ mode: "unverified", reason: "startup_turn_end_not_observed" });
    });
  });

  it("a send that fails after the startup turn ended records the delivery as unverified (send_failed), not as delivered", async () => {
    await withTmp(async (tmp) => {
      const rigName = buildPairedScratchRigName("boot-sendfail", "edg_off", 1);
      const rig = scriptedRig(rigName, [{ state: "idle", rawEvent: "Stop" }], { sendFails: true });
      const out = await runnerFor(rig)(armContext(tmp, rigName));
      expect(rig.sendCount()).toBe(1);
      expect(out.error).toContain("rig send failed");
      expect(out.delivery).toEqual({ mode: "unverified", reason: "send_failed" });
    });
  });
});

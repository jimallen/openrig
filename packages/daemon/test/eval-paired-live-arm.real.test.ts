/**
 * workspaces-90d91 (EDG U7h): Real private `hc` core proof for `RigPairedArmDriver`.
 *
 * Unlike `eval-paired-live-arm.test.ts` (which stubs `startDaemon`/`execRig`), this suite runs
 * the REAL `defaultStartPrivateHcCore` (`startHcScratch`), REAL `defaultStartPrivateDaemon`
 * (`rig daemon start` on loopback), REAL `rig up`, REAL `pi-runner`, REAL `rig ps --nodes`,
 * REAL `rig send --raw --`, REAL acceptance check, and REAL teardown (`rig down` + `rig daemon stop`
 * + `hcCore.cleanup()`) against an offline fake `pi` RPC script (ZERO model/network calls).
 *
 * Proves:
 *   1. The live arm starts its own private `hc` core and reaches a full seat launch + prompt delivery
 *      + acceptance PASS (fixing "hc core unavailable" at 4c33fc639).
 *   2. Teardown removes the private `hc` core socket and stops the private core cleanly.
 *   3. The host's live `herdr-core` PID(s) and live default socket are completely unchanged before & after.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HcClient } from "../src/adapters/hc-client.js";
import {
  DynamicPrivatePiLedger,
  PairedArmLedgerRegistry,
  type PrivateArmHcCore,
} from "./helpers/eval-paired-live-arm.js";
import { RigPairedArmDriver } from "./helpers/eval-paired-rig-driver.js";
import { HC_SCRATCH_ROOT_ENV, startHcScratch } from "./helpers/hc-scratch.js";

interface LiveCoreSnapshot {
  readonly defaultSocketPath: string;
  readonly defaultSocketInode: number | null;
  readonly defaultSocketMtimeMs: number | null;
  readonly defaultCorePid: number | null;
  readonly defaultHolderPid: number | null;
  readonly defaultCoreId: string | null;
}

interface HcServerStatusReply {
  readonly pid?: number;
  readonly holder?: { readonly pid?: number } | null;
  readonly core?: { readonly id?: string } | null;
}

function liveAccountDefaultHcSocket(): string {
  const accountHome = os.userInfo().homedir;
  if (process.platform === "linux") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const runtimeSock = `/run/user/${uid}/herdr-core/default.sock`;
    if (existsSync(runtimeSock)) return runtimeSock;
  }
  return path.join(accountHome, ".local", "state", "herdr-core", "default", "default.sock");
}

async function snapshotLiveCore(): Promise<LiveCoreSnapshot> {
  const defaultSocketPath = liveAccountDefaultHcSocket();
  let defaultSocketInode: number | null = null;
  let defaultSocketMtimeMs: number | null = null;
  let defaultCorePid: number | null = null;
  let defaultHolderPid: number | null = null;
  let defaultCoreId: string | null = null;
  try {
    const st = statSync(defaultSocketPath);
    defaultSocketInode = st.ino;
    defaultSocketMtimeMs = st.mtimeMs;
  } catch {
    // Host has no live default socket running; null before must remain null after.
  }
  if (defaultSocketInode !== null) {
    try {
      // Read-only RPC over the default socket (never auto-starts a core): works identically on Linux & macOS with zero ps scraping.
      const status = await new HcClient(defaultSocketPath, 2_000, false).call<HcServerStatusReply>("server.status", {});
      defaultCorePid = typeof status.pid === "number" ? status.pid : null;
      defaultHolderPid = typeof status.holder?.pid === "number" ? status.holder.pid : null;
      defaultCoreId = typeof status.core?.id === "string" ? status.core.id : null;
    } catch {
      defaultCorePid = null;
      defaultHolderPid = null;
      defaultCoreId = null;
    }
  }
  return {
    defaultSocketPath,
    defaultSocketInode,
    defaultSocketMtimeMs,
    defaultCorePid,
    defaultHolderPid,
    defaultCoreId,
  };
}

describe("workspaces-90d91 (EDG U7h): real private hc core seat launch and live-core isolation", () => {
  it(
    "starts a real private hc core and loopback daemon, launches a real seat through rig up/send/acceptance, tears down cleanly, and leaves the host live core untouched (0 model calls)",
    async () => {
      const before = await snapshotLiveCore();
      const tmp = mkdtempSync(path.join(os.tmpdir(), "u7h-real-hc-"));
      const origPath = process.env["PATH"] ?? "";
      let observedPrivateSocket: string | null = null;
      let observedPrivateSession: string | null = null;
      let socketExistedBeforeCleanup = false;
      let coreCleanupCalled = 0;

      try {
        const stubBin = path.join(tmp, "bin");
        const opLoginDir = path.join(tmp, "pi-op-login");
        const reposRoot = path.join(tmp, "repos");
        const repoDir = path.join(reposRoot, "mini");
        mkdirSync(stubBin, { recursive: true });
        mkdirSync(opLoginDir, { recursive: true });
        mkdirSync(repoDir, { recursive: true });
        writeFileSync(path.join(repoDir, "seed.txt"), "seed\n", "utf8");
        writeFileSync(
          path.join(opLoginDir, "auth.json"),
          JSON.stringify({
            ollamacloud: { type: "api_key", key: ["dummy", "fixture", "key"].join("-") },
          }),
          { mode: 0o600 },
        );

        const fakeSessionFile = path.join(tmp, "fake-pi-session.jsonl");
        writeFileSync(
          fakeSessionFile,
          `${JSON.stringify({
            type: "session",
            version: 3,
            id: "sess-u7h-real-hc",
            timestamp: "2026-12-15T00:00:00.000Z",
            cwd: repoDir,
          })}\n`,
          "utf8",
        );

        // Offline fake `pi` CLI speaking Pi RPC (zero network/model calls): answers --version, --list-models,
        // get_state, and prompt (writes artifacts/done.txt and ends turn cleanly).
        const stubPi = path.join(stubBin, "pi");
        writeFileSync(
          stubPi,
          `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.includes("--version")) { process.stdout.write("1.8.0\\n"); process.exit(0); }
if (process.argv.includes("--list-models")) { process.stdout.write("provider  model\\nollamacloud  glm-5.2\\n"); process.exit(0); }
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") {
    out({ type: "response", id: cmd.id, command: "get_state", success: true, data: { sessionFile: ${JSON.stringify(fakeSessionFile)}, sessionId: "sess-u7h-real-hc", isStreaming: false } });
  } else if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
    const message = { role: "user", content: [{ type: "text", text: cmd.message }], timestamp: Date.now() };
    if (cmd.id) out({ type: "response", id: cmd.id, command: cmd.type, success: true, data: { disposition: "started" } });
    out({ type: "message_start", message });
    out({ type: "message_end", message });
    out({ type: "agent_start" });
    fs.mkdirSync(path.join(process.cwd(), "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), "artifacts", "done.txt"), "ok\\n");
    setTimeout(() => out({ type: "agent_end", messages: [], willRetry: false }), 150);
  } else if (cmd.id) {
    out({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });
  }
});
`,
          { mode: 0o755 },
        );

        process.env["PATH"] = `${stubBin}${path.delimiter}${origPath}`;

        const ledgerRegistry = new PairedArmLedgerRegistry();
        const driver = new RigPairedArmDriver({
          fixtureReposRoot: reposRoot,
          ledgerLocator: ledgerRegistry,
          liveArmDeps: {
            isolateUserHome: true,
            piOperatorLoginDir: opLoginDir,
            bootTimeoutMs: 15_000,
            turnTimeoutMs: 15_000,
            pollMs: 250,
            stableIdlePolls: 1,
            // Transparent observer around real `startHcScratch` so we assert the exact private socket & cleanup.
            startHcCore: (): PrivateArmHcCore => {
              const baseEnv: Record<string, string | undefined> = {
                PATH: process.env["PATH"],
                ...(process.env[HC_SCRATCH_ROOT_ENV]
                  ? { [HC_SCRATCH_ROOT_ENV]: process.env[HC_SCRATCH_ROOT_ENV] }
                  : {}),
              };
              const realCore = startHcScratch({ baseEnv });
              observedPrivateSocket = realCore.socketPath;
              observedPrivateSession = realCore.session;
              socketExistedBeforeCleanup = existsSync(realCore.socketPath);
              return {
                session: realCore.session,
                socketPath: realCore.socketPath,
                env: realCore.env,
                cleanup: () => {
                  coreCleanupCalled += 1;
                  realCore.cleanup();
                },
              };
            },
          },
        });

        const out = await driver.executeArm({
          caseId: "u7h-real-hc-launch",
          prompt: "create artifacts/done.txt",
          fixtureRepo: "mini",
          runtime: "pi",
          pinnedModel: "ollamacloud/glm-5.2",
          arm: { id: "edg_off", includeEdgSkill: false },
          repetition: 1,
          orderIndex: 0,
          acceptance: {
            argv: [
              process.execPath,
              "-e",
              'const fs=require("node:fs"); process.exit(fs.readFileSync("artifacts/done.txt","utf8").trim()==="ok"?0:1)',
            ],
            timeoutMs: 5_000,
            expectExitCode: 0,
            expectFiles: ["artifacts/done.txt"],
          },
        });

        try {
          // 1. Real private `hc` core started, rig up launched a real seat, prompt ran, acceptance PASSED!
          expect(out.error).toBeNull();
          expect(out.acceptance.pass, out.acceptance.summary).toBe(true);
          expect(out.acceptance.exitCode).toBe(0);
          expect(observedPrivateSocket).not.toBeNull();
          expect(observedPrivateSession).not.toBeNull();
          expect(observedPrivateSession).not.toBe("default");
          expect(observedPrivateSocket).not.toBe(before.defaultSocketPath);
          expect(socketExistedBeforeCleanup).toBe(true);
          expect(coreCleanupCalled).toBe(1);
          expect(existsSync(observedPrivateSocket!)).toBe(false);

          // 2. Offline fake `pi` emitted zero real model usage rows -> DynamicPrivatePiLedger reports unmeasured (never measured 0).
          const piLedger = new DynamicPrivatePiLedger(ledgerRegistry);
          const measured = await piLedger.measure(out.seat, out.window);
          expect(measured.uncachedInputTokens).toBe("unmeasured");
          expect(measured.outputTokensIncludingReasoning).toBe("unmeasured");
          expect(measured.cacheReadTokens).toBe("unmeasured");
          expect(measured.cacheWriteTokens).toBe("unmeasured");
        } finally {
          await out.dispose?.();
        }
      } finally {
        process.env["PATH"] = origPath;
        rmSync(tmp, { recursive: true, force: true });
      }

      // 3. Live host `herdr-core` PID, holder PID, core ID, and default socket are completely untouched BEFORE vs AFTER.
      const after = await snapshotLiveCore();
      if (before.defaultSocketInode !== null) {
        expect(before.defaultCorePid).toBeGreaterThan(0);
        expect(before.defaultCoreId).not.toBeNull();
      }
      expect(after.defaultCorePid).toBe(before.defaultCorePid);
      expect(after.defaultHolderPid).toBe(before.defaultHolderPid);
      expect(after.defaultCoreId).toBe(before.defaultCoreId);
      expect(after.defaultSocketInode).toBe(before.defaultSocketInode);
      expect(after.defaultSocketMtimeMs).toBe(before.defaultSocketMtimeMs);
    },
    90_000,
  );
});

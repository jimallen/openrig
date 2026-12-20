// workspaces-fuenh: startup wiring census test for seatLoginHomes (SQLite nodes.claude_config_dir,
// Codex per-seat auth.json vs shared CODEX_HOME, archived rig exclusion, unbound seat inclusion, and live probe).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { sessionName } from "../src/domain/session-name.js";
import { createDaemon } from "../src/startup.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { censusTimeout } from "./helpers/wait-timeout.js";

vi.setConfig({ testTimeout: censusTimeout(8_900) });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("seatLoginHomes startup wiring (workspaces-fuenh)", () => {
  it("wires seatLoginHomes over SQLite nodes.claude_config_dir, codexSeatHomePath, live rigs only, and exit-code probe", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "login-wiring-"));
    const fakeHome = path.join(root, "home");
    const openrigHome = path.join(fakeHome, ".openrig");
    const sharedCodex = path.join(fakeHome, ".codex");
    const customClaude = path.join(fakeHome, ".claude-seat");
    const binDir = path.join(root, "bin");
    try {
      fs.mkdirSync(openrigHome, { recursive: true });
      fs.mkdirSync(sharedCodex, { recursive: true });
      fs.mkdirSync(customClaude, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

    // Stub claude binary: default (unset CLAUDE_CONFIG_DIR) exits 0; custom seat home exits 1.
    fs.writeFileSync(
      path.join(binDir, "claude"),
      `#!/bin/sh
if [ "\${CLAUDE_CONFIG_DIR-__UNSET__}" = "__UNSET__" ]; then exit 0; fi
exit 1
`,
      { mode: 0o755 },
    );

    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("OPENRIG_HOME", openrigHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("PATH", `${binDir}:${process.env["PATH"] ?? ""}`);

    const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      const reader = daemon.deps.seatLoginHomes;
      if (!reader) throw new Error("startup did not wire seatLoginHomes");

      const liveRig = daemon.deps.rigRepo.createRig("alpha");
      const archivedRig = daemon.deps.rigRepo.createRig("archived-rig");
      daemon.db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-12-20T00:00:00.000Z", archivedRig.id);

      // Live rig Claude seats: one on default home (running), one on custom home (running), one unbound/never-launched on custom home.
      const defaultNode = daemon.deps.rigRepo.addNode(liveRig.id, logicalId("exec.cos"), { runtime: "claude-code" });
      const defaultSess = daemon.deps.sessionRegistry.registerSession(defaultNode.id, sessionName("exec-cos@alpha"));
      forceSessionStatus(daemon.deps.sessionRegistry, defaultSess.id, "running");

      const customNode = daemon.deps.rigRepo.addNode(liveRig.id, logicalId("build.impl"), {
        runtime: "claude-code",
        claudeConfigDir: customClaude,
      });
      const customSess = daemon.deps.sessionRegistry.registerSession(customNode.id, sessionName("build-impl@alpha"));
      forceSessionStatus(daemon.deps.sessionRegistry, customSess.id, "running");

      // Unbound seat (never launched yet) must still appear in login-homes!
      daemon.deps.rigRepo.addNode(liveRig.id, logicalId("build.arch"), {
        runtime: "claude-code",
        claudeConfigDir: customClaude,
      });

      // Archived rig seat MUST NOT appear.
      daemon.deps.rigRepo.addNode(archivedRig.id, logicalId("exec.cos"), {
        runtime: "claude-code",
        claudeConfigDir: path.join(fakeHome, ".claude-archived"),
      });

      // Codex seats: one using shared home (no own auth.json), one with its own regular auth.json file.
      const codexShared = daemon.deps.rigRepo.addNode(liveRig.id, logicalId("verify.qa"), { runtime: "codex" });
      const codexSharedSess = daemon.deps.sessionRegistry.registerSession(codexShared.id, sessionName("verify-qa@alpha"));
      forceSessionStatus(daemon.deps.sessionRegistry, codexSharedSess.id, "running");

      const codexOwn = daemon.deps.rigRepo.addNode(liveRig.id, logicalId("verify.sec"), { runtime: "codex" });
      const codexOwnSess = daemon.deps.sessionRegistry.registerSession(codexOwn.id, sessionName("verify-sec@alpha"));
      forceSessionStatus(daemon.deps.sessionRegistry, codexOwnSess.id, "running");

      const ownCodexSeatHome = codexSeatHomePath(openrigHome, "verify-sec@alpha");
      fs.mkdirSync(ownCodexSeatHome, { recursive: true });
      fs.writeFileSync(path.join(ownCodexSeatHome, "auth.json"), '{"token":"DO_NOT_READ"}', { mode: 0o600 });

      const claudeReport = await reader.read({ runtime: "claude", probe: true });
      expect(claudeReport.host.homeDir).toBe(fakeHome);
      expect(claudeReport.homes).toEqual([
        {
          home: path.join(fakeHome, ".claude"),
          source: "daemon_default",
          envVar: null,
          envValue: null,
          loginCommand: "claude auth login",
          state: "logged_in",
          seats: [
            { rigName: "alpha", logicalId: logicalId("exec.cos"), sessionName: "exec-cos@alpha", lifecycleState: "running" },
          ],
        },
        {
          home: customClaude,
          source: "seat_home",
          envVar: "CLAUDE_CONFIG_DIR",
          envValue: customClaude,
          loginCommand: `CLAUDE_CONFIG_DIR=${customClaude} claude auth login`,
          state: "not_logged_in",
          seats: [
            { rigName: "alpha", logicalId: logicalId("build.arch"), sessionName: "build-arch@alpha", lifecycleState: "detached" },
            { rigName: "alpha", logicalId: logicalId("build.impl"), sessionName: "build-impl@alpha", lifecycleState: "running" },
          ],
        },
      ]);

      const codexReport = await reader.read({ runtime: "codex", probe: false });
      expect(codexReport.homes).toEqual([
        {
          home: sharedCodex,
          source: "daemon_default",
          envVar: "CODEX_HOME",
          envValue: sharedCodex,
          loginCommand: `CODEX_HOME=${sharedCodex} codex login`,
          seats: [
            { rigName: "alpha", logicalId: logicalId("verify.qa"), sessionName: "verify-qa@alpha", lifecycleState: "running" },
          ],
        },
        {
          home: ownCodexSeatHome,
          source: "seat_home",
          envVar: "CODEX_HOME",
          envValue: ownCodexSeatHome,
          loginCommand: `CODEX_HOME=${ownCodexSeatHome} codex login`,
          seats: [
            { rigName: "alpha", logicalId: logicalId("verify.sec"), sessionName: "verify-sec@alpha", lifecycleState: "running" },
          ],
        },
      ]);
    } finally {
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
    }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_DAEMON_PI_LAUNCH_MODE, resolvePiLaunchMode } from "../src/domain/pi-launch-mode.js";
import { buildPiTuiCommand, piAssetsDir, piRigBodyGuardPath, piTuiBridgeExtensionPath } from "../src/adapters/pi-tui-launch.js";
import { parsePiRunnerState, piSeatPaths, piSidecarAlive } from "../src/adapters/pi-runner-protocol.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

const require = createRequire(import.meta.url);
const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const BRIDGE_PATH = nodePath.join(PACKAGE_DIR, "assets", "plugins", "openrig-core", "pi", "openrig-tui-bridge.cjs");

describe("HarnessTax 3B-tui — Full Interactive Pi TUI launch mode", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it("resolvePiLaunchMode defaults to 'tui' and supports explicit OPENRIG_PI_MODE=rpc/tui override", () => {
    expect(DEFAULT_DAEMON_PI_LAUNCH_MODE).toBe("tui");
    expect(resolvePiLaunchMode()).toBe("tui");
    expect(resolvePiLaunchMode({ env: {} })).toBe("tui");
    expect(resolvePiLaunchMode({ env: { OPENRIG_PI_MODE: "rpc" } })).toBe("rpc");
    expect(resolvePiLaunchMode({ env: { OPENRIG_PI_MODE: "TUI" }, configuredMode: "rpc" })).toBe("tui");
    expect(resolvePiLaunchMode({ configuredMode: "rpc", env: {} })).toBe("rpc");
  });

  it("buildPiTuiCommand launches interactive pi directly (never --mode rpc) with required guard + tui-bridge extensions and fails closed if missing", () => {
    const built = buildPiTuiCommand({
      sessionName: "dev-pi@demo",
      stateRoot: "/state/pi",
      cwd: "/repo",
      model: "anthropic/claude-opus-4-6",
      trust: "approve",
      launchId: "launch-1",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.argv[0]).toBe("pi");
    expect(built.argv).not.toContain("--mode");
    expect(built.argv).not.toContain("rpc");
    expect(built.argv).toContain("--session-dir");
    expect(built.argv).toContain("--name");
    expect(built.argv).toContain("--approve");
    expect(built.argv).toContain("--model");
    expect(built.argv).toContain(piRigBodyGuardPath());
    expect(built.argv).toContain(piTuiBridgeExtensionPath());
    expect(built.envAssignments.OPENRIG_PI_SIDECAR_PATH).toBe(piSeatPaths("/state/pi", "dev-pi@demo").runnerStatePath);
    expect(built.envAssignments.OPENRIG_PI_LAUNCH_ID).toBe("launch-1");

    // Fails closed if openrig-tui-bridge.cjs is absent
    const missing = buildPiTuiCommand({
      sessionName: "dev-pi@demo",
      stateRoot: "/state/pi",
      cwd: "/repo",
      trust: "no-approve",
      launchId: "launch-2",
      exists: (p) => p !== piTuiBridgeExtensionPath(),
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("openrig-tui-bridge");
  });

  it("openrig-tui-bridge.cjs updates runner-state.json across session_start, agent_start, message_end, agent_end, and session_shutdown without seatGate", async () => {
    expect(fs.existsSync(BRIDGE_PATH)).toBe(true);
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-pi-tui-bridge-"));
    dirs.push(tmp);
    const sidecarPath = nodePath.join(tmp, "runner-state.json");
    const sessionFile = nodePath.join(tmp, "sessions", "2026-12-04_abc.jsonl");
    fs.mkdirSync(nodePath.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"sess-1"}\n', "utf8");

    const prevSidecar = process.env.OPENRIG_PI_SIDECAR_PATH;
    const prevLaunch = process.env.OPENRIG_PI_LAUNCH_ID;
    process.env.OPENRIG_PI_SIDECAR_PATH = sidecarPath;
    process.env.OPENRIG_PI_LAUNCH_ID = "tui-launch-42";

    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
      const fakePi = { on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(name, fn) };
      const bridge = require(BRIDGE_PATH) as (pi: typeof fakePi) => void;
      bridge(fakePi);

      const ctx = { sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "sess-1" } };
      await handlers.get("session_start")!({}, ctx);
      const started = parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))!;
      expect(started.ready).toBe(true);
      expect(started.busy).toBe(false);
      expect(started.launchId).toBe("tui-launch-42");
      expect(started.sessionFile).toBe(sessionFile);
      expect(started.sessionId).toBe("sess-1");
      expect(started.seatGate).toBeUndefined();
      expect(piSidecarAlive(started, Date.now())).toBe(true);

      await handlers.get("agent_start")!({}, ctx);
      expect(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))?.busy).toBe(true);

      await handlers.get("message_end")!({ message: { role: "assistant", stopReason: "error", errorMessage: "400 Bad Request: policy violation" } }, ctx);
      await handlers.get("agent_end")!({}, ctx);
      const afterErr = parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))!;
      expect(afterErr.busy).toBe(false);
      expect(afterErr.modelErrorLoop?.reason).toBe("provider-rejected");

      await handlers.get("message_end")!({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }, ctx);
      expect(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))?.modelErrorLoop).toBeUndefined();

      await handlers.get("session_shutdown")!({}, ctx);
      const afterShutdown = parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))!;
      expect(afterShutdown.ready).toBe(false);
      expect(afterShutdown.exited?.code).toBe(0);
    } finally {
      if (prevSidecar === undefined) delete process.env.OPENRIG_PI_SIDECAR_PATH;
      else process.env.OPENRIG_PI_SIDECAR_PATH = prevSidecar;
      if (prevLaunch === undefined) delete process.env.OPENRIG_PI_LAUNCH_ID;
      else process.env.OPENRIG_PI_LAUNCH_ID = prevLaunch;
    }
  });

  it("PiRuntimeAdapter and PiResumeAdapter launch interactive pi directly in launchMode='tui' without seatGate", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-pi-tui-adapter-"));
    dirs.push(tmp);
    const stateRoot = nodePath.join(tmp, "state", "pi");
    const sName = sessionName("dev-pi@demo");
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = nodePath.join(paths.sessionsDir, "2026-12-04_s1.jsonl");
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n', "utf8");

    const commands: string[] = [];
    const tmux = {
      sendShellCommand: vi.fn(async (_sess: string, cmd: string) => {
        commands.push(cmd);
        // Simulate openrig-tui-bridge.cjs marking the sidecar ready
        const pending = parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8"))!;
        expect(pending.seatGate).toBeUndefined();
        fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
          ready: true,
          busy: false,
          launchId: pending.launchId,
          sessionFile,
          sessionId: "s1",
          updatedAt: new Date().toISOString(),
          aliveAt: new Date().toISOString(),
        }));
        return { ok: true };
      }),
    } as unknown as TmuxAdapter;

    const fsOps = {
      readFile: (p: string) => fs.readFileSync(p, "utf8"),
      writeFile: (p: string, c: string) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, c, "utf8"); },
      exists: (p: string) => fs.existsSync(p),
      mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    };

    const adapter = new PiRuntimeAdapter({
      tmux,
      fsOps,
      stateRoot,
      runnerEntryPath: "/unused/pi-runner.js",
      launchMode: "tui",
      tuiAssetsDir: piAssetsDir(),
      newLaunchId: () => "launch-tui-1",
    });

    const binding: NodeBinding = {
      nodeId: nodeId("n-pi"),
      rigId: rigId("r-pi"),
      logicalId: logicalId("dev.pi"),
      runtime: "pi",
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: tmp,
    };

    const launchRes = await adapter.launchHarness(binding, {});
    expect(launchRes.ok).toBe(true);
    if (launchRes.ok) expect(launchRes.resumeToken).toBe(sessionFile);
    expect(commands[0]).not.toContain("pi-runner");
    expect(commands[0]).not.toContain("--mode");
    expect(commands[0]).toContain("openrig-tui-bridge.cjs");
    expect(commands[0]).toContain("rig-body-guard.cjs");

    const readiness = await adapter.sendReadiness({ sessionName: sName, nodeId: binding.nodeId });
    expect(readiness?.state).toBe("idle");
    expect(adapter.readLiveIdentity(sName)?.sessionFile).toBe(sessionFile);

    const resume = new PiResumeAdapter(tmux, fsOps, { stateRoot, runnerEntryPath: "/unused/pi-runner.js" }, {
      launchMode: "tui",
      tuiAssetsDir: piAssetsDir(),
      newLaunchId: () => "resume-tui-1",
    });
    const resumeRes = await resume.resume(sName, "pi_session_file", sessionFile, tmp);
    expect(resumeRes.ok).toBe(true);
    expect(commands[1]).toContain("--session");
    expect(commands[1]).toContain(sessionFile);
    expect(commands[1]).not.toContain("pi-runner");
  });
});

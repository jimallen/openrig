import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import nodePath from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { Hono } from "hono";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_DAEMON_PI_LAUNCH_MODE, resolvePiLaunchMode } from "../src/domain/provider/pi/pi-launch-mode.js";
import { buildPiTuiChildPlan, piAssetsDir, piRigBodyGuardPath, piTuiBridgeExtensionPath } from "../src/adapters/pi-tui-launch.js";
import { PI_CREDENTIAL_TABLE_PI_VERSIONS } from "../src/adapters/pi-readiness.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import {
  createPiTuiActivitySyncState,
  createPiTuiUsageSyncState,
  piTuiActivityLogPath,
  startPiTuiActivityRelay,
  syncPiTuiActivityLog,
  syncPiTuiUsageFacts,
} from "../src/adapters/pi-tui-runner.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { activityRoutes } from "../src/routes/activity.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { parsePiRunnerState, piSeatPaths, piSidecarAlive, PI_RUNNER_EXIT_MARKER } from "../src/adapters/pi-runner-protocol.js";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { SEAT_GATE_VERSION } from "../src/domain/seat-gate-marker.js";
import { gateLogInFlight, gateLogRecord, SeatGateStore, seatGateLogPath } from "../src/adapters/seat-gate-store.js";
import { nodeId } from "../src/domain/node-id.js";

function unsanitizedExprParts(expr: ts.Expression, sf: ts.SourceFile): string[] {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return unsanitizedExprParts(expr.expression, sf);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [];
  if (ts.isCallExpression(expr) && expr.expression.getText(sf) === "sanitizeForPane") return [];
  if (ts.isTemplateExpression(expr)) return expr.templateSpans.flatMap((span) => unsanitizedExprParts(span.expression, sf));
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) return [...unsanitizedExprParts(expr.left, sf), ...unsanitizedExprParts(expr.right, sf)];
  if (ts.isConditionalExpression(expr)) return [...unsanitizedExprParts(expr.whenTrue, sf), ...unsanitizedExprParts(expr.whenFalse, sf)];
  return [expr.getText(sf)];
}
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { must } from "./helpers/must.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const BRIDGE_PATH = nodePath.join(PACKAGE_DIR, "assets", "plugins", "openrig-core", "pi", "openrig-tui-bridge.mjs");
const TUI_RUNNER_SRC = nodePath.join(PACKAGE_DIR, "src", "adapters", "pi-tui-runner.ts");
const TUI_RUNNER_DIST = nodePath.join(PACKAGE_DIR, "dist", "adapters", "pi-tui-runner.js");

describe("HarnessTax U7b — Opt-in Full Interactive Pi TUI wrapper (security, seat-gate, usage, pane-writes)", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it("default stays 'rpc' and interactive TUI is strictly opt-in via OPENRIG_PI_MODE=tui", () => {
    expect(DEFAULT_DAEMON_PI_LAUNCH_MODE).toBe("rpc");
    expect(resolvePiLaunchMode()).toBe("rpc");
    expect(resolvePiLaunchMode({ env: {} })).toBe("rpc");
    expect(resolvePiLaunchMode({ env: { OPENRIG_PI_MODE: "rpc" } })).toBe("rpc");
    expect(resolvePiLaunchMode({ env: { OPENRIG_PI_MODE: "TUI" }, configuredMode: "rpc" })).toBe("tui");
    expect(resolvePiLaunchMode({ configuredMode: "tui", env: {} })).toBe("tui");
  });

  it("buildPiTuiChildPlan builds deny-by-default child env via buildPiChildEnv and fails closed on missing required extensions", () => {
    const built = buildPiTuiChildPlan({
      sessionName: "dev-pi@demo",
      stateRoot: "/state/pi",
      cwd: "/repo",
      model: "openrouter/anthropic/claude-opus-4-6",
      trust: "approve",
      launchId: "launch-1",
      sourceEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/op",
        OPENROUTER_API_KEY: "sk-or-test-secret",
        AMBIENT_PANE_SECRET: "must-never-leak",
        ZAI_API_KEY: "other-provider-must-not-leak",
      },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.argv).not.toContain("--mode");
    expect(built.argv).not.toContain("rpc");
    expect(built.argv).toContain("--session-dir");
    expect(built.argv).toContain("--name");
    expect(built.argv).toContain("--approve");
    expect(built.argv).toContain("--model");
    expect(built.argv).toContain(piRigBodyGuardPath());
    expect(built.argv).toContain(piTuiBridgeExtensionPath());
    // Deny-by-default env: declared provider key passes, ambient/other-provider keys blocked!
    expect(built.env["OPENROUTER_API_KEY"]).toBe("sk-or-test-secret");
    expect(built.env["AMBIENT_PANE_SECRET"]).toBeUndefined();
    expect(built.env["ZAI_API_KEY"]).toBeUndefined();
    expect(built.env["OPENRIG_PI_SIDECAR_PATH"]).toBe(piSeatPaths("/state/pi", "dev-pi@demo").runnerStatePath);
    expect(built.env["OPENRIG_PI_SEAT_ROOT"]).toBe(piSeatPaths("/state/pi", "dev-pi@demo").seatRoot);

    const missing = buildPiTuiChildPlan({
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

  it("AST pane-writes census: every console/stream write in pi-tui-runner.ts passes through sanitizeForPane", () => {
    const source = fs.readFileSync(TUI_RUNNER_SRC, "utf8");
    const sf = ts.createSourceFile("pi-tui-runner.ts", source, ts.ScriptTarget.Latest, true);
    const writes: { line: number; callee: string; unsanitized: string[] }[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        if (/^console\.(log|error|warn|info|debug|trace)$/.test(callee) || /^process\.(stdout|stderr)\.write$/.test(callee)) {
          const unsanitized = node.arguments.flatMap((a) => unsanitizedExprParts(a, sf));
          writes.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, callee, unsanitized });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(writes.length).toBeGreaterThanOrEqual(5);
    expect(writes.filter((w) => w.unsanitized.length > 0)).toEqual([]);
  });

  it("openrig-tui-bridge.mjs enforces full S2 seat-gate parity (seatGate=1, duplicate drop, intent->seen) and sidecar lifecycle", async () => {
    expect(fs.existsSync(BRIDGE_PATH)).toBe(true);
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-pi-tui-bridge-"));
    dirs.push(tmp);
    const sidecarPath = nodePath.join(tmp, "runner-state.json");
    const sessionFile = nodePath.join(tmp, "sessions", "2026-12-04_abc.jsonl");
    const gateLog = seatGateLogPath(tmp);
    fs.mkdirSync(nodePath.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"sess-1"}\n', "utf8");

    const prevSidecar = process.env["OPENRIG_PI_SIDECAR_PATH"];
    const prevLaunch = process.env["OPENRIG_PI_LAUNCH_ID"];
    const prevSeatRoot = process.env["OPENRIG_PI_SEAT_ROOT"];
    process.env["OPENRIG_PI_SIDECAR_PATH"] = sidecarPath;
    process.env["OPENRIG_PI_LAUNCH_ID"] = "tui-launch-42";
    process.env["OPENRIG_PI_SEAT_ROOT"] = tmp;

    try {
      const handlers: Map<string, (event: unknown, ctx: unknown) => unknown> = new Map();
      const fakePi = { on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn) };
      const mod = await import(pathToFileURL(BRIDGE_PATH).href) as { default: (pi: typeof fakePi) => void };
      mod.default(fakePi);

      const ctx = { sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "sess-1" } };
      await must(handlers.get("session_start"))({}, ctx);
      const started = must(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8")));
      expect(started.ready).toBe(true);
      expect(started.busy).toBe(false);
      expect(started.launchId).toBe("tui-launch-42");
      expect(started.sessionFile).toBe(sessionFile);
      expect(started.sessionId).toBe("sess-1");
      expect(started.seatGate).toBe(SEAT_GATE_VERSION);
      expect(piSidecarAlive(started, Date.now())).toBe(true);

      // Seat gate: marked `rig send` input is admitted (markers stripped, intent fsync'd)
      const marker = { id: "msg-42", nonce: "0123456789abcdef" };
      const markedText = `Please review PR 7\n[openrig-msg ${marker.id}:${marker.nonce}]`;
      const firstInput = must(handlers.get("input"))({ text: markedText }, ctx);
      expect(firstInput).toEqual({ action: "transform", text: "Please review PR 7" });
      expect(gateLogInFlight(fs.readFileSync(gateLog, "utf8"), marker)).toBe(true);

      // Seat gate: duplicate resend while in-flight is dropped!
      const dupInFlight = must(handlers.get("input"))({ text: markedText }, ctx);
      expect(dupInFlight).toEqual({ action: "handled" });

      // Seat gate: user message_start settles `seen` in seat-gate.log
      must(handlers.get("message_start"))({ message: { role: "user", content: "Please review PR 7" } }, ctx);
      expect(gateLogInFlight(fs.readFileSync(gateLog, "utf8"), marker)).toBe(false);
      expect(gateLogRecord(fs.readFileSync(gateLog, "utf8"), marker)).not.toBeNull();

      // Seat gate: duplicate resend after `seen` is also dropped!
      const dupAfterSeen = must(handlers.get("input"))({ text: markedText }, ctx);
      expect(dupAfterSeen).toEqual({ action: "handled" });

      await must(handlers.get("agent_start"))({}, ctx);
      expect(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))?.busy).toBe(true);

      await must(handlers.get("message_end"))({ message: { role: "assistant", stopReason: "error", errorMessage: "400 Bad Request: policy violation" } }, ctx);
      await must(handlers.get("agent_end"))({}, ctx);
      const afterErr = must(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8")));
      expect(afterErr.busy).toBe(false);
      expect(afterErr.seatGate).toBe(SEAT_GATE_VERSION);
      expect(afterErr.modelErrorLoop?.reason).toBe("provider-rejected");

      await must(handlers.get("message_end"))({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }, ctx);
      expect(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8"))?.modelErrorLoop).toBeUndefined();

      await must(handlers.get("session_shutdown"))({}, ctx);
      const afterShutdown = must(parsePiRunnerState(fs.readFileSync(sidecarPath, "utf8")));
      expect(afterShutdown.ready).toBe(false);
      expect(afterShutdown.seatGate).toBe(SEAT_GATE_VERSION);
      expect(afterShutdown.exited?.code).toBe(0);
    } finally {
      if (prevSidecar === undefined) delete process.env["OPENRIG_PI_SIDECAR_PATH"];
      else process.env["OPENRIG_PI_SIDECAR_PATH"] = prevSidecar;
      if (prevLaunch === undefined) delete process.env["OPENRIG_PI_LAUNCH_ID"];
      else process.env["OPENRIG_PI_LAUNCH_ID"] = prevLaunch;
      if (prevSeatRoot === undefined) delete process.env["OPENRIG_PI_SEAT_ROOT"];
      else process.env["OPENRIG_PI_SEAT_ROOT"] = prevSeatRoot;
    }
  });

  it("real pi-tui-runner process strips ambient env, passes provider key inside wrapper only, reconciles seat-gate, and sanitizes hostile CSI errors", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7b-proc-"));
    dirs.push(root);
    const bin = nodePath.join(root, "bin");
    fs.mkdirSync(bin);
    const observedPath = nodePath.join(root, "observed.json");
    fs.writeFileSync(
      nodePath.join(bin, "pi"),
      `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\nprocess.exit(0);\n`,
      { mode: 0o700 },
    );

    const stateRoot = nodePath.join(root, "state");
    const paths = piSeatPaths(stateRoot, "tui@demo");
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    // Seed an open crash intent in seat-gate.log to verify startup reconciliation!
    const gate = SeatGateStore.open(seatGateLogPath(paths.seatRoot), systemClock);
    const orphanMarker = { id: "orphan-1", nonce: "abcdef0123456789" };
    gate.admit([orphanMarker], "orphaned prompt", null);
    expect(gateLogInFlight(fs.readFileSync(seatGateLogPath(paths.seatRoot), "utf8"), orphanMarker)).toBe(true);

    const env = {
      PATH: `${bin}${nodePath.delimiter}${nodePath.dirname(process.execPath)}${nodePath.delimiter}/usr/bin${nodePath.delimiter}/bin`,
      HOME: root,
      TMPDIR: root,
      OPENRIG_HOME: nodePath.join(root, "home"),
      OPENROUTER_API_KEY: "sk-or-inside-wrapper-only",
      AMBIENT_LEAK: "must-not-reach-pi-child",
      TSX_DISABLE_CACHE: "1",
    };
    const child = spawn(
      process.execPath,
      [
        TUI_RUNNER_DIST,
        "--session-name", "tui@demo",
        "--state-root", stateRoot,
        "--cwd", root,
        "--launch-id", "tui-proc-1",
        "--model", "openrouter/anthropic/claude-opus-4-6",
        "--approve",
      ],
      { cwd: PACKAGE_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const exited = await new Promise<number | null>((resolve) => {
      child.on("exit", (code) => { resolve(code); });
      setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 60_000);
    });
    expect(exited).toBe(0);

    const observed = JSON.parse(fs.readFileSync(observedPath, "utf8")) as { argv: string[]; env: Record<string, string> };
    expect(observed.argv).not.toContain("--mode");
    expect(observed.argv).toContain(piRigBodyGuardPath());
    expect(observed.argv).toContain(piTuiBridgeExtensionPath());
    expect(observed.env["OPENROUTER_API_KEY"]).toBe("sk-or-inside-wrapper-only");
    expect(observed.env["AMBIENT_LEAK"]).toBeUndefined();
    // Crash reconciliation cleared the orphan in-flight intent!
    expect(gateLogInFlight(fs.readFileSync(seatGateLogPath(paths.seatRoot), "utf8"), orphanMarker)).toBe(false);

    // Measure hostile CSI error sanitization on stderr when given a hostile unknown flag
    const hostileOut: string[] = [];
    const hostile = spawn(
      process.execPath,
      [TUI_RUNNER_DIST, "--unknown-\x1b[999;1H-csi"],
      { cwd: PACKAGE_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    hostile.stdout.on("data", (d: Buffer) => hostileOut.push(d.toString("utf8")));
    hostile.stderr.on("data", (d: Buffer) => hostileOut.push(d.toString("utf8")));
    const hostileCode = await new Promise<number | null>((resolve) => {
      hostile.on("exit", (code) => { resolve(code); });
      setTimeout(() => { hostile.kill("SIGKILL"); resolve(null); }, 30_000);
    });
    expect(hostileCode).toBe(2);
    const rendered = hostileOut.join("");
    expect(rendered).toContain("[pi-runner] ERROR");
    expect(rendered).not.toContain("\x1b[999;1H");
  }, 120_000);

  it("syncPiTuiUsageFacts extracts persisted JSONL usage facts and posts them to /api/activity/pi-usage without duplicates", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7b-usage-"));
    dirs.push(tmp);
    const sessionFile = nodePath.join(tmp, "sess.jsonl");
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ type: "session", version: 3, id: "pi-sess-1", timestamp: "2026-12-04T10:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "entry-1",
        parentId: null,
        timestamp: "2026-12-04T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "google",
          model: "gemini-4-neon",
          stopReason: "stop",
          usage: { input: 1200, output: 300, cacheRead: 100, cacheWrite: 0, cost: { total: 0.012 } },
        },
      }),
    ].join("\n") + "\n", "utf8");

    const postedPayloads: Record<string, unknown>[] = [];
    const fakeFetch: typeof fetch = (_url, init) => {
      const bodyText = typeof init?.body === "string" ? init.body : "{}";
      postedPayloads.push(JSON.parse(bodyText) as Record<string, unknown>);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, rejected: 2 }), { status: 200 }));
    };
    const postedIds: Set<string> = new Set();
    const usageLogs: string[] = [];
    const first = await syncPiTuiUsageFacts({
      sessionFile,
      sessionName: "arch@openrig",
      nodeId: "n-arch",
      generation: "gen-42",
      piSessionId: "pi-sess-1",
      postedIds,
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: fakeFetch,
      logLine: (line) => { usageLogs.push(line); },
    });
    expect(first).toBe(1);
    expect(usageLogs).toEqual(["[pi-tui-runner] usage facts rejected by the daemon: code=usage_fact_rejected count=2"]);
    expect(postedPayloads).toHaveLength(1);
    expect(postedPayloads[0]).toMatchObject({
      sessionName: "arch@openrig",
      generation: "gen-42",
      piSessionId: "pi-sess-1",
      malformed: 0,
      forked: false,
    });

    // Second pass skips already-posted entryId
    const second = await syncPiTuiUsageFacts({
      sessionFile,
      sessionName: "arch@openrig",
      nodeId: "n-arch",
      generation: "gen-42",
      piSessionId: "pi-sess-1",
      postedIds,
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: fakeFetch,
    });
    expect(second).toBe(0);
    expect(postedPayloads).toHaveLength(1);

    const cleanLogs: string[] = [];
    const clean = await syncPiTuiUsageFacts({
      sessionFile,
      sessionName: "arch@openrig",
      piSessionId: "pi-sess-1",
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: () => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
      logLine: (line) => { cleanLogs.push(line); },
    });
    expect(clean).toBe(1);
    expect(cleanLogs).toEqual([]);
  });

  it("U-1 parity: syncPiTuiUsageFacts re-sends unknown-origin facts, gives up on HTTP 413, reports malformed counts, and wires openRouterCharge", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7b-u1-"));
    dirs.push(tmp);

    // 1. Unknown origin (no valid session header) -> NOT marked posted so later refresh re-sends!
    const unknownFile = nodePath.join(tmp, "unknown.jsonl");
    fs.writeFileSync(unknownFile, [
      JSON.stringify({ type: "not_a_header" }),
      JSON.stringify({
        type: "message",
        id: "unk-1",
        timestamp: "2026-12-04T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "openrouter",
          model: "anthropic/claude-opus-4-6",
          stopReason: "stop",
          responseId: "gen-or-1",
          usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
        },
      }),
      "{broken-json-line",
    ].join("\n") + "\n", "utf8");

    const payloads: Record<string, unknown>[] = [];
    const chargeCalls: { piSessionId: string; count: number; charged: ReadonlySet<string> }[] = [];
    const okFetch: typeof fetch = (_url, init) => {
      payloads.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, charged: [] }), { status: 200 }));
    };
    const syncState = createPiTuiUsageSyncState();
    await syncPiTuiUsageFacts({
      sessionFile: unknownFile,
      sessionName: "arch@openrig",
      generation: "gen-99",
      piSessionId: "pi-unk",
      syncState,
      openRouterCharge: true,
      enqueueChargeLookups: (piSessionId, items, charged) => {
        chargeCalls.push({ piSessionId, count: items.length, charged });
      },
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: okFetch,
      logLine: () => undefined,
    });
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      generation: "gen-99",
      malformed: 1,
      wantCharged: true,
    });
    expect(chargeCalls).toHaveLength(1);
    expect(chargeCalls[0]?.count).toBe(1);
    expect(syncState.postedIds.has("unk-1")).toBe(false);

    // Second pass re-sends unknown-origin fact until origin settles!
    await syncPiTuiUsageFacts({
      sessionFile: unknownFile,
      sessionName: "arch@openrig",
      generation: "gen-99",
      piSessionId: "pi-unk",
      syncState,
      openRouterCharge: true,
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: okFetch,
      logLine: () => undefined,
    });
    expect(payloads).toHaveLength(2);

    // 2. HTTP 413 refusal -> chunk is marked given-up and NEVER retried forever!
    const refusedFile = nodePath.join(tmp, "refused.jsonl");
    fs.writeFileSync(refusedFile, [
      JSON.stringify({ type: "session", version: 3, id: "pi-413", timestamp: "2026-12-04T10:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "big-1",
        timestamp: "2026-12-04T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "google",
          model: "gemini-4-neon",
          stopReason: "stop",
          usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
        },
      }),
    ].join("\n") + "\n", "utf8");
    const logs: string[] = [];
    let calls413 = 0;
    const fetch413: typeof fetch = () => {
      calls413 += 1;
      return Promise.resolve(new Response(JSON.stringify({ code: "usage_body_too_large" }), { status: 413 }));
    };
    const state413 = createPiTuiUsageSyncState();
    await syncPiTuiUsageFacts({
      sessionFile: refusedFile,
      sessionName: "arch@openrig",
      piSessionId: "pi-413",
      syncState: state413,
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: fetch413,
      logLine: (l) => logs.push(l),
    });
    await syncPiTuiUsageFacts({
      sessionFile: refusedFile,
      sessionName: "arch@openrig",
      piSessionId: "pi-413",
      syncState: state413,
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: fetch413,
      logLine: (l) => logs.push(l),
    });
    expect(calls413).toBe(1);
    expect(logs.join("\n")).toContain("usage_body_too_large");

    // 3. Malformed-only session (0 valid facts, 1 malformed line) still reports malformed count!
    const malformedOnlyFile = nodePath.join(tmp, "malformed-only.jsonl");
    fs.writeFileSync(malformedOnlyFile, [
      JSON.stringify({ type: "session", version: 3, id: "pi-m", timestamp: "2026-12-04T10:00:00.000Z" }),
      "{not-json",
    ].join("\n") + "\n", "utf8");
    const mPayloads: Record<string, unknown>[] = [];
    const mState = createPiTuiUsageSyncState();
    await syncPiTuiUsageFacts({
      sessionFile: malformedOnlyFile,
      sessionName: "arch@openrig",
      piSessionId: "pi-m",
      syncState: mState,
      postUrl: "http://127.0.0.1:7433/api/activity/pi-usage",
      fetchFn: (_url, init) => {
        mPayloads.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      },
      logLine: () => undefined,
    });
    expect(mPayloads).toHaveLength(1);
    expect(mPayloads[0]).toMatchObject({ facts: [], malformed: 1 });
  });

  it("credential launch gate refuses interactive Pi TUI launch (exit 78) when provider has no credential, never spawning pi", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7b-credgate-"));
    dirs.push(tmp);
    const stateRoot = nodePath.join(tmp, "state", "pi");
    const fakeBin = nodePath.join(tmp, "bin");
    const spawnMarker = nodePath.join(tmp, "pi-was-spawned");
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakePi = nodePath.join(fakeBin, "pi");
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(PI_CREDENTIAL_TABLE_PI_VERSIONS.at(-1))}); process.exit(0); }\nrequire("node:fs").writeFileSync(${JSON.stringify(spawnMarker)}, "spawned");\n`,
      { mode: 0o755 },
    );
    const sName = "credgate@demo";
    const paths = piSeatPaths(stateRoot, sName);
    const cleanEnv: Record<string, string | undefined> = {
      PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
      HOME: tmp,
      TERM: "xterm-256color",
    };
    const out: string[] = [];
    const child = spawn(
      process.execPath,
      [
        TUI_RUNNER_DIST,
        "--session-name", sName,
        "--state-root", stateRoot,
        "--cwd", tmp,
        "--launch-id", "cg-1",
        "--model", "openrouter/anthropic/claude-opus-4-6",
        "--approve",
        "--assets-dir", piAssetsDir(),
      ],
      { cwd: PACKAGE_DIR, env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    const code = await new Promise<number | null>((resolve) => {
      child.on("exit", (c) => { resolve(c); });
      setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 30_000);
    });
    expect(code).toBe(78);
    expect(fs.existsSync(spawnMarker)).toBe(false);
    expect(out.join("")).toContain("[pi-runner] ERROR launch:");
    const sidecar = parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8"));
    expect(sidecar?.exited?.code).toBe(78);
  }, 60_000);

  it.each(["1.8.0-rc.1", "9.9.9"])("workspaces-3pjo: an unmeasured Pi version %s (a pre-release of measured 1.8.0: review F1; a plainly unmeasured release: review N3) is exempt from the credential refusal and the TUI runner says so before spawning pi (parity with pi-runner)", async (version) => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-3pjo-exempt-"));
    dirs.push(tmp);
    const stateRoot = nodePath.join(tmp, "state", "pi");
    const fakeBin = nodePath.join(tmp, "bin");
    const spawnMarker = nodePath.join(tmp, "pi-was-spawned");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      nodePath.join(fakeBin, "pi"),
      `#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log(${JSON.stringify(version)}); process.exit(0); }\nrequire("node:fs").writeFileSync(${JSON.stringify(spawnMarker)}, "spawned");\n`,
      { mode: 0o755 },
    );
    const sName = "credexempt@demo";
    const cleanEnv: Record<string, string | undefined> = { PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`, HOME: tmp, TERM: "xterm-256color" };
    const out: string[] = [];
    const child = spawn(
      process.execPath,
      [TUI_RUNNER_DIST, "--session-name", sName, "--state-root", stateRoot, "--cwd", tmp, "--launch-id", "ce-1",
        "--model", "openrouter/anthropic/claude-opus-4-6", "--approve", "--assets-dir", piAssetsDir()],
      { cwd: PACKAGE_DIR, env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    const bound = waitBound(30_000);
    while (!fs.existsSync(spawnMarker) && child.exitCode === null) {
      if (bound.expired()) { child.kill("SIGKILL"); throw waitTimedOut("the TUI runner neither spawned pi nor exited", bound, out.join("")); }
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill("SIGKILL");
    const text = out.join("");
    expect(text).not.toContain("[pi-runner] ERROR launch:");
    expect(text).toMatch(new RegExp(`\\[pi-tui-runner\\] seat ${sName}: .*this seat's Pi is ${version.replaceAll(".", "\\.")}, so the launch is not refused`));
    expect(fs.existsSync(spawnMarker), "the launch continued to pi").toBe(true);
  }, 120_000);

  it("openrig-tui-bridge fails closed ({ action: 'handled' }) when seat-gate.log faults", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7b-failclosed-"));
    dirs.push(tmp);
    const sidecarPath = nodePath.join(tmp, "runner-state.json");
    // Sabotage seat-gate.log by making it a directory so fs.readFileSync throws EISDIR
    fs.mkdirSync(nodePath.join(tmp, "seat-gate.log"), { recursive: true });
    const prevSidecar = process.env["OPENRIG_PI_SIDECAR_PATH"];
    const prevSeatRoot = process.env["OPENRIG_PI_SEAT_ROOT"];
    process.env["OPENRIG_PI_SIDECAR_PATH"] = sidecarPath;
    process.env["OPENRIG_PI_SEAT_ROOT"] = tmp;
    try {
      const handlers: Map<string, (ev: unknown, ctx?: unknown) => unknown> = new Map();
      const mod = await import(pathToFileURL(BRIDGE_PATH).href) as {
        default: (pi: { on: (name: string, fn: (ev: unknown, ctx?: unknown) => unknown) => void }) => void;
      };
      mod.default({ on: (name, fn) => { handlers.set(name, fn); } });
      const res = handlers.get("input")?.({ text: "Deliver me\n[openrig-msg m-fc:abcdef1234567890]" }, {});
      expect(res).toEqual({ action: "handled" });
    } finally {
      if (prevSidecar === undefined) delete process.env["OPENRIG_PI_SIDECAR_PATH"];
      else process.env["OPENRIG_PI_SIDECAR_PATH"] = prevSidecar;
      if (prevSeatRoot === undefined) delete process.env["OPENRIG_PI_SEAT_ROOT"];
      else process.env["OPENRIG_PI_SEAT_ROOT"] = prevSeatRoot;
    }
  });

  it("D1 pin: default PiRuntimeAdapter (no launchMode) stays on rpc and launches pi-runner.js, not pi-tui-runner.js", async () => {
    expect(DEFAULT_DAEMON_PI_LAUNCH_MODE).toBe("rpc");
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-u7b-default-rpc-"));
    dirs.push(tmp);
    const stateRoot = nodePath.join(tmp, "state", "pi");
    const sName = sessionName("dev-default@demo");
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = nodePath.join(paths.sessionsDir, "2026-12-04_rpc.jsonl");
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"rpc-1"}\n', "utf8");

    const commands: string[] = [];
    const tmux = mockTmuxAdapter();
    tmux.sendShellCommand = vi.fn((_sess: string, cmd: string) => {
      commands.push(cmd);
      const pending = must(parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8")));
      fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
        ready: true,
        busy: false,
        seatGate: SEAT_GATE_VERSION,
        launchId: pending.launchId,
        sessionFile,
        sessionId: "rpc-1",
        updatedAt: new Date().toISOString(),
        aliveAt: new Date().toISOString(),
      }));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = new PiRuntimeAdapter({
      tmux,
      stateRoot,
      runnerEntryPath: "/dist/adapters/pi-runner.js",
      clock: systemClock,
      fsOps: {
        readFile: (p) => fs.readFileSync(p, "utf8"),
        writeFile: (p, c) => { fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, c, "utf8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
      },
    });
    const binding: NodeBinding = {
      id: "b-rpc",
      nodeId: nodeId("n-rpc"),
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
      cwd: tmp,
    };
    const res = await adapter.launchHarness(binding, { name: sName });
    expect(res.ok).toBe(true);
    expect(commands[0]).toContain("/dist/adapters/pi-runner.js");
    expect(commands[0]).not.toContain("pi-tui-runner.js");
  });

  it("PiRuntimeAdapter and PiResumeAdapter in launchMode='tui' launch pi-tui-runner with seatGate=1 and ZERO provider keys on command line", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-pi-tui-adapter-"));
    dirs.push(tmp);
    const stateRoot = nodePath.join(tmp, "state", "pi");
    const sName = sessionName("dev-pi@demo");
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = nodePath.join(paths.sessionsDir, "2026-12-04_s1.jsonl");
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n', "utf8");

    const prevKey = process.env["OPENROUTER_API_KEY"];
    process.env["OPENROUTER_API_KEY"] = "sk-or-top-secret-never-on-cmdline";
    try {
      const commands: string[] = [];
      const tmux = mockTmuxAdapter();
      tmux.sendShellCommand = vi.fn((_sess: string, cmd: string) => {
        commands.push(cmd);
        const pending = must(parsePiRunnerState(fs.readFileSync(paths.runnerStatePath, "utf8")));
        expect(pending.seatGate).toBe(SEAT_GATE_VERSION);
        fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
          ready: true,
          busy: false,
          seatGate: SEAT_GATE_VERSION,
          launchId: pending.launchId,
          sessionFile,
          sessionId: "s1",
          updatedAt: new Date().toISOString(),
          aliveAt: new Date().toISOString(),
        }));
        return Promise.resolve({ ok: true as const });
      });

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
        runnerEntryPath: "/dist/adapters/pi-runner.js",
        launchMode: "tui",
        clock: systemClock,
        tuiAssetsDir: piAssetsDir(),
        newLaunchId: () => "launch-tui-1",
      });

      const binding: NodeBinding = {
        id: "b-pi",
        nodeId: nodeId("n-pi"),
        tmuxSession: sName,
        tmuxWindow: null,
        tmuxPane: null,
        updatedAt: timeTextOf("2026-12-04T00:00:00Z"),
        cwd: tmp,
        model: "openrouter/anthropic/claude-opus-4-6",
      };

      const launchRes = await adapter.launchHarness(binding, { name: sName });
      expect(launchRes.ok).toBe(true);
      if (launchRes.ok) expect(launchRes.resumeToken).toBe(sessionFile);
      expect(commands[0]).toContain("pi-tui-runner.js");
      expect(commands[0]).not.toContain("sk-or-top-secret-never-on-cmdline");
      expect(commands[0]).not.toContain("OPENROUTER_API_KEY");

      const readiness = await adapter.sendReadiness({ sessionName: sName, nodeId: binding.nodeId });
      expect(readiness?.state).toBe("idle");
      expect(adapter.readLiveIdentity(sName)?.sessionFile).toBe(sessionFile);

      const resume = new PiResumeAdapter(tmux, fsOps, { stateRoot, runnerEntryPath: "/dist/adapters/pi-runner.js" }, {
        launchMode: "tui",
        tuiAssetsDir: piAssetsDir(),
        newLaunchId: () => "resume-tui-1",
      });
      const resumeRes = await resume.resume(sName, "pi_session_file", sessionFile, tmp, "openrouter/anthropic/claude-opus-4-6");
      expect(resumeRes.ok).toBe(true);
      expect(commands[1]).toContain("pi-tui-runner.js");
      expect(commands[1]).toContain("--session");
      expect(commands[1]).toContain(sessionFile);
      expect(commands[1]).not.toContain("sk-or-top-secret-never-on-cmdline");
    } finally {
      if (prevKey === undefined) delete process.env["OPENROUTER_API_KEY"];
      else process.env["OPENROUTER_API_KEY"] = prevKey;
    }
  });

  it("workspaces-l61g: exited pi-tui-runner emits [pi-runner] EXITED so checkReady and native-resume-probe detect exit when the sidecar is unreadable", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-l61g-exit-"));
    dirs.push(root);
    const bin = nodePath.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      nodePath.join(bin, "pi"),
      `#!${process.execPath}\nprocess.exit(1);\n`,
      { mode: 0o700 },
    );
    const stateRoot = nodePath.join(root, "state");
    const sName = sessionName("tui-exit@demo");
    const paths = piSeatPaths(stateRoot, sName);
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    const env = {
      PATH: `${bin}${nodePath.delimiter}${nodePath.dirname(process.execPath)}${nodePath.delimiter}/usr/bin${nodePath.delimiter}/bin`,
      HOME: root,
      TMPDIR: root,
      OPENRIG_HOME: nodePath.join(root, "home"),
      OPENROUTER_API_KEY: "sk-or-l61g-test",
      TSX_DISABLE_CACHE: "1",
    };
    const out: string[] = [];
    const child = spawn(
      process.execPath,
      [
        TUI_RUNNER_DIST,
        "--session-name", sName,
        "--state-root", stateRoot,
        "--cwd", root,
        "--launch-id", "tui-exit-1",
        "--model", "openrouter/anthropic/claude-opus-4-6",
        "--approve",
      ],
      { cwd: PACKAGE_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    const code = await new Promise<number | null>((resolve) => {
      child.on("exit", (c) => { resolve(c); });
      setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 30_000);
    });
    expect(code).toBe(1);
    const paneContent = out.join("");
    expect(paneContent).toContain(`${PI_RUNNER_EXIT_MARKER} pi exited (code 1)`);

    // Corrupt the sidecar so both readiness and native-resume-probe must rely on the pane fallback.
    fs.writeFileSync(paths.runnerStatePath, "{corrupt", "utf8");
    const tmux = mockTmuxAdapter();
    tmux.hasSession = vi.fn(() => Promise.resolve(true));
    tmux.getPaneCommand = vi.fn(() => Promise.resolve("node"));
    tmux.capturePaneContent = vi.fn(() => Promise.resolve(paneContent));
    const adapter = new PiRuntimeAdapter({
      tmux,
      stateRoot,
      runnerEntryPath: "/dist/adapters/pi-runner.js",
      launchMode: "tui",
      clock: systemClock,
      fsOps: {
        readFile: (p) => fs.readFileSync(p, "utf8"),
        writeFile: (p, c) => { fs.writeFileSync(p, c, "utf8"); },
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
      },
    });
    const binding: NodeBinding = {
      id: "b-l61g",
      nodeId: nodeId("n-l61g"),
      tmuxSession: sName,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-12-06T00:00:00Z"),
      cwd: root,
    };
    expect(await adapter.checkReady(binding)).toMatchObject({ ready: false, code: "runner_exited" });
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent, piResumeIdentityVerified: false })).toMatchObject({
      status: "failed",
      code: "runner_exited",
    });
  }, 60_000);

  it("workspaces-1609: openrig-tui-bridge + syncPiTuiActivityLog clear prior-tenure generation_mismatch after stored-route relaunch and ignore spoofed identity/launchId", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-1609-bridge-"));
    dirs.push(tmp);
    const sName = sessionName("build-arch@demo");
    const nId = nodeId("n-1609");
    const priorGen = "gen-prior-claude";
    const liveGen = "gen-live-pi-tui";
    const now = new Date("2026-12-07T01:30:00Z");

    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE nodes (id TEXT, rig_id TEXT, runtime TEXT);
        CREATE TABLE sessions (id INTEGER, node_id TEXT, session_name TEXT);
        CREATE TABLE events (seq INTEGER PRIMARY KEY, node_id TEXT, type TEXT, payload TEXT);
        INSERT INTO nodes VALUES ('n-1609', 'rig-demo', 'pi');
        INSERT INTO sessions VALUES (1, 'n-1609', 'build-arch@demo');
      `);
      const eventBus = stubOf<EventBus>({
        emit(event) {
          db.prepare("INSERT INTO events (node_id, type, payload) VALUES (?, ?, ?)")
            .run("nodeId" in event ? event.nodeId : null, event.type, JSON.stringify(event));
          return stubOf<ReturnType<EventBus["emit"]>>({});
        },
        eventLog: new SqliteRigEventLog(db),
      });
      const store = new AgentActivityStore({
        sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
        eventBus,
        clock: c5ClockFromDate(() => now),
        resolveOccupantGeneration: (id) => (id === nId ? liveGen : null),
        isRegisteredOccupantGeneration: (id, gen) => id === nId && [priorGen, liveGen].includes(gen),
      });
      const app: Hono<{ Variables: { agentActivityStore: AgentActivityStore; activityHookToken: string } }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("agentActivityStore", store);
        c.set("activityHookToken", "tok-1609");
        await next();
      });
      app.route("/api/activity", activityRoutes);

      // 1. Prior tenure recorded a hook under priorGen; after stored-route relaunch liveGen is current -> generation_mismatch.
      const priorRes = await app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok-1609" },
        body: JSON.stringify({
          runtime: "claude-code",
          sessionName: sName,
          nodeId: nId,
          hookEvent: "Stop",
          subtype: "prior_turn",
          generation: priorGen,
          occurredAt: now.toISOString(),
        }),
      });
      expect(priorRes.status).toBe(200);
      expect(store.getLatestForNode({ nodeId: nId, sessionName: sName })).toMatchObject({
        state: "unknown",
        reason: "generation_mismatch",
        generation: priorGen,
        stale: true,
      });

      // 2. Drive the REAL openrig-tui-bridge.mjs and tail via syncPiTuiActivityLog.
      const sidecarPath = nodePath.join(tmp, "runner-state.json");
      const activityLogPath = piTuiActivityLogPath(tmp);
      const prevEnv = {
        OPENRIG_PI_SIDECAR_PATH: process.env["OPENRIG_PI_SIDECAR_PATH"],
        OPENRIG_PI_LAUNCH_ID: process.env["OPENRIG_PI_LAUNCH_ID"],
        OPENRIG_PI_SEAT_ROOT: process.env["OPENRIG_PI_SEAT_ROOT"],
      };
      process.env["OPENRIG_PI_SIDECAR_PATH"] = sidecarPath;
      process.env["OPENRIG_PI_LAUNCH_ID"] = "launch-1609";
      process.env["OPENRIG_PI_SEAT_ROOT"] = tmp;

      const handlers: Map<string, ((ev: Record<string, unknown>, ctx: Record<string, unknown>) => unknown)[]> = new Map();
      const fakePi = {
        on(name: string, fn: (ev: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
          const list = handlers.get(name) ?? [];
          list.push(fn);
          handlers.set(name, list);
        },
      };
      const ctx = {
        sessionManager: {
          getSessionFile: () => nodePath.join(tmp, "s.jsonl"),
          getSessionId: () => "sess-1609",
        },
      };
      try {
        const bridgeMod: unknown = await import(pathToFileURL(BRIDGE_PATH).href);
        if (typeof bridgeMod === "object" && bridgeMod !== null && "default" in bridgeMod && typeof bridgeMod.default === "function") {
          (bridgeMod.default as (pi: typeof fakePi) => void)(fakePi);
        } else {
          throw new Error("openrig-tui-bridge.mjs did not export default function");
        }
        const emit = (name: string, ev: Record<string, unknown> = {}) => {
          for (const fn of handlers.get(name) ?? []) fn(ev, ctx);
        };
        const syncState = createPiTuiActivitySyncState();
        const postedPayloads: Record<string, unknown>[] = [];
        const drain = () => syncPiTuiActivityLog({
          activityLogPath,
          launchId: "launch-1609",
          sessionName: sName,
          nodeId: nId,
          generation: liveGen,
          clock: { now: () => instantOf(now) },
          syncState,
          postActivity: async (payload) => {
            postedPayloads.push(payload);
            const r = await app.request("/api/activity/hooks", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer tok-1609" },
              body: JSON.stringify(payload),
            });
            return r.ok;
          },
        });

        // Inject a stale prior-launch line, an unallowlisted hookEvent, and a spoofed identity line before real events.
        fs.appendFileSync(
          activityLogPath,
          `${JSON.stringify({ launchId: "stale-launch", hookEvent: "active", subtype: "stale" })}\n`
            + `${JSON.stringify({ launchId: "launch-1609", hookEvent: "NotAllowedEvent", subtype: "x" })}\n`
            + `{malformed json\n`,
          "utf8",
        );
        expect(await drain()).toBe(0);
        expect(postedPayloads).toHaveLength(0);

        // session_start immediately clears generation_mismatch even before any turn runs.
        emit("session_start");
        expect(await drain()).toBe(1);
        expect(store.getLatestForNode({ nodeId: nId, sessionName: sName })).toMatchObject({
          state: "unknown",
          reason: "session_start_observed",
          generation: liveGen,
          generationProvenance: "resolved",
          stale: false,
        });

        // Turn lifecycle: agent_start -> tool_execution_start -> tool_execution_end -> agent_end.
        emit("agent_start");
        expect(await drain()).toBe(1);
        expect(store.getLatestForNode({ nodeId: nId, sessionName: sName })).toMatchObject({
          state: "running",
          generation: liveGen,
          generationProvenance: "resolved",
          stale: false,
        });

        emit("tool_execution_start", { toolName: "bash", toolCallId: "tc-1609" });
        emit("tool_execution_end", { toolName: "bash", toolCallId: "tc-1609", isError: false });
        emit("agent_end");
        expect(await drain()).toBe(3);
        expect(store.getLatestForNode({ nodeId: nId, sessionName: sName })).toMatchObject({
          state: "idle",
          reason: "agent_end",
          generation: liveGen,
          generationProvenance: "resolved",
          stale: false,
        });

        // Spoofed identity/generation inside the log file is never trusted: wrapper identity wins.
        fs.appendFileSync(
          activityLogPath,
          `${JSON.stringify({ launchId: "launch-1609", hookEvent: "active", subtype: "spoof_test", nodeId: "other", sessionName: "other@x", runtime: "claude-code", generation: priorGen })}\n`,
          "utf8",
        );
        expect(await drain()).toBe(1);
        expect(postedPayloads[postedPayloads.length - 1]).toMatchObject({
          runtime: "pi",
          sessionName: sName,
          nodeId: nId,
          generation: liveGen,
          hookEvent: "active",
          subtype: "spoof_test",
        });
      } finally {
        if (prevEnv.OPENRIG_PI_SIDECAR_PATH === undefined) delete process.env["OPENRIG_PI_SIDECAR_PATH"];
        else process.env["OPENRIG_PI_SIDECAR_PATH"] = prevEnv.OPENRIG_PI_SIDECAR_PATH;
        if (prevEnv.OPENRIG_PI_LAUNCH_ID === undefined) delete process.env["OPENRIG_PI_LAUNCH_ID"];
        else process.env["OPENRIG_PI_LAUNCH_ID"] = prevEnv.OPENRIG_PI_LAUNCH_ID;
        if (prevEnv.OPENRIG_PI_SEAT_ROOT === undefined) delete process.env["OPENRIG_PI_SEAT_ROOT"];
        else process.env["OPENRIG_PI_SEAT_ROOT"] = prevEnv.OPENRIG_PI_SEAT_ROOT;
      }
    } finally {
      db.close();
    }
  });

  it("workspaces-1609: real pi-tui-runner process relays openrig-tui-bridge activity hooks + pi_exited with launch generation over loopback HTTP", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-1609-runner-"));
    dirs.push(root);
    const bin = nodePath.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      nodePath.join(bin, "pi"),
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
(async () => {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) { console.log("1.3.0"); process.exit(0); }
  let sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR || process.cwd();
  const extensions = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--session-dir" && argv[i + 1]) sessionDir = argv[++i];
    else if (argv[i] === "--extension" && argv[i + 1]) extensions.push(argv[++i]);
  }
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessionFile = path.join(sessionDir, "s.jsonl");
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "s1" }) + "\\n");
  const handlers = new Map();
  const fakePi = { on(n, fn) { if (!handlers.has(n)) handlers.set(n, []); handlers.get(n).push(fn); } };
  const ctx = { sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "s1" } };
  for (const ext of extensions) {
    if (ext.endsWith("openrig-tui-bridge.mjs")) {
      const mod = await import(pathToFileURL(ext).href);
      mod.default(fakePi);
    }
  }
  const emit = (n, ev = {}) => { for (const fn of handlers.get(n) || []) fn(ev, ctx); };
  emit("session_start");
  emit("agent_start");
  emit("agent_end");
  setTimeout(() => { emit("session_shutdown"); process.exit(0); }, 250);
})();
`,
      { mode: 0o700 },
    );

    const received: Record<string, unknown>[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/activity/hooks") {
        let body = "";
        req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
        req.on("end", () => {
          try {
            const parsed: unknown = JSON.parse(body);
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              received.push(parsed as Record<string, unknown>);
            }
          } catch { /* ignore */ }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const stateRoot = nodePath.join(root, "state");
      const sName = sessionName("tui-1609@demo");
      const env = {
        PATH: `${bin}${nodePath.delimiter}${nodePath.dirname(process.execPath)}${nodePath.delimiter}/usr/bin${nodePath.delimiter}/bin`,
        HOME: root,
        TMPDIR: root,
        OPENRIG_HOME: nodePath.join(root, "home"),
        OPENRIG_URL: `http://127.0.0.1:${String(port)}`,
        OPENRIG_NODE_ID: "node-1609-live",
        OPENRIG_OCCUPANT_GENERATION: "gen-1609-live",
        OPENROUTER_API_KEY: "sk-or-1609-test",
        TSX_DISABLE_CACHE: "1",
      };
      const child = spawn(
        process.execPath,
        [
          TUI_RUNNER_DIST,
          "--session-name", sName,
          "--state-root", stateRoot,
          "--cwd", root,
          "--launch-id", "launch-1609-proc",
          "--model", "openrouter/anthropic/claude-opus-4-6",
          "--approve",
        ],
        { cwd: PACKAGE_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const code = await new Promise<number | null>((resolve) => {
        child.on("exit", (c) => { resolve(c); });
        setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 20_000);
      });
      expect(code).toBe(0);
      expect(received.map((r) => `${String(r["hookEvent"])}:${String(r["subtype"])}`)).toEqual([
        "SessionStart:session_start",
        "active:agent_start",
        "Stop:agent_end",
        "Stop:pi_exited",
      ]);
      for (const r of received) {
        expect(r).toMatchObject({
          runtime: "pi",
          sessionName: sName,
          nodeId: "node-1609-live",
          generation: "gen-1609-live",
        });
      }
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
  }, 30_000);

  it("workspaces-1609: startPiTuiActivityRelay closes its fs watcher on stop, drains final events, and posts Stop/pi_exited", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-1609-watch-"));
    dirs.push(root);
    let closedCount = 0;
    let unrefCount = 0;
    const listeners: ((eventType: string, filename: string | Buffer | null) => void)[] = [];
    const posted: Record<string, unknown>[] = [];
    const relay = startPiTuiActivityRelay({
      seatRoot: root,
      launchId: "launch-watch-1",
      sessionName: sessionName("watch-1609@demo"),
      nodeId: "n-watch",
      generation: "gen-watch",
      pollIntervalMs: 60_000,
      watchDir: (_dir, listener) => {
        listeners.push(listener);
        return {
          close: () => { closedCount += 1; },
          unref: () => { unrefCount += 1; },
        };
      },
      postActivity: (payload) => {
        posted.push(payload);
        return Promise.resolve(true);
      },
    });
    expect(unrefCount).toBe(1);
    expect(closedCount).toBe(0);
    fs.appendFileSync(
      piTuiActivityLogPath(root),
      `${JSON.stringify({ launchId: "launch-watch-1", hookEvent: "SessionStart", subtype: "session_start" })}\n`,
      "utf8",
    );
    listeners[0]?.("change", "tui-activity.jsonl");
    await relay.stop();
    expect(closedCount).toBe(1);
    expect(posted.map((p) => `${String(p["hookEvent"])}:${String(p["subtype"])}`)).toEqual([
      "SessionStart:session_start",
      "Stop:pi_exited",
    ]);
    // Idempotent second stop does not close twice or double-emit exit.
    await relay.stop();
    expect(closedCount).toBe(1);
    expect(posted).toHaveLength(2);
  });

  it("workspaces-1609: syncPiTuiActivityLog skips oversized (>256 KiB) lines, counts them, and relays following valid lines", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-1609-oversized-"));
    dirs.push(tmp);
    const logPath = piTuiActivityLogPath(tmp);
    const syncState = createPiTuiActivitySyncState();
    const posted: Record<string, unknown>[] = [];
    const drain = () => syncPiTuiActivityLog({
      activityLogPath: logPath,
      launchId: "launch-oversized",
      sessionName: sessionName("oversized-1609@demo"),
      nodeId: nodeId("n-oversized"),
      generation: "gen-oversized",
      clock: { now: () => parseInstant("2026-12-07T03:00:00.000Z") },
      syncState,
      postActivity: (payload) => {
        posted.push(payload);
        return Promise.resolve(true);
      },
    });

    // 1. A 300 KiB oversized line followed immediately by a valid Stop line.
    const big300k = JSON.stringify({
      launchId: "launch-oversized",
      hookEvent: "active",
      subtype: "x".repeat(300 * 1024),
    });
    const validAfter = JSON.stringify({
      launchId: "launch-oversized",
      hookEvent: "Stop",
      subtype: "agent_end",
    });
    fs.writeFileSync(logPath, `${big300k}\n${validAfter}\n`, "utf8");

    expect(await drain()).toBe(1);
    expect(syncState.droppedOversizedLines).toBe(1);
    expect(syncState.discardingOversizedLine).toBe(false);
    expect(syncState.byteOffset).toBe(fs.statSync(logPath).size);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      runtime: "pi",
      sessionName: sessionName("oversized-1609@demo"),
      nodeId: nodeId("n-oversized"),
      generation: "gen-oversized",
      hookEvent: "Stop",
      subtype: "agent_end",
    });

    // 2. Subsequent valid line appended later still relays normally.
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ launchId: "launch-oversized", hookEvent: "active", subtype: "agent_start" })}\n`,
      "utf8",
    );
    expect(await drain()).toBe(1);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toMatchObject({ hookEvent: "active", subtype: "agent_start" });

    // 3. Multi-window oversized line (600 KiB) written without trailing newline first, then finished + valid line.
    fs.appendFileSync(logPath, "y".repeat(600 * 1024), "utf8");
    expect(await drain()).toBe(0);
    expect(syncState.discardingOversizedLine).toBe(true);
    expect(syncState.droppedOversizedLines).toBe(2);

    fs.appendFileSync(
      logPath,
      `tail\n${JSON.stringify({ launchId: "launch-oversized", hookEvent: "Notification", subtype: "after_600k" })}\n`,
      "utf8",
    );
    expect(await drain()).toBe(1);
    expect(syncState.discardingOversizedLine).toBe(false);
    expect(syncState.droppedOversizedLines).toBe(2);
    expect(posted).toHaveLength(3);
    expect(posted[2]).toMatchObject({ hookEvent: "Notification", subtype: "after_600k" });
  });

  it("workspaces-1609: syncPiTuiActivityLog refuses a symlinked activity log", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-1609-symlink-"));
    dirs.push(tmp);
    const targetDir = nodePath.join(tmp, "nested-symlink-target-directory-longer-than-jsonl-payload");
    fs.mkdirSync(targetDir, { recursive: true });
    const targetPath = nodePath.join(targetDir, "outside-target.jsonl");
    const logPath = piTuiActivityLogPath(tmp);
    const shortValidLine = `${JSON.stringify({ launchId: "s", hookEvent: "Stop" })}\n`;
    fs.writeFileSync(targetPath, shortValidLine, "utf8");
    fs.symlinkSync(targetPath, logPath);
    // Ensure symlink lstat size exceeds payload bytes so dropping isFile() (even with lstatSync) would read the full line.
    expect(fs.lstatSync(logPath).size).toBeGreaterThan(Buffer.byteLength(shortValidLine));

    const syncState = createPiTuiActivitySyncState();
    const posted: Record<string, unknown>[] = [];
    const count = await syncPiTuiActivityLog({
      activityLogPath: logPath,
      launchId: "s",
      clock: systemClock,
      sessionName: sessionName("sym-1609@demo"),
      nodeId: nodeId("n-sym"),
      generation: "gen-sym",
      syncState,
      postActivity: (payload) => {
        posted.push(payload);
        return Promise.resolve(true);
      },
    });
    expect(count).toBe(0);
    expect(posted).toHaveLength(0);
    expect(syncState.byteOffset).toBe(0);
  });

  it("workspaces-1609: real pi-tui-runner clears prior-tenure generation_mismatch in AgentActivityStore", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-1609-genmismatch-"));
    dirs.push(root);
    const sName = sessionName("genmismatch-1609@demo");
    const nId = nodeId("n-1609-gm");
    const priorGen = "gen-prior-claude";
    const liveGen = "gen-live-pi-tui";

    const db = new Database(":memory:");
    const bin = nodePath.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      nodePath.join(bin, "pi"),
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
(async () => {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) { console.log("1.3.0"); process.exit(0); }
  let sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR || process.cwd();
  const extensions = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--session-dir" && argv[i + 1]) sessionDir = argv[++i];
    else if (argv[i] === "--extension" && argv[i + 1]) extensions.push(argv[++i]);
  }
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessionFile = path.join(sessionDir, "s.jsonl");
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "s-gm" }) + "\\n");
  const handlers = new Map();
  const fakePi = { on(n, fn) { if (!handlers.has(n)) handlers.set(n, []); handlers.get(n).push(fn); } };
  const ctx = { sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "s-gm" } };
  for (const ext of extensions) {
    if (ext.endsWith("openrig-tui-bridge.mjs")) {
      const mod = await import(pathToFileURL(ext).href);
      mod.default(fakePi);
    }
  }
  const emit = (n, ev = {}) => { for (const fn of handlers.get(n) || []) fn(ev, ctx); };
  emit("session_start");
  emit("agent_start");
  emit("agent_end");
  setTimeout(() => { emit("session_shutdown"); process.exit(0); }, 250);
})();
`,
      { mode: 0o700 },
    );

    let server: http.Server | null = null;
    try {
      db.exec(`
        CREATE TABLE nodes (id TEXT, rig_id TEXT, runtime TEXT);
        CREATE TABLE sessions (id INTEGER, node_id TEXT, session_name TEXT);
        CREATE TABLE events (seq INTEGER PRIMARY KEY, node_id TEXT, type TEXT, payload TEXT);
        INSERT INTO nodes VALUES ('n-1609-gm', 'rig-demo', 'pi');
        INSERT INTO sessions VALUES (1, 'n-1609-gm', 'genmismatch-1609@demo');
      `);
      const eventBus = stubOf<EventBus>({
        emit(event) {
          db.prepare("INSERT INTO events (node_id, type, payload) VALUES (?, ?, ?)")
            .run("nodeId" in event ? event.nodeId : null, event.type, JSON.stringify(event));
          return stubOf<ReturnType<EventBus["emit"]>>({});
        },
        eventLog: new SqliteRigEventLog(db),
      });
      const store = new AgentActivityStore({
        sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
        eventBus,
        clock: c5ClockFromDate(() => new Date()),
        resolveOccupantGeneration: (id) => (id === nId ? liveGen : null),
        isRegisteredOccupantGeneration: (id, gen) => id === nId && [priorGen, liveGen].includes(gen),
      });
      const app: Hono<{ Variables: { agentActivityStore: AgentActivityStore } }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("agentActivityStore", store);
        await next();
      });
      app.route("/api/activity", activityRoutes);

      // Seed prior-tenure activity under priorGen while liveGen is active -> generation_mismatch.
      const priorRes = await app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runtime: "claude-code",
          sessionName: sName,
          nodeId: nId,
          hookEvent: "Stop",
          subtype: "prior_turn",
          generation: priorGen,
          occurredAt: new Date().toISOString(),
        }),
      });
      expect(priorRes.status).toBe(200);
      expect(store.getLatestForNode({ nodeId: nId, sessionName: sName })).toMatchObject({
        state: "unknown",
        reason: "generation_mismatch",
        generation: priorGen,
        stale: true,
      });

      const httpServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
        req.on("end", () => {
          const body = Buffer.concat(chunks);
          void Promise.resolve(app.request(req.url ?? "/", {
            method: req.method ?? "GET",
            headers: { "content-type": req.headers["content-type"] ?? "application/json" },
            ...(body.length > 0 ? { body } : {}),
          })).then(async (honoRes) => {
            const text = await honoRes.text();
            res.writeHead(honoRes.status, { "content-type": honoRes.headers.get("content-type") ?? "application/json" });
            res.end(text);
          }).catch(() => {
            res.writeHead(500);
            res.end();
          });
        });
      });
      server = httpServer;
      await new Promise<void>((resolve) => { httpServer.listen(0, "127.0.0.1", () => { resolve(); }); });
      const addr = httpServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      const stateRoot = nodePath.join(root, "state");
      const env = {
        PATH: `${bin}${nodePath.delimiter}${nodePath.dirname(process.execPath)}${nodePath.delimiter}/usr/bin${nodePath.delimiter}/bin`,
        HOME: root,
        TMPDIR: root,
        OPENRIG_HOME: nodePath.join(root, "home"),
        OPENRIG_URL: `http://127.0.0.1:${String(port)}`,
        OPENRIG_NODE_ID: nId,
        OPENRIG_OCCUPANT_GENERATION: liveGen,
        OPENROUTER_API_KEY: "sk-or-1609-gm-test",
        TSX_DISABLE_CACHE: "1",
      };
      const child = spawn(
        process.execPath,
        [
          TUI_RUNNER_DIST,
          "--session-name", sName,
          "--state-root", stateRoot,
          "--cwd", root,
          "--launch-id", "launch-1609-gm",
          "--model", "openrouter/anthropic/claude-opus-4-6",
          "--approve",
        ],
        { cwd: PACKAGE_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const code = await new Promise<number | null>((resolve) => {
        child.on("exit", (c) => { resolve(c); });
        setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 20_000);
      });
      expect(code).toBe(0);

      const after = store.getLatestForNode({ nodeId: nId, sessionName: sName });
      expect(after?.reason).not.toBe("generation_mismatch");
      expect(after).toMatchObject({
        state: "idle",
        reason: "pi_exited",
        generation: liveGen,
        generationProvenance: "resolved",
        stale: false,
      });
    } finally {
      const toClose = server;
      if (toClose) await new Promise<void>((resolve) => { toClose.close(() => { resolve(); }); });
      db.close();
    }
  }, 30_000);
});

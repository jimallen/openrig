// kox5 F1 re-review (verify-qa2; CoS 2026-12-03 04:13Z): `rig ps --nodes` shows a seat's last in-place restart as failed, with the cause the
// daemon stored on its finished event (`lastRestart` on the node entry). A restart that succeeded adds no line; --json carries a failed one
// on the compact projection, and every one on --full and --fields. Harness as ps-held-messages.test.ts.

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import http from "node:http";
import { Command } from "commander";
import { psCommand } from "../src/commands/ps.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function lifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function capture(fn: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try { await fn(); } catch { /* commander throws on exitOverride */ } finally { console.log = origLog; }
  return logs;
}

function node(logicalId: string, extra: Record<string, unknown> = {}) {
  return {
    rigId: "rig-p", rigName: "q-rig", logicalId, podId: "pod-lab", podNamespace: "lab",
    canonicalSessionName: `${logicalId.replace(".", "-")}@q-rig`, nodeKind: "agent", runtime: "codex",
    sessionStatus: "running", startupStatus: "ready", restoreOutcome: "n-a", lifecycleState: "running",
    identityVerdict: null, latestError: null, terminalActive: true,
    hasAssignedWork: false, assignedWorkCount: 0, pendingWorkCount: 0, inProgressWorkCount: 0, blockedWorkCount: 0,
    agentActivity: { state: "idle", reason: "idle", evidenceSource: "runtime_hook", sampledAt: "2031-03-04T17:10:00.000Z", evidence: null },
    ...extra,
  };
}
const SERVER = "the seat's Codex app-server did not start (its log: /s/run/app-server.log)";
const FAILED = { outcome: "incomplete", finishedAt: "2031-03-04T16:00:00Z", cause: "app_server_failed", causeDetail: SERVER };
const CWD = { outcome: "incomplete", finishedAt: "2031-03-04T16:05:00Z", cause: "cwd_failed", causeDetail: "the seat's working directory /w could not be entered" };
const NOCAUSE = { outcome: "native_unknown", finishedAt: "2031-03-04T16:10:00Z", cause: null, causeDetail: null };
const OK = { outcome: "restarted_account_unverified", finishedAt: "2031-03-04T16:15:00Z", cause: null, causeDetail: null };
const NODES = [node("lab.server", { lastRestart: FAILED }), node("lab.cwd", { lastRestart: CWD }), node("lab.nocause", { lastRestart: NOCAUSE }),
  node("lab.ok", { lastRestart: OK }), node("lab.never", { lastRestart: null })];

describe("kox5 F1 re-review: rig ps --nodes shows a failed last restart with its cause", () => {
  let server: http.Server; let port: number; let savedSessionName: string | undefined;
  beforeAll(async () => {
    savedSessionName = process.env["OPENRIG_SESSION_NAME"]; delete process.env["OPENRIG_SESSION_NAME"];
    server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url?.match(/^\/api\/rigs\/rig-p\/nodes/)) res.end(JSON.stringify(NODES));
      else if (req.url === "/api/ps") res.end(JSON.stringify([{ rigId: "rig-p", name: "q-rig", rigName: "q-rig", nodeCount: 5, runningCount: 5, status: "running", lifecycleState: "running", uptime: "1h", latestSnapshot: null }]));
      else res.end("[]");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => { server.close(); if (savedSessionName !== undefined) process.env["OPENRIG_SESSION_NAME"] = savedSessionName; });

  function cmd(): Command {
    const daemonState: DaemonState = { pid: 123, port, db: "test.sqlite", startedAt: "2026-10-26T00:00:00Z" };
    const deps: StatusDeps = {
      lifecycleDeps: { ...lifecycleDeps(), exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(daemonState) : null)) },
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
    };
    const prog = new Command(); prog.exitOverride(); prog.addCommand(psCommand(deps)); return prog;
  }
  const restartLines = (lines: string[]) => lines.filter((l) => l.startsWith("Last restart ("));

  it.each([["the compact view", ["--nodes", "-A"]], ["--full", ["--nodes", "-A", "--full"]]])("%s: one line per failed restart, naming the cause", async (_name, args) => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", ...args]); });
    expect(restartLines(lines), lines.join("\n")).toEqual([
      `Last restart (lab-server@q-rig): failed (incomplete) at 2031-03-04T16:00:00Z: ${SERVER}`,
      "Last restart (lab-cwd@q-rig): failed (incomplete) at 2031-03-04T16:05:00Z: the seat's working directory /w could not be entered",
      "Last restart (lab-nocause@q-rig): failed (native_unknown) at 2031-03-04T16:10:00Z: no cause was recorded",
    ]);
  });

  it("--json (compact) carries lastRestart on a seat whose restart failed, and not on one that succeeded or never restarted", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]); });
    const rows = JSON.parse(lines.join("\n")) as Array<{ logicalId: string; lastRestart?: unknown }>;
    const by = Object.fromEntries(rows.map((r) => [r.logicalId, r.lastRestart ?? "absent"]));
    expect(by).toEqual({ "lab.server": FAILED, "lab.cwd": CWD, "lab.nocause": NOCAUSE, "lab.ok": "absent", "lab.never": "absent" });
  });

  it("--fields lastRestart is allowed and carries every seat's value", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "logicalId,lastRestart"]); });
    const rows = (JSON.parse(lines.join("\n")) as { entries: Array<{ logicalId: string; lastRestart?: unknown }> }).entries;
    expect(rows.find((r) => r.logicalId === "lab.ok")?.lastRestart).toEqual(OK);
    expect(rows.find((r) => r.logicalId === "lab.server")?.lastRestart).toEqual(FAILED);
  });
});

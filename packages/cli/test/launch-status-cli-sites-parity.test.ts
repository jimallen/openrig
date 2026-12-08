// workspaces-3omv (m56m follow-up, verify-screen Observation): `rig up` and `rig start` judge a restored seat's status for their exit code. The rule
// "which statuses mean no session is running" is the daemon's (`@openrig/daemon/launch-status`); a CLI that tests the words itself can drift from it.
// Rows drive the REAL commands against a stub daemon that serves the daemon's response shape, so no row depends on source text or its spacing.
//   A. Output unchanged: with the daemon's own rollup (`rollupRestoreRigResult`) supplying rigResult, the exit code equals what the removed
//      `failed || awaiting-decision` test gave, for every status.
//   B. The site reads the daemon's rule: with a rigResult that alone would exit 0, the exit code follows `launchStatusIsRunning` for every status
//      (a CLI holding its own two-word test fails on attention_required).
//   C. Site CLI-owned on purpose (`rig up`'s partially_restored explainer): attention_required, non-running but with no line of its own, still gets its
//      explanation; failed and awaiting-decision, which printed theirs, get none.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import * as http from "node:http";
import { Command } from "commander";
import { launchStatusIsRunning, NON_RUNNING_LAUNCH_STATUSES } from "@openrig/daemon/launch-status";
import { rollupRestoreRigResult } from "../../daemon/src/domain/restore-orchestrator.js";
import { nodeId as mintNodeId } from "../../daemon/src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../../daemon/src/domain/logical-id.js";
import { upCommand } from "../src/commands/up.js";
import { startCommand } from "../src/commands/start.js";
import { restoreCommand } from "../src/commands/restore.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";

type RollupStatus = Parameters<typeof rollupRestoreRigResult>[0][number]["status"];
const RUNNING = ["resumed", "rebuilt", "fresh", "fresh-primed", "operator_recovered"] as const;
const ALL: readonly RollupStatus[] = [...RUNNING, ...Array.from(NON_RUNNING_LAUNCH_STATUSES, (s) => s as RollupStatus)];
// The rule as `rig up`/`rig start` held it before this unit: two of the three non-running words.
const oldNodeTest = (status: string): boolean => status === "failed" || status === "awaiting-decision";

let server: http.Server;
let port: number;
let upReply: Record<string, unknown> = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => { raw += c.toString(); });
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url ?? "";
      const send = (data: unknown): void => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
      if (req.method === "GET" && url === "/healthz") return send({ ok: true });
      if (req.method === "GET" && url === "/api/kernel/status") return send({ kernel_state: "ready" });
      if (req.method === "GET" && url.startsWith("/api/rigs/summary")) return send([{ id: "rig-1", name: "r", nodeCount: 1, lifecycleState: "recoverable" }]);
      if (req.method === "GET" && /^\/api\/rigs\/[^/]+$/.test(url)) return send({ sessions: [{ lastSeenAt: "2026-06-14T12:00:00Z" }] });
      if (req.method === "POST" && url === "/api/up") return send(upReply);
      if (req.method === "POST" && /^\/api\/rigs\/[^/]+\/restore\/[^/]+$/.test(url)) return send(upReply);
      if (req.method === "POST" && /^\/api\/rigs\/[^/]+\/up$/.test(url)) {
        if (body["plan"] === true) {
          return send({ status: "plan", mode: "restore", rigId: "rig-1", rigName: "r", snapshot: { id: "snap-1", kind: "auto-pre-down", createdAt: "2026-06-14T11:00:00Z" },
            wouldCaptureCurrentState: false, nodes: [{ logicalId: "dev.impl", intendedAction: "resume-original" }], mutated: false });
        }
        return send(upReply);
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
  port = (server.address() as { port: number }).port;
});
afterAll(() => { server.close(); });
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "0"); });
afterEach(() => { vi.unstubAllEnvs(); });

function lifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-06-14T00:00:00Z" }) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  };
}

async function run(command: "up" | "start" | "restore"): Promise<{ out: string; exit: number | undefined }> {
  const out: string[] = [];
  const oldExit = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...a) => { out.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a) => { out.push(a.join(" ")); });
  try {
    const prog = new Command();
    prog.exitOverride();
    const deps = { lifecycleDeps: lifecycleDeps(), clientFactory: (url: string) => new DaemonClient(url), preflightExec: () => Promise.resolve("tmux 3.6a"), promptYesNo: () => Promise.resolve(false) };
    prog.addCommand(command === "up" ? upCommand(deps) : command === "start" ? startCommand(deps) : restoreCommand(deps));
    await prog.parseAsync(command === "up" ? ["node", "rig", "up", "r"] : command === "start" ? ["node", "rig", "start", "--last"] : ["node", "rig", "restore", "snap-1", "--rig", "rig-1"]);
    return { out: out.join("\n"), exit: process.exitCode as number | undefined };
  } finally {
    vi.restoreAllMocks();
    process.exitCode = oldExit;
  }
}

const restoredBody = (rigResult: string | undefined, status: string): Record<string, unknown> => ({
  status: "restored", rigId: "rig-1", rigName: "r", ...(rigResult ? { rigResult } : {}), warnings: [],
  nodes: [{ logicalId: "dev.impl", status, ...(status === "failed" || status === "awaiting-decision" ? { error: "x" } : {}) }],
});

describe.each(["up", "start"] as const)("rig %s: a restored seat's status and the exit code (workspaces-3omv)", (command) => {
  it("control: the population is every status the daemon's rule names, running and not", () => {
    expect(ALL.length).toBe(RUNNING.length + NON_RUNNING_LAUNCH_STATUSES.size);
    expect(ALL.filter((s) => !launchStatusIsRunning(s))).toEqual([...NON_RUNNING_LAUNCH_STATUSES]);
  });

  it("A. with the daemon's own rollup, the exit code is what the removed two-word test gave, for every status", async () => {
    const diffs: string[] = [];
    for (const status of ALL) {
      const rigResult = rollupRestoreRigResult([{ nodeId: mintNodeId("n"), logicalId: mintLogicalId("dev.impl"), status }]);
      upReply = restoredBody(rigResult, status);
      const { exit } = await run(command);
      const rollupExits = rigResult === "partially_restored" || rigResult === "failed" || rigResult === "not_attempted";
      const before = rollupExits || oldNodeTest(status) ? 1 : undefined;
      if (exit !== before) diffs.push(`${status} (rigResult ${rigResult}): exit ${String(exit)}, before ${String(before)}`);
    }
    expect(diffs).toEqual([]);
  });

  it("B. the exit code follows the daemon's rule even where rigResult alone would exit 0", async () => {
    const diffs: string[] = [];
    for (const status of ALL) {
      upReply = restoredBody("fully_restored", status);
      const { exit } = await run(command);
      const want = launchStatusIsRunning(status) ? undefined : 1;
      if (exit !== want) diffs.push(`${status}: exit ${String(exit)}, the daemon's rule says ${String(want)}`);
    }
    expect(diffs).toEqual([]);
  });
});

describe("rig up: the partially_restored explainer stays CLI-owned (workspaces-3omv)", () => {
  it("C. attention_required, which printed no line of its own, is explained; failed and awaiting-decision are not", async () => {
    const lines: Record<string, boolean> = {};
    for (const status of NON_RUNNING_LAUNCH_STATUSES) {
      upReply = restoredBody("partially_restored", status);
      const { out } = await run("up");
      lines[status] = out.includes("not fully restored: dev.impl");
    }
    expect(lines).toEqual({ "awaiting-decision": false, attention_required: true, failed: false });
    // The skip is observable only where a skipped seat also carries a guidance gap: its own line already said why it is not running, so no second line.
    const withGaps: Record<string, boolean> = {};
    for (const status of NON_RUNNING_LAUNCH_STATUSES) {
      const body = restoredBody("partially_restored", status);
      (body["nodes"] as Array<Record<string, unknown>>)[0]!["guidanceGaps"] = ["role"];
      upReply = body;
      const { out } = await run("up");
      withGaps[status] = out.includes("not fully restored: dev.impl");
    }
    expect(withGaps).toEqual({ "awaiting-decision": false, attention_required: true, failed: false });
  });
});

describe("rig restore: the legacy pre-L3 summary stays CLI-owned (workspaces-3omv, verify-screen N1)", () => {
  it("D. a body with no attemptId exits 1 on a failed seat only; the daemon's wider rule does not apply to it", async () => {
    const exits: Record<string, number | undefined> = {};
    for (const status of ALL) {
      upReply = { ok: true, rigId: "rig-1", nodes: [{ nodeId: "n", logicalId: "dev.impl", status }] };
      exits[status] = (await run("restore")).exit;
    }
    expect(exits).toEqual(Object.fromEntries(ALL.map((s) => [s, s === "failed" ? 1 : undefined])));
  });
});

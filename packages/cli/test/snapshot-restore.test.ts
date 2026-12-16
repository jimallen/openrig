import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { createProgram } from "../src/index.js";
import http from "node:http";
import { Command } from "commander";
import { snapshotCommand } from "../src/commands/snapshot.js";
import { restoreCommand } from "../src/commands/restore.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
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
    ...overrides,
  };
}

async function captureLogs(fn: () => Promise<unknown>): Promise<string[]> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try { await fn(); } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return logs;
}

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-24T00:00:00Z" };
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(runningState(port));
        return null;
      }),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

function stoppedDeps(): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(() => { return Promise.reject(new Error("refused")); }),
    }),
    clientFactory: vi.fn(),
  };
}

function unhealthyDeps(): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(runningState(7433));
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => { return Promise.reject(new Error("refused")); }),
    }),
    clientFactory: vi.fn(),
  };
}

// Mock daemon server
function createMockDaemon() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    // POST /api/rigs/:rigId/snapshots
    if (req.method === "POST" && (/^\/api\/rigs\/[^/]+\/snapshots$/.exec(url.pathname))) {
      const rigId = must(url.pathname.split("/")[3], "rigId segment");
      if (rigId === "missing") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rig not found" }));
        return;
      }
      if (rigId === "broken") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "snap-new-123" }));
      return;
    }

    // GET /api/rigs/:rigId/snapshots
    if (req.method === "GET" && (/^\/api\/rigs\/[^/]+\/snapshots$/.exec(url.pathname))) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { id: "snap-1", kind: "manual", status: "complete", createdAt: "2026-03-24 01:00:00" },
        { id: "snap-2", kind: "auto", status: "complete", createdAt: "2026-03-24 02:00:00" },
      ]));
      return;
    }

    // POST /api/rigs/:rigId/restore/:snapshotId
    if (req.method === "POST" && (/^\/api\/rigs\/[^/]+\/restore\/[^/]+$/.exec(url.pathname))) {
      const parts = url.pathname.split("/");
      const snapshotId = must(parts[5], "snapshotId segment");
      if (snapshotId === "missing") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "snapshot not found" }));
        return;
      }
      if (snapshotId === "locked") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "restore in progress" }));
        return;
      }
      if (snapshotId === "running") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Rig rig-1 must be stopped before restore" }));
        return;
      }
      if (snapshotId === "unusable") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Snapshot unusable is not structurally restore-usable", code: "snapshot_unusable" }));
        return;
      }
      if (snapshotId === "blocked") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Restore pre-validation failed; no restore mutation was attempted.",
          code: "pre_restore_validation_failed",
          snapshotId: "blocked",
          preRestoreSnapshotId: null,
          rigResult: "not_attempted",
          nodes: [],
          warnings: [],
          blockers: [{
            code: "required_startup_file_missing",
            severity: "critical",
            logicalId: "worker",
            path: "/workspace/app/STARTUP.md",
            message: "Required startup file is missing for worker: /workspace/app/STARTUP.md",
            remediation: "Restore the missing startup file or capture a new snapshot before retrying restore.",
          }],
        }));
        return;
      }
      if (snapshotId === "failed-node") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigResult: "partially_restored",
          nodes: [
            { nodeId: "n1", logicalId: "orchestrator", status: "resumed" },
            {
              nodeId: "n2",
              logicalId: "worker",
              status: "failed",
              canonicalSessionName: "worker@test-rig",
              tmuxAttachCommand: "tmux attach -t worker@test-rig",
              cwd: "/workspace/app",
              recoveryGuidance: {
                summary: "Try native Claude resume first, then fall back to the workspace-local picker if needed.",
                commands: ["claude --resume abc-123", "cd /workspace/app", "claude --resume"],
                notes: ["Look for session name: worker@test-rig", "Choose the full conversation option, not summary."],
              },
            },
          ],
        }));
        return;
      }
      if (snapshotId === "partial-fresh") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigResult: "partially_restored",
          nodes: [
            { nodeId: "n1", logicalId: "worker", status: "fresh" },
          ],
        }));
        return;
      }
      // OPR.0.3.4.6 — five-term cross-surface guard for the rig restore CLI surface.
      if (snapshotId === "five-term") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigResult: "partially_restored",
          nodes: [
            { nodeId: "n1", logicalId: "a", status: "resumed" },
            { nodeId: "n2", logicalId: "b", status: "fresh-primed" },
            { nodeId: "n3", logicalId: "c", status: "awaiting-decision", error: "no token" },
            { nodeId: "n4", logicalId: "d", status: "attention_required" },
            { nodeId: "n5", logicalId: "e", status: "failed" },
          ],
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        rigResult: "fully_restored",
        nodes: [
          { nodeId: "n1", logicalId: "orchestrator", status: "resumed" },
          { nodeId: "n2", logicalId: "worker", status: "rebuilt" },
        ],
        attachCommand: "tmux attach -t orch-lead@test-rig",
      }));
      return;
    }

    // healthz
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return {
    server,
    close: () => new Promise<void>((r) => server.close(() => { r(); })),
    listen: () => new Promise<number>((r) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        r(typeof addr === "object" && addr ? addr.port : 0);
      });
    }),
  };
}

describe("rig snapshot + restore", () => {
  let srv: ReturnType<typeof createMockDaemon>;
  let port: number;

  beforeAll(async () => {
    srv = createMockDaemon();
    port = await srv.listen();
  });
  afterAll(async () => { await srv.close(); });

  // Test 1: snapshot create succeeds, prints ID
  it("snapshot create: prints snapshot ID", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("snap-new-123");
    // NS-T14: handoff includes restore instruction
    expect(output).toContain("To restore:");
    expect(output).toContain("rig restore snap-new-123 --rig rig-1");
  });

  // `rig restore` is refused (rig_not_stopped, HTTP 409) while any seat is live, and a snapshot is normally taken of a
  // live rig, so the restore line alone is advice that fails where it is printed.
  it("snapshot create: says the rig must be stopped before the restore line it prints", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));
    const lines = logs.join("\n").split("\n");
    const stop = lines.findIndex((l) => l.includes("rig down rig-1"));
    const restore = lines.findIndex((l) => l.includes("rig restore snap-new-123 --rig rig-1"));
    expect(stop, lines.join("\n")).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(stop);
  });

  it("snapshot create: sends an explicit intended-seat roster", async () => {
    const post = vi.fn(() => Promise.resolve({ status: 201, data: { id: "snap-explicit" } }));
    const deps: StatusDeps = {
      ...runningDeps(port),
      clientFactory: () => asDaemonClient({ post }),
    };
    const program = new Command();
    program.addCommand(snapshotCommand(deps));

    await captureLogs(() => program.parseAsync([
      "node", "rig", "snapshot", "rig-1", "--intended-seats", "dev.lead,dev.qa",
    ]));

    expect(post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/snapshots",
      { intendedSeats: ["dev.lead", "dev.qa"] },
    );
  });

  // Test 2: snapshot create 404
  it("snapshot create: rig not found (404) -> error", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "missing"]));
    expect(logs.join("\n")).toMatch(/not found/i);
  });

  // Test 3: snapshot list formatted table
  it("snapshot list: formatted table output", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "list", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("snap-1");
    expect(output).toContain("snap-2");
    expect(output).toContain("manual");
    expect(output).toContain("complete");
  });

  // OF-117 (review-u06 N5): the daemon lists a damaged snapshot flagged `unreadable`; before this the row printed like any
  // other and only a restore of it said otherwise (HTTP 409).
  it("snapshot list: a damaged snapshot is marked DAMAGED, a readable one is not, and the operator is told what to do", async () => {
    const get = vi.fn(() => Promise.resolve({ status: 200, data: [
      { id: "snap-good", kind: "manual", status: "complete", createdAt: "2026-03-24 02:00:00" },
      { id: "snap-bad", kind: "auto-pre-down", status: "complete", createdAt: "2026-03-24 01:00:00", data: null, unreadable: "its saved data is not JSON" },
    ] }));
    const program = new Command();
    program.addCommand(snapshotCommand({ ...runningDeps(port), clientFactory: () => asDaemonClient({ get }) }));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "list", "rig-1"]));
    const goodLine = must(logs.find((l) => l.includes("snap-good")), "snap-good line");
    const badLine = must(logs.find((l) => l.includes("snap-bad")), "snap-bad line");
    expect(goodLine).not.toContain("DAMAGED");
    expect(badLine).toContain("DAMAGED: its saved data is not JSON (cannot be restored)");
    expect(logs.join("\n")).toContain("Take a fresh one with 'rig snapshot rig-1'.");
  });

  it("snapshot list: with no damaged snapshot the output has no DAMAGED word and no advice line", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "list", "rig-1"]));
    expect(logs.join("\n")).not.toContain("DAMAGED");
    expect(logs.join("\n")).not.toContain("Take a fresh one");
  });

  // OF-117: restore() refuses a damaged saved seat row with 409 saved_row_damaged. "Stop the rig first" is wrong advice
  // for it: the rig is already stopped, the saved row has to be repaired.
  it("restore: 409 saved_row_damaged prints the daemon's refusal and not the 'stop the rig first' advice", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    const post = vi.fn(() => Promise.resolve({ status: 409, data: { code: "saved_row_damaged", error: "Rig rig-1 was not restored: its pre-restore snapshot cannot be taken because dev.impl's saved row is damaged (package_refs is not JSON). Nothing was changed. Repair the damaged saved row, then restore again." } }));
    const program = new Command();
    program.addCommand(restoreCommand({ ...runningDeps(port), clientFactory: () => asDaemonClient({ post }) }));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("Restore refused: Rig rig-1 was not restored");
    expect(output).toContain("Repair the damaged saved row");
    expect(output).not.toContain("Stop the rig first");
    expect(process.exitCode).toBe(1);
    process.exitCode = savedExitCode;
  });

  // Test 4: restore prints per-node status
  it("restore: prints per-node status", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("Rig result: fully_restored");
    expect(output).toContain("orchestrator");
    expect(output).toContain("resumed");
    expect(output).toContain("worker");
    expect(output).toContain("rebuilt");
    // NS-T14: handoff includes attach command
    expect(output).toContain("Attach:");
    expect(output).toContain("tmux attach -t orch-lead@test-rig");
  });

  // Test 5: restore with failed node -> non-zero exit
  it("restore: node failure sets exit code 1", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "failed-node", "--rig", "rig-1"]));

    expect(logs.join("\n")).toContain("worker");
    expect(logs.join("\n")).toContain("failed");
    expect(logs.join("\n")).toContain("Recovery guidance:");
    expect(logs.join("\n")).toContain("tmux attach -t worker@test-rig");
    expect(logs.join("\n")).toContain("$ claude --resume abc-123");
    expect(logs.join("\n")).toContain("Choose the full conversation option, not summary.");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  it("restore: partial rig result sets exit code 1 even without failed nodes", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "partial-fresh", "--rig", "rig-1"]));

    const output = logs.join("\n");
    expect(output).toContain("Rig result: partially_restored");
    expect(output).toContain("worker");
    expect(output).toContain("fresh");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  it("restore: validation blocked response prints not_attempted blockers", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "blocked", "--rig", "rig-1"]));

    const output = logs.join("\n");
    expect(output).toContain("Rig result: not_attempted");
    expect(output).toContain("Required startup file is missing");
    expect(output).toContain("/workspace/app/STARTUP.md");
    expect(output).toContain("Restore the missing startup file");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  // OPR.0.3.4.6 — cross-surface regression guard: rig restore CLI surface.
  // All five terms render distinctly and attention_required/awaiting-decision
  // with partially_restored -> exit 1, never exit 0.
  it("OPR.0.3.4.6 guard: rig restore renders all five terms distinctly + exit 1 for partially_restored", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "five-term", "--rig", "rig-1"]));

    const output = logs.join("\n");
    expect(output).toContain("a: resumed");
    expect(output).toContain("b: fresh-primed");
    expect(output).toContain("c: awaiting-decision");
    expect(output).toContain("d: attention_required");
    expect(output).toContain("e: failed");
    expect(output).toContain("partially_restored");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  // Test 6: restore snapshot not found (404)
  it("restore: snapshot not found (404) -> error", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "missing", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/not found/i);
  });

  // Test 7: restore in progress (409)
  it("restore: in progress (409) -> error", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "locked", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/in progress/i);
  });

  it("restore: running rig conflict (409) -> prints server message", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "running", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/stopped before restore/i);
  });

  it("restore: unusable snapshot conflict does not prescribe stopping the rig", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "unusable", "--rig", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toMatch(/not structurally restore-usable/i);
    expect(output).toMatch(/choose a different snapshot/i);
    expect(output).not.toMatch(/stop the rig/i);
  });

  // Test 8: snapshot with daemon stopped -> no HTTP
  it("snapshot: daemon stopped -> 'not running', no HTTP", async () => {
    const deps = stoppedDeps();
    const program = new Command();
    program.addCommand(snapshotCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));
    expect(logs.join("\n")).toMatch(/not running/i);
    expect(deps.clientFactory).not.toHaveBeenCalled();
  });

  // Test 9: restore with unhealthy daemon -> no HTTP
  it("restore: unhealthy daemon -> error, no HTTP", async () => {
    const deps = unhealthyDeps();
    const program = new Command();
    program.addCommand(restoreCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/did not respond|busy or stopped|unhealthy/i) // B8 supersession: epistemic guard language;
    expect(deps.clientFactory).not.toHaveBeenCalled();
  });

  // Test 10: snapshot uses stored port from daemon.json
  it("snapshot: uses stored custom port from daemon.json", async () => {
    const usedUrls: string[] = [];
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => {
          if (p === STATE_FILE) return JSON.stringify(runningState(port));
          return null;
        }),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
      }),
      clientFactory: (baseUrl) => {
        usedUrls.push(baseUrl);
        return new DaemonClient(baseUrl);
      },
    };

    const program = new Command();
    program.addCommand(snapshotCommand(deps));
    await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));

    expect(usedUrls[0]).toBe(`http://127.0.0.1:${String(port)}`);
  });

  // Test 11: createProgram: both snapshot AND restore mounted
  it("createProgram mounts both snapshot and restore commands", async () => {
    const deps = stoppedDeps();
    const program = createProgram({ snapshotDeps: deps, restoreDeps: deps });

    // Prove snapshot is mounted
    const snapLogs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "x"]));
    expect(snapLogs.join("\n")).toMatch(/not running/i);

    // Prove restore is mounted (re-create program since Commander consumes parseAsync)
    const program2 = createProgram({ snapshotDeps: deps, restoreDeps: deps });
    const restoreLogs = await captureLogs(() => program2.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "x"]));
    expect(restoreLogs.join("\n")).toMatch(/not running/i);
  });

  // Test 12: snapshot 500 -> generic error
  it("snapshot: 500 -> generic error message", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "broken"]));
    expect(logs.join("\n")).toMatch(/failed|error/i);
  });

  // Test 13: restore with daemon stopped -> no HTTP (symmetric with test 8)
  it("restore: daemon stopped -> 'not running', no HTTP", async () => {
    const deps = stoppedDeps();
    const program = new Command();
    program.addCommand(restoreCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/not running/i);
    expect(deps.clientFactory).not.toHaveBeenCalled();
  });
});

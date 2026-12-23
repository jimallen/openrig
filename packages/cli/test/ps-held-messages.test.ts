// OF-278: seven rig messages waited 160 to 382 min behind one question on 2026-11-07 and `rig ps` said nothing. The daemon serves
// `heldMessages` ({count, oldestAt, line}) on a seat with messages waiting; this pins what `rig ps` does with it: the human tables show the
// line in the trailing cell (joined to the posture note where there is one), --json carries the field only on a seat that has it.
// Harness as ps-seat-posture.test.ts.

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import http from "node:http";
import { Command } from "commander";
import { psCommand } from "../src/commands/ps.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";

function lifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve(({ ok: true }))),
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

const HELD = { count: 7, oldestAt: "2031-03-04T10:00:00.000Z", line: "7 held, oldest 6h21m" };
const BUSY = { kind: "busy", source: "runtime_hook", at: "2031-03-04T16:04:41.008Z", tool: "bash", line: "busy: running bash for 2 min (since 16:04Z)" };

function node(logicalId: string, extra: Record<string, unknown> = {}) {
  return {
    rigId: "rig-p", rigName: "q-rig", logicalId, podId: "pod-lab", podNamespace: "lab",
    canonicalSessionName: `${logicalId.replace(".", "-")}@q-rig`, nodeKind: "agent", runtime: "claude-code",
    sessionStatus: "running", startupStatus: "ready", restoreOutcome: "n-a", lifecycleState: "running",
    identityVerdict: null, latestError: null, terminalActive: true,
    hasAssignedWork: false, assignedWorkCount: 0, pendingWorkCount: 0, inProgressWorkCount: 0, blockedWorkCount: 0,
    agentActivity: { state: "needs_input", reason: "question_dialog", evidenceSource: "runtime_hook", sampledAt: "2031-03-04T17:10:00.000Z", evidence: "AskUserQuestion" },
    ...extra,
  };
}
const LACKS = { line: "Claude launched without the accept setting, see rig seat queued lab-lacks@q-rig" };
const NODES = [node("lab.lacks", { lacksSetting: LACKS, agentActivity: { state: "idle", reason: "stop", evidenceSource: "runtime_hook", sampledAt: "2031-03-04T17:10:00.000Z", evidence: null } }), node("lab.lacksheld", { heldMessages: HELD, lacksSetting: LACKS }), node("lab.asked", { heldMessages: HELD, conversationSize: { state: "known", bytes: 42 } }), node("lab.busyheld", { heldMessages: HELD, seatPosture: BUSY, agentActivity: { state: "running", reason: "stale_runtime_hook", evidenceSource: "runtime_hook", sampledAt: "2031-03-04T17:10:00.000Z", evidence: "bash" } }), node("lab.plain", { personaRelease: { state: "unknown", reason: "no launch record" }, conversationSize: { state: "unknown", reason: "not measured" } })];

describe("OF-278: rig ps shows how many messages wait for a seat", () => {
  let server: http.Server; let port: number; let savedSessionName: string | undefined;
  beforeAll(async () => {
    savedSessionName = process.env["OPENRIG_SESSION_NAME"]; delete process.env["OPENRIG_SESSION_NAME"];
    server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url?.match(/^\/api\/rigs\/rig-p\/nodes/)) res.end(JSON.stringify(NODES));
      else if (req.url === "/api/ps") res.end(JSON.stringify([{ rigId: "rig-p", name: "q-rig", rigName: "q-rig", nodeCount: 3, runningCount: 3, status: "running", lifecycleState: "running", uptime: "1h", latestSnapshot: null }]));
      else res.end("[]");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => { server.close(); if (savedSessionName !== undefined) process.env["OPENRIG_SESSION_NAME"] = savedSessionName; });

  function cmd(): Command {
    const deps: StatusDeps = {
      lifecycleDeps: { ...lifecycleDeps(), exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-10-26T00:00:00Z" }) : null)) },
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
    };
    const prog = new Command(); prog.exitOverride(); prog.addCommand(psCommand(deps)); return prog;
  }
  const line = (lines: string[], seat: string) => lines.find((l) => l.includes(seat));

  it("shows a persona verdict and its unknown reason in the human node view", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(lines).toContain("Persona (lab-plain@q-rig): unknown: no launch record");
  });

  it("shows conversation bytes and unknown reasons in the human node view", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(lines).toContain("Conversation (lab-asked@q-rig): 42 bytes");
    expect(lines).toContain("Conversation (lab-plain@q-rig): unknown: not measured");
  });

  it("includes conversation size in compact JSON", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]); });
    const nodes = JSON.parse(lines.join("")) as { canonicalSessionName: string; conversationSize?: unknown }[];
    expect(nodes.find(n => n.canonicalSessionName === "lab-asked@q-rig")?.conversationSize).toEqual({ state: "known", bytes: 42 });
    expect(nodes.find(n => n.canonicalSessionName === "lab-plain@q-rig")?.conversationSize).toEqual({ state: "unknown", reason: "not measured" });
  });

  it("allows explicit selection of conversation size", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "canonicalSessionName,conversationSize"]); });
    const envelope = JSON.parse(lines.join("")) as { entries: { canonicalSessionName: string; conversationSize?: unknown }[] };
    expect(envelope.entries.find(n => n.canonicalSessionName === "lab-asked@q-rig")?.conversationSize).toEqual({ state: "known", bytes: 42 });
  });

  it("compact text: a seat with waiting messages carries the held line, even when it is not busy; a seat with none does not", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(line(lines, "lab-asked@q-rig"), lines.join("\n")).toContain(`question_dialog; ${HELD.line}`);   // a seat that needs input: the held count joins its reason
    expect(line(lines, "lab-plain@q-rig")).toBeDefined();
    expect(line(lines, "lab-plain@q-rig")).not.toContain("held");
  });

  it("joins the held line to the posture note instead of hiding either", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(line(lines, "lab-busyheld@q-rig")).toContain(`${BUSY.line}; ${HELD.line}`);
  });

  it("a seat whose Claude lacks the accept setting says so with nothing held, after the held line, in --full and in --json (workspaces-9oyay)", async () => {
    const text = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(line(text, "lab-lacks@q-rig"), text.join("\n")).toContain(LACKS.line);
    expect(line(text, "lab-lacksheld@q-rig")).toContain(`question_dialog; ${HELD.line}; ${LACKS.line}`);
    expect(line(text, "lab-plain@q-rig")).not.toContain("accept setting");
    const full = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--full"]); });
    expect(line(full, "lab-lacks@q-rig")).toContain(LACKS.line);
    const json = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]); });
    const nodes = JSON.parse(json.join("")) as { canonicalSessionName: string; lacksSetting?: unknown }[];
    expect(nodes.filter((n) => "lacksSetting" in n).map((n) => [n.canonicalSessionName, n.lacksSetting])).toEqual([["lab-lacks@q-rig", LACKS], ["lab-lacksheld@q-rig", LACKS]]);
    const picked = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "canonicalSessionName,lacksSetting"]); });
    expect(picked.join("")).toContain(LACKS.line);
  });

  it("--full text carries the held line in the trailing cell", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--full"]); });
    expect(line(lines, "lab-asked@q-rig"), lines.join("\n")).toContain(HELD.line);
  });

  it("--json (compact) carries heldMessages whole where there is a wait and leaves the key off every other row (token budget)", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]); });
    const nodes = JSON.parse(lines.join("")) as { canonicalSessionName: string; heldMessages?: unknown; personaRelease?: unknown }[];
    const asked = must(nodes.find((n) => n.canonicalSessionName === "lab-asked@q-rig"), "lab-asked node");
    const plain = must(nodes.find((n) => n.canonicalSessionName === "lab-plain@q-rig"), "lab-plain node");
    expect(asked.heldMessages).toEqual(HELD);
    expect("heldMessages" in plain).toBe(false);
    expect(plain.personaRelease).toEqual({ state: "unknown", reason: "no launch record" });
  });

  it("--fields heldMessages selects it", async () => {
    const lines = await capture(async () => { await cmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "canonicalSessionName,heldMessages"]); });
    const envelope = JSON.parse(lines.join("")) as { entries: { canonicalSessionName: string; heldMessages?: unknown }[] };
    expect(must(envelope.entries.find((n) => n.canonicalSessionName === "lab-asked@q-rig"), "lab-asked entry").heldMessages).toEqual(HELD);
  });
});

// workspaces-vf4pb.5: a real daemon (createDaemon) counts Claude Code's native Code Mode, REPL cells and the tool calls made from them,
// from each live Claude seat's own transcript, and says unknown for a seat whose transcript it cannot read. The transcripts hold the
// record shape measured on Claude Code 2.1.354. Not proven here: a real Claude writing them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateGraph } from "../src/domain/edg/ports.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { createDaemon } from "../src/startup.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { censusTimeout } from "./helpers/wait-timeout.js";

vi.setConfig({ testTimeout: censusTimeout(8_900) });

afterEach(() => {
  vi.unstubAllEnvs();
});

const AT = "2026-12-20T10:00:00.000Z";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolUse(session: string, id: string, name: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", sessionId: session, timestamp: AT, message: { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] }, ...extra });
}

/** The seat row of a summary body for one owner. */
function seatRow(body: Record<string, unknown>, owner: string): Record<string, unknown> | undefined {
  const rows: unknown[] = Array.isArray(body["byRigSeat"]) ? body["byRigSeat"] : [];
  return rows.filter(isRecord).find((row) => row["ownerSession"] === owner);
}

describe("workspaces-vf4pb.5: the daemon counts Claude native Code Mode per seat", () => {
  it("counts REPL cells and their tool calls from the seat's own transcript, verifies its Code Mode graph, and never shows an unread seat as 0", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb5-daemon-"));
    const home = path.join(root, "home");
    const seatHome = path.join(home, ".claude-seat");
    const projects = path.join(seatHome, "projects", "-work");
    fs.mkdirSync(projects, { recursive: true });
    fs.mkdirSync(path.join(home, ".openrig"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENRIG_HOME", path.join(home, ".openrig"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    vi.stubEnv("CODEX_HOME", "");
    const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      const { rigRepo, sessionRegistry } = daemon.deps;
      const live = rigRepo.createRig("alpha");
      const archived = rigRepo.createRig("beta");
      daemon.db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run(AT, archived.id);
      const addClaudeSeat = (rig: typeof live, logical: string, name: string, transcript: string, recorded: string | null): void => {
        const node = rigRepo.addNode(rig.id, logicalId(logical), { runtime: "claude-code", claudeConfigDir: seatHome });
        const session = sessionRegistry.registerSession(node.id, sessionName(name));
        forceSessionStatus(sessionRegistry, session.id, "running");
        daemon.db.prepare("UPDATE sessions SET claude_config_dir = ?, resume_type = 'claude_id', resume_token = ? WHERE id = ?").run(seatHome, recorded, session.id);
        daemon.db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(node.id);
        daemon.db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, 1, ?, 'initial')").run(`t-${name}`, node.id, `g-${name}`);
        daemon.db.prepare("INSERT INTO seat_native_endpoints (node_id, session_name, generation, transcript_path, registered_at) VALUES (?, ?, ?, ?, ?)").run(node.id, name, `g-${name}`, transcript, AT);
      };
      const own = path.join(projects, "own-session.jsonl");
      fs.writeFileSync(own, `${[
        JSON.stringify({ type: "mode", sessionId: "own-session" }),
        toolUse("own-session", "toolu_1", "REPL"),
        toolUse("own-session", "repl_a", "Bash", { isVirtual: true }),
        toolUse("own-session", "repl_b", "Read", { isVirtual: true }),
        toolUse("own-session", "toolu_2", "REPL"),
        toolUse("own-session", "repl_c", "Bash", { isVirtual: true }),
      ].join("\n")}\n`);
      const outside = path.join(root, "elsewhere.jsonl");
      fs.writeFileSync(outside, `${toolUse("elsewhere", "toolu_9", "REPL")}\n`);

      addClaudeSeat(live, "build.impl", "build-impl@alpha", own, "own-session");
      addClaudeSeat(live, "build.gone", "build-gone@alpha", path.join(projects, "gone.jsonl"), "gone");
      addClaudeSeat(live, "build.outside", "build-outside@alpha", outside, "elsewhere");
      // review-318 F1: the endpoint names a transcript of the same home that is another session's, or nothing vouches for it.
      addClaudeSeat(live, "build.crossed", "build-crossed@alpha", own, "its-own-session");
      addClaudeSeat(live, "build.unrecorded", "build-unrecorded@alpha", own, null);
      addClaudeSeat(archived, "build.old", "build-old@beta", own, "own-session");

      const raw = { version: 1, graph_id: "g-claude", nodes: [{ id: "s1", kind: "exec", argv: ["true"] }] };
      const checked = validateGraph(raw);
      if (!checked.ok) throw new Error("fixture graph refused");
      const posted = await daemon.app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          graph: { graphId: "g-claude", graphHash: checked.spec.graphHash, scope: "in_seat", rigId: null, ownerSession: "build-impl@alpha",
            workflowInstanceId: null, rootQitemId: null, specJson: JSON.stringify(raw), status: "completed", codeMode: true, createdAt: AT, updatedAt: AT },
          executions: [],
          certificates: [],
        }),
      });
      expect(posted.status).toBe(200);

      const response = await daemon.app.request("/api/graphs/summary?rig=alpha");
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      if (!isRecord(body)) throw new Error("summary is not an object");
      expect(seatRow(body, "build-impl@alpha")).toMatchObject({
        graphs: 1,
        claudeNativeRepl: { cells: 2, toolCalls: 3 },
        claudeTranscriptCoverage: { status: "complete", windowCovered: true },
      });
      expect(body["codeModeShare"]).toBe(1);
      expect(body["codeModeShareCoverage"]).toEqual({ status: "complete", verifiedGraphs: 1, unverifiableGraphs: 0 });
      expect(seatRow(body, "build-gone@alpha")).toMatchObject({ claudeNativeRepl: null, claudeTranscriptCoverage: { status: "missing", windowCovered: false } });
      expect(seatRow(body, "build-outside@alpha")).toMatchObject({ claudeNativeRepl: null, claudeTranscriptCoverage: { status: "unreadable", windowCovered: false } });
      expect(seatRow(body, "build-crossed@alpha")).toMatchObject({ claudeNativeRepl: null, claudeTranscriptCoverage: { status: "unreadable", windowCovered: false } });
      expect(seatRow(body, "build-unrecorded@alpha")).toMatchObject({ claudeNativeRepl: null, claudeTranscriptCoverage: { status: "missing", windowCovered: false } });
      expect(body["claudeNativeRepl"]).toEqual({ cells: 2, toolCalls: 3 });
      expect(body["claudeTranscriptUncoveredSeats"]).toBe(4);
      expect(body["claudeNativeReplAvailability"]).toBe("partial");

      const everyRig: unknown = await (await daemon.app.request("/api/graphs/summary")).json();
      if (!isRecord(everyRig)) throw new Error("summary is not an object");
      expect(seatRow(everyRig, "build-old@beta")).toBeUndefined();
    } finally {
      daemon.contextMonitor.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

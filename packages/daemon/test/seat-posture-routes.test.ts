import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// OF-267 — route wiring pins, like activity-background-job-routes.test.ts: the unit rows (seat-posture.test.ts) prove the rule, these
// prove the two node route call sites hand the hc terminal-status reader to it, so `rig ps` sees a Pi seat's busy report. (The UI graph
// route does not serve seatPosture and is not given the reader: nothing there would read it, and it is polled.)
//   GET /api/rigs/:id/nodes            (rig ps)        routes/sessions.ts
//   GET /api/rigs/:id/nodes/:logicalId (node detail)   routes/sessions.ts
// Real AgentActivityStore rows over the real routes; the hook is 66 minutes older than the request (relative to the clock the route reads).
import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { SeatTerminalStatusReader } from "../src/domain/seat-posture.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const SESSION = "build-arch@eztrack";

function piSeat(reader: SeatTerminalStatusReader | undefined) {
  const db = createFullTestDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const reg = new SessionRegistry(new SqliteSessionRecords(db));
  const rig = rigRepo.createRig("eztrack");
  const node = rigRepo.addNode(rig.id, mintLogicalId("build.arch"), { runtime: "pi" });
  forceSessionStatus(reg, reg.registerSession(node.id, mintSessionName(SESSION)).id, "running");
  seedSeatBinding(reg, node.id, { tmuxSession: SESSION, attachmentType: "tmux" });
  const writer = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
    sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
    eventBus: new EventBus(new SqliteRigEventLog(db)),
    resolveOccupantGeneration: (nodeId) => reg.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (nodeId, generation) => reg.isOccupantGenerationRegistered(nodeId, generation),
  });
  const hookAt = new Date(Date.now() - 66 * 60_000).toISOString();
  expect(writer.recordHookEvent({ runtime: "pi", sessionName: SESSION, hookEvent: "PreToolUse", subtype: "bash", occurredAt: hookAt, generation: reg.currentOccupantTenure(node.id)?.generationUuid ?? null }).ok).toBe(true);
  const { app } = createTestApp(db, { appDeps: reader ? { seatTerminalStatus: reader } : {} });
  return { app, rig, db };
}

const sinceMs = Date.now() - 70 * 60_000;
const working: SeatTerminalStatusReader = (seat) => Promise.resolve(seat === SESSION ? { live: true, status: "working", sinceMs } : null);

describe("a Pi seat silent in a tool call, through the node routes", () => {
  it("GET /nodes: with the core's status the posture is busy, from hc status; ACTIVITY still reads the stale hook", async () => {
    const { app, rig, db } = piSeat(working);
    const seat = ((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as { canonicalSessionName?: string; seatPosture?: { line?: string }; agentActivity?: unknown }[]).find((n) => n.canonicalSessionName === SESSION);
    // workspaces-o9o.4: the newest hook is an open tool start, so busy names that tool and times it from its start, not the run's.
    // workspaces-o9o.4: busy for the run (hc), the open call named as unended, never as running (verify-qa F1).
    expect(seat?.seatPosture).toMatchObject({ kind: "busy", source: "hc_status", tool: "bash", toolConfirmed: false, at: new Date(sinceMs).toISOString() });
    expect(seat?.seatPosture?.line).toMatch(/^busy: working since .*Z \(hc status\); bash started .*Z, 66 min ago, no end recorded$/);
    expect(seat?.agentActivity).toMatchObject({ state: "unknown", reason: "stale_runtime_hook" });
    db.close();
  });

  it("GET /nodes: without a reader (no hc core) the posture is the hook's unknown-open-turn", async () => {
    const { app, rig, db } = piSeat(undefined);
    const seat = ((await (await app.request(`/api/rigs/${rig.id}/nodes`)).json()) as { canonicalSessionName?: string; seatPosture?: { line?: string } }[]).find((n) => n.canonicalSessionName === SESSION);
    expect(seat?.seatPosture).toMatchObject({ kind: "unknown-open-turn", source: "runtime_hook", tool: "bash" });
    expect(seat?.seatPosture?.line).toMatch(/^unknown: bash started .*Z, 66 min ago, no end recorded$/);
    db.close();
  });

  it("GET /nodes/:logicalId (detail) agrees with the list", async () => {
    const { app, rig, db } = piSeat(working);
    const detail = (await (await app.request(`/api/rigs/${rig.id}/nodes/build.arch`)).json()) as Record<string, unknown>;
    expect(detail["seatPosture"]).toMatchObject({ kind: "busy", source: "hc_status" });
    db.close();
  });
});

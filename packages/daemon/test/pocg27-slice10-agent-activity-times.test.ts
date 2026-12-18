import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-pocg.27 Slice 10: AgentActivity.eventAt (Instant | TimeText | null) and
// AgentActivity.sampledAt (Instant | TimeText), retiring the final 2 PENDING entries (PENDING_LENGTH 2 -> 0).
// Pins: activityTimeOf brand preservation, live producer canonical Instant emission,
// legacy/damaged JSON deserialization tolerance in AgentActivityStore, and eb33 Pi self-report rung branding.

import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { idleSpellStart } from "../src/domain/idle-seat-alert.js";
import { attachAgentActivity } from "../src/domain/node-inventory.js";
import { probeSessionActivity } from "../src/domain/session-transport.js";
import { activityTimeOf, parseInstant, type Instant, type TimeText } from "../src/domain/time-values.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { SessionTransportTerminal } from "../src/domain/session-transport.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
afterEach(() => { while (opened.length > 0) must(opened.pop()).close(); });

function fixture(fixedNow: Date) {
  const db = createDb();
  opened.push(db);
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRecords = new SqliteSessionRecords(db);
  const sessionRegistry = new SessionRegistry(sessionRecords);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("pocg27-s10");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "pi", cwd: "/tmp" });
  const sessionName = mintSessionName("dev-impl@pocg27-s10");
  const session = sessionRegistry.registerSession(node.id, sessionName);
  forceSessionStatus(sessionRegistry, session.id, "running");
  const store = new AgentActivityStore({
    sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
    eventBus,
    clock: c5ClockFromDate(() => fixedNow),
  });
  return { db, rigRepo, sessionRegistry, eventBus, rig, node, sessionName, store };
}

describe("workspaces-pocg.27 Slice 10 — AgentActivity.sampledAt & eventAt value objects", () => {
  it("activityTimeOf validates canonical ISO-8601 UTC ms as Instant and preserves non-canonical/damaged text verbatim as TimeText", () => {
    const canonical = "2026-12-07T22:00:00.123Z";
    const brandedCanonical: Instant | TimeText = activityTimeOf(canonical);
    expect(brandedCanonical).toBe(canonical);
    expect(parseInstant(brandedCanonical)).toBe(canonical);

    for (const nonCanonical of ["2026-12-07T22:00:00Z", "2026-12-07 22:00:00", "not-a-timestamp", ""]) {
      const preserved: Instant | TimeText = activityTimeOf(nonCanonical);
      expect(preserved).toBe(nonCanonical);
      expect(() => parseInstant(preserved)).toThrow();
    }
  });

  it("AgentActivityStore.recordHookEvent mints canonical Instant sampledAt and eventAt (normalizing non-canonical occurredAt and falling back on invalid)", () => {
    const fixedNow = new Date("2026-12-07T22:10:00.250Z");
    const { store, sessionName } = fixture(fixedNow);

    const normalized = store.recordHookEvent({
      sessionName,
      runtime: "pi",
      hookEvent: "PreToolUse",
      subtype: "bash",
      occurredAt: "2026-12-07T22:09:55Z",
    });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) throw new Error("expected ok");
    expect(parseInstant(normalized.activity.sampledAt)).toBe("2026-12-07T22:10:00.250Z");
    expect(parseInstant(must(normalized.activity.eventAt))).toBe("2026-12-07T22:09:55.000Z");

    const invalidFallback = store.recordHookEvent({
      sessionName,
      runtime: "pi",
      hookEvent: "Stop",
      occurredAt: "not-a-date",
    });
    expect(invalidFallback.ok).toBe(true);
    if (!invalidFallback.ok) throw new Error("expected ok");
    expect(parseInstant(invalidFallback.activity.sampledAt)).toBe("2026-12-07T22:10:00.250Z");
    expect(parseInstant(must(invalidFallback.activity.eventAt))).toBe("2026-12-07T22:10:00.250Z");
  });

  it("AgentActivityStore deserializes legacy/damaged JSON rows without throwing and preserves verbatim text", () => {
    const fixedNow = new Date("2026-12-07T22:15:00.000Z");
    const { db, rig, node, sessionName, store } = fixture(fixedNow);

    const insertRaw = (payload: string) => {
      db.prepare("INSERT INTO events (type, rig_id, node_id, payload) VALUES ('agent.activity', ?, ?, ?)").run(rig.id, node.id, payload);
    };

    // Corrupt JSON row is ignored safely.
    insertRaw("{broken-json");
    expect(store.getLatestRecorded(node.id)).toBeNull();

    // Legacy non-canonical ISO and damaged strings survive verbatim without crashing.
    insertRaw(JSON.stringify({
      sessionName,
      activity: {
        state: "running",
        reason: "legacy_hook",
        evidenceSource: "runtime_hook",
        sampledAt: "legacy-sampled-text",
        eventAt: "not-a-timestamp",
        evidence: null,
        rawEvent: "PreToolUse",
      },
    }));
    const recorded = store.getLatestRecorded(node.id);
    expect(recorded).not.toBeNull();
    expect(must(recorded).sampledAt).toBe("legacy-sampled-text");
    expect(must(recorded).eventAt).toBe("not-a-timestamp");

    // Read-time freshness check fails closed (unknown/stale, never fresh) when timestamps are unparseable, emitting canonical Instant sampledAt.
    const latest = store.getLatestForNode({ nodeId: node.id, now: fixedNow });
    expect(latest).not.toBeNull();
    expect(must(latest).state).toBe("unknown");
    expect(must(latest).reason).toBe("stale_runtime_hook");
    expect(must(latest).stale).toBe(true);
    expect(parseInstant(must(latest).sampledAt)).toBe("2026-12-07T22:15:00.000Z");
    expect(must(latest).eventAt).toBe("not-a-timestamp");

    // Non-canonical ISO eventAt stays byte-identical on read (not rewritten to .000Z).
    insertRaw(JSON.stringify({
      sessionName,
      activity: {
        state: "idle",
        reason: "stop",
        evidenceSource: "runtime_hook",
        sampledAt: "2026-12-07T22:14:00Z",
        eventAt: "2026-12-07T22:14:00Z",
        evidence: null,
        rawEvent: "Stop",
      },
    }));
    const nonCanon = store.getLatestRecorded(node.id);
    expect(must(nonCanon).sampledAt).toBe("2026-12-07T22:14:00Z");
    expect(must(nonCanon).eventAt).toBe("2026-12-07T22:14:00Z");

    // O1 pin: damaged rows with missing, non-string, or empty sampledAt (even with numeric or recent eventAt)
    // degrade safely on getLatestRecorded AND are NEVER treated as fresh activity by staleness checks.
    for (const damaged of [
      { state: "idle", reason: "null_event", evidenceSource: "runtime_hook", eventAt: null, evidence: null, rawEvent: "Stop" },
      { state: "running", reason: "numeric_sampled", evidenceSource: "runtime_hook", sampledAt: 12345, eventAt: 67890, evidence: null, rawEvent: "PreToolUse" },
      { state: "running", reason: "empty_sampled_recent_event", evidenceSource: "runtime_hook", sampledAt: "", eventAt: "2026-12-07T22:14:55.000Z", evidence: null, rawEvent: "PreToolUse" },
    ]) {
      const isolated = fixture(fixedNow);
      isolated.db.prepare("INSERT INTO events (type, rig_id, node_id, payload) VALUES ('agent.activity', ?, ?, ?)").run(
        isolated.rig.id,
        isolated.node.id,
        JSON.stringify({ sessionName: isolated.sessionName, activity: damaged }),
      );
      const rawRecorded = isolated.store.getLatestRecorded(isolated.node.id);
      expect(rawRecorded).not.toBeNull();
      expect(must(rawRecorded).sampledAt).toBe("");
      if (damaged.eventAt === null) expect(must(rawRecorded).eventAt).toBeNull();
      if (typeof damaged.eventAt === "number") expect(must(rawRecorded).eventAt).toBeUndefined();
      const evaluated = isolated.store.getLatestForNode({ nodeId: isolated.node.id, now: fixedNow });
      expect(evaluated).not.toBeNull();
      expect(must(evaluated).state).toBe("unknown");
      expect(must(evaluated).reason).toBe("stale_runtime_hook");
      expect(must(evaluated).stale).toBe(true);
      if (damaged.eventAt === null || typeof damaged.eventAt === "number") {
        expect(idleSpellStart([rawRecorded])).toBeNull();
      }
    }
  });

  it("T2 pin: staleness compares parsed instants numerically, never lexicographically on text", () => {
    const evaluateLegacyEvent = (eventAt: string, now: Date) => {
      const f = fixture(now);
      f.db.prepare("INSERT INTO events (type, rig_id, node_id, payload) VALUES ('agent.activity', ?, ?, ?)").run(
        f.rig.id,
        f.node.id,
        JSON.stringify({
          sessionName: f.sessionName,
          activity: {
            state: "running",
            reason: "pre_tool_use",
            evidenceSource: "runtime_hook",
            sampledAt: "2026-12-07T11:59:00.000Z",
            eventAt,
            evidence: null,
            rawEvent: "PreToolUse",
          },
        }),
      );
      return f.store.getLatestForNode({ nodeId: f.node.id, now });
    };

    const referenceNow = new Date("2026-12-07T12:00:00.000Z");

    // Case 1 (negative offset, 1 min old = FRESH, yet lexicographically "< 11:55:00.000Z" cutoff).
    // "2026-12-07T09:59:00-02:00" === 2026-12-07T11:59:00.000Z (60s old < 300s).
    const negOffset = evaluateLegacyEvent("2026-12-07T09:59:00-02:00", referenceNow);
    expect(negOffset).toMatchObject({ state: "running", stale: false, eventAt: "2026-12-07T09:59:00-02:00" });

    // Case 2 (positive offset, 10 min old = STALE, yet lexicographically "> 12:00:00.000Z" now).
    // "2026-12-07T13:50:00+02:00" === 2026-12-07T11:50:00.000Z (600s old > 300s).
    const posOffset = evaluateLegacyEvent("2026-12-07T13:50:00+02:00", referenceNow);
    expect(posOffset).toMatchObject({ state: "unknown", reason: "stale_runtime_hook", stale: true, eventAt: "2026-12-07T13:50:00+02:00" });

    // Case 3 (missing-ms UTC "Z" vs ".001Z" cutoff: 300,001 ms old = STALE, yet 'Z' (90) > '.' (46) lexicographically).
    const missingMs = evaluateLegacyEvent("2026-12-07T11:55:00Z", new Date("2026-12-07T12:00:00.001Z"));
    expect(missingMs).toMatchObject({ state: "unknown", reason: "stale_runtime_hook", stale: true, eventAt: "2026-12-07T11:55:00Z" });
  });

  it("attachAgentActivity (incl. eb33 Pi self-report rung) and probeSessionActivity emit branded sampledAt with JSON wire parity", async () => {
    const fixedNow = new Date("2026-12-07T22:20:00.000Z");
    const { db, rig, sessionName, store } = fixture(fixedNow);
    const tmux = stubOf<SessionTransportTerminal>({
      probeSession: () => Promise.resolve({ state: "absent" }),
    });

    // Cheap default (no hook): canonical Instant sampledAt.
    const entries = inventoryOver(db).ofRig(rig.id);
    const cheap = await attachAgentActivity(entries, {
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      activityStore: store,
      clock: { now: () => c1InstantOf(fixedNow) },
    });
    const cheapActivity: AgentActivity = must(must(cheap[0]).agentActivity);
    expect(parseInstant(cheapActivity.sampledAt)).toBe("2026-12-07T22:20:00.000Z");

    // eb33 Pi self-report rung: brands lastEvidenceAt cleanly and preserves JSON string wire shape.
    const selfReportTime = "2026-12-07T22:19:45.000Z";
    const piSelfReported = await attachAgentActivity(entries, {
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      activityStore: store,
      clock: { now: () => c1InstantOf(fixedNow) },
      seatActivity: {
        getSeatActivity: () => null,
        getSeatStateBySession: () => stubOf<ArbitratedSeatState>({
          activity: "idle-at-prompt",
          decidedBy: "self-report",
          changedAt: selfReportTime,
          needsInput: { count: 0, reason: null },
          rungs: [stubOf<ArbitratedSeatState["rungs"][number]>({ rung: "self-report", lastEvidenceAt: selfReportTime })],
        }),
      },
    });
    expect(must(piSelfReported[0]).agentActivity?.reason).toBe("runner_sidecar_idle");
    expect(parseInstant(must(must(piSelfReported[0]).agentActivity).sampledAt)).toBe(selfReportTime);
    expect(JSON.parse(JSON.stringify(must(piSelfReported[0]).agentActivity))).toMatchObject({
      sampledAt: selfReportTime,
      evidenceSource: "runner_sidecar",
    });

    // probeSessionActivity: canonical Instant sampledAt.
    const probed = await probeSessionActivity({ clock: systemClock,
      sessionName,
      runtime: "pi",
      attachmentType: "tmux",
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      now: fixedNow,
    });
    expect(parseInstant(probed.sampledAt)).toBe("2026-12-07T22:20:00.000Z");
  });
});

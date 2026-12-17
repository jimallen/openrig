import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { requirePresent } from "./helpers/require-present.js";
import { parseInstant } from "../src/domain/time-values.js";
// Slice 15 — `attachTerminalActivityAndWork` non-inference test pack.
//
// HG-3 (both directions) + HG-4 (non-inference contract) at the
// per-node enrichment level. The ps-projection counts are derived from
// these fields, but the UI + `rig ps --json` also need per-node
// visibility — this test pack pins that surface.
//
// Discriminator pattern (per banked feedback_specific_review_recommendations_get_acted_on):
//   - DIRECTION A: active + no work → terminalActive=true, hasAssignedWork=false
//   - DIRECTION B: silent + queued work → terminalActive=false, hasAssignedWork=true
//   BOTH must pass — that's what proves the two primitives are computed
//   independently. Either alone is symmetry-breakable.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { attachTerminalActivityAndWork } from "../src/domain/node-inventory.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import type { StructuralObservation } from "../src/domain/seat-structural-activity-service.js";
import type { BackgroundJobs } from "../src/domain/session-transport.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import {
  countAssignedWorkForSession,
  countPendingWorkForSession,
} from "../src/domain/ps-projection.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { stubOf } from "./helpers/tmux-stub.js";

function seedRig(db: Database.Database, name: string): string {
  const id = `rig-${name}`;
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(id, name);
  return id;
}
function seedNode(db: Database.Database, rigId: string, logicalId: string): string {
  const id = `node-${rigId}-${logicalId}`;
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)").run(id, rigId, logicalId);
  return id;
}
function seedSession(db: Database.Database, nodeId: string, sessionName: string, status = "running"): void {
  const id = `sess-${nodeId}-${String(Date.now())}-${String(Math.random())}`;
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, nodeId, sessionName, status, new Date().toISOString().replace("T", " ").slice(0, 19));
}
function seedQitem(
  db: Database.Database,
  destinationSession: string,
  state: string,
  body = "test-body",
): string {
  const id = `q-${String(Date.now())}-${String(Math.random())}`;
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  db.prepare(`
    INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body)
    VALUES (?, ?, ?, ?, ?, ?, 'routine', 'routine', ?)
  `).run(id, ts, ts, "op@test", destinationSession, state, body);
  return id;
}

function seedPendingQitem(db: Database.Database, destinationSession: string, body = "test-body"): void {
  seedQitem(db, destinationSession, "pending", body);
}

function makeSeatActivityFor(activeBySession: Record<string, boolean | null>): SeatActivityService {
  return stubOf<SeatActivityService>({
    getSeatActivity: (paneId: string) => {
      if (!(paneId in activeBySession)) return null;
      const isActive = activeBySession[paneId];
      if (isActive === undefined || isActive === null) return null;
      return {
        paneId: mintSessionName(paneId),
        isActiveWithinWindow: isActive,
        silenceWindowSeconds: 3,
        lastObservedAt: "2026-05-16T00:00:00.000Z",
        lastActivityAt: "2026-05-15T23:59:40.000Z",
      };
    },
  });
}

describe("attachTerminalActivityAndWork — slice 15 per-node enrichment", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("HG-3 DIRECTION A — node producing output with NOTHING queued: terminalActive=true, hasAssignedWork=false", () => {
    const rig = seedRig(db, "active-only");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");

    const baseEntries = inventoryOver(db).ofRig(mintRigId(rig));
    const seatActivity = makeSeatActivityFor({ "dev@rig": true });
    const [entry] = attachTerminalActivityAndWork(baseEntries, { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });

    expect(requirePresent(entry).terminalActive).toBe(true);
    expect(requirePresent(entry).hasAssignedWork).toBe(false);
    expect(requirePresent(entry).pendingWorkCount).toBe(0);
  });

  // workspaces-0yz3: the entry is served with its table status, decided from the same enrichment. With no activity source wired the seat has no evidence
  // either way (unknown); a session that is not running is not_running, whatever else is wired.
  it("0yz3: the enriched entry carries seatStatus", () => {
    const rig = seedRig(db, "status-served");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    const m = seedNode(db, rig, "gone");
    seedSession(db, m, "gone@rig", "exited");
    const entries = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    const statusOf = (logicalId: string) => entries.find((e) => String(e.logicalId) === logicalId)?.seatStatus?.status;
    expect(statusOf("dev")).toBe("unknown");
    expect(statusOf("gone")).toBe("not_running");
  });

  // verify-screen N1 (0yz3a review, C9): the served status reads the entry's LIFTED activity (OF-34), never the raw oracle: an arbitrated idle with a background
  // job running is working, so the seat is active; without the job it is idle.
  it("0yz3: seatStatus reads the lifted activity: an idle verdict with a background job is active, without one idle", () => {
    const rig = seedRig(db, "status-lift");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    class IdleVerdict extends SeatActivityService {
      override getSeatStateBySession(): ArbitratedSeatState {
        return { seatNodeId: mintNodeId(rig), activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, needsInputEvidence: null, decidedBy: null, seq: 1,
          changedAt: "2026-05-16T00:00:00.000Z", rungs: [], lastSwap: null };
      }
    }
    const seatActivity = new IdleVerdict({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date("2026-05-16T00:00:00Z"))()) } });
    const observed = (jobs: BackgroundJobs | null) => ({ getStructuralActivity: (): StructuralObservation => ({ state: "agent_idle", reason: "idle_prompt", evidence: null, observedAt: "2026-05-16T00:00:00.000Z", backgroundJobs: jobs }) });
    const statusWith = (jobs: BackgroundJobs | null) => requirePresent(attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)),
      { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity, structuralActivity: observed(jobs) })[0]).seatStatus?.status;
    expect(statusWith({ count: 1, evidence: "1 shell" })).toBe("active");
    expect(statusWith(null)).toBe("idle");
  });

  // workspaces-de3o: the served entry carries the arbitrated needs-input answer (needsInputSignal, arbitratedNeedsInputSignal over the oracle's
  // state), and its seatStatus reads it first: an authoritative rung that observed the seat clear wins over a hook still saying needs_input;
  // a count of 0 that no such rung supplied is no answer, and the hook decides.
  it("de3o: an arbitrated clear outranks a stale needs_input hook in the served status; an unobserved 0 leaves it to the hook", () => {
    const rig = seedRig(db, "status-needs-input");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    const stateWith = (needsInputEvidence: ArbitratedSeatState["needsInputEvidence"]) => new (class extends SeatActivityService {
      override getSeatStateBySession(): ArbitratedSeatState {
        return { seatNodeId: mintNodeId(rig), activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, needsInputEvidence, decidedBy: null, seq: 1,
          changedAt: "2026-05-16T00:00:00.000Z", rungs: [], lastSwap: null };
      }
    })({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((() => new Date("2026-05-16T00:00:00Z"))()) } });
    const hookWaits = inventoryOver(db).ofRig(mintRigId(rig)).map((e) => ({ ...e,
      agentActivity: { state: "needs_input" as const, reason: "permission prompt", evidenceSource: "runtime_hook" as const, sampledAt: parseInstant("2026-05-16T00:00:00.000Z"), evidence: null } }));
    const served = (needsInputEvidence: ArbitratedSeatState["needsInputEvidence"]) =>
      requirePresent(attachTerminalActivityAndWork(hookWaits, { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity: stateWith(needsInputEvidence) })[0]);
    const clear = served({ rung: "lifecycle-hooks", observedAt: "2026-05-16T00:00:00.000Z" });
    expect(clear.activityState?.needsInputSignal).toBe(false);
    expect(clear.seatStatus?.status).toBe("idle");
    const unobserved = served(null);
    expect(unobserved.activityState?.needsInputSignal).toBeNull();
    expect(unobserved.seatStatus).toMatchObject({ status: "needs_input", decidedBy: "the seat's runtime hook" });
  });

  it("HG-3 DIRECTION B — node SILENT with queued work: terminalActive=false, hasAssignedWork=true", () => {
    const rig = seedRig(db, "work-only");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    seedPendingQitem(db, "dev@rig");

    const baseEntries = inventoryOver(db).ofRig(mintRigId(rig));
    const seatActivity = makeSeatActivityFor({ "dev@rig": false });
    const [entry] = attachTerminalActivityAndWork(baseEntries, { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });

    expect(requirePresent(entry).terminalActive).toBe(false);
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
  });

  it("HG-4 non-inference — flipping ONLY activity does not move hasAssignedWork; flipping ONLY queue does not move terminalActive", () => {
    const rig = seedRig(db, "non-inf");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    const baseEntries = inventoryOver(db).ofRig(mintRigId(rig));

    // (a) silent + no work
    let seatActivity = makeSeatActivityFor({ "dev@rig": false });
    let [entry] = attachTerminalActivityAndWork(baseEntries, { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });
    expect(requirePresent(entry).terminalActive).toBe(false);
    expect(requirePresent(entry).hasAssignedWork).toBe(false);

    // (b) flip ONLY queue (add pending qitem); activity input unchanged.
    //     terminalActive MUST hold steady, hasAssignedWork MUST flip true.
    seedPendingQitem(db, "dev@rig");
    [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });
    expect(requirePresent(entry).terminalActive).toBe(false); // unchanged ⟹ no queue→active inference
    expect(requirePresent(entry).hasAssignedWork).toBe(true);

    // (c) flip ONLY activity (active observation); queue input unchanged.
    //     hasAssignedWork MUST hold steady, terminalActive MUST flip true.
    seatActivity = makeSeatActivityFor({ "dev@rig": true });
    [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });
    expect(requirePresent(entry).terminalActive).toBe(true);
    expect(requirePresent(entry).hasAssignedWork).toBe(true); // unchanged ⟹ no active→hasWork inference
  });

  it("no SeatActivity observation → terminalActive=null (distinct from false)", () => {
    const rig = seedRig(db, "no-obs");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");

    const baseEntries = inventoryOver(db).ofRig(mintRigId(rig));
    const seatActivity = stubOf<SeatActivityService>({ getSeatActivity: () => null });
    const [entry] = attachTerminalActivityAndWork(baseEntries, { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });

    // null ≠ false: consumers must treat "no signal" distinctly from
    // "definitely idle" so a non-tmux seat doesn't read as idle.
    expect(requirePresent(entry).terminalActive).toBeNull();
    expect(requirePresent(entry).hasAssignedWork).toBe(false);
  });

  it("no seatActivity service wired → terminalActive=undefined (the field is absent, not a value claim)", () => {
    const rig = seedRig(db, "no-svc");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");

    const baseEntries = inventoryOver(db).ofRig(mintRigId(rig));
    const [entry] = attachTerminalActivityAndWork(baseEntries, { assignedWork: () => inventoryOver(db).assignedWorkBySession() });

    expect(requirePresent(entry).terminalActive).toBeUndefined();
    expect(requirePresent(entry).hasAssignedWork).toBe(false); // queue check still runs
  });

  // ── ARCH RULING 3a947fb1: the per-seat projection surfaces the RAW
  // ── lastActivityAt fact alongside terminalActive — projected verbatim, null
  // ── when no observation (honest absence, parallel to terminalActive), and
  // ── with NO ageSeconds sibling (C3 — age is derived renderer-side).
  it("projects lastActivityAt VERBATIM from the observation (raw fact, distinct from lastObservedAt) — and no ageSeconds sibling (C3)", () => {
    const rig = seedRig(db, "act-ts");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");

    const seatActivity = stubOf<SeatActivityService>({
      getSeatActivity: (paneId: string) =>
        paneId === "dev@rig"
          ? {
              paneId: mintSessionName(paneId),
              isActiveWithinWindow: true,
              silenceWindowSeconds: 3,
              lastObservedAt: "2026-05-16T10:00:00.000Z",
              lastActivityAt: "2026-05-16T09:59:12.000Z", // distinct raw fact
            }
          : null,
    });
    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });

    expect(requirePresent(entry).lastActivityAt).toBe("2026-05-16T09:59:12.000Z");
    // C3 — one field only; no ageSeconds sibling on the projected surface.
    expect(Reflect.get(requirePresent(entry), "ageSeconds")).toBeUndefined();
  });

  it("no observation → lastActivityAt=null (honest absence, parallel to terminalActive=null)", () => {
    const rig = seedRig(db, "act-noobs");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");

    const seatActivity = stubOf<SeatActivityService>({ getSeatActivity: () => null });
    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession(), seatActivity });

    expect(requirePresent(entry).terminalActive).toBeNull();
    expect(requirePresent(entry).lastActivityAt).toBeNull();
  });

  it("no seatActivity service wired → lastActivityAt=undefined (field absent, not a value claim)", () => {
    const rig = seedRig(db, "act-nosvc");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).lastActivityAt).toBeUndefined();
  });

  it("multiple pending qitems for one seat ⟹ hasAssignedWork=true, pendingWorkCount = N", () => {
    const rig = seedRig(db, "multi");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    seedPendingQitem(db, "dev@rig");
    seedPendingQitem(db, "dev@rig");
    seedPendingQitem(db, "dev@rig");

    const baseEntries = inventoryOver(db).ofRig(mintRigId(rig));
    const [entry] = attachTerminalActivityAndWork(baseEntries, { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).pendingWorkCount).toBe(3);
  });

  // QA baseline-deep-dogfood BLOCKING-A2 (qitem-20260518063900-85745917):
  // adopted/live-session rigs do not surface assigned queue work because
  // hasAssignedWork only matches destination_session against
  // canonicalSessionName. For ADOPTED seats canonicalSessionName is the
  // raw tmux session name (e.g., `my-existing-claude`); operators
  // address adopted seats via the canonical `{pod}-{member}@{rig}` form
  // through `rig queue create --destination <pod>-<member>@<rig>`.
  // The match therefore fails for adopted, succeeds for managed (where
  // canonicalSessionName is already the canonical form).
  //
  // Fix: resolve pending work by BOTH forms — entry.canonicalSessionName
  // (covers managed + adopted users who queue by raw tmux name) AND the
  // derived `{pod}-{member}@{rig}` form (covers adopted users who queue
  // by canonical id). Discriminators below pin both directions.

  it("BLOCKING-A2: adopted-style entry (canonicalSessionName=raw tmux name) — queue dest=canonical form matches → hasAssignedWork=true", () => {
    const rig = seedRig(db, "my-rig");
    const n = seedNode(db, rig, "default.dev");
    // Adopted node: session name is the raw tmux session, NOT the
    // canonical {pod}-{member}@{rig} form.
    seedSession(db, n, "raw-tmux-name", "running");
    // Operator queues by the canonical form (`rig queue create
    // --destination default-dev@my-rig`).
    seedPendingQitem(db, "default-dev@my-rig");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).canonicalSessionName).toBe("raw-tmux-name");
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
  });

  it("BLOCKING-A2: adopted-style entry — queue dest=raw tmux name still matches (back-compat path)", () => {
    const rig = seedRig(db, "my-rig");
    const n = seedNode(db, rig, "default.dev");
    seedSession(db, n, "raw-tmux-name", "running");
    seedPendingQitem(db, "raw-tmux-name");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
  });

  it("BLOCKING-A2: managed-style entry (canonicalSessionName IS canonical form) — unchanged behavior", () => {
    const rig = seedRig(db, "my-rig");
    const n = seedNode(db, rig, "default.dev");
    seedSession(db, n, "default-dev@my-rig", "running");
    seedPendingQitem(db, "default-dev@my-rig");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
  });

  it("BLOCKING-A2: no double-count when canonicalSessionName already equals derived canonical form", () => {
    const rig = seedRig(db, "my-rig");
    const n = seedNode(db, rig, "default.dev");
    seedSession(db, n, "default-dev@my-rig", "running");
    // ONE pending qitem at the canonical destination — the entry's
    // canonicalSessionName equals the derived canonical form, so
    // looking up by both must not double-count.
    seedPendingQitem(db, "default-dev@my-rig");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
  });

  it("BLOCKING-A2: separate queue dests at raw + canonical forms sum correctly (each item counted once)", () => {
    const rig = seedRig(db, "my-rig");
    const n = seedNode(db, rig, "default.dev");
    seedSession(db, n, "raw-tmux-name", "running");
    seedPendingQitem(db, "raw-tmux-name");
    seedPendingQitem(db, "default-dev@my-rig");
    seedPendingQitem(db, "default-dev@my-rig");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    // Total = 1 (raw) + 2 (canonical) = 3
    expect(requirePresent(entry).pendingWorkCount).toBe(3);
  });

  it("BLOCKING-A2: logical IDs with dots are normalized to dashes for canonical form (matches deriveCanonicalSessionName)", () => {
    const rig = seedRig(db, "openrig-velocity");
    const n = seedNode(db, rig, "redo.driver-2");
    seedSession(db, n, "raw-name-X", "running");
    // The convention is `{pod}-{member}@{rig}` so logicalId
    // "redo.driver-2" becomes "redo-driver-2".
    seedPendingQitem(db, "redo-driver-2@openrig-velocity");

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
  });

  it("non-pending qitems do NOT count toward pendingWorkCount", () => {
    const rig = seedRig(db, "states");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
    // pending: counts
    seedPendingQitem(db, "dev@rig");
    // done: doesn't count
    db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body)
      VALUES ('q-done', ?, ?, 'op@test', 'dev@rig', 'done', 'routine', 'routine', 'body')
    `).run(ts, ts);
    // blocked: doesn't count (only 'pending' is unworked-and-claimable)
    db.prepare(`
      INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body)
      VALUES ('q-blocked', ?, ?, 'op@test', 'dev@rig', 'blocked', 'routine', 'routine', 'body')
    `).run(ts, ts);

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).pendingWorkCount).toBe(1);
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
  });

  it("slice 17 RED specimen — a claimed in-progress row remains assigned without changing pendingWorkCount", () => {
    const rig = seedRig(db, "claimed");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    const qitemId = seedQitem(db, "dev@rig", "in-progress");
    db.prepare("UPDATE queue_items SET claimed_at = ? WHERE qitem_id = ?")
      .run("2026-08-28 09:24:44", qitemId);

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).assignedWorkCount).toBe(1);
    expect(requirePresent(entry).pendingWorkCount).toBe(0);
    expect(requirePresent(entry).inProgressWorkCount).toBe(1);
    expect(requirePresent(entry).blockedWorkCount).toBe(0);
  });

  it.each([
    ["pending", true, 1, 1, 0, 0],
    ["in-progress", true, 1, 0, 1, 0],
    ["blocked", true, 1, 0, 0, 1],
    ["done", false, 0, 0, 0, 0],
    ["canceled", false, 0, 0, 0, 0],
    ["handed-off", false, 0, 0, 0, 0],
  ] as const)(
    "slice 17 state matrix — %s projects assigned=%s with exact per-state counts",
    (state, hasAssignedWork, assigned, pending, inProgress, blocked) => {
      const rig = seedRig(db, `matrix-${state}`);
      const n = seedNode(db, rig, "dev");
      seedSession(db, n, "dev@rig", "running");
      seedQitem(db, "dev@rig", state);

      const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
      expect(requirePresent(entry).hasAssignedWork).toBe(hasAssignedWork);
      expect(requirePresent(entry).assignedWorkCount).toBe(assigned);
      expect(requirePresent(entry).pendingWorkCount).toBe(pending);
      expect(requirePresent(entry).inProgressWorkCount).toBe(inProgress);
      expect(requirePresent(entry).blockedWorkCount).toBe(blocked);
    },
  );

  it("slice 17 mixed-state breakdown keeps pendingWorkCount pending-only and ignores terminal rows", () => {
    const rig = seedRig(db, "mixed");
    const n = seedNode(db, rig, "dev");
    seedSession(db, n, "dev@rig", "running");
    for (const state of ["pending", "pending", "in-progress", "blocked", "done", "canceled", "handed-off"]) {
      seedQitem(db, "dev@rig", state);
    }

    const [entry] = attachTerminalActivityAndWork(inventoryOver(db).ofRig(mintRigId(rig)), { assignedWork: () => inventoryOver(db).assignedWorkBySession() });
    expect(requirePresent(entry).hasAssignedWork).toBe(true);
    expect(requirePresent(entry).assignedWorkCount).toBe(4);
    expect(requirePresent(entry).pendingWorkCount).toBe(2);
    expect(requirePresent(entry).inProgressWorkCount).toBe(1);
    expect(requirePresent(entry).blockedWorkCount).toBe(1);
    expect(countPendingWorkForSession(inventoryOver(db), mintSessionName("dev@rig"))).toBe(2);
  });

  it("slice 17 batch and per-session computation sites return identical state counts", () => {
    for (const state of ["pending", "pending", "in-progress", "blocked", "done"]) {
      seedQitem(db, "dev@rig", state);
    }

    expect(inventoryOver(db).assignedWorkBySession().get("dev@rig")).toEqual(
      countAssignedWorkForSession(inventoryOver(db), mintSessionName("dev@rig")),
    );
  });
});

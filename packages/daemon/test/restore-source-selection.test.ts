import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectRehydrateSource } from "../src/domain/restore/ports.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

let setup: ReturnType<typeof createTestApp>;
beforeEach(() => { setup = createTestApp(createFullTestDb()); });
afterEach(() => { vi.restoreAllMocks(); setup.db.close(); });

function fixture() {
  const rig = setup.rigRepo.createRig("source-rig");
  const node = setup.rigRepo.addNode(rig.id, logicalId("seat"), { runtime: "claude-code" });
  const session = setup.sessionRegistry.registerSession(node.id, sessionName("seat@source-rig"));
  forceSessionStatus(setup.sessionRegistry, session.id, "running");
  setup.db.prepare("UPDATE sessions SET resume_type='claude_id', resume_token=? WHERE id=?").run("old-token", session.id);
  setup.snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
  forceSessionStatus(setup.sessionRegistry, session.id, "detached");
  const current = setup.rigRepo.getRig(rig.id);
  if (!current) throw new Error("fixture rig missing");
  const automatic = setup.snapshotRepo.selectRestoreUsable(rig.id);
  if (!automatic.ok) throw new Error("fixture snapshot missing");
  return {
    rig, node, session, automatic,
    facts: { rig: current, stored: setup.restoreOrchestrator.startupStore.rehydrateSnapshotFacts,
      events: setup.eventBus.eventLog, occupants: setup.sessionRegistry.sessionRecords },
  };
}

describe("rehydrate source selection", () => {
  it("refuses a snapshot owned by another rig before reading occupant or eligibility facts", () => {
    const f = fixture();
    setup.db.prepare("UPDATE sessions SET resume_token=? WHERE id=?").run("new-token", f.session.id);
    const foreign = { ...f.automatic, snapshot: { ...f.automatic.snapshot, rigId: rigId("another-rig") } };
    const reads = vi.spyOn(f.facts.stored, "sessionsOfRig");
    const eligibility = vi.spyOn(f.facts.stored, "activeSessionsOfNodes");
    expect(selectRehydrateSource(foreign, f.facts)).toEqual({ kind: "wrong_rig", message: `Snapshot ${foreign.snapshot.id} belongs to rig another-rig, not ${f.rig.id}` });
    expect(reads).not.toHaveBeenCalled();
    expect(eligibility).not.toHaveBeenCalled();
  });
  it("keeps a current-occupant snapshot without reading current-state eligibility", () => {
    const f = fixture(); const eligibility = vi.spyOn(f.facts.stored, "activeSessionsOfNodes");
    expect(selectRehydrateSource(f.automatic, f.facts)).toEqual({ kind: "snapshot", snapshot: f.automatic.snapshot, selection: f.automatic.selection, stale: false });
    expect(eligibility).not.toHaveBeenCalled();
  });
  it("selects current state for a stale snapshot only after checking eligibility", () => {
    const f = fixture(); const eligibility = vi.spyOn(f.facts.stored, "activeSessionsOfNodes");
    setup.db.prepare("UPDATE sessions SET resume_token=? WHERE id=?").run("new-token", f.session.id);
    expect(selectRehydrateSource(f.automatic, f.facts)).toEqual({ kind: "current", stale: true });
    expect(eligibility).toHaveBeenCalledOnce();
  });
  it("refuses a stale snapshot and ineligible current state with its blockers", () => {
    const f = fixture();
    setup.db.prepare("UPDATE sessions SET resume_token=NULL WHERE id=?").run(f.session.id);
    expect(selectRehydrateSource(f.automatic, f.facts)).toEqual({ kind: "unavailable", stale: true,
      blockers: ["node seat has runtime claude-code but no startup context or resume token"] });
  });
  it("refuses ineligible current state when no snapshot is usable", () => {
    const f = fixture();
    setup.db.prepare("UPDATE sessions SET resume_token=NULL WHERE id=?").run(f.session.id);
    expect(selectRehydrateSource({ ok: false, code: "no_usable_snapshot", message: "none" }, f.facts)).toEqual({ kind: "unavailable", stale: false,
      blockers: ["node seat has runtime claude-code but no startup context or resume token"] });
  });
  it("selects eligible current state when no snapshot is usable", () => {
    const f = fixture();
    expect(selectRehydrateSource({ ok: false, code: "no_usable_snapshot", message: "none" }, f.facts)).toEqual({ kind: "current", stale: false });
  });
  it("propagates fact-read errors without reading eligibility", () => {
    const f = fixture();
    vi.spyOn(f.facts.stored, "sessionsOfRig").mockImplementation(() => { throw new Error("match failed"); });
    const eligibility = vi.spyOn(f.facts.stored, "activeSessionsOfNodes");
    expect(() => selectRehydrateSource(f.automatic, f.facts)).toThrow("match failed");
    expect(eligibility).not.toHaveBeenCalled();
  });
});

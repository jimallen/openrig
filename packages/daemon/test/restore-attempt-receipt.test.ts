import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { deriveRestoreAttemptReceipt } from "../src/domain/restore-attempt-receipt.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("deriveRestoreAttemptReceipt", () => {
  let db: Database.Database;
  let events: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    events = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(() => db.close());

  it("refuses an attempt with a missing rig and preserves the wrong-rig refusal", () => {
    const started = events.emit({ type: "restore.started", rigId: mintRigId("rig-1"), snapshotId: "s1" });
    const log = new SqliteRigEventLog(db);
    expect(deriveRestoreAttemptReceipt(log, mintRigId("rig-2"), started.seq)).toEqual({
      ok: false, code: "attempt_wrong_rig", message: `Restore attempt ${String(started.seq)} belongs to rig rig-1, not rig-2`,
    });
    db.prepare("UPDATE events SET rig_id = NULL WHERE seq = ?").run(started.seq);
    expect(deriveRestoreAttemptReceipt(log, mintRigId("rig-2"), started.seq)).toEqual({
      ok: false, code: "attempt_wrong_rig", message: `Restore attempt ${String(started.seq)} has no recorded rig; expected rig rig-2`,
    });
  });

  it("preserves the original partial result while deriving operator-completed intended-set truth", () => {
    const started = events.emit({
      type: "restore.started",
      rigId: mintRigId("rig-1"),
      snapshotId: "snap-manual",
      snapshotSelection: {
        snapshotId: "snap-manual",
        kind: "manual",
        createdAt: "2026-09-04 00:00:00",
        ageMs: 1000,
        mode: "explicit",
        rationale: "operator selected this exact restore-usable snapshot",
        newerUsableAlternative: null,
      },
      intendedRoster: [
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("lead") },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("worker") },
      ],
      excludedNodes: [{ nodeId: mintNodeId("old"), logicalId: mintLogicalId("historical"), reason: "historical_not_in_intended_roster" }],
    });
    events.emit({
      type: "restore.completed",
      rigId: mintRigId("rig-1"),
      snapshotId: "snap-manual",
      result: {
        snapshotId: "snap-manual",
        preRestoreSnapshotId: "pre",
        rigResult: "partially_restored",
        nodes: [
          { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("lead"), status: "resumed" },
          { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("worker"), status: "attention_required" },
        ],
        warnings: ["Startup submission unverified in lead@fixture: capture unavailable"],
      },
    });
    events.emit({
      type: "restore.outcome_reconciled",
      rigId: mintRigId("rig-1"),
      nodeId: mintNodeId("n2"),
      attemptId: started.seq,
      from: "attention_required",
      to: "operator_recovered",
      evidence: { tmux: true, fgProcess: "codex", resumeTokenUsed: true, paneState: "usable" },
    });

    const receipt = deriveRestoreAttemptReceipt(new SqliteRigEventLog(db), mintRigId("rig-1"), started.seq);

    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.originalResult.warnings).toEqual(["Startup submission unverified in lead@fixture: capture unavailable"]);
    expect(receipt.originalResult.rigResult).toBe("partially_restored");
    expect(must(receipt.originalResult.nodes[1]).status).toBe("attention_required");
    expect(receipt.reconciliations).toHaveLength(1);
    expect(must(receipt.currentNodes[1]).status).toBe("operator_recovered");
    expect(receipt.unresolvedIntendedSeats).toEqual([]);
    expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
    expect(receipt.excludedNodes).toEqual([expect.objectContaining({ logicalId: "historical" })]);
  });

  it("does not let a later attempt supply this attempt's completion", () => {
    const first = events.emit({ type: "restore.started", rigId: mintRigId("rig-1"), snapshotId: "s1" });
    events.emit({ type: "restore.started", rigId: mintRigId("rig-1"), snapshotId: "s2" });
    events.emit({
      type: "restore.completed",
      rigId: mintRigId("rig-1"),
      snapshotId: "s2",
      result: { snapshotId: "s2", preRestoreSnapshotId: null, rigResult: "fully_restored", nodes: [], warnings: [] },
    });

    expect(deriveRestoreAttemptReceipt(new SqliteRigEventLog(db), mintRigId("rig-1"), first.seq)).toMatchObject({ ok: false, code: "attempt_incomplete" });
  });

  it("keeps an intended seat with no node result visible as unresolved", () => {
    const started = events.emit({
      type: "restore.started",
      rigId: mintRigId("rig-1"),
      snapshotId: "s1",
      intendedRoster: [{ nodeId: mintNodeId("n1"), logicalId: mintLogicalId("lead") }],
    });
    events.emit({
      type: "restore.completed",
      rigId: mintRigId("rig-1"),
      snapshotId: "s1",
      result: { snapshotId: "s1", preRestoreSnapshotId: null, rigResult: "fully_restored", nodes: [], warnings: [] },
    });

    const receipt = deriveRestoreAttemptReceipt(new SqliteRigEventLog(db), mintRigId("rig-1"), started.seq);

    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.currentIntendedSetVerdict).toBe("failed");
    expect(receipt.unresolvedIntendedSeats).toEqual([
      expect.objectContaining({ nodeId: "n1", logicalId: "lead", status: "failed" }),
    ]);
  });
});

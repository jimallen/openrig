// workspaces-8e9p2: after a host loss, a pre_restore capture (the rollback record a restore takes before it touches the rig) read only
// running rows, so it recorded every seat the reboot detached with NO occupant, and a rollback from it stopped those seats as "no
// running occupant". Decision (exec-cos, 2026-12-22): pre_restore reads lost occupants as auto-rehydrate, auto-pre-down and
// auto-periodic do (OF-255); manual stays running-only, because the stopped-seat restore contract pins a manual capture of a seat with
// only detached history to "ask before resuming", and reversing that is Jim's call. Measured case: stu pre_restore
// 01MAA600CKG66AVJ8N9Y7N07F9, taken right after the 2026-12-20 reboot.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { decideSeatPreLaunchGate } from "../src/domain/restore/restore-seat-gates.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

type Row = "running" | "detached" | "exited*";

describe("a pre_restore capture taken after a host loss keeps the occupant of a seat the reboot detached (workspaces-8e9p2)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); });
  afterEach(() => { db.close(); });

  /** One seat of the rig, its rows oldest first, each with a saved native conversation. "exited*" = stopped on purpose. */
  function addSeat(rigId: Parameters<typeof setup.rigRepo.addNode>[0], name: string, rows: Row[]) {
    const { rigRepo, sessionRegistry } = setup;
    const node = rigRepo.addNode(rigId, mintLogicalId(name), { runtime: "claude-code" });
    const made = rows.map((state, i) => {
      const row = sessionRegistry.registerSession(node.id, mintSessionName(name + "@eztrack"));
      updateResumeToken(sessionRegistry, row.id, "claude_name", name + "-native-" + String(i), "hook");
      if (state === "exited*") sessionRegistry.markIntentionallyStopped(row.id);
      else forceSessionStatus(sessionRegistry, row.id, state);
      return row;
    });
    return { node, made };
  }

  /** eztrack after the reboot: a seat that came back, a seat whose row boot reconcile detached, a seat stopped on purpose, and a seat
   *  whose detached row a later deliberate stop left behind. */
  function rebootedRig() {
    const rig = setup.rigRepo.createRig("eztrack");
    return {
      rig,
      back: addSeat(rig.id, "build.impl", ["running"]),
      lost: addSeat(rig.id, "exec.cos", ["detached"]),
      stopped: addSeat(rig.id, "verify.qa", ["exited*"]),
      stoppedBehind: addSeat(rig.id, "verify.ops", ["detached", "exited*"]),
    };
  }

  function gate(data: Parameters<typeof decideSeatPreLaunchGate>[0]["data"], node: ReturnType<typeof setup.rigRepo.addNode>) {
    return decideSeatPreLaunchGate({
      data, snapshotNodeId: node.id, logicalId: node.logicalId, live: { runtime: "claude-code" },
      freshRequested: false, rigName: "eztrack", continuityStatus: null,
    });
  }

  it("the pre_restore capture names the detached seat's saved session as its occupant, so a rollback does not stop it", () => {
    const { rig, back, lost } = rebootedRig();
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "pre_restore");
    expect(snapshot.data.activeOccupantsByNode?.[lost.node.id]).toEqual({ kind: "resolved", sessionId: lost.made[0]?.id });
    expect(snapshot.data.activeOccupantsByNode?.[back.node.id]).toEqual({ kind: "resolved", sessionId: back.made[0]?.id });
    expect(gate(snapshot.data, lost.node)).toEqual({ kind: "proceed" });
  });

  it("the same capture still records a seat stopped on purpose with no occupant, so a rollback does not revive it", () => {
    const { rig, stopped, stoppedBehind } = rebootedRig();
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "pre_restore");
    for (const seat of [stopped, stoppedBehind]) {
      expect(snapshot.data.activeOccupantsByNode?.[seat.node.id]).toEqual({ kind: "absent" });
      expect(gate(snapshot.data, seat.node)).toMatchObject({ kind: "stop", gate: "absent_history", status: "awaiting-decision" });
    }
  });

  it("unchanged: a manual capture of the same rig records the detached seat with no occupant and asks before resuming it", () => {
    const { rig, lost } = rebootedRig();
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.activeOccupantsByNode?.[lost.node.id]).toEqual({ kind: "absent" });
    expect(gate(snapshot.data, lost.node)).toMatchObject({ kind: "stop", gate: "absent_history", status: "awaiting-decision" });
  });
});

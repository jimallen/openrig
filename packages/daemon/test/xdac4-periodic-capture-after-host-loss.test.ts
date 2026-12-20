// workspaces-xdac4: after stu's reboot on 2026-12-20, eztrack came back with 3 of 9 seats running. Boot reconcile had detached the other six
// rows. Five minutes later the periodic snapshot (auto-periodic 01MAA66DC88RX45G36GQ70HK6Q) captured the rig. That capture read only
// running rows, so it recorded those six seats with NO occupant. As the newest crash-insurance capture it became the automatic restore
// source, and "rig launch --seats" stopped all six at the absent_history gate ("the seat had no running occupant when this snapshot was
// taken ... The recorded token has not been verified"), HTTP 409. Jim had to fresh-start them, and they lost their conversations.
// OF-255 read detached rows as the seat's occupant only for auto-pre-down and auto-rehydrate. auto-periodic now does too, and a seat
// stopped on purpose is still captured with no occupant.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { decideSeatPreLaunchGate } from "../src/domain/restore/restore-seat-gates.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

type Row = "running" | "detached" | "exited*";

describe("a periodic snapshot taken after a host loss keeps the occupant of a seat the reboot detached (workspaces-xdac4)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); });
  afterEach(() => { db.close(); });

  /** One seat of the rig, its rows oldest first, each with a saved native conversation. "exited*" = stopped on purpose. */
  function addSeat(rigId: Parameters<typeof setup.rigRepo.addNode>[0], name: string, rows: Row[]) {
    const { rigRepo, sessionRegistry } = setup;
    const node = rigRepo.addNode(rigId, mintLogicalId(name), { runtime: "claude-code" });
    const made = rows.map((state, i) => {
      const row = sessionRegistry.registerSession(node.id, mintSessionName(`${name}@eztrack`));
      updateResumeToken(sessionRegistry, row.id, "claude_name", `${name}-native-${String(i)}`, "hook");
      if (state === "exited*") sessionRegistry.markIntentionallyStopped(row.id);
      else forceSessionStatus(sessionRegistry, row.id, state);
      return row;
    });
    return { node, made };
  }

  /** eztrack after the reboot: a seat that came back (running), a seat whose row boot reconcile detached, a seat stopped on purpose
   *  before the reboot, and a seat whose detached row a later deliberate stop left behind. */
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

  it("the periodic capture names the detached seat's saved session as its occupant, so restore does not stop it as 'no running occupant'", () => {
    const { rig, lost } = rebootedRig();
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
    expect(gate(snapshot.data, lost.node)).toEqual({ kind: "proceed" });
    expect(snapshot.data.activeOccupantsByNode?.[lost.node.id]).toEqual({ kind: "resolved", sessionId: lost.made[0]?.id });
  });

  it("the same capture still records a seat stopped on purpose with no occupant, so restore does not revive it", () => {
    const { rig, stopped, stoppedBehind } = rebootedRig();
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
    for (const seat of [stopped, stoppedBehind]) {
      expect(snapshot.data.activeOccupantsByNode?.[seat.node.id]).toEqual({ kind: "absent" });
      expect(gate(snapshot.data, seat.node)).toMatchObject({ kind: "stop", gate: "absent_history", status: "awaiting-decision" });
    }
  });

  it("control: the auto-rehydrate capture of the same rig already does (OF-255), so the two captures of one state disagree only by kind", () => {
    const { rig, lost } = rebootedRig();
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-rehydrate");
    expect(gate(snapshot.data, lost.node)).toEqual({ kind: "proceed" });
    expect(snapshot.data.activeOccupantsByNode?.[lost.node.id]).toEqual({ kind: "resolved", sessionId: lost.made[0]?.id });
  });

});

// workspaces-xdac4: how each snapshot kind reads a seat's occupant (src/domain/snapshot-occupant-reading.ts). The kinds are a closed
// type, SnapshotCaptureKind, and the decisions a Record over it, so a capture of a new kind does not compile until it has a decision
// (review-272 F1: a source scan missed a kind passed through a named constant). These rows hold each decision to what the capture
// records. The post-reboot rows themselves are in xdac4-periodic-capture-after-host-loss.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { OCCUPANT_READING_BY_KIND, UnknownSnapshotKindError, isSnapshotCaptureKind, occupantReadingOf, type SnapshotCaptureKind } from "../src/domain/snapshot-occupant-reading.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

type Row = "running" | "detached" | "exited*";

describe("snapshot kinds and how they read occupants after a host loss (workspaces-xdac4)", () => {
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

  const kinds = Object.keys(OCCUPANT_READING_BY_KIND).filter(isSnapshotCaptureKind);

  it("positive control: the closed kind type holds the five kinds captured at 72c558634f", () => {
    expect([...kinds].sort()).toEqual(["auto-periodic", "auto-pre-down", "auto-rehydrate", "manual", "pre_restore"]);
  });

  it.each(kinds)("%s captures as decided", (kind) => {
    const { rig, back, lost, stopped, stoppedBehind } = rebootedRig();
    const occupants = setup.snapshotCapture.captureSnapshot(rig.id, kind).data.activeOccupantsByNode;
    const lostOccupant = occupantReadingOf(kind) === "lost-occupants" ? { kind: "resolved", sessionId: lost.made[0]?.id } : { kind: "absent" };
    expect({
      back: occupants?.[back.node.id], lost: occupants?.[lost.node.id], stopped: occupants?.[stopped.node.id], stoppedBehind: occupants?.[stoppedBehind.node.id],
    }).toEqual({
      back: { kind: "resolved", sessionId: back.made[0]?.id }, lost: lostOccupant, stopped: { kind: "absent" }, stoppedBehind: { kind: "absent" },
    });
  });

  it("the decisions as made for workspaces-xdac4: the three automatic captures a restore prefers read lost occupants", () => {
    expect(OCCUPANT_READING_BY_KIND).toEqual({
      "auto-rehydrate": "lost-occupants", "auto-pre-down": "lost-occupants", "auto-periodic": "lost-occupants",
      manual: "running-only", pre_restore: "running-only",
    });
  });

  it("capture refuses a kind with no decision from an untyped caller and stores nothing (review-272b F1b)", () => {
    const { rig } = rebootedRig();
    const untyped: string = "auto-crash-insurance";
    expect(() => setup.snapshotCapture.captureSnapshot(rig.id, untyped as SnapshotCaptureKind)).toThrow(UnknownSnapshotKindError);
    expect(setup.snapshotRepo.listSnapshots(rig.id)).toEqual([]);
  });

  it("the snapshot route refuses a kind with no decision and captures nothing", async () => {
    const { rig } = rebootedRig();
    const res = await setup.app.request("/api/rigs/" + rig.id + "/snapshots", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "auto-crash-insurance" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Unknown snapshot kind 'auto-crash-insurance'. Omit kind for a manual snapshot." });
    expect(setup.snapshotRepo.listSnapshots(rig.id)).toEqual([]);
  });

  it("control: the snapshot route still captures a manual snapshot when no kind is named", async () => {
    const { rig } = rebootedRig();
    const res = await setup.app.request("/api/rigs/" + rig.id + "/snapshots", { method: "POST" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ kind: "manual" });
  });
});

import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OF-69 (review F3): a seat whose recorded folder was deleted is refused by the launcher (tmux would start it in $HOME).
// Production consequence: `rig restore-check` stayed green and `rig up --existing <rig> --plan` forecast the seat as started,
// and the restore then reported it failed. Each row runs the REAL RestoreOrchestrator, the REAL RestoreCheckService and the
// REAL buildRestorePlanPreview over the same rig and requires the check and the plan to say what restore says.
//
// Deployed entrypoints: startup.ts constructs RestoreOrchestrator over NodeLauncher; server.ts mounts routes/restore-check.ts
// and routes/up.ts (plan=true -> buildRestorePlanPreview).
import fs from "node:fs";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import { buildRestorePlanPreview, previewSessionRows, previewContinuity } from "../src/domain/restore-plan-preview.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";
import { usableSnapshot } from "./helpers/usable-snapshot.js";

describe("restore, restore-check and --plan agree on a seat whose folder is gone (OF-69)", () => {
  let h: RestoreHarness;
  afterEach(() => { h.cleanup(); });

  const SEAT = "dev.impl";
  const exists = (p: string) => fs.existsSync(p);

  async function check() {
    const service = createRestoreCheckService(h.rigRepo, new SqliteSessionRecords(h.db), inventoryOver(h.db), h.snapshotRepo, new SqliteRigEventLog(h.db), undefined, { ...testSeatStartupPorts(h.db), runtimeAdapters: { "claude-code": h.adapter }, specReader: h.inst, sessionRecords: new SqliteSessionRecords(h.db) });
    const result = await service.checkWithLiveness({ rig: "team", noQueue: true, noHooks: true });
    return { result, cwd: result.checks.find((c) => c.check.endsWith(".cwd")) };
  }
  function plan(rigId: string, snapshotId: string | null) {
    const rig = must(h.rigRepo.getRig(mintRigId(rigId)));
    const snapshot = snapshotId ? usableSnapshot(h.snapshotRepo.getSnapshot(snapshotId)) : null;
    return must(buildRestorePlanPreview(rig, snapshot, previewSessionRows(new SqliteSessionRecords(h.db), rig, snapshot), undefined, Date.now(), {}, new Map(), previewContinuity(new SqliteContinuityStates(h.db), rig), undefined, undefined, nodeCwdFs)
      .nodes.find((n) => n.logicalId === SEAT));
  }

  const wording = () => `its cwd '${h.workdir}' does not exist, and a seat launched there would silently start in $HOME. Create the folder ${h.workdir}, then launch it again.`;
  async function goneFolder() {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    const snapshotId = await h.down(seat.rigId);
    fs.rmSync(h.workdir, { recursive: true });
    return { seat, snapshotId };
  }

  it("a deleted folder: restore reports the seat failed with the launcher's code and starts nothing", async () => {
    const { snapshotId } = await goneFolder();
    const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: { exists } });
    expect(out.ok).toBe(true);
    const node = out.ok ? out.result.nodes.find((n) => n.logicalId === SEAT) : undefined;
    expect(node).toMatchObject({ status: "failed", errorCode: "seat_cwd_unusable" });
    expect(node?.error).toBe(`${SEAT} was not started: ${wording()}`);
  });

  it("a deleted folder: restore-check is red, names the folder and the fix, and advises no rig up --existing", async () => {
    await goneFolder();
    const { result, cwd } = await check();
    expect(cwd, "a cwd check is emitted").toBeDefined();
    expect(must(cwd).status).toBe("red");
    expect(must(cwd).evidence).toBe(`${SEAT} was not started: ${wording()}`);
    expect(must(cwd).remediation).toContain(`Create the folder ${h.workdir}`);
    expect(result.verdict).toBe("not_restorable");
    expect(JSON.stringify(result.recovery.actions)).not.toContain("rig up --existing");
  });

  it("a deleted folder: the plan, from the snapshot, does not forecast a start", async () => {
    const { seat, snapshotId } = await goneFolder();
    // From the snapshot `rig down` took (the plan `rig up --existing --plan` prints). The no-snapshot plan of a downed rig stops
    // at the active-occupant gate before any launch, so it says nothing about the folder.
    const forecast = plan(seat.rigId, snapshotId);
    expect({ action: forecast.intendedAction, status: forecast.restoreStatus }).toEqual({ action: "awaiting-decision", status: "failed" });
    expect(forecast.reason).toBe(`${SEAT} was not started: ${wording()}`);
  });

  it("control: with the folder in place the check has no cwd entry and the plan forecasts a start", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    const snapshotId = await h.down(seat.rigId);

    expect((await check()).cwd).toBeUndefined();
    expect(plan(seat.rigId, snapshotId).intendedAction).not.toBe("awaiting-decision");
  });

  // OF-128 L7 (Jim, 2026-10-27): a seat with no live cwd is started in the snapshot's cwd. The check and the plan judge the
  // folder restore will really use, so the three agree. Production consequence: a regrown seat with no cwd of its own stayed
  // green in the check although restore started it in a snapshot folder that was gone.
  describe("a seat with no live cwd is judged on the snapshot's folder (OF-128 L7)", () => {
    async function noLiveCwd(opts: { folderGone: boolean }) {
      h = createRestoreHarness();
      const seat = await h.launchRig();
      const snapshotId = await h.down(seat.rigId);
      h.db.prepare("UPDATE nodes SET cwd = NULL WHERE id = ?").run(seat.nodeId);
      if (opts.folderGone) fs.rmSync(h.workdir, { recursive: true });
      return { seat, snapshotId };
    }

    it("the snapshot's folder is gone: restore fails the seat, the check is red naming it, and the plan forecasts no start", async () => {
      const { seat, snapshotId } = await noLiveCwd({ folderGone: true });

      const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: { exists } });
      const node = out.ok ? out.result.nodes.find((n) => n.logicalId === SEAT) : undefined;
      expect(node).toMatchObject({ status: "failed", errorCode: "seat_cwd_unusable" });
      expect(node?.error).toBe(`${SEAT} was not started: ${wording()}`);

      const { result, cwd } = await check();
      expect(cwd?.status, "the check judges the snapshot's folder for a seat with no live cwd").toBe("red");
      expect(cwd?.evidence).toBe(`${SEAT} was not started: ${wording()}`);
      expect(result.verdict).toBe("not_restorable");

      const forecast = plan(seat.rigId, snapshotId);
      expect({ action: forecast.intendedAction, status: forecast.restoreStatus }).toEqual({ action: "awaiting-decision", status: "failed" });
      expect(forecast.reason).toBe(`${SEAT} was not started: ${wording()}`);
    });

    it("control: the snapshot's folder exists, so the check and the plan have no complaint and restore starts the seat in it", async () => {
      const { seat, snapshotId } = await noLiveCwd({ folderGone: false });

      expect((await check()).cwd).toBeUndefined();
      expect(plan(seat.rigId, snapshotId).intendedAction).not.toBe("awaiting-decision");
      const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: { exists } });
      const node = out.ok ? out.result.nodes.find((n) => n.logicalId === SEAT) : undefined;
      expect(node?.status).not.toBe("failed");
      expect(must((Reflect.get(h.tmux, "createSession") as ReturnType<typeof vi.fn<typeof h.tmux.createSession>>).mock.calls.at(-1))[1], "restore started the seat in the snapshot's folder").toBe(h.workdir);
    });
  });

  // OF-125 (review-u12 N1, N2): the check names a missing folder only for a seat restore would START (the plan's rule). A seat
  // that is bound is running and is not started; a seat restore stops at a gate is not started either. Production consequence of
  // judging every non-green seat: a running seat whose tmux was briefly unreadable got "X was not started: ..." and the rig
  // went not_restorable, though restore would start nothing for it.
  describe("the cwd entry follows the plan's rule: only a seat restore would start (OF-125)", () => {
    it("a running, ready seat with its folder gone gets no cwd entry", async () => {
      h = createRestoreHarness();
      await h.launchRig();
      fs.rmSync(h.workdir, { recursive: true });
      const { cwd, result } = await check();
      expect(result.checks.some((c) => c.check.endsWith(".readiness") && c.status === "green"), "the population: the seat reads running and ready").toBe(true);
      expect(cwd).toBeUndefined();
    });

    it("a BOUND running seat whose tmux cannot be read (readiness not green) gets no cwd entry", async () => {
      h = createRestoreHarness();
      await h.launchRig();
      fs.rmSync(h.workdir, { recursive: true });
      (Reflect.get(h.tmux, "hasSession") as ReturnType<typeof vi.fn<typeof h.tmux.hasSession>>).mockImplementation(() => Promise.reject(new Error("tmux probe failed (injected)")));
      (Reflect.get(h.tmux, "probeSession") as ReturnType<typeof vi.fn<typeof h.tmux.probeSession>>).mockImplementation(() => Promise.reject(new Error("tmux probe failed (injected)")));
      const service = createRestoreCheckService(h.rigRepo, new SqliteSessionRecords(h.db), inventoryOver(h.db), h.snapshotRepo, new SqliteRigEventLog(h.db), h.tmux, { ...testSeatStartupPorts(h.db), runtimeAdapters: { "claude-code": h.adapter }, specReader: h.inst, sessionRecords: new SqliteSessionRecords(h.db) });
      const result = await service.checkWithLiveness({ rig: "team", noQueue: true, noHooks: true });
      const readiness = must(result.checks.find((c) => c.check.endsWith(".readiness")));
      expect(readiness.status, "the population: readiness is not green, which is what used to admit the cwd entry").not.toBe("green");
      expect(result.checks.find((c) => c.check.endsWith(".cwd"))).toBeUndefined();
      expect(result.checks.some((c) => c.evidence.includes("was not started"))).toBe(false);
    });

    it("a seat restore stops at a gate (its runtime changed) gets no cwd entry, only the gate", async () => {
      h = createRestoreHarness();
      const seat = await h.launchRig();
      await h.down(seat.rigId);
      h.db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(seat.nodeId);
      fs.rmSync(h.workdir, { recursive: true });
      const { result, cwd } = await check();
      expect(cwd).toBeUndefined();
      const preconditions = must(result.checks.find((c) => c.check.endsWith("restore-preconditions")));
      expect(preconditions.evidence, "the population: restore does stop this seat").toContain("Restore would not start");
    });
  });
});

// OF-124: a project rig's own `.workspaces/<pod>-<member>` folder is the daemon's; when it is gone (a `git clean -fdx`) restore
// makes it again instead of refusing, and restore-check and --plan must say what restore will do. Any other folder is still
// refused and never created.
describe("restore recreates a project rig's own missing workspace, and only that (OF-124)", () => {
  let h: RestoreHarness;
  afterEach(() => { h.cleanup(); });

  const SEAT = "dev.impl";
  const exists = (p: string) => fs.existsSync(p);

  /** A downed rig named "team" whose seat folder is `<project>/.workspaces/dev-impl`, with `<project>/.workspaces` removed. */
  async function downedWith(projectName: string) {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    const project = path.join(h.root, projectName);
    const seatDir = path.join(project, ".workspaces", "dev-impl");
    fs.mkdirSync(seatDir, { recursive: true });
    h.db.prepare("UPDATE nodes SET cwd = ? WHERE id = ?").run(seatDir, seat.nodeId);
    const snapshotId = await h.down(seat.rigId);
    fs.rmSync(path.join(project, ".workspaces"), { recursive: true });
    return { seat, snapshotId, project, seatDir };
  }
  async function check() {
    const service = createRestoreCheckService(h.rigRepo, new SqliteSessionRecords(h.db), inventoryOver(h.db), h.snapshotRepo, new SqliteRigEventLog(h.db), undefined, { ...testSeatStartupPorts(h.db), runtimeAdapters: { "claude-code": h.adapter }, specReader: h.inst, sessionRecords: new SqliteSessionRecords(h.db) });
    const result = await service.checkWithLiveness({ rig: "team", noQueue: true, noHooks: true });
    return result.checks.find((c) => c.check.endsWith(".cwd"));
  }
  function plan(rigId: string, snapshotId: string) {
    const rig = must(h.rigRepo.getRig(mintRigId(rigId)));
    const snapshot = usableSnapshot(h.snapshotRepo.getSnapshot(snapshotId));
    return must(buildRestorePlanPreview(rig, snapshot, previewSessionRows(new SqliteSessionRecords(h.db), rig, snapshot), undefined, Date.now(), {}, new Map(), previewContinuity(new SqliteContinuityStates(h.db), rig), undefined, undefined, nodeCwdFs)
      .nodes.find((n) => n.logicalId === SEAT));
  }
  const restoreNode = async (snapshotId: string) => {
    const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: { exists } });
    expect(out.ok).toBe(true);
    return out.ok ? out.result.nodes.find((n) => n.logicalId === SEAT) : undefined;
  };

  it("the project's workspace folder is made again, the seat starts, and check and plan agree", async () => {
    const { seat, snapshotId, seatDir } = await downedWith("team");
    expect(fs.existsSync(seatDir)).toBe(false);
    expect(await check(), "restore-check reports no cwd fault for a folder restore will make").toBeUndefined();
    expect(plan(seat.rigId, snapshotId).intendedAction).not.toBe("awaiting-decision");
    expect(fs.existsSync(seatDir), "check and plan create nothing").toBe(false);

    const node = await restoreNode(snapshotId);
    expect(node?.status).not.toBe("failed");
    expect(node).not.toHaveProperty("errorCode", "seat_cwd_unusable");
    expect(fs.statSync(seatDir).isDirectory()).toBe(true);
  });

  // OF-124 N1: listed fresh with the default spec route, the fresh preflight judged the folder before launchNode could make it.
  it("a seat listed fresh on the spec route also gets its workspace made again", async () => {
    const { snapshotId, seatDir } = await downedWith("team");
    const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: { exists }, freshLogicalIds: [mintLogicalId(SEAT)], startupFrom: "spec" });
    expect(out.ok).toBe(true);
    const node = out.ok ? out.result.nodes.find((n) => n.logicalId === SEAT) : undefined;
    expect(node?.status).not.toBe("failed");
    expect(node?.error ?? "").not.toContain("does not exist");
    expect(fs.statSync(seatDir).isDirectory()).toBe(true);
  });

  it("the same fresh spec route still refuses a folder that is not the project rig's own, and creates nothing", async () => {
    const { snapshotId, project } = await downedWith("other-project");
    const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: { exists }, freshLogicalIds: [mintLogicalId(SEAT)], startupFrom: "spec" });
    const node = out.ok ? out.result.nodes.find((n) => n.logicalId === SEAT) : undefined;
    expect(node?.status).toBe("failed");
    // Refused by the fresh preflight (before any launch), not merely caught later by the launcher's own backstop.
    expect(node?.error).toContain("Fresh start refused");
    expect(node?.error).toContain("does not exist");
    expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
  });

  it("a folder of the same shape in a project the rig is not named for is refused as before, and nothing is created", async () => {
    const { snapshotId, project, seatDir } = await downedWith("other-project");
    const cwd = await check();
    expect(cwd?.status).toBe("red");
    expect(cwd?.evidence).toContain(`its cwd '${seatDir}' does not exist`);
    expect(await restoreNode(snapshotId)).toMatchObject({ status: "failed", errorCode: "seat_cwd_unusable" });
    expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
  });

  it("a project folder that is itself gone is not created", async () => {
    const { snapshotId, project } = await downedWith("team");
    fs.rmSync(project, { recursive: true });
    expect((await check())?.status).toBe("red");
    expect(await restoreNode(snapshotId)).toMatchObject({ status: "failed", errorCode: "seat_cwd_unusable" });
    expect(fs.existsSync(project)).toBe(false);
  });
});

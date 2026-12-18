import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
// OF-128 N6 (review-u14): restoring a one-seat rig whose only seat was removed ended in `restore_error` ("Snapshot intended
// roster must contain unique node ids belonging to the target rig") instead of reporting the seat failed.
//
// Cause (traced): that error is the pre-restore capture refusing a roster that names a node the rig no longer has. The
// review's harness removed the seat with a bare `DELETE FROM nodes`, which leaves the rig's last `topology.roster_recorded`
// event naming it. The only production deletion of a node is RigLifecycleService.removeNode (`rig remove`, and `rig shrink`
// through it), which records the new roster in the same transaction. These rows remove the seat the production way and show
// restore reports it as failed, and keep the bare-delete shape as the documented boundary.
//
// Deployed entrypoint: server.ts constructs RigLifecycleService (rig remove / shrink); startup.ts constructs RestoreOrchestrator.
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRestoreHarness, type RestoreHarness } from "./helpers/restore-fresh-harness.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const SEAT = "dev.impl";

describe("restoring a rig whose only seat was removed (OF-128 N6)", () => {
  let h: RestoreHarness;
  let activeH: RestoreHarness | undefined;
  afterEach(() => { activeH?.cleanup(); activeH = undefined; });
  const exists = (p: string) => fs.existsSync(p);

  it("a seat removed with rig remove is reported failed ('not found in rig'), not a restore_error", async () => {
    activeH = createRestoreHarness();
    h = activeH;
    const seat = await h.launchRig();
    const snapshotId = await h.down(seat.rigId);
    const eventBus = new EventBus(new SqliteRigEventLog(h.db));
    const lifecycle = composeRigLifecycleService(h.composedRigRepo, { sessionRecords: new SqliteSessionRecords(h.db), host: fixedHostEnvironment(),
      db: h.db, rigRecords: new SqliteRigRecords(h.db, h.composedRigRepo), rigDirectory: new SqliteRigDirectory(h.db), discoveryRepo: new SqliteDiscoveryRepository(h.db), eventBus,
      queueRepo: composeQueueRepository(h.db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true }),
      tmuxAdapter: stubOf<TmuxAdapter>({ killSession: vi.fn(() => Promise.resolve({ ok: true as const })), hasSession: vi.fn(() => Promise.resolve(true)) }),
    });
    expect(await lifecycle.removeNode(mintRigId(seat.rigId), SEAT)).toMatchObject({ ok: true });
    expect(must(h.rigRepo.getRig(mintRigId(seat.rigId))).nodes, "the population: the rig has no seat left").toHaveLength(0);

    const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: stubOf<NonNullable<NonNullable<Parameters<RestoreHarness["restore"]["restore"]>[1]>["fsOps"]>>({ exists }) });

    expect(out.ok ? null : `${out.code}: ${out.message}`).toBeNull();
    if (!out.ok) return;
    expect(out.result.nodes).toEqual([expect.objectContaining({ logicalId: SEAT, status: "failed", error: expect.stringContaining("not found in rig") as string })]);
  });

  it("boundary: a seat deleted with a bare DELETE (no roster recorded) is still a restore_error; no production path does that", async () => {
    h = createRestoreHarness();
    const seat = await h.launchRig();
    const snapshotId = await h.down(seat.rigId);
    h.db.prepare("DELETE FROM bindings WHERE node_id = ?").run(seat.nodeId);
    h.db.prepare("DELETE FROM nodes WHERE id = ?").run(seat.nodeId);

    const out = await h.restore.restore(snapshotId, { adapters: { "claude-code": h.adapter }, fsOps: stubOf<NonNullable<NonNullable<Parameters<RestoreHarness["restore"]["restore"]>[1]>["fsOps"]>>({ exists }) });

    expect(out).toMatchObject({ ok: false, code: "restore_error" });
    expect(!out.ok && out.message).toContain("Snapshot intended roster must contain unique node ids");
  });
});

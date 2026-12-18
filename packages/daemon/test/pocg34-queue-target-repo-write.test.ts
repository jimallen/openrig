import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.34 F602: PL-007 (an explicit target_repo names a repo the SOURCE rig's workspace declares) is the queue's rule, applied to every
// write that authors a target_repo, not only to the HTTP route. A target_repo a row inherits from its predecessor was admitted on the chain and is
// not re-decided.
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { qitemId } from "../src/domain/qitem-id.js";
import type { SourceWorkspaces } from "../src/domain/queue/queue-target-repo.js";

const workspaces: SourceWorkspaces = { declaredRepos: (rig) => (rig === "openrig" ? ["openrig", "agents"] : null) };

function harness() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, sourceWorkspaces: workspaces });
  return { db, repo };
}

function refusalOf(run: () => unknown): { code: string; meta: Record<string, unknown> | undefined } | null {
  try {
    run();
    return null;
  } catch (err) {
    if (err instanceof QueueRepositoryError) return { code: err.code, meta: err.meta };
    throw err;
  }
}

async function asyncRefusalOf(run: () => Promise<unknown>): Promise<{ code: string; meta: Record<string, unknown> | undefined } | null> {
  try {
    await run();
    return null;
  } catch (err) {
    if (err instanceof QueueRepositoryError) return { code: err.code, meta: err.meta };
    throw err;
  }
}

const UNKNOWN = { code: "unknown_target_repo", meta: { rigName: "openrig", knownRepos: ["openrig", "agents"] } };

describe("the queue's target_repo rule on writes (pocg.34 F602)", () => {
  it("create refuses an undeclared target_repo from a rig with a workspace, writes a declared one, and leaves a rig without one free", async () => {
    const { repo } = harness();
    expect(await asyncRefusalOf(() => repo.create({ sourceSession: "cos@openrig", destinationSession: "impl@openrig", body: "x", nudge: false, targetRepo: "nope" }))).toEqual(UNKNOWN);
    expect(repo.list({ destinationSession: "impl@openrig" })).toEqual([]);
    const declared = await repo.create({ sourceSession: "cos@openrig", destinationSession: "impl@openrig", body: "x", nudge: false, targetRepo: "agents" });
    expect(declared.targetRepo).toBe("agents");
    const free = await repo.create({ sourceSession: "cos@elsewhere", destinationSession: "impl@openrig", body: "x", nudge: false, targetRepo: "anything" });
    expect(free.targetRepo).toBe("anything");
  });

  it("a handoff refuses an explicit undeclared target_repo and inherits the source's when none is given", async () => {
    const { repo } = harness();
    const src = await repo.create({ qitemId: qitemId("qitem-src"), sourceSession: "cos@elsewhere", destinationSession: "cos@openrig", body: "x", nudge: false, targetRepo: "legacy" });
    expect(await asyncRefusalOf(() => repo.handoff({ qitemId: src.qitemId, fromSession: "cos@openrig", toSession: "impl@openrig", nudge: false, targetRepo: "nope" }))).toEqual(UNKNOWN);
    expect(repo.getById(src.qitemId)?.state).toBe("pending");
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "cos@openrig", toSession: "impl@openrig", nudge: false });
    expect(created.targetRepo).toBe("legacy");
  });

  it("a successor written in a caller's transaction is checked when its target_repo differs from its predecessor's, not when it inherits it", async () => {
    const { db, repo } = harness();
    const src = await repo.create({ qitemId: qitemId("qitem-pred"), sourceSession: "cos@elsewhere", destinationSession: "cos@openrig", body: "x", nudge: false, targetRepo: "legacy" });
    const successor = (targetRepo: string) => db.transaction(() => repo.createWithinTransaction({
      sourceSession: "cos@openrig", destinationSession: "impl@openrig", body: "next", nudge: false, handedOffFrom: src.qitemId, targetRepo,
    }))();
    expect(refusalOf(() => successor("nope"))).toEqual(UNKNOWN);
    expect(refusalOf(() => successor("legacy"))).toBeNull();
    expect(refusalOf(() => successor("openrig"))).toBeNull();
  });

  it("a row with no predecessor written in a caller's transaction (a workflow packet carrying its old packet's target_repo) is not re-decided", () => {
    const { db, repo } = harness();
    expect(refusalOf(() => db.transaction(() => repo.createWithinTransaction({
      sourceSession: "cos@openrig", destinationSession: "impl@openrig", body: "packet", nudge: false, targetRepo: "carried",
    }))())).toBeNull();
  });
});

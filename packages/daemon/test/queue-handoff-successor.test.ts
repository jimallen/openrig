import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-egy6.11: the handoff successor and the cross-host custody decision, in the queue domain and testable without
// HTTP. Rows: the one inheritance rule (inheritHandoffSuccessor), the custody decision (planCrossHostHandoff: prospective key,
// legacy key kept on re-drive, conflict before any forward), and the use case's order (QueueRepository.handoffAcrossHosts:
// successor first, a failed create leaves the source untouched, the close second, a close failure returned as an outcome).
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import {
  deriveCrossHostSuccessorId,
  inheritHandoffSuccessor,
  planCrossHostHandoff,
  type CrossHostHandoffSource,
} from "../src/domain/queue/queue-handoff-successor.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { qitemId } from "../src/domain/qitem-id.js";

const SOURCE: CrossHostHandoffSource = {
  qitemId: qitemId("qitem-src"),
  body: "the work",
  priority: "urgent",
  tier: "deep",
  tags: ["alpha"],
  chainOfRecord: ["qitem-older"],
  targetRepo: "/work/repo-x",
  state: "in-progress",
  closureTarget: null,
};

describe("inheritHandoffSuccessor: the one inheritance rule", () => {
  it("with no overrides the successor takes the source's fields and continues its chain through the source", () => {
    expect(inheritHandoffSuccessor(SOURCE, {})).toEqual({
      body: "the work", priority: "urgent", tier: "deep", tags: ["alpha"], chainOfRecord: ["qitem-older", "qitem-src"], targetRepo: "/work/repo-x",
    });
  });

  it("each override replaces only its own field", () => {
    expect(inheritHandoffSuccessor(SOURCE, { body: "b", priority: "routine", tier: "t", tags: ["g"], targetRepo: "/work/repo-y" })).toEqual({
      body: "b", priority: "routine", tier: "t", tags: ["g"], chainOfRecord: ["qitem-older", "qitem-src"], targetRepo: "/work/repo-y",
    });
  });

  it("an empty tier and an empty body are values, kept from the request and from the source", () => {
    expect(inheritHandoffSuccessor(SOURCE, { tier: "", body: "" })).toMatchObject({ tier: "", body: "" });
    expect(inheritHandoffSuccessor({ ...SOURCE, tier: "" }, {}).tier).toBe("");
  });

  it("targetRepo: undefined inherits, null clears", () => {
    expect(inheritHandoffSuccessor(SOURCE, { targetRepo: undefined }).targetRepo).toBe("/work/repo-x");
    expect(inheritHandoffSuccessor(SOURCE, { targetRepo: null }).targetRepo).toBeNull();
  });

  it("tags: an empty list is a value; no tags on either side is null; a source with no chain starts one", () => {
    expect(inheritHandoffSuccessor(SOURCE, { tags: [] }).tags).toEqual([]);
    expect(inheritHandoffSuccessor({ ...SOURCE, tags: null }, {}).tags).toBeNull();
    expect(inheritHandoffSuccessor({ ...SOURCE, chainOfRecord: null }, {}).chainOfRecord).toEqual(["qitem-src"]);
  });
});

describe("planCrossHostHandoff: the cross-host custody decision", () => {
  const request = { toSession: "dev@rig-b", hostId: "vps-b", overrides: {} };
  const successorId = deriveCrossHostSuccessorId(SOURCE.qitemId, "dev@rig-b", "vps-b");

  it("a live source forwards: the successor id is derived, and the source closes toward <successor-id>@<host>", () => {
    expect(planCrossHostHandoff(SOURCE, request)).toEqual({
      kind: "forward", successorId, closureTarget: `${successorId}@vps-b`, successor: inheritHandoffSuccessor(SOURCE, {}),
    });
  });

  it("a terminal source already closed toward the same successor key re-drives toward it", () => {
    const plan = planCrossHostHandoff({ ...SOURCE, state: "handed-off", closureTarget: `${successorId}@vps-b` }, request);
    expect(plan).toMatchObject({ kind: "forward", closureTarget: `${successorId}@vps-b` });
  });

  it("a terminal source closed toward the pre-convention member@rig@host key keeps that key on re-drive", () => {
    for (const state of ["handed-off", "done"] as const) {
      const plan = planCrossHostHandoff({ ...SOURCE, state, closureTarget: "dev@rig-b@vps-b" }, request);
      expect(plan).toMatchObject({ kind: "forward", successorId, closureTarget: "dev@rig-b@vps-b" });
    }
  });

  it("a terminal source closed toward anything else is a conflict naming both targets; a live one never is", () => {
    expect(planCrossHostHandoff({ ...SOURCE, state: "done", closureTarget: "other@vps-b" }, request)).toEqual({
      kind: "conflict", existingClosureTarget: "other@vps-b", attemptedClosureTarget: `${successorId}@vps-b`,
    });
    expect(planCrossHostHandoff({ ...SOURCE, state: "done", closureTarget: null }, request)).toMatchObject({ kind: "conflict", existingClosureTarget: null });
    expect(planCrossHostHandoff({ ...SOURCE, closureTarget: "other@vps-b" }, request).kind).toBe("forward");
  });

  // workspaces-80qt: historical live rows may still carry a legacy member@rig@host key.
  // They forward toward the new <successor-id>@<host> key instead of causing a conflict.
  it("a live source still carrying the pre-convention member@rig@host key forwards toward the new key", () => {
    for (const state of ["pending", "in-progress", "blocked"] as const) {
      const plan = planCrossHostHandoff({ ...SOURCE, state, closureTarget: "dev@rig-b@vps-b" }, request);
      expect(plan).toMatchObject({ kind: "forward", successorId, closureTarget: `${successorId}@vps-b` });
    }
  });
});

describe("QueueRepository.handoffAcrossHosts: successor first, source close second", () => {
  const dbs: { close: () => void }[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  async function seeded() {
    const db = createDb();
    dbs.push(db);
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    await repo.create({ qitemId: qitemId("qitem-src"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "the work", tier: "", nudge: false });
    return repo;
  }
  const input = (terminalState: "handed-off" | "done") => ({
    qitemId: qitemId("qitem-src"), fromSession: "dev@rig-a", toSession: "next@rig-b", hostId: "vps-b", terminalState, overrides: {},
  });

  it.each(["handed-off", "done"] as const)("creates the successor with the decided id and fields, then closes the source %s toward its key", async (terminalState) => {
    const repo = await seeded();
    const seen: { id: string; tier: string | null; sourceState: string | undefined }[] = [];
    const outcome = await repo.handoffAcrossHosts(input(terminalState), (successor) => {
      seen.push({ id: successor.qitemId, tier: successor.fields.tier, sourceState: repo.getById(qitemId("qitem-src"))?.state });
      return Promise.resolve({ ok: true, payload: { remote: "row" } });
    });
    const id = deriveCrossHostSuccessorId(qitemId("qitem-src"), "next@rig-b", "vps-b");
    expect(seen).toEqual([{ id, tier: "", sourceState: "pending" }]);
    expect(outcome).toMatchObject({ kind: "handed_off", created: { remote: "row" }, closed: { state: terminalState, closureTarget: `${id}@vps-b`, handedOffTo: "next@rig-b" } });
  });

  it("a successor that could not be created leaves the source untouched and returns the port's failure", async () => {
    const repo = await seeded();
    const before = repo.getById(qitemId("qitem-src"));
    const outcome = await repo.handoffAcrossHosts(input("handed-off"), () => Promise.resolve({ ok: false, failure: "unreachable" }));
    expect(outcome).toEqual({ kind: "not_created", failure: "unreachable" });
    expect(repo.getById(qitemId("qitem-src"))).toEqual(before);
  });

  it("a conflict is decided before the port is called; an unknown source is not_found", async () => {
    const repo = await seeded();
    await repo.handoffAcrossHosts(input("done"), () => Promise.resolve({ ok: true, payload: null }));
    let calls = 0;
    const port = () => { calls += 1; return Promise.resolve({ ok: true as const, payload: null }); };
    const conflict = await repo.handoffAcrossHosts({ ...input("done"), toSession: "else@rig-c" }, port);
    expect(conflict).toMatchObject({ kind: "conflict" });
    expect(await repo.handoffAcrossHosts({ ...input("done"), qitemId: qitemId("qitem-none") }, port)).toEqual({ kind: "not_found" });
    expect(calls).toBe(0);
  });

  it("workspaces-80qt: a source reopened after a pre-convention close clears the old key, and its re-drive closes toward the new key", async () => {
    const repo = await seeded();
    const src = qitemId("qitem-src");
    repo.closeCrossHostHandoffSource({ qitemId: src, fromSession: "dev@rig-a", toSession: "next@rig-b", closureTarget: "next@rig-b@vps-b", terminalState: "handed-off" });
    repo.update({ qitemId: src, actorSession: "dev@rig-a", state: "in-progress", reopen: true, transitionNote: "another round" });
    expect(repo.getById(src)).toMatchObject({ state: "in-progress", closureReason: null, closureTarget: null });
    const outcome = await repo.handoffAcrossHosts(input("handed-off"), () => Promise.resolve({ ok: true, payload: null }));
    const id = deriveCrossHostSuccessorId(src, "next@rig-b", "vps-b");
    expect(outcome).toMatchObject({ kind: "handed_off", closed: { state: "handed-off", closureTarget: `${id}@vps-b` } });
    expect(repo.getById(src)?.closureTarget).toBe(`${id}@vps-b`);
  });

  it("a close that throws after the successor exists is returned as close_failed with the close's own error", async () => {
    const repo = await seeded();
    // Someone else closes the source toward another target between the decision and the close.
    const outcome = await repo.handoffAcrossHosts(input("handed-off"), () => {
      repo.closeCrossHostHandoffSource({ qitemId: qitemId("qitem-src"), fromSession: "dev@rig-a", toSession: "x@rig-z", closureTarget: "other@vps-z", terminalState: "done" });
      return Promise.resolve({ ok: true, payload: null });
    });
    expect(outcome.kind).toBe("close_failed");
    const error = (outcome as { error: unknown }).error;
    expect(error).toBeInstanceOf(QueueRepositoryError);
    expect((error as QueueRepositoryError).code).toBe("cross_host_close_conflict");
    expect(repo.getById(qitemId("qitem-src"))?.closureTarget).toBe("other@vps-z");
  });
});

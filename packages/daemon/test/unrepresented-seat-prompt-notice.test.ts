import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
// workspaces-gy8r PR-C (Jim, 2026-11-30: "Act: prompt the CoS"): a live seat no open task represents for `seat_tasks.prompt_minutes` is reported, by
// one queue item, to its rig's Chief of Staff; OpenRig removes nothing. End to end with a REAL database, RigRepository, SessionRegistry and
// QueueRepository, the seats read through the production inventory function, OpenRig's own queue as one task source and a fake tracker as the other.
// What the CoS receives is counted as queue ROWS.

import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { queueSeatTasks, sqliteOpenQueueRows } from "../src/adapters/queue-seat-tasks.js";
import { taskRef, type SeatTasks, type SeatTasksReading } from "../src/domain/seat-tasks/seat-tasks.js";
import { UNREPRESENTED_SEAT_PROMPT_TAG, unrepresentedSeatTag } from "../src/domain/seat-tasks/unrepresented-seat-prompt.js";
import { SPELL_ENDED_NOTE, UNREPRESENTED_SEAT_NOTICE_SOURCE, UnrepresentedSeatPromptNotifier } from "../src/adapters/unrepresented-seat-prompt-notice.js";
import { instantOf } from "../src/domain/time-values.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import { queueRoutes } from "../src/routes/queue.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

interface SeatSpec { logicalId: string; running?: boolean }
/** What the fake tracker answers for a seat: open tasks, none, or that it cannot tell. */
type TrackerAnswer = { tasks: string[] } | "unknown";

function world(seats: SeatSpec[], opts: { minutes?: number; edges?: boolean } = {}) {
  // The canonical migration list, as the daemon runs it: the shared core fixture leaves out 067, and with it the transition log's identity
  // provenance, which tells the daemon's own spell-end note from one written through the update route (PR-C fix review 2, F1).
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  open.push(db);
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessions = new SessionRegistry(new SqliteSessionRecords(db));
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const rig = rigs.createRig("openrig");
  const cos = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
  const cosSession = sessions.registerSession(cos.id, mintSessionName("exec-cos@openrig"));
  forceSessionStatus(sessions, cosSession.id, "running");
  forceStartupStatus(sessions, cosSession.id, "ready", iso(-600));
  const nodes: Map<string, string> = new Map([["exec.cos", cos.id]]);
  for (const spec of seats) {
    const node = rigs.addNode(rig.id, mintLogicalId(spec.logicalId), { runtime: "claude-code" });
    const session = sessions.registerSession(node.id, mintSessionName(`${spec.logicalId.replace(".", "-")}@openrig`));
    if (spec.running !== false) forceSessionStatus(sessions, session.id, "running");
    forceStartupStatus(sessions, session.id, "ready", iso(-600));
    if (opts.edges !== false) rigs.addEdge(rig.id, cos.id, node.id, "delegates_to");
    nodes.set(spec.logicalId, node.id);
  }

  // The fake tracker: by default it knows no task for any seat (every seat reads unrepresented unless the queue represents it).
  const tracker: Map<string, TrackerAnswer> = new Map();
  const asked = { tracker: 0, inventory: 0 };
  const trackerSource: SeatTasks = {
    source: "command",
    tasksRepresenting: (seat): Promise<SeatTasksReading> => {
      asked.tracker += 1;
      const answer = tracker.get(seat.sessionName) ?? { tasks: [] };
      if (answer === "unknown") return Promise.resolve({ kind: "unknown", reason: "tracker unreachable (fixture)" });
      return Promise.resolve({ kind: "known", tasks: answer.tasks.map((t) => must(taskRef(t))) });
    },
  };
  const queueSource = queueSeatTasks(sqliteOpenQueueRows(db));
  const config = { minutes: opts.minutes ?? 30 };
  const logs: string[] = [];
  const filing = { fail: false };
  /** When set, the note-only write that records a spell's end throws (the queue write failed). */
  const marking = { fail: false };
  let clock = T0;
  const notifier = () => new UnrepresentedSeatPromptNotifier({
    topology: new SqliteRigTopologyFacts(db),
    queue: {
      create: (input) => (filing.fail ? Promise.reject(new Error("queue write refused (fixture)")) : queue.create(input)),
      getById: (id) => queue.getById(id),
      list: (o) => queue.list(o),
      listTransitions: (id) => queue.listTransitions(id),
      update: (input) => {
        if (marking.fail) throw new Error("queue note refused (fixture)");
        return queue.update(input);
      },
    },
    // THE production read (startup.ts hands the same function the real seat inventory).
    inventory: () => { asked.inventory += 1; return inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)); },
    sources: () => [queueSource, trackerSource],
    config: () => ({ minutes: config.minutes }),
    clock: { now: () => instantOf(new Date(clock)) },
    log: (line) => logs.push(line),
  });
  let current = notifier();
  const rows = () => db.prepare("SELECT qitem_id, source_session, destination_session, state, body, tags FROM queue_items WHERE tags LIKE ? ORDER BY ts_created, qitem_id")
    .all(`%"${UNREPRESENTED_SEAT_PROMPT_TAG}"%`) as { qitem_id: string; source_session: string; destination_session: string; state: string; body: string; tags: string }[];
  const tickAt = async (minute: number) => { clock = T0 + minute * 60_000; await current.tick(); };
  /** A daemon restart: a new notifier over the same database (its spells, which live in memory, are gone). */
  const restart = () => { current = notifier(); };
  const settle = (qitemId: string) => queue.update({ qitemId: mintQitemId(qitemId), actorSession: "exec-cos@openrig", state: "done", closureReason: "no-follow-on" });
  const nodeExists = (logicalId: string) => db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(must(nodes.get(logicalId))) !== undefined;
  /** The queue's own HTTP update route, as `rig queue update --note` reaches it. */
  const app: Hono<{ Variables: { queueRepo: QueueRepository } }> = new Hono();
  app.use("*", async (c, next) => { c.set("queueRepo", queue); await next(); });
  app.route("/api/queue", queueRoutes());
  const noteThroughRoute = (qitemId: string, note: string, who: { header?: string; bodyActor?: string }) => app.request(`/api/queue/${qitemId}/update`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(who.header ? { "X-OpenRig-Session": who.header } : {}) },
    body: JSON.stringify({ transitionNote: note, ...(who.bodyActor ? { actorSession: who.bodyActor } : {}) }),
  });
  return { db, queue, tracker, asked, config, logs, filing, marking, rows, tickAt, restart, settle, nodeExists, noteThroughRoute };
}

describe("the unrepresented-seat prompt, end to end (workspaces-gy8r PR-C)", () => {
  it("a running seat every source reads unrepresented for the threshold is prompted to its rig's CoS once, and nothing is removed", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(20);
    expect(w.rows()).toEqual([]); // unrepresented 20 min, below the 30
    await w.tickAt(31);
    const [row, ...rest] = w.rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ source_session: UNREPRESENTED_SEAT_NOTICE_SOURCE, destination_session: "exec-cos@openrig", state: "pending" });
    expect(must(row).body).toContain("Seat: build-impl@openrig");
    expect(must(row).body).toContain(`Unrepresented since: ${iso(0)}`);
    expect(must(row).body).toContain("OpenRig removed nothing");
    expect(JSON.parse(must(row).tags)).toEqual(expect.arrayContaining([UNREPRESENTED_SEAT_PROMPT_TAG, unrepresentedSeatTag("build-impl@openrig"), "rig:openrig"]));
    for (const minute of [36, 60, 200]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1); // once per spell, however many sweeps see it
    expect(w.nodeExists("build.impl")).toBe(true);
  });

  it("UNKNOWN is no evidence: a seat whose tracker cannot answer is never prompted", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    w.tracker.set("build-impl@openrig", "unknown");
    for (const minute of [0, 31, 90, 400]) await w.tickAt(minute);
    expect(w.rows()).toEqual([]);
    expect(w.asked.tracker).toBeGreaterThan(0); // the tracker WAS asked: the silence is the unknown answer, not a sweep that never ran
  });

  it("UNKNOWN neither starts nor ends a spell: a spell runs on through unknown readings", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    w.tracker.set("build-impl@openrig", "unknown");
    await w.tickAt(20);
    w.tracker.delete("build-impl@openrig");
    await w.tickAt(31);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).body).toContain(`Unrepresented since: ${iso(0)}`);
  });

  it("a represented reading ends the spell; a later spell is prompted again once the first prompt is settled", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    expect(w.rows()).toHaveLength(1);
    w.settle(must(w.rows()[0]).qitem_id);
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(40);
    w.tracker.delete("build-impl@openrig");
    await w.tickAt(50); // a new spell starts here
    await w.tickAt(79);
    expect(w.rows()).toHaveLength(1); // 29 min into the new spell
    await w.tickAt(81);
    const rows = w.rows();
    expect(rows).toHaveLength(2);
    expect(must(rows[1]).body).toContain(`Unrepresented since: ${iso(50)}`);
  });

  it("a seat a task represents is never prompted", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    for (const minute of [0, 31, 90]) await w.tickAt(minute);
    expect(w.rows()).toEqual([]);
  });

  it("the rig's Chief of Staff is never prompted about itself", async () => {
    const w = world([]);
    for (const minute of [0, 31, 90]) await w.tickAt(minute);
    expect(w.rows()).toEqual([]);
    expect(w.logs.some((l) => l.includes("exec-cos@openrig") && l.includes("Chief of Staff"))).toBe(true);
  });

  it("after a restart, a prompt still open stops a second one for the same seat", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    expect(w.rows()).toHaveLength(1);
    w.restart();
    await w.tickAt(32); // the new process starts a new spell here
    await w.tickAt(70);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).state).toBe("pending");
  });

  it("after a restart, an unbroken spell whose prompt was settled is not prompted again (workspaces-gy8r PR-C review F1)", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    w.settle(must(w.rows()[0]).qitem_id);
    w.restart();
    for (const minute of [32, 63, 200]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).state).toBe("done");
  });

  it("after a restart, UNKNOWN does not end the unbroken spell: still no second prompt", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    w.settle(must(w.rows()[0]).qitem_id);
    w.restart();
    w.tracker.set("build-impl@openrig", "unknown");
    await w.tickAt(32);
    w.tracker.delete("build-impl@openrig");
    for (const minute of [33, 70, 200]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1);
  });

  it("after a restart, a represented reading ends the spell; a new unrepresented stretch is prompted after the threshold", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    w.settle(must(w.rows()[0]).qitem_id);
    w.restart();
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(40);
    w.tracker.delete("build-impl@openrig");
    await w.tickAt(50); // a new spell starts here
    await w.tickAt(79);
    expect(w.rows()).toHaveLength(1);
    await w.tickAt(81);
    const rows = w.rows();
    expect(rows).toHaveLength(2);
    expect(must(rows[1]).body).toContain(`Unrepresented since: ${iso(50)}`);
  });

  it("a represented reading's end of a spell survives a second restart: the next unrepresented stretch is prompted (PR-C fix review)", async () => {
    // verify-qa's double-restart repro: prompt, settle, restart, REPRESENTED, restart again, then unrepresented past the threshold.
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    w.settle(must(w.rows()[0]).qitem_id);
    w.restart();
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(40);
    w.tracker.delete("build-impl@openrig");
    w.restart();
    await w.tickAt(50); // a new spell starts here
    await w.tickAt(79);
    expect(w.rows()).toHaveLength(1);
    await w.tickAt(81);
    const rows = w.rows();
    expect(rows).toHaveLength(2);
    expect(must(rows[1]).body).toContain(`Unrepresented since: ${iso(50)}`);
  });

  it("a spell prompted and ended inside one process stays ended after a restart", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(0); // represented first
    w.tracker.delete("build-impl@openrig");
    await w.tickAt(10);
    await w.tickAt(41);
    expect(w.rows()).toHaveLength(1);
    w.settle(must(w.rows()[0]).qitem_id);
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(50); // this represented reading ends the prompted spell
    w.tracker.delete("build-impl@openrig");
    w.restart();
    await w.tickAt(60);
    await w.tickAt(91);
    const rows = w.rows();
    expect(rows).toHaveLength(2);
    expect(must(rows[1]).body).toContain(`Unrepresented since: ${iso(60)}`);
  });

  it("the marker text written through the update route, by a person or another seat under any actor, ends nothing (PR-C fix review 2, F1)", async () => {
    // verify-qa's QA_FAKE_END: prompt, settle, a note-only update carrying the marker text, restart, the seat unrepresented throughout.
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    const prompt = must(w.rows()[0]).qitem_id;
    w.settle(prompt);
    const writes = [
      await w.noteThroughRoute(prompt, SPELL_ENDED_NOTE, { header: "human@local" }),
      await w.noteThroughRoute(prompt, SPELL_ENDED_NOTE, { header: "build-qa@openrig" }),
      await w.noteThroughRoute(prompt, SPELL_ENDED_NOTE, { header: UNREPRESENTED_SEAT_NOTICE_SOURCE }),
      await w.noteThroughRoute(prompt, SPELL_ENDED_NOTE, { bodyActor: UNREPRESENTED_SEAT_NOTICE_SOURCE }),
    ];
    // workspaces-06u5 (C3): a bare body claim from a trusted peer needs no held bearer any more; it records claimed:v1, and the marker
    // text it carries still ends nothing (the rows below).
    expect(writes.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    const marked = w.queue.listTransitions(mintQitemId(prompt)).filter((t) => t.transitionNote === SPELL_ENDED_NOTE);
    expect(marked.map((t) => [t.actorSession, t.identityProvenance])).toEqual([
      ["human@local", "transport:v1"],
      ["build-qa@openrig", "transport:v1"],
      [UNREPRESENTED_SEAT_NOTICE_SOURCE, "transport:v1"],
      [UNREPRESENTED_SEAT_NOTICE_SOURCE, "claimed:v1"],
    ]);
    w.restart();
    for (const minute of [40, 71, 100, 200]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1);
  });

  it("the marker text with no identity provenance from any actor but the daemon ends nothing (the actor term of the F1 check)", async () => {
    // A cross-host handoff close and a workflow result note record the caller's own actor and no provenance; this in-process note stands in for them.
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    const prompt = must(w.rows()[0]).qitem_id;
    w.settle(prompt);
    w.queue.update({ qitemId: mintQitemId(prompt), actorSession: "build-qa@openrig", transitionNote: SPELL_ENDED_NOTE });
    const marked = w.queue.listTransitions(mintQitemId(prompt)).filter((t) => t.transitionNote === SPELL_ENDED_NOTE);
    expect(marked.map((t) => [t.actorSession, t.identityProvenance])).toEqual([["build-qa@openrig", null]]);
    w.restart();
    for (const minute of [40, 71, 100, 200]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1);
  });

  it("an end whose note write fails is held and written on the next pass: the new unrepresented stretch is prompted (PR-C fix review 2, F2)", async () => {
    // verify-qa's QA_FAILED_END_FLIP: prompt, settle, restart, REPRESENTED at 40 while the note write fails; the write recovers, unrepresented at 50 and 81.
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    const prompt = must(w.rows()[0]).qitem_id;
    w.settle(prompt);
    w.restart();
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    w.marking.fail = true;
    await w.tickAt(40);
    expect(w.logs.some((l) => l.includes("queue note refused (fixture)"))).toBe(true);
    w.marking.fail = false;
    w.tracker.delete("build-impl@openrig");
    await w.tickAt(50);
    const ends = w.queue.listTransitions(mintQitemId(prompt)).filter((t) => t.transitionNote === SPELL_ENDED_NOTE);
    expect(ends.map((t) => [t.actorSession, t.identityProvenance])).toEqual([[UNREPRESENTED_SEAT_NOTICE_SOURCE, null]]);
    await w.tickAt(79);
    expect(w.rows()).toHaveLength(1);
    await w.tickAt(81);
    const rows = w.rows();
    expect(rows).toHaveLength(2);
    expect(must(rows[1]).body).toContain(`Unrepresented since: ${iso(50)}`);
  });

  it("off at 0 (the default) reads nothing: no inventory, no tracker, no row", async () => {
    const w = world([{ logicalId: "build.impl" }], { minutes: 0 });
    for (const minute of [0, 31, 400]) await w.tickAt(minute);
    expect(w.rows()).toEqual([]);
    expect(w.asked).toEqual({ tracker: 0, inventory: 0 });
  });

  it("a prompt settled inside the same spell is not filed again: the spell's own prompt id is already filed", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    await w.tickAt(31);
    w.settle(must(w.rows()[0]).qitem_id);
    for (const minute of [36, 90, 400]) await w.tickAt(minute);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).state).toBe("done");
  });

  it("a seat OpenRig's own queue represents ends its spell; the next spell starts when that work is settled", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0); // a spell starts at 0
    const work = await w.queue.create({ sourceSession: "exec-cos@openrig", destinationSession: "build-impl@openrig", body: "do the thing", tags: [] });
    await w.tickAt(20); // the queue row represents the seat: the spell from 0 ends
    w.settle(work.qitemId);
    await w.tickAt(31); // a new spell starts at 31 (were the row read as unknown, the spell from 0 would prompt here)
    expect(w.rows()).toEqual([]);
    await w.tickAt(62);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).body).toContain(`Unrepresented since: ${iso(31)}`);
  });

  it("a seat whose rig has no Chief of Staff is not prompted, and the log says why once", async () => {
    const w = world([{ logicalId: "build.impl" }], { edges: false });
    for (const minute of [0, 31, 90]) await w.tickAt(minute);
    expect(w.rows()).toEqual([]);
    expect(w.logs.filter((l) => l.includes("build-impl@openrig") && l.includes("no Chief of Staff"))).toHaveLength(1);
  });

  it("a prompt that cannot be filed is logged once and filed on a later pass", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    w.filing.fail = true;
    await w.tickAt(31);
    await w.tickAt(36);
    expect(w.rows()).toEqual([]);
    expect(w.logs.filter((l) => l.includes("queue write refused"))).toHaveLength(1);
    w.filing.fail = false;
    await w.tickAt(41);
    expect(w.rows()).toHaveLength(1);
    expect(must(w.rows()[0]).body).toContain(`Unrepresented since: ${iso(0)}`);
  });

  it("a failure said once is said again when it comes back after a clean pass", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    await w.tickAt(0);
    w.filing.fail = true;
    await w.tickAt(31); // said
    await w.tickAt(36); // not said again
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(40); // a clean pass: the spell ends and nothing fails
    w.tracker.delete("build-impl@openrig");
    await w.tickAt(45); // a new spell
    await w.tickAt(76); // the same failure again: said again
    expect(w.rows()).toEqual([]);
    expect(w.logs.filter((l) => l.includes("queue write refused"))).toHaveLength(2);
  });

  it("a stopped seat is not prompted", async () => {
    const w = world([{ logicalId: "build.impl", running: false }]);
    for (const minute of [0, 31, 90]) await w.tickAt(minute);
    expect(w.rows()).toEqual([]);
  });

  it("an unknown representation reason is logged once and logged again after a clean pass (workspaces-8yqsc)", async () => {
    const w = world([{ logicalId: "build.impl" }]);
    w.tracker.set("build-impl@openrig", "unknown");
    await w.tickAt(0);
    await w.tickAt(5);
    expect(w.rows()).toEqual([]);
    expect(w.logs.filter((l) => l.includes("build-impl@openrig") && l.includes("command: tracker unreachable (fixture)"))).toHaveLength(1);
    w.tracker.set("build-impl@openrig", { tasks: ["workspaces-abc"] });
    await w.tickAt(10);
    w.tracker.set("build-impl@openrig", "unknown");
    await w.tickAt(15);
    expect(w.logs.filter((l) => l.includes("build-impl@openrig") && l.includes("command: tracker unreachable (fixture)"))).toHaveLength(2);
  });
});

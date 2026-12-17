// workspaces-gy8r PR-C: the UNREPRESENTED SPELL aggregate, driven through its ports with in-memory fakes (no database, no clock). These rows pin the
// spell's identity: (seat, node, since). A new node under the same session name is a new spell; a seat that leaves the list loses its spell.

import { describe, expect, it } from "vitest";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { taskRef, type SeatTasks } from "../src/domain/seat-tasks/seat-tasks.js";
import {
  UnrepresentedSeatSweep,
  unrepresentedNodeTag,
  type SupervisedSeat,
  type UnrepresentedSeatPorts,
  type UnrepresentedSeatPrompt,
} from "../src/domain/seat-tasks/unrepresented-seat-prompt.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (minute: number): Date => new Date(T0 + minute * 60_000);

const noTasks: SeatTasks = { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) };

function fakes() {
  let seats: SupervisedSeat[] = [];
  const filed: UnrepresentedSeatPrompt[] = [];
  const ended: Set<string> = new Set();
  /** When set, recording an end throws (the queue write failed); `attempts` counts every call. */
  const marking = { fail: false, attempts: 0 };
  const ports: UnrepresentedSeatPorts = {
    listSeats: () => seats,
    sources: () => [noTasks],
    chiefOfStaffOf: () => ({ ok: true, session: "exec-cos@openrig" }),
    // Nothing is ever open, and only what this fake recorded was filed: the spell alone decides.
    promptOpen: () => false,
    promptFiled: (id) => filed.some((p) => p.promptId === id),
    spellPromptedOnNode: (nodeId) => {
      const latest = filed.filter((p) => p.tags.includes(unrepresentedNodeTag(nodeId))).at(-1);
      return latest !== undefined && !ended.has(latest.promptId);
    },
    recordSpellEnded: (nodeId) => {
      marking.attempts += 1;
      if (marking.fail) throw new Error("queue write refused (fixture)");
      const latest = filed.filter((p) => p.tags.includes(unrepresentedNodeTag(nodeId))).at(-1);
      if (latest) ended.add(latest.promptId);
    },
    file: (p) => { filed.push(p); return Promise.resolve(); },
  };
  const seat = (nodeId: string): SupervisedSeat => ({ sessionName: "build-impl@openrig", nodeId, rigName: "openrig", logicalId: mintLogicalId("build.impl"), running: true });
  return { ports, filed, ended, marking, setSeats: (s: SupervisedSeat[]) => { seats = s; }, seat };
}

describe("the unrepresented spell (workspaces-gy8r PR-C)", () => {
  it("a new node under the same session name starts a new spell, so it waits the threshold again and is prompted under its own id", async () => {
    const f = fakes();
    const sweep = new UnrepresentedSeatSweep();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    await sweep.sweep(f.ports, config, at(0));
    await sweep.sweep(f.ports, config, at(31));
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString()]);
    f.setSeats([f.seat("node-b")]); // the seat was replaced: same name, new node
    await sweep.sweep(f.ports, config, at(40));
    await sweep.sweep(f.ports, config, at(69));
    expect(f.filed).toHaveLength(1); // 29 min into the new node's spell
    await sweep.sweep(f.ports, config, at(71));
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString(), at(40).toISOString()]);
    expect(must(f.filed[1]).promptId).not.toBe(must(f.filed[0]).promptId);
  });

  it("a spell whose prompt was already filed is not filed again, even with no prompt open (the spell's id is the guard)", async () => {
    const f = fakes();
    const sweep = new UnrepresentedSeatSweep();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    for (const minute of [0, 31, 36, 90, 400]) await sweep.sweep(f.ports, config, at(minute));
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString()]);
  });

  it("a seat that leaves the list loses its spell: when it is listed again, it starts again", async () => {
    const f = fakes();
    const sweep = new UnrepresentedSeatSweep();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    await sweep.sweep(f.ports, config, at(0));
    f.setSeats([]);
    await sweep.sweep(f.ports, config, at(10));
    f.setSeats([f.seat("node-a")]);
    await sweep.sweep(f.ports, config, at(20)); // a new spell from 20
    await sweep.sweep(f.ports, config, at(31));
    expect(f.filed).toEqual([]);
    await sweep.sweep(f.ports, config, at(50));
    expect(f.filed.map((p) => p.since)).toEqual([at(20).toISOString()]);
  });

  it("a new sweep (a restart) carries over a spell whose node was prompted, but not one on another node", async () => {
    const f = fakes();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    const before = new UnrepresentedSeatSweep();
    await before.sweep(f.ports, config, at(0));
    await before.sweep(f.ports, config, at(31));
    expect(f.filed).toHaveLength(1);
    const after = new UnrepresentedSeatSweep(); // the restarted process
    for (const minute of [32, 70, 400]) await after.sweep(f.ports, config, at(minute));
    expect(f.filed).toHaveLength(1);
    const replaced = new UnrepresentedSeatSweep(); // another restart, and the seat now runs on a new node
    f.setSeats([f.seat("node-b")]);
    await replaced.sweep(f.ports, config, at(500));
    await replaced.sweep(f.ports, config, at(531));
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString(), at(500).toISOString()]);
  });

  it("a represented reading records the end of a carried spell, so a second restart starts a new one (PR-C fix review)", async () => {
    const f = fakes();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    const first = new UnrepresentedSeatSweep();
    await first.sweep(f.ports, config, at(0));
    await first.sweep(f.ports, config, at(31));
    expect(f.filed).toHaveLength(1);
    const second = new UnrepresentedSeatSweep(); // restart; the next reading is represented
    const oneTask: SeatTasks = { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [must(taskRef("workspaces-abc"))] }) };
    const represented: UnrepresentedSeatPorts = { ...f.ports, sources: () => [oneTask] };
    await second.sweep(represented, config, at(40));
    const third = new UnrepresentedSeatSweep(); // restart again
    for (const minute of [50, 79]) await third.sweep(f.ports, config, at(minute));
    expect(f.filed).toHaveLength(1);
    await third.sweep(f.ports, config, at(81));
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString(), at(50).toISOString()]);
  });

  it("an end whose record fails is held and written first on the next pass, so the new spell is prompted (PR-C fix review 2, F2)", async () => {
    const f = fakes();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    const first = new UnrepresentedSeatSweep();
    await first.sweep(f.ports, config, at(0));
    await first.sweep(f.ports, config, at(31));
    const second = new UnrepresentedSeatSweep(); // restart; the represented reading's record fails
    const oneTask: SeatTasks = { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [must(taskRef("workspaces-abc"))] }) };
    f.marking.fail = true;
    const at40 = await second.sweep({ ...f.ports, sources: () => [oneTask] }, config, at(40));
    expect(at40.failed).toEqual([{ seat: "build-impl@openrig", error: "queue write refused (fixture)" }]);
    expect(f.ended.size).toBe(0);
    f.marking.fail = false;
    await second.sweep(f.ports, config, at(50)); // the held end is written before the reading is judged
    expect([...f.ended]).toEqual([must(f.filed[0]).promptId]);
    await second.sweep(f.ports, config, at(79));
    expect(f.filed).toHaveLength(1);
    await second.sweep(f.ports, config, at(81));
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString(), at(50).toISOString()]);
  });

  it("while an end is owed nothing is filed for the seat; the spell's clock runs, and it is prompted once the end is written", async () => {
    const f = fakes();
    const config = { minutes: 30 };
    f.setSeats([f.seat("node-a")]);
    const first = new UnrepresentedSeatSweep();
    await first.sweep(f.ports, config, at(0));
    await first.sweep(f.ports, config, at(31));
    const second = new UnrepresentedSeatSweep();
    const oneTask: SeatTasks = { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [must(taskRef("workspaces-abc"))] }) };
    f.marking.fail = true;
    await second.sweep({ ...f.ports, sources: () => [oneTask] }, config, at(40));
    await second.sweep(f.ports, config, at(50));
    const at81 = await second.sweep(f.ports, config, at(81));
    expect(f.filed).toHaveLength(1);
    expect(at81.skipped).toEqual({ end_unrecorded: 1 });
    expect(at81.failed).toHaveLength(1);
    const attemptsBefore = f.marking.attempts;
    f.marking.fail = false;
    await second.sweep(f.ports, config, at(85));
    expect(f.marking.attempts).toBe(attemptsBefore + 1);
    expect([...f.ended]).toEqual([must(f.filed[0]).promptId]); // the end landed on the old prompt, not the new one
    expect(f.filed.map((p) => p.since)).toEqual([at(0).toISOString(), at(50).toISOString()]);
  });

  it("never prompts for a seat of a rig the command says has no tracker, however long it stays so (workspaces-ru5d)", async () => {
    const f = fakes();
    const untrackedCommand: SeatTasks = { source: "command", tasksRepresenting: () => Promise.resolve({ kind: "untracked", reason: "dobby-backend has no beads tracker" }) };
    const queueEmpty: SeatTasks = { source: "queue", exhaustive: false, tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }) };
    f.ports.sources = () => [queueEmpty, untrackedCommand];
    const sweep = new UnrepresentedSeatSweep();
    f.setSeats([f.seat("node-a")]);
    await sweep.sweep(f.ports, { minutes: 30 }, at(0));
    await sweep.sweep(f.ports, { minutes: 30 }, at(31));
    await sweep.sweep(f.ports, { minutes: 30 }, at(600));
    expect(f.filed).toEqual([]);
  });
});

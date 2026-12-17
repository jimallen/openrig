// workspaces-gy8r: a seat's representation, the domain core, driven through in-memory fakes of the SeatTasks port (no database, no process).
// Invariant under test: UNKNOWN is never read as unrepresented (a failing tracker must not turn into "these seats have no task").

import { describe, expect, it } from "vitest";
import { logicalId } from "../src/domain/logical-id.js";
import { admitSeat } from "../src/domain/seat-tasks/seat-admission.js";
import {
  NO_TASK_SOURCE,
  TASK_REF_MAX_LENGTH,
  representationOf,
  seatRepresentationReader,
  taskRef,
  type SeatTasks,
  type SeatTasksReading,
  type TaskSeat,
} from "../src/domain/seat-tasks/seat-tasks.js";
import { parseSeatTasksCommand } from "../src/domain/seat-tasks/seat-tasks-command.js";
import { queueSeatTasks } from "../src/adapters/queue-seat-tasks.js";
import { must } from "./helpers/must.js";

const seat = (member: string, rig = "openrig"): TaskSeat => ({ rigName: rig, logicalId: logicalId(`build.${member}`), sessionName: `build-${member}@${rig}` });
const source = (name: string, answer: SeatTasksReading | Error): SeatTasks => ({
  source: name,
  tasksRepresenting: () => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)),
});
const known = (...refs: string[]): SeatTasksReading => ({ kind: "known", tasks: refs.map((r) => must(taskRef(r))) });
const unknown = (reason: string): SeatTasksReading => ({ kind: "unknown", reason });
const untracked = (reason: string): SeatTasksReading => ({ kind: "untracked", reason });

describe("representationOf (workspaces-gy8r)", () => {
  it("is represented when one source reports an open task, with the task and its source", async () => {
    expect(await representationOf(seat("impl"), [source("queue", known()), source("command", known("workspaces-gy8r"))]))
      .toEqual({ state: "represented", tasks: [{ source: "command", ref: "workspaces-gy8r" }] });
  });

  it("is represented by one source's task even when another source could not answer", async () => {
    expect(await representationOf(seat("impl"), [source("queue", known("qitem-1")), source("command", unknown("timed out"))]))
      .toEqual({ state: "represented", tasks: [{ source: "queue", ref: "qitem-1" }] });
  });

  it("is UNKNOWN, never unrepresented, when no source reports a task and one could not answer", async () => {
    expect(await representationOf(seat("impl"), [source("queue", known()), source("command", unknown("the command exited 1"))]))
      .toEqual({ state: "unknown", reasons: ["command: the command exited 1"] });
  });

  it("reads a source that throws as UNKNOWN", async () => {
    expect(await representationOf(seat("impl"), [source("queue", known()), source("command", new Error("boom"))]))
      .toEqual({ state: "unknown", reasons: ["command: boom"] });
  });

  it("is UNKNOWN with no source at all", async () => {
    expect(await representationOf(seat("impl"), [])).toEqual({ state: "unknown", reasons: [NO_TASK_SOURCE] });
  });

  it("is UNKNOWN, never unrepresented, when only OpenRig's own queue answered and no tracker is configured (workspaces-pr1x)", async () => {
    const queue = queueSeatTasks({ openIdsFor: () => [] });
    expect(await representationOf(seat("impl"), [queue]))
      .toEqual({ state: "unknown", reasons: ["tracker not configured: queue rows only"] });
  });

  it("is represented by a queue row even with no tracker configured (workspaces-pr1x)", async () => {
    const queue = queueSeatTasks({ openIdsFor: () => ["qitem-1"] });
    expect(await representationOf(seat("impl"), [queue])).toEqual({ state: "represented", tasks: [{ source: "queue", ref: "qitem-1" }] });
  });

  it("is unrepresented when the queue is empty and a tracker answered clean (workspaces-pr1x)", async () => {
    const queue = queueSeatTasks({ openIdsFor: () => [] });
    expect(await representationOf(seat("impl"), [queue, source("command", known())])).toEqual({ state: "unrepresented" });
  });

  it("is unrepresented only when every source answered and none reports a task", async () => {
    expect(await representationOf(seat("impl"), [source("queue", known()), source("command", known())])).toEqual({ state: "unrepresented" });
  });
});

// workspaces-ru5d: a tracker that says "this rig has no tracker" is not a tracker for it, and says nothing about absence.
describe("an untracked reading (workspaces-ru5d)", () => {
  it("leaves a seat UNKNOWN, never unrepresented, when the queue is empty and the command says the rig has no tracker", async () => {
    const queue = queueSeatTasks({ openIdsFor: () => [] });
    const r = await representationOf(seat("impl", "dobby-backend"), [queue, source("command", untracked("dobby-backend has no beads tracker"))]);
    expect(r.state).toBe("unknown");
    expect(r.state === "unknown" && r.reasons.join("|")).toMatch(/^tracker not configured: queue rows only/);
  });

  it("is still represented by a queue row", async () => {
    const queue = queueSeatTasks({ openIdsFor: () => ["qitem-1"] });
    expect(await representationOf(seat("impl"), [queue, source("command", untracked("no tracker"))]))
      .toEqual({ state: "represented", tasks: [{ source: "queue", ref: "qitem-1" }] });
  });

  it("is UNKNOWN when the untracked command is the only source (no row can prove absence)", async () => {
    const r = await representationOf(seat("impl"), [source("command", untracked("no tracker"))]);
    expect(r.state).toBe("unknown");
  });

  it("does not hide a second tracker: another exhaustive source that answers clean still makes a seat unrepresented", async () => {
    expect(await representationOf(seat("impl"), [source("command", untracked("no tracker")), source("other", known())])).toEqual({ state: "unrepresented" });
  });

  it("does not turn a failing second source into unrepresented", async () => {
    const r = await representationOf(seat("impl"), [source("command", untracked("no tracker")), source("other", unknown("exit 1"))]);
    expect(r.state).toBe("unknown");
  });
});

describe("admitSeat with an untracked tracker (workspaces-ru5d)", () => {
  const seatFor = seat("new", "dobby-backend");
  const admission = (reading: SeatTasksReading) => ({ tracker: () => source("command", reading) });

  it("admits a well-formed task on the shape alone, recorded as checked by no tracker", async () => {
    expect(await admitSeat(seatFor, "handoff-file-1", admission(untracked("no tracker"))))
      .toEqual({ admitted: true, task: "handoff-file-1", checkedBy: null });
  });

  it("still refuses a malformed task as task_required", async () => {
    const v = await admitSeat(seatFor, "has space", admission(untracked("no tracker")));
    expect(v.admitted).toBe(false);
    expect(!v.admitted && v.code).toBe("task_required");
  });

  it("still refuses task_unknown when the tracker cannot answer, and task_not_open when it answers without the task (unchanged)", async () => {
    const unk = await admitSeat(seatFor, "t-1", admission(unknown("exit 1")));
    expect(!unk.admitted && unk.code).toBe("task_unknown");
    const none = await admitSeat(seatFor, "t-1", admission(known("other-1")));
    expect(!none.admitted && none.code).toBe("task_not_open");
  });
});

describe("taskRef (workspaces-gy8r)", () => {
  it("takes ids in the shapes the sources use", () => {
    for (const id of ["workspaces-gy8r", "workspaces-pocg.9.11", "qitem-20261130-abc", "OF-286", "gh:jimallen/openrig#12"]) expect(taskRef(id)).toBe(id);
  });
  it("refuses anything else: empty, padded, whitespace, control characters, quotes, non-strings, over-long", () => {
    for (const bad of ["", " gy8r", "gy8r ", "a b", "a\nb", "a\u0000b", "a\"b", "-leading", 42, null, undefined, {}, "x".repeat(TASK_REF_MAX_LENGTH + 1)]) {
      expect(taskRef(bad)).toBeNull();
    }
    expect(taskRef("x".repeat(TASK_REF_MAX_LENGTH))).not.toBeNull();
  });
});

describe("seatRepresentationReader (workspaces-gy8r)", () => {
  it("reads every live seat, or one rig's, and asks the sources it is given now", async () => {
    let sources: SeatTasks[] = [source("queue", known())];
    const reader = seatRepresentationReader({ seats: () => [seat("impl"), seat("qa", "other")], sources: () => sources });
    expect((await reader.read()).map((r) => [r.seat.sessionName, r.representation.state])).toEqual([["build-impl@openrig", "unrepresented"], ["build-qa@other", "unrepresented"]]);
    sources = [source("queue", known()), source("command", unknown("down"))];
    expect((await reader.read("other")).map((r) => [r.seat.sessionName, r.representation.state])).toEqual([["build-qa@other", "unknown"]]);
  });
});

describe("queueSeatTasks (workspaces-gy8r)", () => {
  it("reports the seat's open queue rows as its tasks, asked by its session name", async () => {
    const asked: [string, number][] = [];
    const queue = queueSeatTasks({ openIdsFor: (s, n) => { asked.push([s, n]); return s === "build-impl@openrig" ? ["qitem-1", "qitem-2"] : []; } });
    expect(await queue.tasksRepresenting(seat("impl"))).toEqual(known("qitem-1", "qitem-2"));
    expect(await queue.tasksRepresenting(seat("qa"))).toEqual(known());
    expect(asked.map(([s]) => s)).toEqual(["build-impl@openrig", "build-qa@openrig"]);
  });
  it("never reads open rows whose ids are not task references as no work", async () => {
    const queue = queueSeatTasks({ openIdsFor: () => ["has space"] });
    expect(await queue.tasksRepresenting(seat("impl"))).toEqual({ kind: "unknown", reason: "1 open queue row(s) whose id is not a task reference" });
  });
});

describe("parseSeatTasksCommand (workspaces-gy8r)", () => {
  it("is off when empty, an argv when a JSON array of strings starting with an absolute path", () => {
    expect(parseSeatTasksCommand("")).toEqual({ kind: "off" });
    expect(parseSeatTasksCommand('["/usr/local/bin/seat-tasks","--json"]')).toEqual({ kind: "argv", argv: ["/usr/local/bin/seat-tasks", "--json"] });
  });
  it("refuses a shell string, a relative program, an empty array, a non-string element, a NUL", () => {
    for (const bad of ["bd list --assignee x", '"/bin/x"', "[]", '["bd","list"]', '["/bin/x", 3]', '["/bin/x\\u0000y"]', "{}"]) {
      expect(parseSeatTasksCommand(bad).kind).toBe("invalid");
    }
  });
});

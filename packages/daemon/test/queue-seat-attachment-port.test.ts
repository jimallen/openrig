import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-egy6.14 (egy6 F016): the queue context asks the seat context's query port which seat answers a destination name and
// whether it is pane-bound, instead of running SQL over the seat context's tables. These rows drive the queue through a seat port
// with NO bindings table in the database: only the port can answer.
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts, composeQueueRepositoryFromPorts } from "../src/adapters/sqlite-queue-ports.js";

type Answer = { kind: "no-seats" } | { kind: "unreadable" } | { kind: "unanswered" } | { kind: "answered"; paneBound: boolean };

function queueAnsweredBy(answers: Record<string, Answer>) {
  const asked: string[] = [];
  const seats = { attachmentAnswering: (name: string): Answer => { asked.push(name); return answers[name] ?? { kind: "unanswered" }; } };
  const db = createFullTestDb();
  db.exec("DROP TABLE bindings");
  const repo = composeQueueRepositoryFromPorts(db, new EventBus(new SqliteRigEventLog(db)), { ...sqliteQueuePorts(db), seats }, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    validateRig: () => true,
    loadHumanRegistry: () => ({ ok: true, entities: [] }),
  });
  return { repo, asked };
}

describe("workspaces-egy6.14: the queue asks the seat port whether a destination is pane-bound", () => {
  it("a canonical name whose seat is paneless is not pane-bound", () => {
    const { repo, asked } = queueAnsweredBy({ "dev-impl@r1": { kind: "answered", paneBound: false } });
    expect(repo.classifyDestinationOf("dev-impl@r1").class).not.toBe("pane-bound");
    expect(asked).toEqual(["dev-impl@r1"]);
  });

  it("a canonical name no seat answers is not pane-bound", () => {
    const { repo } = queueAnsweredBy({});
    expect(repo.classifyDestinationOf("nobody@r1").class).not.toBe("pane-bound");
  });

  it("a canonical name whose seat is pane-bound is pane-bound", () => {
    const { repo } = queueAnsweredBy({ "dev-impl@r1": { kind: "answered", paneBound: true } });
    expect(repo.classifyDestinationOf("dev-impl@r1").class).toBe("pane-bound");
  });

  it("no seats at all, or a store that cannot be read, fails open to pane-bound", () => {
    expect(queueAnsweredBy({ "a@r1": { kind: "no-seats" } }).repo.classifyDestinationOf("a@r1").class).toBe("pane-bound");
    expect(queueAnsweredBy({ "a@r1": { kind: "unreadable" } }).repo.classifyDestinationOf("a@r1").class).toBe("pane-bound");
  });

  it("a name without a rig part stays pane-bound without asking the seat port", () => {
    const { repo, asked } = queueAnsweredBy({ "legacy-name": { kind: "answered", paneBound: false } });
    expect(repo.classifyDestinationOf("legacy-name").class).toBe("pane-bound");
    expect(asked).toEqual([]);
  });
});

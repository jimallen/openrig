import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
// workspaces-xmly (the census of workspaces-pocg.4, build-arch D3, same class): the queue's terminal state set {done, handed-off} is owned ONCE, in queue-states.ts
// (TERMINAL_QUEUE_STATES / isTerminalState, re-exported by queue-repository and published to the CLI as @openrig/daemon/queue-states). Two places still re-typed the pair:
// the cross-host handoff route's re-drive guard (routes/queue.ts) and the CLI's heartbeat classifier. Rows here:
//   - the route follows the owner: the owner gains a member the route never spells ("canceled", standing in for a future state) and the re-drive guard follows it;
//   - a census over packages/daemon, cli and tui source: no file outside the owner re-types the pair as a predicate (positional: every line that names both states).
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import { qitemId } from "../src/domain/qitem-id.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

// The owner gains a terminal member. Everything else in the module is the real one. The mock is on the owner itself,
// queue-states.ts, so every consumer sees it: the re-drive guard now lives in queue-handoff-successor.ts (workspaces-egy6.11),
// which imports the owner directly rather than through queue-repository's re-export.
vi.mock("../src/domain/queue/queue-states.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/queue/queue-states.js")>();
  return {
    ...actual,
    TERMINAL_QUEUE_STATES: [...actual.TERMINAL_QUEUE_STATES, "canceled"],
    isTerminalState: (state: string) => actual.isTerminalState(state) || state === "canceled",
  };
});

const REGISTRY: HostRegistry = { hosts: [{ id: "vps-b", transport: "http", url: "http://vps-b:7433" }] };
process.env["XMLYB"] = "remote-token";

describe("the cross-host handoff re-drive guard follows the queue's terminal-state set (workspaces-xmly)", () => {
  const dbs: { close: () => void }[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  function harness() {
    const db = createDb();
    dbs.push(db);
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    let forwards = 0;
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus", bus);
      c.set("queueRepo", repo);
      c.set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
      c.set("remoteFetchProtection", fakeCredentialProtection);
      c.set("remoteFetchImpl", () => { forwards += 1; return Promise.resolve(new Response(JSON.stringify({ qitemId: "q" }), { status: 201, headers: { "Content-Type": "application/json" } })); });
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const redrive = () => app.request("/api/queue/src/handoff", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-a" },
      body: JSON.stringify({ fromSession: "dev@rig-a", toSession: "next@rig-b", hostId: "vps-b", nudge: false }),
    });
    const source = async (state: string) => {
      await repo.create({ qitemId: qitemId("src"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "work", nudge: false });
      db.prepare("UPDATE queue_items SET state = ?, closure_target = 'older-target@vps-b' WHERE qitem_id = 'src'").run(state);
    };
    return { redrive, source, forwards: () => forwards };
  }

  it.each(["done", "handed-off", "canceled"])("a source already closed as %s toward another target is a close conflict, BEFORE any forward", async (state) => {
    const h = harness();
    await h.source(state);
    const res = await h.redrive();
    expect({ status: res.status, error: ((await res.json()) as { error: string }).error }).toEqual({ status: 409, error: "cross_host_close_conflict" });
    expect(h.forwards()).toBe(0);
  });

  it("a source that is not terminal is no conflict: the re-drive forwards", async () => {
    const h = harness();
    await h.source("pending");
    const res = await h.redrive();
    expect(res.status).not.toBe(409);
    expect(h.forwards()).toBe(1);
  });
});

// ---- the census --------------------------------------------------------------------------------------------------------------------

const REPO = resolve(import.meta.dirname, "../../..");
const PAIR = /["']done["'].{0,40}["']handed-off["']|["']handed-off["'].{0,40}["']done["']/;

export type PairUse = "comment" | "closure-target-type" | "other-set" | "owner" | "predicate";

/** What one line that names both terminal states is. A predicate (a re-typed terminal check) is the only class that is a defect. */
export function classifyPairLine(file: string, line: string): PairUse {
  if (file.endsWith("domain/queue/queue-states.ts")) return "owner";
  if (/^\s*(\/\/|\/?\*)/.test(line)) return "comment";
  if (/["']handed-off["']\s*\|\s*(["'][a-z-]+["']\s*\|\s*)*["']done["']|["']done["']\s*\|\s*(["'][a-z-]+["']\s*\|\s*)*["']handed-off["']/.test(line)) return "closure-target-type";
  if (/["']canceled["']/.test(line)) return "other-set";   // a different set: the guarded-terminal states, the pickup's closed states, the stuck sweep's SQL
  return "predicate";
}

function pairLines(): { file: string; n: number; line: string; use: PairUse }[] {
  const files = spawnSync("git", ["-C", REPO, "ls-files", "packages/daemon/src", "packages/cli/src", "packages/tui/src"], { encoding: "utf8" }).stdout
    .split("\n").filter((f) => /\.(ts|tsx|mts|cts)$/.test(f));
  return files.flatMap((file) => readFileSync(join(REPO, file), "utf8").split("\n").flatMap((line, i) => (PAIR.test(line) ? [{ file, n: i + 1, line, use: classifyPairLine(file, line) }] : [])));
}

describe("census: no source file re-types the terminal pair as a predicate (workspaces-xmly)", () => {
  it("the classifier: a re-typed predicate is a predicate in every spelling; the allowed shapes are not", () => {
    for (const line of [
      'const t = source.state === "done" || source.state === "handed-off";',
      "if (a === 'handed-off' || a === 'done') {",
      'if (entry.queueState === "done" || entry.queueState === "handed-off") {',
      'return ["done", "handed-off"].includes(state);',
    ]) expect(classifyPairLine("packages/daemon/src/x.ts", line), line).toBe("predicate");
    expect(classifyPairLine("packages/daemon/src/domain/queue/queue-states.ts", 'export const TERMINAL_QUEUE_STATES = ["done", "handed-off"] as const;')).toBe("owner");
    expect(classifyPairLine("a.ts", '  terminalState: "handed-off" | "done";')).toBe("closure-target-type");
    expect(classifyPairLine("a.ts", '  state: "handed-off" | "blocked" | "done";')).toBe("closure-target-type");
    expect(classifyPairLine("a.ts", 'const CLOSED = ["done", "failed", "denied", "canceled", "handed-off"] as const;')).toBe("other-set");
    expect(classifyPairLine("a.ts", " *  `['done','handed-off']` is the full terminal set")).toBe("comment");
  });

  it("the population: the owner and the known non-predicate shapes are seen (positive control), and no hit is a predicate", () => {
    const hits = pairLines();
    const count = (use: PairUse) => hits.filter((h) => h.use === use).length;
    expect(hits.length).toBeGreaterThan(8);
    expect(hits.some((h) => h.file === "packages/daemon/src/domain/queue/queue-states.ts" && h.use === "owner")).toBe(true);
    expect(count("closure-target-type")).toBeGreaterThanOrEqual(4);
    expect(count("other-set")).toBeGreaterThanOrEqual(2);
    expect(hits.filter((h) => h.use === "predicate").map((h) => `${h.file}:${String(h.n)}  ${h.line.trim()}`)).toEqual([]);
  });
});

import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { queueRoutes } from "../src/routes/queue.js";
import { DaemonClient } from "../../cli/src/client.js";
import { queueCommand } from "../../cli/src/commands/queue.js";
import { runProgram } from "../../cli/src/cli-error.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import type { LifecycleDeps } from "../../cli/src/daemon-lifecycle.js";
import { must } from "./helpers/must.js";

// workspaces-mn5k: `rig queue create|handoff|handoff-and-complete --steer` stages the wake as an urgent seat message. The CLI, the
// Hono queue routes, the repository and the SQLite outbox are the real ones; only the pane wake is a stub.
vi.mock("../../cli/src/daemon-lifecycle.js", () => ({
  getDaemonStatus: () => Promise.resolve({ state: "running", healthy: true, port: 12345 }),
  getDaemonUrl: () => "http://queue.invalid",
  daemonStatusGuard: vi.fn(),
}));

// The daemon-lifecycle module is mocked above, so none of these is ever called.
const never = () => { throw new Error("lifecycle not used in this test"); };
const UNUSED_LIFECYCLE: LifecycleDeps = {
  spawn: never, fetch: never, fetchListenerHealth: never, kill: never, readFile: never, writeFile: never, removeFile: never, exists: never, mkdirp: never,
  openForAppend: never, isProcessAlive: never,
};

function harness() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  repo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
  const send = vi.fn(() => Promise.resolve({ ok: true, verified: true }));
  repo.attachTransport({ send });
  const app: Hono<{ Variables: { queueRepo: QueueRepository; eventBus: EventBus } }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo", repo);
    c.set("eventBus", bus);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const pending: Promise<Response>[] = [];
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const raw = typeof init?.body === "string" ? init.body : "{}";
    posted.push({ path: new URL(url).pathname, body: JSON.parse(raw) as Record<string, unknown> });
    const serverInit = { ...init };
    delete serverInit.signal;
    const response = Promise.resolve(app.request(url, serverInit));
    pending.push(response);
    return response;
  };
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => out.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => { return; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  async function run(args: string[]) {
    out.length = 0;
    process.exitCode = undefined;
    const program = new Command();
    program.addCommand(queueCommand({
      lifecycleDeps: UNUSED_LIFECYCLE,
      deliveryVerify: { timeoutMs: 0 },
      clientFactory: () => new DaemonClient("http://queue.invalid", { fetchImpl, timeoutMs: 2000 }),
    }));
    const code = await runProgram(program, ["node", "rig", "queue", ...args, "--json"], {
      out: (line) => out.push(line), err: () => { return; }, exit: () => { return; },
    });
    await Promise.all(pending);
    const currentExitCode = (): NodeJS.Process["exitCode"] => process.exitCode;
    const exitCode = currentExitCode();
    return { code: typeof exitCode === "number" ? exitCode : code, out: [...out] };
  }
  const wakeRow = (recipient: string) => db.prepare("SELECT urgency, class FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${recipient}`);
  const successorOf = (source: string) => (db.prepare("SELECT qitem_id FROM queue_items WHERE handed_off_from = ?").get(source) as { qitem_id: string } | undefined)?.qitem_id;
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await app.request(`http://queue.invalid/api/queue${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "writer@fixture" }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const seedSource = async () => {
    await repo.create({ qitemId: mintQitemId("qitem-source"), sourceSession: "origin@fixture", destinationSession: "writer@fixture", body: "work", nudge: false });
    repo.claim({ qitemId: mintQitemId("qitem-source"), destinationSession: "writer@fixture" });
  };
  const count = () => (db.prepare("SELECT COUNT(*) n FROM queue_items").get() as { n: number }).n;
  return { db, run, wakeRow, successorOf, post, seedSource, count, posted };
}

describe("mn5k: rig queue --steer wakes the destination with an urgent message", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "writer@fixture");
    h = harness();
  });
  afterEach(() => {
    h.db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it("Q1: create --steer stages the wake as urgent", async () => {
    const r = await h.run(["create", "--destination", "reader@fixture", "--body", "look now", "--summary", "s", "--id", "qitem-steer", "--steer"]);
    expect(r.code).toBe(0);
    expect(must(h.posted[0]).body["steer"]).toBe(true);
    expect(h.wakeRow("qitem-steer")).toEqual({ urgency: "urgent", class: "nudge" });
  });

  it("Q2: create without --steer stages a routine wake, and the request names no steer", async () => {
    const r = await h.run(["create", "--destination", "reader@fixture", "--body", "later", "--summary", "s", "--id", "qitem-plain"]);
    expect(r.code).toBe(0);
    expect("steer" in must(h.posted[0]).body).toBe(false);
    expect(h.wakeRow("qitem-plain")).toEqual({ urgency: "routine", class: "nudge" });
  });

  it("Q3: the item's priority never steers: --priority urgent and critical stage routine wakes", async () => {
    for (const priority of ["urgent", "critical"]) {
      const r = await h.run(["create", "--destination", "reader@fixture", "--body", `p ${priority}`, "--summary", "s", "--id", `qitem-${priority}`, "--priority", priority]);
      expect(r.code).toBe(0);
      expect(h.wakeRow(`qitem-${priority}`)).toEqual({ urgency: "routine", class: "nudge" });
    }
  });

  it.each(["handoff", "handoff-and-complete"])("Q4: %s --steer stages the successor's wake as urgent", async (verb) => {
    await h.seedSource();
    const r = await h.run([verb, "qitem-source", "--to", "reader@fixture", "--summary", "s", "--steer"]);
    expect(r.code).toBe(0);
    expect(must(h.posted[0]).body["steer"]).toBe(true);
    expect(h.wakeRow(must(h.successorOf("qitem-source")))).toEqual({ urgency: "urgent", class: "nudge" });
  });

  it.each(["handoff", "handoff-and-complete"])("Q5: %s without --steer stages a routine wake", async (verb) => {
    await h.seedSource();
    const r = await h.run([verb, "qitem-source", "--to", "reader@fixture", "--summary", "s"]);
    expect(r.code).toBe(0);
    expect("steer" in must(h.posted[0]).body).toBe(false);
    expect(h.wakeRow(must(h.successorOf("qitem-source")))).toEqual({ urgency: "routine", class: "nudge" });
  });

  it("Q6: steer with nudge:false is refused on every verb, and nothing is written", async () => {
    await h.seedSource();
    const before = h.count();
    const create = await h.post("/create", { destinationSession: "reader@fixture", body: "x", steer: true, nudge: false });
    expect(create).toMatchObject({ status: 400, body: { code: "invalid_steer" } });
    for (const verb of ["handoff", "handoff-and-complete"]) {
      const r = await h.post(`/qitem-source/${verb}`, { toSession: "reader@fixture", steer: true, nudge: false });
      expect(r).toMatchObject({ status: 400, body: { code: "invalid_steer" } });
    }
    expect(h.count()).toBe(before);
    expect(h.successorOf("qitem-source")).toBeUndefined();
  });

  it.each([["a string", "yes"], ["a number", 1], ["null", null]])("Q7: steer as %s is refused with no item written", async (_label, steer) => {
    await h.seedSource();
    const before = h.count();
    expect(await h.post("/create", { destinationSession: "reader@fixture", body: "x", steer })).toMatchObject({ status: 400, body: { code: "invalid_steer" } });
    expect(await h.post("/qitem-source/handoff", { toSession: "reader@fixture", steer })).toMatchObject({ status: 400, body: { code: "invalid_steer" } });
    expect(await h.post("/qitem-source/handoff-and-complete", { toSession: "reader@fixture", steer })).toMatchObject({ status: 400, body: { code: "invalid_steer" } });
    expect(h.count()).toBe(before);
  });

  it("Q8: steer:false is routine, the same as no steer", async () => {
    const r = await h.post("/create", { qitemId: "qitem-false", destinationSession: "reader@fixture", body: "x", steer: false });
    expect(r.status).toBe(201);
    expect(h.wakeRow("qitem-false")).toEqual({ urgency: "routine", class: "nudge" });
  });
});

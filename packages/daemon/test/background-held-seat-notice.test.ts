// workspaces-l6g3 (b): the sweep that tells the rig's Chief of Staff and the operator when a seat's conversation moved to a Claude background session.
// The topology is a real database (rigChiefOfStaff reads it); the queue, the seat observations and the claude listing are injected fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { BACKGROUND_HELD_SEAT_OPERATOR, BackgroundHeldSeatNotifier } from "../src/domain/background-held-seat-notice.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import type { BackgroundSession, ClaudeSessionListing, ClaudeSessionListingResult, PaneObservation, WatchedSeat } from "../src/domain/background-held-seat.js";
import type { QueueCreateInput } from "../src/domain/queue-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { RigId } from "../src/domain/rig-id.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { classifyClaudePane } from "../src/domain/native-process-lineage.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const HOME = "/home/jima/.claude";
const COS_DIR = "/work/eztrack/.workspaces/exec-cos";
const IMPL_DIR = "/work/eztrack/.workspaces/build-impl";

describe("BackgroundHeldSeatNotifier", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let rigId: RigId;
  beforeEach(() => {
    db = createFullTestDb();
    rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const r = rigs.createRig("eztrack");
    rigId = r.id;
    const cos = rigs.addNode(r.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
    const impl = rigs.addNode(r.id, mintLogicalId("build.impl"), { runtime: "claude-code" });
    sessions.registerSession(cos.id, mintSessionName("exec-cos@eztrack"));
    sessions.registerSession(impl.id, mintSessionName("build-impl@eztrack"));
    rigs.addEdge(r.id, mintNodeId(cos.id), mintNodeId(impl.id), "delegates_to");
  });
  afterEach(() => { db.close(); });

  function queue(failFor?: string) {
    const rows: Map<string, QueueCreateInput> = new Map();
    return {
      rows,
      create: vi.fn((input: QueueCreateInput) => {
        if (failFor && input.destinationSession === failFor) return Promise.reject(new Error("queue closed"));
        rows.set(input.qitemId as string, input);
        return Promise.resolve();
      }),
      getById: (id: string) => rows.get(id) ?? null,
    };
  }
  function seatAt(logical: string, session: string, cwd: string, pane: PaneObservation, home = HOME): WatchedSeat {
    return { sessionName: mintSessionName(session), logicalId: mintLogicalId(logical), rigId, rigName: "eztrack", cwd, home, pane };
  }
  const cosSeat = (pane: PaneObservation = "gone") => seatAt("exec.cos", "exec-cos@eztrack", COS_DIR, pane);
  const implSeat = (pane: PaneObservation = "present") => seatAt("build.impl", "build-impl@eztrack", IMPL_DIR, pane);
  const bg = (id: string, cwd: string): BackgroundSession => ({ id, sessionId: `${id}-bcf7-4d25-838a-b10fb53a8395`, cwd, home: HOME });
  function listing(results: ClaudeSessionListingResult | ((home: string) => ClaudeSessionListingResult)) {
    const list = vi.fn((home: string) => Promise.resolve(typeof results === "function" ? results(home) : results));
    const port: ClaudeSessionListing = { list };
    return { port, list };
  }
  function notifier(opts: { seats: () => WatchedSeat[]; listing: ClaudeSessionListing; queue: ReturnType<typeof queue>; log?: (line: string) => void }) {
    return new BackgroundHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: opts.queue, seats: opts.seats, listing: opts.listing, canonicalPath: (p) => p, log: opts.log ?? (() => { return; }) });
  }

  it("a pane gone on two passes with a background session in its folder files one item to the operator (the CoS is the held seat), from daemon@kernel", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", COS_DIR)] });
    const n = notifier({ seats: () => [cosSeat(), implSeat()], listing: l.port, queue: q });
    await n.tick();
    expect(q.rows.size).toBe(0); // one read of "gone" is not enough
    await n.tick();
    expect([...q.rows.values()].map((i) => [i.destinationSession, i.sourceSession, i.qitemId])).toEqual([
      [BACKGROUND_HELD_SEAT_OPERATOR, "daemon@kernel", "bg-held-exec-cos-eztrack-7bb58631-to-operator-agent-kernel"],
    ]);
    expect([...q.rows.values()][0]?.body).toContain("`claude stop 7bb58631`");
    expect([...q.rows.values()][0]?.tags).toEqual(["background-held-seat", "rig:eztrack"]);
  });

  it("a held seat that is not the Chief of Staff tells the Chief of Staff and the operator", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("22222222", IMPL_DIR)] });
    const n = notifier({ seats: () => [cosSeat("present"), implSeat("gone")], listing: l.port, queue: q });
    await n.tick(); await n.tick();
    expect([...q.rows.values()].map((i) => i.destinationSession).sort()).toEqual(["exec-cos@eztrack", BACKGROUND_HELD_SEAT_OPERATOR]);
  });

  it("one hold seen on every pass is one item per destination, also across a restart of the sweep", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("22222222", IMPL_DIR)] });
    const seats = () => [cosSeat("present"), implSeat("gone")];
    const n = notifier({ seats, listing: l.port, queue: q });
    await n.tick(); await n.tick(); await n.tick(); await n.tick();
    expect(q.create).toHaveBeenCalledTimes(2);
    const restarted = notifier({ seats, listing: l.port, queue: q });
    await restarted.tick(); await restarted.tick();
    expect(q.create).toHaveBeenCalledTimes(2);
  });

  it("the hold ends when the row leaves the listing; a later move with another background id files a new notice", async () => {
    const q = queue(); let sessions: BackgroundSession[] = [bg("22222222", IMPL_DIR)];
    const l = listing(() => ({ status: "ok", sessions }));
    const n = notifier({ seats: () => [cosSeat("present"), implSeat("gone")], listing: l.port, queue: q });
    await n.tick(); await n.tick();
    expect(q.create).toHaveBeenCalledTimes(2);
    sessions = [];
    await n.tick();
    expect(q.create).toHaveBeenCalledTimes(2);
    sessions = [bg("33333333", IMPL_DIR)];
    await n.tick();
    expect(q.create).toHaveBeenCalledTimes(4);
  });

  it("the claude CLI is not run while every pane shows Claude, and not before a pane has been gone on two passes", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", COS_DIR)] });
    const n = notifier({ seats: () => [cosSeat("present"), implSeat("present")], listing: l.port, queue: q });
    await n.tick(); await n.tick();
    expect(l.list).not.toHaveBeenCalled();
    const flaky = notifier({ seats: (() => { let k = 0; return () => [cosSeat(k++ % 2 === 0 ? "gone" : "present"), implSeat()]; })(), listing: l.port, queue: q });
    await flaky.tick(); await flaky.tick(); await flaky.tick(); await flaky.tick();
    expect(l.list).not.toHaveBeenCalled();
    expect(q.rows.size).toBe(0);
  });

  it("a pane that cannot be read (unknown) is never taken as gone, however many passes", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", COS_DIR)] });
    const n = notifier({ seats: () => [cosSeat("unknown")], listing: l.port, queue: q });
    await n.tick(); await n.tick(); await n.tick();
    expect(l.list).not.toHaveBeenCalled();
    expect(q.rows.size).toBe(0);
  });

  it("the listing is asked once per config home, with that home", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [] });
    const a = seatAt("exec.cos", "exec-cos@eztrack", COS_DIR, "gone"); const b = seatAt("build.impl", "build-impl@eztrack", IMPL_DIR, "gone", "/home/jima/.claude-b");
    const c = seatAt("build.ux", "build-ux@eztrack", "/work/eztrack/.workspaces/build-ux", "gone");
    const n = notifier({ seats: () => [a, b, c], listing: l.port, queue: q });
    await n.tick(); await n.tick();
    expect(l.list.mock.calls.map((call) => call[0]).sort()).toEqual([HOME, "/home/jima/.claude-b"]);
  });

  it("a listing that cannot be read files nothing, is logged once, and never counts as no background sessions", async () => {
    const q = queue(); const log = vi.fn(); const l = listing({ status: "unknown", reason: "claude agents --json failed: ENOENT" });
    const n = notifier({ seats: () => [cosSeat()], listing: l.port, queue: q, log });
    await n.tick(); await n.tick(); await n.tick();
    expect(q.rows.size).toBe(0);
    expect(log.mock.calls.filter((c) => String(c[0]).includes("could not be read"))).toHaveLength(1);
  });

  it("two seats in one folder go out as an UNKNOWN naming both seats, to the operator and the Chief of Staff, not as silence", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", IMPL_DIR)] });
    const twin = seatAt("build.impl2", "build-impl2@eztrack", IMPL_DIR, "present");
    const n = notifier({ seats: () => [cosSeat("present"), implSeat("gone"), twin], listing: l.port, queue: q });
    await n.tick(); await n.tick();
    const rows = [...q.rows.values()];
    expect(rows.map((i) => i.destinationSession).sort()).toEqual(["exec-cos@eztrack", BACKGROUND_HELD_SEAT_OPERATOR]);
    for (const row of rows) {
      expect(row.summary).toBe("UNKNOWN: a Claude background session may hold build.impl, build.impl2 of eztrack");
      expect(row.body).toContain("build.impl (build-impl@eztrack), build.impl2 (build-impl2@eztrack)");
    }
  });

  it("a destination that throws does not cost the other, and is tried again next pass", async () => {
    const q = queue("operator-agent@kernel"); const log = vi.fn(); const l = listing({ status: "ok", sessions: [bg("22222222", IMPL_DIR)] });
    const n = notifier({ seats: () => [cosSeat("present"), implSeat("gone")], listing: l.port, queue: q, log });
    await n.tick(); await n.tick();
    expect([...q.rows.values()].map((i) => i.destinationSession)).toEqual(["exec-cos@eztrack"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("could not tell operator-agent@kernel: queue closed"));
    await n.tick(); await n.tick();
    expect(log.mock.calls.filter((c) => String(c[0]).includes("could not tell operator-agent@kernel"))).toHaveLength(1); // a failure that repeats is said once
    const healed = queue(); const again = notifier({ seats: () => [cosSeat("present"), implSeat("gone")], listing: l.port, queue: healed });
    await again.tick(); await again.tick();
    expect(healed.rows.size).toBe(2);
  });

  it("a rig with no Chief of Staff still tells the operator", async () => {
    const lone = rigs.createRig("lone"); rigs.addNode(lone.id, mintLogicalId("a.b"), { runtime: "claude-code" }); rigs.addNode(lone.id, mintLogicalId("c.d"), { runtime: "claude-code" });
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("44444444", "/work/lone/a")] });
    const seat: WatchedSeat = { sessionName: mintSessionName("a-b@lone"), logicalId: mintLogicalId("a.b"), rigId: lone.id, rigName: "lone", cwd: "/work/lone/a", home: HOME, pane: "gone" };
    const n = notifier({ seats: () => [seat], listing: l.port, queue: q });
    await n.tick(); await n.tick();
    expect([...q.rows.values()].map((i) => i.destinationSession)).toEqual([BACKGROUND_HELD_SEAT_OPERATOR]);
  });

  it("links are resolved before folders are compared", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", "/link/exec-cos")] });
    const n = new BackgroundHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, seats: () => [cosSeat()], listing: l.port, canonicalPath: (p) => (p === "/link/exec-cos" ? COS_DIR : p), log: () => { return; } });
    await n.tick(); await n.tick();
    expect(q.rows.size).toBe(1);
  });

  it("one pass at a time: a pass that starts while another is still listing does nothing", async () => {
    const q = queue(); let release: () => void = () => { return; }; const gate: Promise<void> = new Promise((resolve) => { release = resolve; });
    const list = vi.fn(() => gate.then((): ClaudeSessionListingResult => ({ status: "ok", sessions: [] })));
    const n = notifier({ seats: () => [cosSeat()], listing: { list }, queue: q });
    await n.tick();
    const first = n.tick(); const second = n.tick();
    release();
    await Promise.all([first, second]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("a pane read that FAILS is unknown, not gone: two passes over a failing terminal server with a background row in the same folder file nothing (verify-sec F1)", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", COS_DIR)] });
    const failing = new TmuxAdapter(() => Promise.reject(new Error("tmux: server exited unexpectedly")));
    const seats = async (): Promise<WatchedSeat[]> => [seatAt("exec.cos", "exec-cos@eztrack", COS_DIR, await classifyClaudePane({ target: "exec-cos@eztrack", tmux: failing, listProcesses: () => [] }))];
    const n = new BackgroundHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, seats, listing: l.port, canonicalPath: (p) => p, log: () => { return; } });
    await n.tick(); await n.tick(); await n.tick();
    expect(q.create).not.toHaveBeenCalled();
    expect(l.list).not.toHaveBeenCalled();
  });

  it("control: the same two passes over a terminal server that says the pane is not there DO file the notice", async () => {
    const q = queue(); const l = listing({ status: "ok", sessions: [bg("7bb58631", COS_DIR)] });
    const absent = new TmuxAdapter(() => Promise.reject(new Error("can't find pane: exec-cos@eztrack")));
    const seats = async (): Promise<WatchedSeat[]> => [seatAt("exec.cos", "exec-cos@eztrack", COS_DIR, await classifyClaudePane({ target: "exec-cos@eztrack", tmux: absent, listProcesses: () => [] }))];
    const n = new BackgroundHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, seats, listing: l.port, canonicalPath: (p) => p, log: () => { return; } });
    await n.tick(); await n.tick();
    expect(q.create).toHaveBeenCalledTimes(1);
  });

  it("a pass never throws: a seat reader that fails is logged once", async () => {
    const q = queue(); const log = vi.fn(); const l = listing({ status: "ok", sessions: [] });
    const n = notifier({ seats: () => { throw new Error("inventory down"); }, listing: l.port, queue: q, log });
    await expect(n.tick()).resolves.toBeUndefined();
    await n.tick();
    expect(log.mock.calls.filter((c) => String(c[0]).includes("pass failed: inventory down"))).toHaveLength(1);
  });
});

// The production wiring (startup.ts builds it, index.ts starts it after bind and stops it on shutdown). A text pin like process-table-wiring.test.ts: the
// notifier is only as good as its being started, and a sweep that is built and never started tells nobody.
describe("background-held-seat wiring", () => {
  const src = (rel: string): string => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", rel), "utf8");

  it("startup builds the notifier over the claude listing, the live seats' panes and the real filesystem's links, and returns it", () => {
    const startup = src("startup.ts");
    expect(startup).toContain("new BackgroundHeldSeatNotifier({");
    expect(startup).toContain('listing: claudeAgentsListing({ binary: programOfNative("claude-code") }),');
    expect(startup).toContain("classifyClaudePane({ target: entry.canonicalSessionName, tmux: tmuxAdapter, listProcesses })");
    expect(startup).toContain("home: seatClaudeHomes.homeOfRunningNode(entry.nodeId),");
    expect(startup).toContain("fs.realpathSync(p)");
    expect(startup).toMatch(/\n {4}backgroundHeldSeatNotifier,\n/);
  });

  it("index starts it after bind and stops it on shutdown; the server dependency type carries it", () => {
    const index = src("index.ts");
    expect(index).toContain("deps.backgroundHeldSeatNotifier?.start();");
    expect(index).toContain('["background-held-seat-notice", () => deps.backgroundHeldSeatNotifier?.stop()],');
    expect(src("server.ts")).toContain("backgroundHeldSeatNotifier?: import(\"./domain/background-held-seat-notice.js\").BackgroundHeldSeatNotifier;");
  });
});

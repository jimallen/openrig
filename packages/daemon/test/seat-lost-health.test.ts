import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// OF-200 follow-up (lead, before merge): a seat whose agent ended its terminal is a lost seat. While a login shell stayed above the agent, a crash left a pane
// someone could look at; now the terminal is gone with the agent, so `rig health --instance` must say so as a FINDING (not only `det` in `rig ps`, and not only a
// coverage notice about waiting messages), name the seat, the messages waiting and the command that brings it back, and say nothing about a seat that was stopped on
// purpose (`rig down`, `rig seat stop`). The condition is the one `rig ps` already reads: a session recorded running whose terminal the identity reconciler found
// missing, with no supported stop behind it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { HealthProjectionService } from "../src/domain/health/health-detectors.js";
import { SeatLostHealthSource, inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { DEFAULT_HEALTH_POLICY, HEALTH_DETECTORS, validateHealthPolicy } from "../src/domain/health/health-policy.js";
import { createDaemon } from "../src/startup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const NOW = new Date("2026-11-02T12:30:00.000Z");
const RIG = "01RIGOF200000000000000000A";
const NODE = "01NODEOF20000000000000000A";
const SESSION = "dev-impl@lost-rig";

let db: Database.Database;
let sessions: SessionRegistry;
let waiting: Record<string, { open: number; headId: string | null }>;

function seed(opts: { rigId?: string; rigName?: string; logicalId?: string; sessionName?: string; status?: "running" | "exited"; stopped?: boolean; verdict?: "session_missing" | "none" | "pane_pid_gone" | "tmux_unavailable" } = {}): void {
  const rigId = opts.rigId ?? RIG;
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rigId, opts.rigName ?? "lost-rig");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, 'pi', '/tmp')").run(NODE, rigId, opts.logicalId ?? "dev.impl");
  const sessionName = opts.sessionName ?? SESSION;
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('s-1', ?, ?, 'running', '2026-11-02 12:00:00')").run(NODE, sessionName);
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES ('b-1', ?, 'hc', ?, 't7')").run(NODE, sessionName);
  if (opts.status === "exited") {
    if (opts.stopped) sessions.markIntentionallyStopped("s-1");
    else db.prepare("UPDATE sessions SET status = 'exited' WHERE id = 's-1'").run();
  }
  const verdict = opts.verdict ?? "session_missing";
  if (verdict !== "none") {
    new SeededSeatIdentityStore(db).upsert({
      nodeId: mintNodeId(NODE),
      verdict: verdict === "tmux_unavailable" ? "tmux_unavailable" : "pane_missing",
      evidenceSource: "tmux_session",
      reason: verdict === "session_missing" ? "session_missing" : verdict === "pane_pid_gone" ? "pane_pid_gone" : "tmux_unavailable",
      evidence: { registeredPane: "t7", observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName,
      observedAt: parseInstant("2026-11-02T12:20:00.000Z"),
    });
  }
}

let source: SeatLostHealthSource;

/** The same source across reads, as the daemon holds it: an episode is remembered between them. */
function records(options: { disabled?: string[] } = {}) {
  const policy = { version: "t", policy: { ...DEFAULT_HEALTH_POLICY, disabledDetectors: options.disabled ?? [] }, contextPressure: { warningPercent: 95, criticalPercent: 99 } };
  return new HealthProjectionService([source], () => policy, undefined, { now: () => instantOf(NOW) }).records();
}

beforeEach(() => {
  db = createFullTestDb();
  sessions = new SessionRegistry(new SqliteSessionRecords(db));
  waiting = {};
  source = new SeatLostHealthSource({ inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)), waiting: (seat) => waiting[seat] ?? null, clock: { now: () => c1InstantOf((() => NOW)()) } });
});
afterEach(() => db.close());

describe("a seat whose terminal is gone is a finding in rig health", () => {
  it("a running session whose terminal the reconciler found missing is one active finding, scoped to the seat, naming it", () => {
    seed();
    const found = records();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      detector: "seat.lost", category: "process", status: "active", severity: "warning",
      scope: { type: "seat", rigId: RIG, seatId: NODE },
    });
    expect(must(found[0]).summary).toContain("dev.impl@lost-rig");
    expect(must(found[0]).summary).toMatch(/terminal is gone|lost its terminal/);
  });

  it("the finding is the prompt: it names the seat, the command that resumes its conversation, and the fresh start as the second choice", () => {
    seed();
    const text = `${must(records()[0]).explanation}\n${must(records()[0]).suggestedInspection}`;
    expect(text).toContain(`rig launch ${RIG} dev.impl`);
    expect(text).toContain("rig seat launch 'dev.impl@lost-rig' --fresh");
    expect(text).toMatch(/nothing restarts it|does not restart/i);
    expect(text, "the resume needs a snapshot; the finding says what to do when there is none").toMatch(/no usable snapshot/);
  });

  it("each command stands alone on its own line: no sentence punctuation is glued to the seat id, so a copy carries none", () => {
    seed();
    const lines = must(records()[0]).suggestedInspection.split("\n");
    expect(lines).toContain(`  rig launch ${RIG} dev.impl`);
    expect(lines).toContain(`  rig seat launch 'dev.impl@lost-rig' --fresh --reason "<why>"`);
    expect(must(records()[0]).suggestedInspection).not.toMatch(/dev\.impl\.(\s|$)/);
  });

  it("an id that is not only name characters is quoted in the command, never printed as shell: a hostile logical id and a hostile rig id stay one word each", () => {
    seed({ logicalId: "x;touch X #", rigId: "r$(id)`z`" });
    const text = must(records()[0]).suggestedInspection;
    expect(text).toContain(`  rig launch 'r$(id)\`z\`' 'x;touch X #'\n`);
    expect(text, "no unquoted metacharacter reaches the command line").not.toMatch(/rig launch [^'\n]*[;$`#]/);
    expect(text).toContain(`'x;touch X #@lost-rig'`);
  });

  it("an id with a single quote is closed and reopened, as the CLI does", () => {
    seed({ logicalId: "it's" });
    expect(must(records()[0]).suggestedInspection).toContain(`rig launch ${RIG} 'it'"'"'s'`);
  });

  it("with messages waiting it is critical and says how many and which is oldest", () => {
    seed();
    waiting[SESSION] = { open: 3, headId: "m-first" };
    const found = must(records()[0]);
    expect(found.severity).toBe("critical");
    expect(found.summary).toContain("3 message(s) waiting");
    expect(found.explanation).toContain("m-first");
  });

  it("a seat with nothing waiting does not claim any", () => {
    seed();
    const found = must(records()[0]);
    expect(found.summary).not.toMatch(/waiting/);
    expect(found.severity).toBe("warning");
  });

  it("the same lost seat is the same finding on every read (a stable id), and the evidence is the verdict that proved it", () => {
    seed();
    const [a] = records();
    const [b] = records();
    expect(must(a).id).toBe(must(b).id);
    expect(must(a).evidence).toEqual([expect.objectContaining({ type: "topology-activity", nodeId: NODE, sessionName: SESSION, activity: "session_missing" })]);
  });
});

describe("what is not a lost seat", () => {
  it("a seat stopped on purpose (rig down, rig seat stop) raises nothing", () => {
    seed({ status: "exited", stopped: true });
    expect(records()).toEqual([]);
  });

  it("a seat the boot reconcile detached after its terminal went (the daemon restarted since the crash) is still lost", () => {
    seed();
    db.prepare("UPDATE sessions SET status = 'detached' WHERE id = 's-1'").run();
    expect(records()).toHaveLength(1);
  });

  it("a seat a restore holds down on purpose (node.held) is not lost", () => {
    seed();
    db.prepare("UPDATE sessions SET status = 'detached' WHERE id = 's-1'").run();
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.held', ?)").run(RIG, NODE, JSON.stringify({ reason: "excluded_from_subset" }));
    expect(records()).toEqual([]);
  });

  it("a session recorded exited is not lost, even with a missing-terminal verdict and no recorded intent: only a row still running or detached is", () => {
    seed({ status: "exited", stopped: false });
    expect(records()).toEqual([]);
  });

  it("a session that exited on its own without a supported stop and without a missing-terminal verdict raises nothing here", () => {
    seed({ status: "exited", stopped: false, verdict: "none" });
    expect(records()).toEqual([]);
  });

  it("a running seat with no verdict, or a verdict that is not a missing session, raises nothing", () => {
    for (const verdict of ["none", "pane_pid_gone", "tmux_unavailable"] as const) {
      db.close();
      db = createFullTestDb();
      sessions = new SessionRegistry(new SqliteSessionRecords(db));
      seed({ verdict });
      expect(records(), verdict).toEqual([]);
    }
  });

  it("a seat that came back (session running again, the verdict replaced) clears: the next read has no finding", () => {
    seed();
    expect(records()).toHaveLength(1);
    new SeededSeatIdentityStore(db).upsert({
      nodeId: mintNodeId(NODE), verdict: "verified", evidenceSource: null, reason: null,
      evidence: { registeredPane: "t7", observedPid: 9, observedCommand: "node", matchedLayer: 1 }, sessionName: SESSION, observedAt: parseInstant("2026-11-02T12:29:00.000Z"),
    });
    expect(records()).toEqual([]);
  });

  it("a seat that was lost, came back, and was lost again is a new episode: a new finding id", () => {
    seed();
    const first = must(records()[0]).id;
    const store = new SeededSeatIdentityStore(db);
    store.upsert({ nodeId: mintNodeId(NODE), verdict: "verified", evidenceSource: null, reason: null, evidence: { registeredPane: "t7", observedPid: 9, observedCommand: "node", matchedLayer: 1 }, sessionName: SESSION, observedAt: parseInstant("2026-11-02T12:25:00.000Z") });
    expect(records()).toEqual([]);
    store.upsert({ nodeId: mintNodeId(NODE), verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing", evidence: { registeredPane: "t7", observedPid: null, observedCommand: null, matchedLayer: null }, sessionName: SESSION, observedAt: parseInstant("2026-11-02T12:28:00.000Z") });
    const second = must(records()[0]);
    expect(second.id).not.toBe(first);
    expect(second.startedAt).toBe("2026-11-02T12:28:00.000Z");
  });

  it("the reconciler rewriting its verdict's time on every poll does not change the finding's id or its start", () => {
    seed();
    const before = must(records()[0]);
    db.prepare("UPDATE seat_identity_verdicts SET observed_at = '2026-11-02T12:29:30.000Z' WHERE node_id = ?").run(NODE);
    const after = must(records()[0]);
    expect(after.id).toBe(before.id);
    expect(after.startedAt).toBe(before.startedAt);
    expect(after.lastObservedAt).toBe("2026-11-02T12:29:30.000Z");
  });

  it("a seat of an archived rig raises nothing: the rig was put away on purpose", () => {
    seed();
    db.prepare("UPDATE rigs SET archived_at = '2026-11-02 12:25:00' WHERE id = ?").run(RIG);
    expect(records()).toEqual([]);
  });

  it("a policy that disables seat.lost hides it, and the source does not even read the inventory then", () => {
    seed();
    let reads = 0;
    source = new SeatLostHealthSource({ inventory: () => { reads += 1; return inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)); }, waiting: () => null, clock: { now: () => c1InstantOf((() => NOW)()) } });
    expect(records({ disabled: ["seat.lost"] })).toEqual([]);
    expect(reads, "a disabled detector's source is skipped, not read and filtered").toBe(0);
    expect(records()).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it("an operator can disable it by name: seat.lost is a known detector id, so the policy that names it is valid", () => {
    expect(HEALTH_DETECTORS as readonly string[]).toContain("seat.lost");
    expect(validateHealthPolicy({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: ["seat.lost"] })).toMatchObject({ disabledDetectors: ["seat.lost"] });
  });
});

describe("the daemon serves it", () => {
  it("rig health --instance lists the lost seat as a finding, with the message waiting for it counted, on a daemon built over that database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seat-lost-"));
    const file = join(dir, "openrig.sqlite");
    const seeded = createDb(file);
    migrate(seeded, ALL_MIGRATIONS);
    db = seeded;
    sessions = new SessionRegistry(new SqliteSessionRecords(db));
    seed();
    new MessageStore(db).accept({ messageClass: "content", id: messageId("m-waiting"), seat: SESSION, sender: "lead@lost-rig", body: "body" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SESSION));
    seeded.close();
    const daemon = await createDaemon({ dbPath: file });
    try {
      const listed = must(daemon.deps.healthProjection).list();
      const found = listed.records.filter((r) => r.detector === "seat.lost");
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ severity: "critical", scope: { type: "seat", rigId: RIG, seatId: NODE } });
      expect(must(found[0]).summary).toContain("1 message(s) waiting");
    } finally {
      daemon.hcCoreWatch?.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      rmSync(dir, { recursive: true, force: true });
      db = createFullTestDb();
    }
  }, 120_000);
});

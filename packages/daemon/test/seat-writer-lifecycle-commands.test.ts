import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
// workspaces-pocg.9.25b2: the seat lifecycle's audited commands on the SQLite seat writer. Each is ONE transaction: the base write, then the
// core's event appended on the same connection. A failure after the first write rolls the whole command back (a test-only trigger makes the
// event append abort). The permission selection validates the managed launch INSIDE its transaction (CoS 02:25Z), proved by an interleaving
// that changes the launch target at transaction entry. The fresh launch stores the instant it was handed, minted before BEGIN (CoS 06:46Z).
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seatId } from "../src/domain/seat/seat.js";
import type { RigEvent } from "../src/domain/rig-event-types.js";
import { parseInstant, type Instant } from "../src/domain/time-values.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) if (db.open) db.close(); });

/** A seat with one running session, over `db` (or over a wrapper of it: the writer, registry and records all take the same handle). */
function world(handle?: (db: Database.Database) => Database.Database) {
  const raw = createFullTestDb(); opened.push(raw);
  const db = handle ? handle(raw) : raw;
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(raw));
  const rig = rigs.createRig("cmd-rig");
  const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/seat" });
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const session = registry.registerSession(node.id, mintSessionName("dev-impl@cmd-rig"));
  raw.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(session.id);
  raw.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b1', ?, 'tmux', 'dev-impl@cmd-rig', '%1')").run(node.id);
  const writer = new SqliteSeatWriter(db, registry);
  const id = seatId(rig.id, node.logicalId);
  return { raw, rigs, rig, node, session, writer, id };
}

const events = (db: Database.Database) => (db.prepare("SELECT type, payload FROM events ORDER BY seq").all() as { type: string; payload: string }[]);
const nodeRow = (db: Database.Database, id: string) => db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as Record<string, unknown>;
const sessionRow = (db: Database.Database, id: string) => db.prepare("SELECT status, startup_status, intentionally_stopped FROM sessions WHERE id = ?").get(id) as Record<string, unknown>;
const bindingCount = (db: Database.Database, node: string) => (db.prepare("SELECT COUNT(*) AS n FROM bindings WHERE node_id = ?").get(node) as { n: number }).n;
const failEventAppends = (db: Database.Database) => db.exec("CREATE TRIGGER test_fail_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;");
const ev = (w: ReturnType<typeof world>, type: string): RigEvent => ({ type: "session.stopped", rigId: w.rig.id, nodeId: w.node.id, sessionName: `marker:${type}`, reason: "r", operator: null });

describe("each command writes and appends its event in one transaction", () => {
  it("changeModel / changeEffort / changeClaudeHome write the node and append the event", () => {
    const w = world();
    expect(w.writer.changeModel(w.id, "model-x", ev(w, "model")).kind).toBe("written");
    expect(w.writer.changeEffort(w.id, "high", ev(w, "effort")).kind).toBe("written");
    expect(w.writer.changeClaudeHome(w.id, "/home/x", ev(w, "home")).kind).toBe("written");
    const row = nodeRow(w.raw, w.node.id);
    expect([row["model"], row["effort_choice"], row["claude_config_dir"]]).toEqual(["model-x", "high", "/home/x"]);
    expect(events(w.raw).map((e) => (JSON.parse(e.payload) as { sessionName: string }).sessionName)).toEqual(["marker:model", "marker:effort", "marker:home"]);
  });

  it("a seat that is gone writes nothing and appends nothing", () => {
    const w = world();
    w.raw.prepare("DELETE FROM nodes WHERE id = ?").run(w.node.id);
    expect(w.writer.changeModel(w.id, "model-x", ev(w, "model"))).toEqual({ kind: "no-seat" });
    expect(() => w.writer.recordManagedStop(w.id, w.session.id, true, ev(w, "stop"))).toThrow("no longer exists; nothing was written");
    expect(events(w.raw)).toEqual([]);
  });

  it("recordManagedStop stops on purpose (or exits), clears the binding, appends session.stopped", () => {
    const w = world();
    w.writer.recordManagedStop(w.id, w.session.id, true, ev(w, "stop"));
    expect(sessionRow(w.raw, w.session.id)).toMatchObject({ status: "exited", intentionally_stopped: 1 });
    expect(bindingCount(w.raw, w.node.id)).toBe(0);
    expect(events(w.raw).map((e) => e.type)).toEqual(["session.stopped"]);
  });

  it("recordFailedFreshLaunch: stopped exits and fails the node; attention keeps it active and fresh", () => {
    const a = world();
    a.writer.recordFailedFreshLaunch(a.id, a.session.id, "stopped", ev(a, "failed"));
    expect(nodeRow(a.raw, a.node.id)).toMatchObject({ occupant_lifecycle: "unknown", continuity_outcome: "failed" });
    expect(sessionRow(a.raw, a.session.id)).toMatchObject({ status: "exited" });
    expect(bindingCount(a.raw, a.node.id)).toBe(0);
    const b = world();
    b.writer.recordFailedFreshLaunch(b.id, b.session.id, "attention", ev(b, "attention"));
    expect(nodeRow(b.raw, b.node.id)).toMatchObject({ occupant_lifecycle: "active", continuity_outcome: "fresh" });
    expect(sessionRow(b.raw, b.session.id)).toMatchObject({ status: "running", startup_status: "attention_required" });
    expect(bindingCount(b.raw, b.node.id)).toBe(1);
  });

  it("changeMcpServer on a database without the MCP column writes nothing and appends nothing (not-written)", () => {
    const w = world();
    w.raw.exec("ALTER TABLE nodes DROP COLUMN seat_mcp_servers");
    expect(w.writer.changeMcpServer(w.id, "srv", null, ev(w, "mcp"))).toEqual({ kind: "not-written" });
    expect(events(w.raw)).toEqual([]);
  });

  it("applyDeclaredFields refuses a retained write ignored by SQLite without appending an event", () => {
    const w = world();
    w.raw.exec("CREATE TRIGGER ignore_retained BEFORE UPDATE ON nodes BEGIN SELECT RAISE(IGNORE); END");
    expect(w.writer.applyDeclaredFields(w.id, { runtime: "claude-code", fields: { remoteControl: true, askInModal: false, codeMode: false } }, null, ev(w, "declared")))
      .toEqual({ kind: "not-written" });
    expect(events(w.raw)).toEqual([]);
  });
});

describe("a seat that is gone is refused by every command: nothing written, no event (CoS 07:28Z: no dead-id success)", () => {
  type W = ReturnType<typeof world>;
  const launched = (w: W) => ({ type: "seat.fresh_launched" as const, rigId: w.rig.id, nodeId: w.node.id, logicalId: w.node.logicalId, sessionName: "s",
    sessionId: w.session.id, supersededSessionIds: [], retiringGeneration: null, newGeneration: "g", model: null, effort: null, startupPolicyHash: "h",
    reason: "r", operator: null, status: "ready" as const });
  it.each([
    ["changeModel", (w: W) => w.writer.changeModel(w.id, "m", ev(w, "x")), "no-seat"],
    ["changeClaudeHome", (w: W) => w.writer.changeClaudeHome(w.id, "/h", ev(w, "x")), "no-seat"],
    ["changeEffort", (w: W) => w.writer.changeEffort(w.id, "high", ev(w, "x")), "no-seat"],
    ["changeMcpServer", (w: W) => w.writer.changeMcpServer(w.id, "srv", null, ev(w, "x")), "no-seat"],
    ["applyDeclaredFields", (w: W) => w.writer.applyDeclaredFields(w.id, { runtime: "none" }, null, ev(w, "x")), "no-seat"],
    ["selectPermissions", (w: W) => w.writer.selectPermissions(w.id, { runtime: "codex", to: { runtime: "codex", mode: "floor" }, actor: "a", reason: "r", validation: null }), "Seat runtime changed while checking native options; selection was not changed."],
    ["recordOlderSessionEnds", (w: W) => w.writer.recordOlderSessionEnds(w.id, [{ sessionId: w.session.id, outcome: "stale" }], null), "no longer exists; nothing was written"],
    ["cleanStaleOccupants", (w: W) => w.writer.cleanStaleOccupants(w.id, [w.session.id], ev(w, "x")), "no longer exists; nothing was written"],
    ["recordFreshLaunch", (w: W) => w.writer.recordFreshLaunch(w.id, { sessionId: w.session.id, previousOccupant: null, launchedAt: "2001-02-03T04:05:06.789Z" as Instant, event: launched(w),
      skills: { seat: { rigId: w.rig.id, nodeId: w.node.id, logicalId: w.node.logicalId, sessionName: mintSessionName("s") }, after: { kind: "unknown" } } }), "no longer exists; nothing was written"],
    ["recordManagedStop", (w: W) => w.writer.recordManagedStop(w.id, w.session.id, true, ev(w, "x")), "no longer exists; nothing was written"],
    ["recordFailedFreshLaunch", (w: W) => w.writer.recordFailedFreshLaunch(w.id, w.session.id, "stopped", ev(w, "x")), "no longer exists; nothing was written"],
  ] as const)("%s", (_name, act, refusal) => {
    const w = world();
    // The node goes with its session and binding rows (foreign keys); a seat id held from before now names nothing.
    w.raw.prepare("DELETE FROM nodes WHERE id = ?").run(w.node.id);
    const sessionsOf = () => JSON.stringify(w.raw.prepare("SELECT * FROM sessions ORDER BY id").all());
    const sessionsBefore = sessionsOf();
    if (refusal === "no-seat") expect(act(w)).toEqual({ kind: "no-seat" });
    else expect(() => act(w)).toThrow(refusal);
    expect(events(w.raw)).toEqual([]);
    expect(sessionsOf(), "no session row changed").toBe(sessionsBefore);
    expect(new NativePermissionStore(new SqliteNativePermissionRecords(w.raw)).read(w.node.id)).toBeNull();
  });
});

describe("a failure after the first write rolls the command back", () => {
  // The trigger makes the event append abort; each command's earlier write must not survive it.
  it.each([
    ["changeModel", (w: ReturnType<typeof world>) => w.writer.changeModel(w.id, "model-x", ev(w, "m")), (w: ReturnType<typeof world>) => nodeRow(w.raw, w.node.id)["model"]],
    ["changeEffort", (w: ReturnType<typeof world>) => w.writer.changeEffort(w.id, "high", ev(w, "e")), (w: ReturnType<typeof world>) => nodeRow(w.raw, w.node.id)["effort_choice"]],
    ["changeClaudeHome", (w: ReturnType<typeof world>) => w.writer.changeClaudeHome(w.id, "/home/x", ev(w, "h")), (w: ReturnType<typeof world>) => nodeRow(w.raw, w.node.id)["claude_config_dir"]],
    ["recordManagedStop", (w: ReturnType<typeof world>) => w.writer.recordManagedStop(w.id, w.session.id, true, ev(w, "s")), (w: ReturnType<typeof world>) => [sessionRow(w.raw, w.session.id), bindingCount(w.raw, w.node.id)]],
    ["cleanStaleOccupants", (w: ReturnType<typeof world>) => w.writer.cleanStaleOccupants(w.id, [w.session.id], ev(w, "c")), (w: ReturnType<typeof world>) => [sessionRow(w.raw, w.session.id), bindingCount(w.raw, w.node.id)]],
    ["recordFailedFreshLaunch", (w: ReturnType<typeof world>) => w.writer.recordFailedFreshLaunch(w.id, w.session.id, "stopped", ev(w, "f")), (w: ReturnType<typeof world>) => [nodeRow(w.raw, w.node.id)["occupant_lifecycle"], sessionRow(w.raw, w.session.id), bindingCount(w.raw, w.node.id)]],
    ["recordOlderSessionEnds", (w: ReturnType<typeof world>) => w.writer.recordOlderSessionEnds(w.id, [{ sessionId: w.session.id, outcome: "stopped", event: ev(w, "o") }], null), (w: ReturnType<typeof world>) => sessionRow(w.raw, w.session.id)],
  ] as const)("%s", (_name, act, observe) => {
    const w = world();
    const before = JSON.stringify(observe(w));
    failEventAppends(w.raw);
    expect(() => act(w)).toThrow("injected audit failure");
    expect(JSON.stringify(observe(w))).toBe(before);
    expect(events(w.raw)).toEqual([]);
  });
});

describe("MCP and fresh launch audit failures roll back their seat writes", () => {
  it("keeps the previous MCP selection when audit storage fails", () => {
    const w = world();
    failEventAppends(w.raw);
    const entry = { declaration: { command: "server" }, specDir: "/spec", declaredIn: "/spec/rig.yaml", switchedOnAt: parseInstant("2001-01-01T00:00:00.000Z"),
      commandPath: "/bin/server", commandSha256: "hash", argFiles: [], specSource: "recorded" as const, specSha256: "spec-hash" };
    expect(() => w.writer.changeMcpServer(w.id, "srv", entry, ev(w, "mcp"))).toThrow("injected audit failure");
    expect(nodeRow(w.raw, w.node.id)["seat_mcp_servers"]).toBeNull();
    expect(events(w.raw)).toEqual([]);
  });

  it("keeps the previous fresh-launch state when audit storage fails", () => {
    const w = world();
    w.raw.prepare("UPDATE nodes SET occupant_lifecycle = 'unknown', continuity_outcome = 'failed', handover_result = 'old' WHERE id = ?").run(w.node.id);
    const before = nodeRow(w.raw, w.node.id);
    failEventAppends(w.raw);
    expect(() => w.writer.recordFreshLaunch(w.id, {
      sessionId: w.session.id, previousOccupant: "old", launchedAt: "2001-02-03T04:05:06.789Z" as Instant,
      event: { type: "seat.fresh_launched", rigId: w.rig.id, nodeId: w.node.id, logicalId: w.node.logicalId, sessionName: "s", sessionId: w.session.id,
        supersededSessionIds: [], retiringGeneration: null, newGeneration: "g", model: null, effort: null, startupPolicyHash: "h", reason: "r", operator: null, status: "ready" },
      skills: { seat: { rigId: w.rig.id, nodeId: w.node.id, logicalId: w.node.logicalId, sessionName: mintSessionName("s") }, after: { kind: "unknown" } },
    })).toThrow("injected audit failure");
    expect(nodeRow(w.raw, w.node.id)).toEqual(before);
    expect(events(w.raw)).toEqual([]);
  });
});

describe("selectPermissions validates the managed launch inside its transaction", () => {
  /** A connection wrapper whose transaction runs `atEntry` just before BEGIN: a writer on another connection committing at that instant. Test
   *  only; production never wraps a handle. */
  function withEntryHook(atEntry: { run: () => void; ran: number; armed: boolean }) {
    return (db: Database.Database) => new Proxy(db, {
      get(target, key) {
        if (key === "transaction") {
          return (fn: (...args: unknown[]) => unknown) => {
            const real = target.transaction(fn);
            // Armed only for the call under test: the fixture's own setup transactions pass through untouched.
            return (...args: unknown[]) => { if (atEntry.armed) { atEntry.run(); atEntry.ran++; } return real(...args); };
          };
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** As ClaudeManagedLaunch.prepare's assertCurrent: re-read the launch target (here the seat's working folder) and refuse when it moved since
   *  the launch was prepared. */
  function validationOver(raw: Database.Database, nodeId: string, order: string[]) {
    const prepared = (raw.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string }).cwd;
    return { assertCurrent: () => {
      order.push("validation");
      const now = (raw.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string }).cwd;
      if (now !== prepared) throw new Error("Claude managed launch context changed during capability discovery/input; retry explicitly.");
    } };
  }

  it("a target changed at transaction entry is refused inside it: selection and events unchanged, the base message", () => {
    const order: string[] = [];
    const hook = { ran: 0, armed: false, run: () => { order.push("entry"); } };
    const w = world(withEntryHook(hook));
    hook.run = () => { order.push("entry"); w.raw.prepare("UPDATE nodes SET cwd = '/moved' WHERE id = ?").run(w.node.id); };
    const validation = validationOver(w.raw, w.node.id, order);
    hook.armed = true;
    expect(() => w.writer.selectPermissions(w.id, { runtime: "codex", to: { runtime: "codex", mode: "full_bypass" }, actor: "op", reason: "r", validation }))
      .toThrow("Claude managed launch context changed during capability discovery/input; retry explicitly.");
    expect(order, "the interleaving happened: the target moved at entry, then the check ran").toEqual(["entry", "validation"]);
    expect(new NativePermissionStore(new SqliteNativePermissionRecords(w.raw)).read(w.node.id)).toBeNull();
    expect(events(w.raw)).toEqual([]);
  });

  it("control: an entry that changes nothing commits the selection and its event", () => {
    const order: string[] = [];
    const hook = { ran: 0, armed: false, run: () => { order.push("entry"); } };
    const w = world(withEntryHook(hook));
    hook.armed = true;
    const result = w.writer.selectPermissions(w.id, { runtime: "codex", to: { runtime: "codex", mode: "full_bypass" }, actor: "op", reason: "r", validation: validationOver(w.raw, w.node.id, order) });
    // The control shows an unchanged target commits; the order of entry and check is the refusal row's to prove.
    expect(order).toContain("validation");
    expect(result).toMatchObject({ changed: true, from: null });
    expect(new NativePermissionStore(new SqliteNativePermissionRecords(w.raw)).read(w.node.id)).toMatchObject({ runtime: "codex", mode: "full_bypass" });
    expect(events(w.raw).map((e) => e.type)).toEqual(["node.permissions_changed"]);
  });

  it("a changed runtime is refused with the base text, and the same selection twice changes nothing the second time", () => {
    const w = world();
    expect(() => w.writer.selectPermissions(w.id, { runtime: "claude-code", to: null, actor: "op", reason: "r", validation: null }))
      .toThrow("Seat runtime changed while checking native options; selection was not changed.");
    w.writer.selectPermissions(w.id, { runtime: "codex", to: { runtime: "codex", mode: "floor" }, actor: "op", reason: "r", validation: null });
    expect(w.writer.selectPermissions(w.id, { runtime: "codex", to: { runtime: "codex", mode: "floor" }, actor: "other", reason: "new reason", validation: null }))
      .toMatchObject({ changed: false, event: null });
    expect(new NativePermissionStore(new SqliteNativePermissionRecords(w.raw)).read(w.node.id)).toMatchObject({ actor: "op", reason: "r" });
    expect(events(w.raw)).toHaveLength(1);
  });
});

describe("recordFreshLaunch stores the instant it was handed, minted before BEGIN", () => {
  it("handover_at is exactly the given instant, far from the wall clock, and the event carries the new row's trimmed native id", () => {
    const w = world();
    w.raw.prepare("UPDATE sessions SET resume_token = '  native-1  ' WHERE id = ?").run(w.session.id);
    w.raw.prepare("UPDATE nodes SET handover_result = ? WHERE id = ?").run("completed", w.node.id);
    const launchedAt = "2001-02-03T04:05:06.789Z" as Instant;
    const out = w.writer.recordFreshLaunch(w.id, {
      sessionId: w.session.id, previousOccupant: "old@cmd-rig", launchedAt,
      event: { type: "seat.fresh_launched", rigId: w.rig.id, nodeId: w.node.id, logicalId: w.node.logicalId, sessionName: "dev-impl@cmd-rig",
        sessionId: w.session.id, supersededSessionIds: [], retiringGeneration: null, newGeneration: "g2", model: null, effort: null,
        startupPolicyHash: "h", startupSource: "spec", reason: "r", operator: null, status: "ready" },
      skills: { seat: { rigId: w.rig.id, nodeId: w.node.id, logicalId: w.node.logicalId, sessionName: mintSessionName("dev-impl@cmd-rig") }, after: { kind: "unknown" } },
    });
    expect(nodeRow(w.raw, w.node.id)).toMatchObject({ occupant_lifecycle: "active", continuity_outcome: "fresh", handover_result: null, previous_occupant: "old@cmd-rig", handover_at: launchedAt });
    expect(JSON.parse(must(events(w.raw)[0]).payload) as Record<string, unknown>).toMatchObject({ type: "seat.fresh_launched", nativeSessionId: "native-1" });
    expect(Object.keys(JSON.parse(must(events(w.raw)[0]).payload) as Record<string, unknown>).slice(8, 11)).toEqual(["newGeneration", "nativeSessionId", "model"]);
    expect(out.launched.type).toBe("seat.fresh_launched");
  });
});

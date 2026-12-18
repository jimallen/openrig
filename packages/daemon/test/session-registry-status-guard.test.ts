// workspaces-pocg.6 (build-arch D1): SessionRegistry is the sole enforcer of the SessionStatus table. A forward write goes through
// transition(); the one backward path is restoreStatus() (a compensation restoring a captured STATUS: the rows it restores are never
// stopped on purpose, see its comment).
// Fixtures put a row in a given state with raw SQL, so no row here depends on the code under test to reach its starting state.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { SessionStatus } from "../src/domain/session-status.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

import { supersedeSeatSessions } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("SessionRegistry.transition / restoreStatus", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let n = 0;
  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('node-1', 'rig-1', 'dev', 'worker', 'claude-code')").run();
  });
  afterEach(() => { vi.restoreAllMocks(); if (db.open) db.close(); });

  /** A row in `status` (with the stop intent given), placed by SQL; last_seen_at is pinned to an old stamp so a touch shows. */
  function row(status: string, intent = 0): string {
    const id = registry.registerSession(mintNodeId("node-1"), mintSessionName(`s${String(++n)}@r`)).id;
    db.prepare("UPDATE sessions SET status = ?, intentionally_stopped = ?, last_seen_at = '2001-01-01 00:00:00' WHERE id = ?").run(status, intent, id);
    return id;
  }
  const read = (id: string) => db.prepare("SELECT status, intentionally_stopped AS intent, last_seen_at AS seen FROM sessions WHERE id = ?").get(id) as { status: string; intent: number; seen: string };

  it.each<[SessionStatus, SessionStatus]>([
    ["unknown", "running"], ["unknown", "exited"], ["unknown", "detached"], ["unknown", "superseded"],
    ["running", "exited"], ["running", "detached"], ["running", "superseded"],
    ["idle", "running"], ["idle", "exited"], ["idle", "detached"], ["idle", "superseded"],
    ["detached", "superseded"], ["exited", "superseded"],
  ])("a legal edge writes: %s -> %s", (from, to) => {
    const id = row(from);
    expect(registry.transition(id, to)).toEqual({ ok: true });
    const after = read(id);
    expect(after.status).toBe(to);
    expect(after.intent).toBe(0);
    expect(after.seen, "last_seen_at is stamped").not.toBe("2001-01-01 00:00:00");
  });

  it.each<[SessionStatus, SessionStatus]>([["superseded", "running"], ["exited", "running"], ["detached", "running"], ["superseded", "idle"], ["exited", "unknown"]])(
    "a write that would resurrect a terminal row is refused and writes nothing: %s -> %s", (from, to) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const id = row(from);
      const out = registry.transition(id, to);
      expect(out.ok).toBe(false);
      expect(!out.ok && out.reason).toContain(`${from} -> ${to}`);
      expect(read(id)).toEqual({ status: from, intent: 0, seen: "2001-01-01 00:00:00" });
      expect(warn, "a refusal is not silent").toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(`${from} -> ${to}`);
      // the warning names the caller too (this test file's frame), so a refused write can be traced
      expect(String(warn.mock.calls[0]?.[0])).toContain("session-registry-status-guard.test");
    });

  it("a refused write on a row stopped on purpose leaves the stop intent alone (the setter used to clear it)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = row("exited", 1);
    expect(registry.transition(id, "running").ok).toBe(false);
    expect(read(id)).toMatchObject({ status: "exited", intent: 1 });
  });

  it("a live-to-live move no writer produces is refused too: running -> idle, running -> unknown, idle -> unknown", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [from, to] of [["running", "idle"], ["running", "unknown"], ["idle", "unknown"]] as const) {
      const id = row(from);
      expect(registry.transition(id, to).ok, `${from} -> ${to}`).toBe(false);
      expect(read(id).status, `${from} -> ${to}`).toBe(from);
    }
  });

  it("a write onto an already-terminal row, or onto the same status, is an explicit no-op that only touches last_seen_at and warns nothing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [from, to] of [["superseded", "detached"], ["detached", "exited"], ["superseded", "exited"], ["exited", "detached"], ["exited", "exited"], ["running", "running"]] as const) {
      const id = row(from);
      expect(registry.transition(id, to), `${from} -> ${to}`).toEqual({ ok: true, noop: true });
      const after = read(id);
      expect(after.status, `${from} -> ${to} keeps its status`).toBe(from);
      expect(after.seen, `${from} -> ${to} touches last_seen_at`).not.toBe("2001-01-01 00:00:00");
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("a stopped row can still be relabelled superseded (a fresh launch stops its predecessor, then supersedes that row): the status moves and the stop mark, which only ever accompanies exited, goes", () => {
    const stopped = row("exited", 1);
    expect(registry.transition(stopped, "superseded")).toEqual({ ok: true });
    expect(read(stopped)).toMatchObject({ status: "superseded", intent: 0 });
    const plain = row("exited");
    expect(registry.markSuperseded(plain)).toEqual({ ok: true });
    expect(read(plain).status).toBe("superseded");
  });

  it("a no-op onto a terminal row keeps the stop intent: exited by stop -> detached stays exited and stopped", () => {
    const id = row("exited", 1);
    expect(registry.transition(id, "detached")).toEqual({ ok: true, noop: true });
    expect(read(id)).toMatchObject({ status: "exited", intent: 1 });
  });

  it("stopIntent: a live row ends as exited with the intent set; without it the intent is 0 (a non-stop exit clears it, as before)", () => {
    const a = row("running");
    expect(registry.transition(a, "exited", { stopIntent: true })).toEqual({ ok: true });
    expect(read(a)).toMatchObject({ status: "exited", intent: 1 });
    const b = row("running");
    expect(registry.transition(b, "exited")).toEqual({ ok: true });
    expect(read(b)).toMatchObject({ status: "exited", intent: 0 });
  });

  it("markIntentionallyStopped is the stop-intent transition: it ends a live row and answers like transition; a terminal row is a no-op", () => {
    const live = row("running");
    expect(registry.markIntentionallyStopped(live)).toEqual({ ok: true });
    expect(read(live)).toMatchObject({ status: "exited", intent: 1 });
    expect(registry.markIntentionallyStopped(row("superseded"))).toEqual({ ok: true, noop: true });
    expect(registry.markDetached(row("running"))).toEqual({ ok: true });
    expect(registry.markSuperseded(row("running"))).toEqual({ ok: true });
  });

  it("rig down records the stop on a parked or exited seat too: a stop intent ends a detached row as exited with the mark, and sets the mark on an exited row without one", () => {
    const parked = row("detached");
    expect(registry.markIntentionallyStopped(parked)).toEqual({ ok: true });
    expect(read(parked)).toMatchObject({ status: "exited", intent: 1 });
    const exited = row("exited", 0);
    expect(registry.markIntentionallyStopped(exited)).toEqual({ ok: true });
    expect(read(exited)).toMatchObject({ status: "exited", intent: 1 });
  });

  it("a stop intent on a superseded row is a no-op: replaced history is not rewritten, and gets no mark", () => {
    const id = row("superseded");
    expect(registry.markIntentionallyStopped(id)).toEqual({ ok: true, noop: true });
    expect(read(id)).toMatchObject({ status: "superseded", intent: 0 });
  });

  it("a stop intent on a stopped-on-purpose row, from the same intent, is idempotent", () => {
    const id = row("exited", 1);
    expect(registry.markIntentionallyStopped(id)).toEqual({ ok: true, noop: true });
    expect(read(id)).toMatchObject({ status: "exited", intent: 1 });
  });

  it("a row that does not exist is refused, not silently ignored", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = registry.transition("no-such-row", "exited");
    expect(out.ok).toBe(false);
    expect(!out.ok && out.reason).toContain("no-such-row");
  });

  it("restoreStatus is the one backward path: it puts a captured status back while enforcing SEAT-INV-1 (single live session per seat), clearing a stop intent", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = row("exited", 1);
    expect(registry.restoreStatus(id, "running")).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ status: "running", intent: 0 });
    const superseded = row("superseded");
    // SEAT-INV-1 (workspaces-kf3p5, F261): cannot restore a second live row while `id` is still running.
    const refused = registry.restoreStatus(superseded, "running");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toContain("SEAT-INV-1");
    expect(read(superseded).status).toBe("superseded");
    // Once `id` is closed, a compensation may un-supersede `superseded` back to running.
    expect(registry.transition(id, "superseded")).toEqual({ ok: true });
    expect(registry.restoreStatus(superseded, "running"), "a compensation may un-supersede").toEqual({ ok: true });
    expect(read(superseded)).toMatchObject({ status: "running", intent: 0 });
    expect(read(superseded).seen, "last_seen_at is stamped").not.toBe("2001-01-01 00:00:00");
    expect(registry.restoreStatus(superseded, "detached"), "and may restore a captured detached row").toEqual({ ok: true });
    expect(read(superseded).status).toBe("detached");
  });

  it("restoreStatus refuses a status word outside the vocabulary and a row that does not exist, writing nothing", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = row("running");
    const bad = registry.restoreStatus(id, "bogus");
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.reason).toContain("bogus");
    expect(read(id)).toEqual({ status: "running", intent: 0, seen: "2001-01-01 00:00:00" });
    expect(registry.restoreStatus("no-such-row", "running").ok).toBe(false);
  });

  it("the bare untyped setter is gone from the registry's surface", () => {
    expect("updateStatus" in registry).toBe(false);
  });

  it("supersedeLiveSessions supersedes exactly the live rows of the node (the SQL set comes from the owner) and leaves terminal rows alone", () => {
    const live = [row("running"), row("idle"), row("unknown")];
    const terminal = [row("exited", 1), row("detached"), row("superseded")];
    expect(supersedeSeatSessions(registry, mintNodeId("node-1")).sort()).toEqual([...live].sort());
    for (const id of live) expect(read(id).status).toBe("superseded");
    expect(read(must(terminal[0]))).toMatchObject({ status: "exited", intent: 1 });
    expect(read(must(terminal[1])).status).toBe("detached");
  });
});

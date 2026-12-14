// workspaces-pocg.11 (build-arch D2): SessionRegistry is the sole enforcer of the StartupStatus table. transitionStartup() reads the row's
// stored startup_status, judges the move, and writes only a legal one (stamping startup_completed_at when given). A same-status write is a
// no-op; anything else is refused: nothing written, a warning with the move, {ok:false}. `onlyFrom` is a STATE-SET precondition (build-arch Q2):
// the move is refused when the row is not in one of those states.
// Fixtures put the row in its starting state with raw SQL, so no row here depends on the code under test to reach it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { parseInstant } from "../src/domain/time-values.js";

describe("SessionRegistry.transitionStartup", () => {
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

  function row(startup: string): string {
    const id = registry.registerSession(mintNodeId("node-1"), mintSessionName(`s${String(++n)}@r`)).id;
    db.prepare("UPDATE sessions SET startup_status = ?, startup_completed_at = NULL WHERE id = ?").run(startup, id);
    return id;
  }
  const read = (id: string) => db.prepare("SELECT startup_status AS s, startup_completed_at AS at FROM sessions WHERE id = ?").get(id) as { s: string; at: string | null };

  it.each([
    ["pending", "ready"], ["pending", "attention_required"], ["pending", "failed"], ["ready", "attention_required"], ["ready", "pending"],
    ["attention_required", "ready"], ["attention_required", "pending"], ["failed", "ready"], ["failed", "attention_required"], ["failed", "pending"],
  ])("a measured edge writes: %s -> %s", (from, to) => {
    const id = row(from);
    expect(registry.transitionStartup(id, to)).toEqual({ ok: true });
    expect(read(id).s).toBe(to);
  });

  it("writes startup_completed_at with the move when one is given, and not otherwise", () => {
    const a = row("pending");
    expect(registry.transitionStartup(a, "ready", { completedAt: parseInstant("2026-11-23T01:00:00.000Z") })).toEqual({ ok: true });
    expect(read(a)).toEqual({ s: "ready", at: "2026-11-23T01:00:00.000Z" });
    const b = row("pending");
    registry.transitionStartup(b, "attention_required");
    expect(read(b).at).toBeNull();
  });

  it.each([["ready", "failed"], ["attention_required", "failed"]])("an edge no writer produces is refused and writes nothing: %s -> %s", (from, to) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = row(from);
    const out = registry.transitionStartup(id, to, { completedAt: parseInstant("2026-11-23T01:00:00.000Z") });
    expect(out.ok).toBe(false);
    expect(!out.ok && out.reason).toContain(`${from} -> ${to}`);
    expect(read(id)).toEqual({ s: from, at: null });
    expect(warn, "a refusal is not silent").toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(`${from} -> ${to}`);
  });

  it("a word outside the vocabulary is refused (a typed caller cannot send one, but the column is TEXT)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = row("pending");
    const out = registry.transitionStartup(id, "done");
    expect(out.ok).toBe(false);
    expect(!out.ok && out.reason).toContain("done");
    expect(read(id).s).toBe("pending");
  });

  it("a stored word outside the vocabulary is refused too, and left alone", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const id = row("started");
    expect(registry.transitionStartup(id, "ready").ok).toBe(false);
    expect(read(id).s).toBe("started");
  });

  it("a write onto the same status is a no-op: nothing written, startup_completed_at kept", () => {
    const id = row("attention_required");
    db.prepare("UPDATE sessions SET startup_completed_at = '2001-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    expect(registry.transitionStartup(id, "attention_required", { completedAt: parseInstant("2026-11-23T01:00:00.000Z") })).toEqual({ ok: true, noop: true });
    expect(read(id)).toEqual({ s: "attention_required", at: "2001-01-01T00:00:00.000Z" });
  });

  it("a session row that does not exist is refused", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = registry.transitionStartup("no-such-session", "ready");
    expect(out.ok).toBe(false);
    expect(!out.ok && out.reason).toContain("no-such-session");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe("onlyFrom (a state-set precondition: the row must be in one of these states)", () => {
    const ONLY = ["failed", "attention_required"] as const;
    it.each(ONLY.map((s): [string] => [s]))("a row in %s is promoted to ready", (from) => {
      const id = row(from);
      expect(registry.transitionStartup(id, "ready", { completedAt: parseInstant("2026-11-23T01:00:00.000Z"), onlyFrom: ONLY })).toEqual({ ok: true });
      expect(read(id)).toEqual({ s: "ready", at: "2026-11-23T01:00:00.000Z" });
    });
    it.each([["pending"], ["ready"]])("a row in %s is refused with nothing written, though pending -> ready is a legal edge, and quietly: the precondition is expected to miss", (from) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const id = row(from);
      const out = registry.transitionStartup(id, "ready", { completedAt: parseInstant("2026-11-23T01:00:00.000Z"), onlyFrom: ONLY });
      expect(out.ok).toBe(false);
      expect(!out.ok && out.reason).toContain(from);
      expect(read(id)).toEqual({ s: from, at: null });
      // context-monitor evaluates this precondition on every poll of every seat: a miss is routine, not an illegal move, so it logs nothing.
      expect(warn).not.toHaveBeenCalled();
    });
  });
});

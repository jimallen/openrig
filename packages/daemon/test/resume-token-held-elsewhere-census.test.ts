import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
// workspaces-dnec (CoS rulings 2026-11-21): a session row never records a resume token that a session row of ANOTHER node holds,
// while that other node's rig is not archived. Two seats resuming one conversation would both write to it. The rule lives in
// SessionRegistry's write primitives (updateResumeToken, recordResumeAttempt), so every writer and every runtime passes through it:
// hooks (sl1's recordHookResumeIdentity calls updateResumeToken), scrape, adoption, launch tokens, restore's fill, the operator.
// Not counted: the same node's other rows (a restore continuing onto a new row), and rows of an archived rig (history: a conversation
// taken into a new generation). The operator route alone may override, with --allow-held-by-other-seat and its recorded reason.
// Restore refuses, before any launch, a snapshot whose seats would resume one shared token (validatePreRestore, which restore and
// restore-check both ask).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { validatePreRestore } from "../src/domain/restore/restore-preconditions.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const T = "0199c0de-0000-7000-8000-00000000d1e1";
const OTHER = "0199c0de-0000-7000-8000-00000000d1e2";
const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.restoreAllMocks(); });

/** Two rigs' worth of seats: rig `one` with seats a and b, rig `two` with seat c. Every seat has one running session row. */
function world(runtime = "codex") {
  const db = createFullTestDb(); dbs.push(db);
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const reg = new SessionRegistry(new SqliteSessionRecords(db));
  const one = rigs.createRig("one");
  const two = rigs.createRig("two");
  const seat = (rigId: string, rigName: string, logicalId: string) => {
    const node = rigs.addNode(mintRigId(rigId), mintLogicalId(logicalId), { runtime });
    const name = `${logicalId.replace(".", "-")}@${rigName}`;
    const session = reg.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(reg, session.id, "running");
    return { nodeId: node.id, sessionId: session.id, name };
  };
  const a = seat(one.id, "one", "dev.a");
  const b = seat(one.id, "one", "dev.b");
  const c = seat(two.id, "two", "dev.c");
  const tokenOf = (sessionId: string) => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_token: string | null }).resume_token;
  return { db, rigs, reg, one, two, a, b, c, tokenOf };
}

describe("the registry: a token another live node's row holds is never written", () => {
  it("another node's row in a live rig holds it: refused, the row is left as it was", () => {
    const w = world();
    expect(updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook")).toBe(true);
    expect(updateResumeToken(w.reg, w.b.sessionId, "codex_id", T, "hook"), "same rig, other node").toBe(false);
    expect(updateResumeToken(w.reg, w.c.sessionId, "codex_id", T, "scrape"), "other rig, other node").toBe(false);
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
    expect(w.tokenOf(w.c.sessionId)).toBeNull();
    expect(w.tokenOf(w.a.sessionId), "the holder keeps it").toBe(T);
  });

  it("every provenance is refused alike (hook, scrape, adoption, operator without the override)", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    for (const provenance of ["hook", "scrape", "adoption", "operator"] as const) {
      expect(updateResumeToken(w.reg, w.b.sessionId, "codex_id", T, provenance), provenance).toBe(false);
    }
    expect(updateResumeToken(w.reg, w.b.sessionId, "codex_id", T), "no provenance").toBe(false);
  });

  it("the same node's other row holds it: written (a continuation onto a new row)", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    forceSessionStatus(w.reg, w.a.sessionId, "exited");
    const next = w.reg.registerSession(w.a.nodeId, mintSessionName(w.a.name));
    expect(updateResumeToken(w.reg, next.id, "codex_id", T, "hook")).toBe(true);
    expect(w.tokenOf(next.id)).toBe(T);
  });

  it("only an archived rig's row holds it: written (an old generation's conversation taken into a new seat)", () => {
    const w = world();
    updateResumeToken(w.reg, w.c.sessionId, "codex_id", T, "hook");
    expect(w.rigs.archiveRig(w.two.id)).toBe(true);
    expect(updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook")).toBe(true);
    expect(w.tokenOf(w.a.sessionId)).toBe(T);
  });

  it("the holder's rig unarchived again: refused again", () => {
    const w = world();
    updateResumeToken(w.reg, w.c.sessionId, "codex_id", T, "hook");
    w.rigs.archiveRig(w.two.id);
    w.rigs.unarchiveRig(w.two.id);
    expect(updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook")).toBe(false);
  });

  it("the same string under another resume type: written (another runtime's id space)", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    w.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(w.b.nodeId);
    expect(updateResumeToken(w.reg, w.b.sessionId, "claude_id", T, "hook")).toBe(true);
  });

  it("a holder whose stored token carries surrounding space still holds it (tokens compare trimmed; battery D15)", () => {
    const w = world();
    expect(updateResumeToken(w.reg, w.a.sessionId, "codex_id", `${T} `, "hook")).toBe(true);
    expect(updateResumeToken(w.reg, w.b.sessionId, "codex_id", T, "hook")).toBe(false);
    expect(updateResumeToken(w.reg, w.c.sessionId, "codex_id", ` ${T}`, "hook")).toBe(false);
  });

  it("a different token: written (the positive control)", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    expect(updateResumeToken(w.reg, w.b.sessionId, "codex_id", OTHER, "hook")).toBe(true);
  });

  it("the CoS caution: a seat removed and grown back takes its old token onto the new node (the old node's rows are gone)", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    w.rigs.deleteNode(w.a.nodeId);
    const grown = w.rigs.addNode(w.one.id, mintLogicalId("dev.a"), { runtime: "codex" });
    const row = w.reg.registerSession(grown.id, mintSessionName(w.a.name));
    expect(updateResumeToken(w.reg, row.id, "codex_id", T, "scrape")).toBe(true);
    expect(w.tokenOf(row.id)).toBe(T);
  });

  it("recordResumeAttempt is refused the same way, and fills an empty row when nobody else holds the token", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    expect(w.reg.recordResumeAttempt(w.b.sessionId, "codex_id", T)).toBe(false);
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
    expect(w.reg.recordResumeAttempt(w.b.sessionId, "codex_id", OTHER)).toBe(true);
  });

  it("the holders are named by seat, never by token, and an archived rig's seat is not among them", () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    w.db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = ? WHERE id = ?").run(T, w.c.sessionId);
    expect(w.reg.resumeTokenHoldersElsewhere(w.b.sessionId, "codex_id", T)).toEqual([w.a.name, w.c.name].sort());
    w.rigs.archiveRig(w.two.id);
    expect(w.reg.resumeTokenHoldersElsewhere(w.b.sessionId, "codex_id", T)).toEqual([w.a.name]);
    expect(w.reg.resumeTokenHoldersElsewhere(w.a.sessionId, "codex_id", T), "its own node holds nothing elsewhere").toEqual([]);
  });

  it("a holder check that cannot be read fails closed: refused", () => {
    const w = world();
    const prepare = w.db.prepare.bind(w.db);
    vi.spyOn(w.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("dnec: resume token holders")) throw new Error("disk I/O error");
      return prepare(sql);
    });
    expect(updateResumeToken(w.reg, w.b.sessionId, "codex_id", T, "hook")).toBe(false);
    expect(w.reg.recordResumeAttempt(w.b.sessionId, "codex_id", T)).toBe(false);
  });
});

describe("writeResumeToken says why a write did not happen (workspaces-dnec, verify-qa2 nit)", () => {
  it("a session id that names no row: not written, reason no_row (and updateResumeToken is false)", () => {
    const w = world();
    expect(w.reg.writeResumeToken("no-such-session", "codex_id", T, "hook")).toEqual({ written: false, reason: "no_row" });
    expect(updateResumeToken(w.reg, "no-such-session", "codex_id", T, "hook")).toBe(false);
  });

  it("each other refusal by its reason, and a write that lands is written", () => {
    const w = world();
    expect(w.reg.writeResumeToken(w.b.sessionId, "codex_id", "   ", "hook")).toEqual({ written: false, reason: "empty_token" });
    expect(w.reg.writeResumeToken(w.a.sessionId, "codex_id", T, "operator")).toEqual({ written: true });
    expect(w.reg.writeResumeToken(w.c.sessionId, "codex_id", T, "hook")).toEqual({ written: false, reason: "held_by_other_seat", heldBy: [w.a.name] });
    expect(w.reg.writeResumeToken(w.a.sessionId, "codex_id", "0199c0de-0000-7000-8000-00000000d1e2", "scrape")).toEqual({ written: false, reason: "lower_rank" });
    vi.spyOn(w.reg.sessionRecords, "sessionRowsHoldingResumeToken").mockImplementation(() => { throw new Error("unreadable (fixture)"); });
    expect(w.reg.writeResumeToken(w.b.sessionId, "codex_id", "0199c0de-0000-7000-8000-00000000d1e3", "hook")).toEqual({ written: false, reason: "holders_unreadable" });
  });
});

describe("the writers: each reaches the rule through the primitive", () => {
  it.each(["codex", "claude-code"] as const)("a %s seat's session-identity hook naming another seat's conversation persists nothing", async (runtime) => {
    const w = world(runtime);
    const type = runtime === "codex" ? "codex_id" : "claude_id";
    updateResumeToken(w.reg, w.a.sessionId, type, T, "hook");
    const { app } = createTestApp(w.db, { activityHookToken: "tok" });
    const res = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: w.b.name, runtime, sessionId: T }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { tokenPersisted?: unknown }).tokenPersisted).toBe(false);
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
  });

  it("census: no source file but the SessionRecords adapter writes the resume_token column", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir).sort()) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) files.push(p);
      }
    };
    walk(src);
    expect(files.length, "the population").toBeGreaterThan(300);
    // A SET or INSERT naming resume_token: "resume_token = ?" in an UPDATE, or the column in an INSERT's list.
    const writes = files.filter((f) => {
      const text = readFileSync(f, "utf8");
      return /UPDATE\s+sessions\s+SET[^"`;]*\bresume_token\s*=/.test(text) || /INSERT\s+INTO\s+sessions\s*\([^)]*\bresume_token\b/.test(text);
    }).map((f) => path.relative(src, f));
    // U12c-6c: the registry's copies are gone; the SessionRecords adapter is the one writer, through the same holder rule (parity rows in session-records-resume.test.ts).
    expect(writes).toEqual(["adapters/sqlite-session-records.ts"]);
  });
});

describe("the operator route: refused unless overridden, and the override is recorded", () => {
  const post = (app: { request: (p: string, init?: RequestInit) => Response | Promise<Response> }, name: string, body: unknown) =>
    app.request(`/api/sessions/${encodeURIComponent(name)}/resume-token`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const events = (db: Database.Database) => (db.prepare("SELECT payload FROM events WHERE type = 'session.resume_token_set'").all() as { payload: string }[])
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);

  it("another live seat holds the token: 409 in these words, naming the seat and the flag, never the token; nothing written", async () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    const { app } = createTestApp(w.db);
    const res = await post(app, w.b.name, { token: T, reason: "moving the conversation" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: "resume_token_held_elsewhere",
      holders: [w.a.name],
      message: `Resume token not set: another seat already holds it (${w.a.name}), in a rig that is not archived. Two seats resuming one`
        + " conversation would both write to it. To give it to this seat anyway, run again with --allow-held-by-other-seat; your"
        + " --reason is recorded with the override.",
    });
    expect(JSON.stringify(body)).not.toContain(T);
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
    expect(events(w.db)).toEqual([]);
  });

  it("with allowHeldByOtherSeat: written, and the audit event records the override and the seats that held it", async () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    const { app } = createTestApp(w.db);
    const res = await post(app, w.b.name, { token: T, reason: "moving the conversation", allowHeldByOtherSeat: true });
    expect(res.status).toBe(200);
    expect(w.tokenOf(w.b.sessionId)).toBe(T);
    const [event] = events(w.db);
    expect(event).toMatchObject({ sessionName: w.b.name, reason: "moving the conversation", heldByOtherSeatOverride: true, heldBy: [w.a.name] });
    expect(JSON.stringify(event)).not.toContain(T);
  });

  it("a token nobody else holds: 200 as before, and the event carries no override fields", async () => {
    const w = world();
    const { app } = createTestApp(w.db);
    const res = await post(app, w.b.name, { token: T, reason: "fresh id" });
    expect(res.status).toBe(200);
    const [event] = events(w.db);
    expect(event).not.toHaveProperty("heldByOtherSeatOverride");
    expect(event).not.toHaveProperty("heldBy");
  });

  // workspaces-dnec, verify-qa2 F3: the route's preflight saw no holder, then the registry's own check at the write refused (a holder
  // arrived between the two, or the check could not be read). The route used to answer 200 and audit a write that never happened.
  it("a holder that appears between the preflight and the write: 409 naming it, no audit event, nothing written", async () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    vi.spyOn(SqliteSessionRecords.prototype, "sessionRowsHoldingResumeToken").mockImplementationOnce(() => []);
    const { app } = createTestApp(w.db);
    const res = await post(app, w.b.name, { token: T, reason: "moving the conversation" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "resume_token_held_elsewhere", holders: [w.a.name] });
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
    expect(events(w.db)).toEqual([]);
  });

  it("a holder check that cannot be read at the write: 503, no audit event, nothing written", async () => {
    const w = world();
    vi.spyOn(SqliteSessionRecords.prototype, "sessionRowsHoldingResumeToken")
      .mockImplementationOnce(() => [])
      .mockImplementationOnce(() => { throw new Error("holders unreadable (fixture)"); });
    const { app } = createTestApp(w.db);
    const res = await post(app, w.b.name, { token: T, reason: "fresh id" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "resume_token_holders_unreadable" });
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
    expect(events(w.db)).toEqual([]);
  });

  it("allowHeldByOtherSeat that is not exactly true overrides nothing", async () => {
    const w = world();
    updateResumeToken(w.reg, w.a.sessionId, "codex_id", T, "hook");
    const { app } = createTestApp(w.db);
    for (const allow of ["true", 1, "yes"]) {
      expect((await post(app, w.b.name, { token: T, reason: "r", allowHeldByOtherSeat: allow })).status, String(allow)).toBe(409);
    }
    expect(w.tokenOf(w.b.sessionId)).toBeNull();
  });
});

describe("restore: a snapshot whose seats would resume one shared token is refused before any launch", () => {
  function captured(seed: (w: ReturnType<typeof world>) => void) {
    const w = world();
    seed(w);
    const capture = new SnapshotCapture({ db: w.db, podRepo: new SqlitePodRepository(w.db), composedRigRepo: composeRigRepository(w.db), sessionRegistry: w.reg, sessionRecords: w.reg.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(w.db)),
      snapshotRepo: new SqliteSnapshotRepository(w.db), checkpointStore: new SqliteCheckpointStore(w.db), continuityStates: new SqliteContinuityStates(w.db) });
    return { w, data: capture.captureSnapshot(w.one.id, "manual").data };
  }
  // The shared token is seeded by SQL: the registry would refuse to write it (that is the rule above); a snapshot taken before the
  // rule, or a database written by hand, can still hold one.
  const share = (w: ReturnType<typeof world>, ...sessionIds: string[]) => {
    for (const id of sessionIds) w.db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = ? WHERE id = ?").run(T, id);
  };
  const shared = (r: ReturnType<typeof validatePreRestore>) => r.blockers.filter((b) => b.code === "shared_resume_token");

  it("two seats share a token: one blocker naming both seats and the remedy", () => {
    const { data } = captured((w) => { share(w, w.a.sessionId, w.b.sessionId); });
    expect(shared(validatePreRestore(data, {}))).toEqual([{
      code: "shared_resume_token", severity: "critical", target: "snapshot.sessions",
      message: "Restore refused: seats dev.a and dev.b would resume the same conversation (they share one resume token).",
      remediation: "Give all but one of them their own resume token with 'rig seat set-resume-token <seat> --token-stdin --reason \"...\"',"
        + " or restore them fresh with --fresh <seat>.",
    }]);
  });

  it("three seats sharing a token are named in order", () => {
    const { data } = captured((w) => {
      const node = w.rigs.addNode(w.one.id, mintLogicalId("dev.c"), { runtime: "codex" });
      const session = w.reg.registerSession(node.id, mintSessionName("dev-c@one"));
      forceSessionStatus(w.reg, session.id, "running");
      share(w, w.a.sessionId, w.b.sessionId, session.id);
    });
    expect(shared(validatePreRestore(data, {}))).toMatchObject([{
      code: "shared_resume_token",
      message: "Restore refused: seats dev.a, dev.b and dev.c would resume the same conversation (they share one resume token).",
    }]);
    const third = data.nodes.find((node) => node.logicalId === "dev.c");
    if (!third) throw new Error("third seat missing from snapshot fixture");
    Object.defineProperty(third, "logicalId", { value: undefined, configurable: true });
    expect(shared(validatePreRestore(data, {}))).toMatchObject([{
      code: "shared_resume_token",
      message: "Restore refused: seats dev.a, dev.b and a seat without a recorded logical ID would resume the same conversation (they share one resume token).",
    }]);
    Object.defineProperty(third, "logicalId", { value: {}, configurable: true });
    expect(shared(validatePreRestore(data, {}))).toMatchObject([{
      code: "shared_resume_token",
      message: "Restore refused: seats dev.a, dev.b and a seat without a recorded logical ID would resume the same conversation (they share one resume token).",
    }]);
  });

  it("one string under two resume types is two tokens: no blocker (battery D10)", () => {
    const { data } = captured((w) => {
      share(w, w.a.sessionId);
      w.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(w.b.nodeId);
      w.db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = ? WHERE id = ?").run(T, w.b.sessionId);
    });
    expect(shared(validatePreRestore(data, {}))).toEqual([]);
  });

  it("one of them listed with --fresh: nothing shared is resumed, no blocker", () => {
    const { data } = captured((w) => { share(w, w.a.sessionId, w.b.sessionId); });
    expect(shared(validatePreRestore(data, { freshLogicalIds: [mintLogicalId("dev.b")] }))).toEqual([]);
  });

  it("different tokens, or a token held by one seat: no blocker", () => {
    expect(shared(validatePreRestore(captured((w) => { share(w, w.a.sessionId); }).data, {}))).toEqual([]);
    const { data } = captured((w) => {
      share(w, w.a.sessionId);
      w.db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = ? WHERE id = ?").run(OTHER, w.b.sessionId);
    });
    expect(shared(validatePreRestore(data, {}))).toEqual([]);
  });
});

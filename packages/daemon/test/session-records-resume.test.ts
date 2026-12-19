// workspaces-pocg.9.7 U12c-4a: the resume-token, resume-proof and launch-arming questions and writes behind the Session aggregate's port. Each row pins the EXPECTED answer on a
// fixture where every filter, order and guard matters, and the TRANSITIONAL parity rows (until U12c-6) run SessionRegistry's own copy of the same operation on an identical second
// database and compare the return value AND every resume column of every session row, so a one-sided change to either copy fails exactly one assertion of its row.
import { afterEach, describe, expect, it, vi } from "vitest";
import { findResumeTokenHoldersElsewhere, isForkClaimingHeldToken, markSessionResumeUnproven, planClaudeLaunch, type ResumeUnprovenMark } from "../src/domain/resume-identity.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import { mintedResumeProof } from "./helpers/minted-resume-proof.js";
import { processStart } from "./helpers/process-start-stamp.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

interface World { db: Database.Database; registry: SessionRegistry; records: SqliteSessionRecords; a: NodeId; b: NodeId; forked: NodeId; old: NodeId }

/** Seats: a and b (live rig), forked (live rig, continuity_outcome 'forked'), old (an ARCHIVED rig). Sessions: a1 + a2 on a, b1 on b, f1 on forked, o1 on old. */
function world(): World {
  const db = createFullTestDb();
  open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const live = rigRepo.createRig("rig-live").id;
  const arch = rigRepo.createRig("rig-arch").id;
  const a = rigRepo.addNode(live, mintLogicalId("a")).id;
  const b = rigRepo.addNode(live, mintLogicalId("b")).id;
  const forked = rigRepo.addNode(live, mintLogicalId("f")).id;
  const old = rigRepo.addNode(arch, mintLogicalId("o")).id;
  db.prepare("UPDATE rigs SET archived_at = '2020-01-02 00:00:00' WHERE id = ?").run(arch);
  db.prepare("UPDATE nodes SET continuity_outcome = 'forked' WHERE id = ?").run(forked);
  const ins = (id: string, node: NodeId, name: string): void => {
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', '2020-01-01 00:00:01')").run(id, node, name);
  };
  ins("a1", a, "seat-a"); ins("a2", a, "seat-a"); ins("b1", b, "seat-b"); ins("f1", forked, "seat-f"); ins("o1", old, "seat-o");
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  return { db, registry, records: new SqliteSessionRecords(db), a, b, forked, old };
}

const put = (w: World, id: string, cols: Record<string, string | null>): void => {
  for (const [col, value] of Object.entries(cols)) w.db.prepare(`UPDATE sessions SET ${col} = ? WHERE id = ?`).run(value, id);
};
const COLUMNS = "id, resume_type, resume_token, resume_provenance, resume_last_probe_status, resume_rotated_from, resume_rotated_process, resume_launch_token, resume_launch_process";
/** Every session row's resume columns, plus whether the freshness stamp is set (its value is the clock's). */
const snapshot = (w: World): unknown[] => (w.db.prepare(`SELECT ${COLUMNS}, resume_last_verified IS NOT NULL AS verified FROM sessions ORDER BY id`).all());
const row = (w: World, id: string): Record<string, unknown> => w.db.prepare(`SELECT ${COLUMNS}, resume_last_verified IS NOT NULL AS verified FROM sessions WHERE id = ?`).get(id) as Record<string, unknown>;

/** Run one operation through the port only (the registry no longer has a copy of it): the return and the rows after. */
function alone<T>(seed: (w: World) => void, viaPort: (w: World) => T): { port: T; rows: unknown[] } {
  const p = world();
  seed(p);
  const port = viaPort(p);
  return { port, rows: snapshot(p) };
}

/** Run one operation through the port on a world and through the registry on an identical one: same return, same rows. */
function parity<T>(seed: (w: World) => void, viaPort: (w: World) => T, viaRegistry: (w: World) => T): { port: T; rows: unknown[] } {
  const p = world(); const r = world();
  seed(p); seed(r);
  const port = viaPort(p);
  expect(viaRegistry(r), "the registry's copy returns the same").toEqual(port);
  expect(snapshot(r), "and leaves the same rows").toEqual(snapshot(p));
  return { port, rows: snapshot(p) };
}

describe("resumeTokenOf and resumeTokenMatches", () => {
  it("finds the recap token for the latest matching seat and session name", () => {
    const w = world();
    put(w, "a1", { resume_token: "older" });
    put(w, "a2", { resume_token: " newer " });
    put(w, "b1", { session_name: "seat-a", resume_token: "other-seat" });
    expect(w.records.recapResumeTokenOf(w.a, "seat-a")).toBe(" newer ");
    expect(w.records.recapResumeTokenOf(w.a, "missing")).toBeNull();
    put(w, "a2", { resume_token: null });
    expect(w.records.recapResumeTokenOf(w.a, "seat-a")).toBeNull();
    expect(w.records.recapResumeTokenOf(w.b, "seat-b")).toBeNull();
  });

  it("surfaces an unreadable session store when reading a recap token", () => {
    const w = world();
    w.db.close();
    open.splice(open.indexOf(w.db), 1);
    expect(() => w.records.recapResumeTokenOf(w.a, "seat-a")).toThrow();
  });

  it("the stored id comes back as stored (untrimmed); a row without one, and no row, are null", () => {
    const w = world();
    put(w, "a1", { resume_type: "claude_id", resume_token: " tok-1 " });
    expect(w.records.resumeTokenOf("a1")).toBe(" tok-1 ");
    expect(w.records.resumeTokenOf("a2")).toBeNull();
    expect(w.records.resumeTokenOf("no-such")).toBeNull();
  });

  it("matches only the exact type and id of that row; a blank type or id never matches", () => {
    const w = world();
    put(w, "a1", { resume_type: "claude_id", resume_token: "tok-1" });
    expect(w.records.resumeTokenMatches("a1", "claude_id", "tok-1")).toBe(true);
    expect(w.records.resumeTokenMatches("a1", "codex_id", "tok-1")).toBe(false);
    expect(w.records.resumeTokenMatches("a1", "claude_id", "tok-2")).toBe(false);
    expect(w.records.resumeTokenMatches("a2", "claude_id", "tok-1")).toBe(false);
    expect(w.records.resumeTokenMatches("a1", "  ", "tok-1")).toBe(false);
    expect(w.records.resumeTokenMatches("a1", "claude_id", "  ")).toBe(false);
    put(w, "a2", { resume_type: "claude_id", resume_token: "  " }); // a row that stores a blank id is still not a match for a blank
    expect(w.records.resumeTokenMatches("a2", "claude_id", "  ")).toBe(false);
  });

  it("parity: resumeTokenOf answers as the registry's does", () => {
    const w = world();
    put(w, "a1", { resume_type: "claude_id", resume_token: " tok-1 " });
    expect(w.registry.resumeTokenOf("a1")).toBe(w.records.resumeTokenOf("a1"));
  });
});

describe("resumeTokenHoldersElsewhere and isForkClaimingHeldToken", () => {
  const seedHolders = (w: World): void => {
    put(w, "a1", { resume_type: "claude_id", resume_token: "shared" });
    put(w, "a2", { resume_type: "claude_id", resume_token: "shared" }); // same node as a1: never counted for a1
    put(w, "b1", { resume_type: "claude_id", resume_token: " shared ", session_name: "seat-z" }); // other live node (trim matters); its name sorts AFTER f1's, against row order
    put(w, "f1", { resume_type: "claude_id", resume_token: "shared" });
    put(w, "o1", { resume_type: "claude_id", resume_token: "shared" }); // archived rig: not counted
  };

  it("names the OTHER live seats that hold it, sorted, each once; the row's own node and an archived rig are not counted", () => {
    const w = world(); seedHolders(w);
    expect(findResumeTokenHoldersElsewhere(w.records, "a1", "claude_id", "shared")).toEqual(["seat-f", "seat-z"]);
    expect(findResumeTokenHoldersElsewhere(w.records, "b1", "claude_id", "shared")).toEqual(["seat-a", "seat-f"]);
    expect(findResumeTokenHoldersElsewhere(w.records, "a1", "claude_id", "  shared  ")).toEqual(["seat-f", "seat-z"]);
    expect(findResumeTokenHoldersElsewhere(w.records, "a1", "codex_id", "shared")).toEqual([]);
    expect(findResumeTokenHoldersElsewhere(w.records, "a1", "claude_id", "nobody")).toEqual([]);
  });

  it("a forked seat claims a held id; a seat that is not forked never does; a type that differs is not held", () => {
    const w = world(); seedHolders(w);
    expect(isForkClaimingHeldToken(w.records, "f1", "claude_id", "shared")).toBe(true);
    expect(isForkClaimingHeldToken(w.records, "a1", "claude_id", "shared")).toBe(false);
    expect(isForkClaimingHeldToken(w.records, "f1", "codex_id", "shared")).toBe(false);
    expect(isForkClaimingHeldToken(w.records, "f1", "claude_id", "unheld")).toBe(false);
    put(w, "a1", { resume_token: null });
    put(w, "a2", { resume_token: null });
    put(w, "b1", { resume_token: null });
    put(w, "o1", { resume_token: null });
    put(w, "f1", { resume_token: null });
    put(w, "a1", { resume_type: "claude_id", resume_token: "only-a" });
    expect(isForkClaimingHeldToken(w.records, "f1", "claude_id", "only-a")).toBe(true);
    expect(isForkClaimingHeldToken(w.records, "f1", "claude_id", "shared")).toBe(false);
    put(w, "f1", { resume_type: "claude_id", resume_token: "own-only" }); // the forked row's own id is not another row's
    expect(isForkClaimingHeldToken(w.records, "f1", "claude_id", "own-only")).toBe(false);
  });

  it("parity, the fork's OWN id (no other row holds it): both copies answer false", () => {
    const own = (w: World): void => { put(w, "f1", { resume_type: "claude_id", resume_token: "own-only" }); };
    const p = world(); const r = world();
    own(p); own(r);
    expect(isForkClaimingHeldToken(p.records, "f1", "claude_id", "own-only")).toBe(false);
    expect(r.registry.isForkClaimingHeldToken("f1", "claude_id", "own-only"), "the registry's copy excludes the row itself").toBe(false);
  });

  it("parity: the registry answers alike", () => {
    const w = world(); seedHolders(w);
    for (const s of ["a1", "b1", "f1", "o1"]) {
      expect(w.registry.resumeTokenHoldersElsewhere(s, "claude_id", "shared")).toEqual(findResumeTokenHoldersElsewhere(w.records, s, "claude_id", "shared"));
      expect(w.registry.isForkClaimingHeldToken(s, "claude_id", "shared")).toBe(isForkClaimingHeldToken(w.records, s, "claude_id", "shared"));
    }
  });

  it("an unreadable ledger throws (the write primitives fail closed on it)", () => {
    const w = world();
    w.db.exec("DROP TABLE sessions");
    expect(() => findResumeTokenHoldersElsewhere(w.records, "a1", "claude_id", "x")).toThrow();
  });
});

describe("findResumeContextByName", () => {
  it("answers the newest row of that name with its seat, rig, runtime and provenance; unknown is null", () => {
    const w = world();
    w.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(w.a);
    put(w, "a2", { resume_provenance: "hook" });
    const rig = w.db.prepare("SELECT rig_id AS r FROM nodes WHERE id = ?").get(w.a) as { r: string };
    expect(w.records.findResumeContextByName("seat-a")).toEqual({ sessionId: "a2", nodeId: w.a, rigId: rig.r, runtime: "claude-code", currentProvenance: "hook" });
    expect(w.records.findResumeContextByName("seat-a")).toEqual(w.registry.findResumeContextByName("seat-a"));
    expect(w.records.findResumeContextByName("nothing")).toBeNull();
    expect(w.registry.findResumeContextByName("nothing")).toBeNull();
  });
});

describe("recordResumeAttempt", () => {
  const empty = (w: World): void => { put(w, "a1", { resume_provenance: null }); };

  it("fills an EMPTY row with the trimmed type and id, with no provenance and no freshness", () => {
    const r = parity(empty, (w) => w.records.recordResumeAttempt("a1", " claude_id ", " tok-9 "), (w) => w.registry.recordResumeAttempt("a1", " claude_id ", " tok-9 "));
    expect(r.port).toBe(true);
    const w = world();
    w.records.recordResumeAttempt("a1", " claude_id ", " tok-9 ");
    expect(row(w, "a1")).toMatchObject({ resume_type: "claude_id", resume_token: "tok-9", resume_provenance: null, verified: 0, resume_last_probe_status: null });
  });

  it("a row whose stored id is blank counts as empty: the attempt writes (both copies)", () => {
    const blank = (w: World): void => { put(w, "a1", { resume_type: "claude_id", resume_token: "  " }); };
    const r = parity(blank, (w) => w.records.recordResumeAttempt("a1", "claude_id", "new"), (w) => w.registry.recordResumeAttempt("a1", "claude_id", "new"));
    expect(r.port).toBe(true);
    expect(must((r.rows as Record<string, unknown>[]).find((x) => x["id"] === "a1"))["resume_token"]).toBe("new");
  });

  it("writes nothing into a row that holds an id, has provenance, a freshness stamp or a probe status (a stronger write wins)", () => {
    const strong: Record<string, string | null>[] = [{ resume_type: "claude_id", resume_token: "kept" }, { resume_provenance: "hook" }, { resume_last_probe_status: "resumable" }, { resume_last_verified: "2020-01-01 00:00:00" }];
    for (const cols of strong) {
      const r = parity((w) => { put(w, "a1", cols); }, (w) => w.records.recordResumeAttempt("a1", "claude_id", "new"), (w) => w.registry.recordResumeAttempt("a1", "claude_id", "new"));
      expect(r.port, JSON.stringify(cols)).toBe(false);
    }
  });

  it("refuses a blank type or id, and an id another live seat holds", () => {
    expect(parity(empty, (w) => w.records.recordResumeAttempt("a1", "  ", "k"), (w) => w.registry.recordResumeAttempt("a1", "  ", "k")).port).toBe(false);
    expect(parity(empty, (w) => w.records.recordResumeAttempt("a1", "claude_id", "  "), (w) => w.registry.recordResumeAttempt("a1", "claude_id", "  ")).port).toBe(false);
    const held = (w: World): void => { put(w, "b1", { resume_type: "claude_id", resume_token: "held" }); };
    const r = parity(held, (w) => w.records.recordResumeAttempt("a1", "claude_id", "held"), (w) => w.registry.recordResumeAttempt("a1", "claude_id", "held"));
    expect(r.port).toBe(false);
  });
});

describe("the proof state: markResumeUnproven, confirmResumeProven, markResumeProbeResult", () => {
  const claude = (w: World): void => { put(w, "a1", { resume_type: "claude_id", resume_token: "tok", resume_last_probe_status: "resumable", resume_last_verified: "2020-01-01 00:00:00" }); };

  it("markResumeUnproven marks a stored Claude id unproven and clears its freshness; a codex id, an empty id, an unknown row and an unminted mark are not marked", () => {
    const r = parity(claude, (w) => markSessionResumeUnproven(w.records, "a1"), (w) => w.registry.markResumeUnproven("a1"));
    expect(r.port).toBe(true);
    const w = world(); claude(w); markSessionResumeUnproven(w.records, "a1");
    expect(row(w, "a1")).toMatchObject({ resume_last_probe_status: "unproven", verified: 0 });
    const unmarked: Record<string, string | null>[] = [{ resume_type: "codex_id", resume_token: "t" }, { resume_type: "claude_id", resume_token: "  " }, { resume_type: "claude_id", resume_token: null }];
    for (const cols of unmarked) {
      expect(parity((x) => { put(x, "a1", cols); }, (x) => markSessionResumeUnproven(x.records, "a1"), (x) => x.registry.markResumeUnproven("a1")).port, JSON.stringify(cols)).toBe(false);
    }
    expect(markSessionResumeUnproven(world().records, "no-such")).toBe(false);
    // Forged / non-minted values are refused at runtime and write nothing (mirrors ResumeProof).
    const forgedWorld = world();
    put(forgedWorld, "a1", { resume_type: "codex_id", resume_token: "tok", resume_last_probe_status: "resumable", resume_last_verified: "2020-01-01 00:00:00" });
    const forgedMethod: unknown = Reflect.get(forgedWorld.records, "setResumeUnproven");
    if (typeof forgedMethod !== "function") throw new Error("expected setResumeUnproven method");
    const forgedCall = (mark: unknown): unknown => {
      const outcome: unknown = Reflect.apply(forgedMethod, forgedWorld.records, [mark]);
      return outcome;
    };
    expect(forgedCall("a1")).toBe(false);
    expect(forgedCall({ sessionId: "a1" })).toBe(false);
    expect(row(forgedWorld, "a1")).toMatchObject({ resume_last_probe_status: "resumable", verified: 1 });
  });

  it("confirmResumeProven lifts ONLY the unproven mark: it stamps freshness and sets resumable; any other status is left alone", () => {
    const unproven = (x: World): void => { put(x, "a1", { resume_type: "claude_id", resume_token: "t", resume_last_probe_status: "unproven" }); };
    const lifted = parity(unproven, (x) => x.records.confirmResumeProven(mintedResumeProof("a1")), (x) => x.registry.confirmResumeProven(mintedResumeProof("a1")));
    expect(lifted.port).toBe(true);
    const w = world(); unproven(w); w.records.confirmResumeProven(mintedResumeProof("a1"));
    expect(row(w, "a1")).toMatchObject({ resume_last_probe_status: "resumable", verified: 1 });
    const stale = parity((x) => { put(x, "a1", { resume_last_probe_status: "not_resumable" }); }, (x) => x.records.confirmResumeProven(mintedResumeProof("a1")), (x) => x.registry.confirmResumeProven(mintedResumeProof("a1")));
    expect(stale.port).toBe(false);
  });

  it("markResumeProbeResult: resumable stamps freshness and sets resumable; not_resumable and inconclusive set the status only and keep the id and the old stamp", () => {
    for (const status of ["resumable", "not_resumable", "inconclusive"] as const) {
      const r = parity((x) => { put(x, "a1", { resume_type: "claude_id", resume_token: "tok" }); }, (x) => { x.records.markResumeProbeResult("a1", status); return null; }, (x) => { x.registry.markResumeProbeResult("a1", status); return null; });
      const mine = r.rows.find((x) => (x as { id: string }).id === "a1") as Record<string, unknown>;
      expect(mine, status).toMatchObject({ resume_token: "tok", resume_last_probe_status: status, verified: status === "resumable" ? 1 : 0 });
    }
    const w = world(); put(w, "a1", { resume_last_verified: "2020-01-01 00:00:00" }); w.records.markResumeProbeResult("a1", "inconclusive");
    expect(row(w, "a1")).toMatchObject({ verified: 1, resume_last_probe_status: "inconclusive" });
    expect(row(w, "a2")).toMatchObject({ resume_last_probe_status: null });
  });
});

describe("clearResumeToken", () => {
  it("empties the type, id, provenance, probe status, freshness and rotation columns of that row only", () => {
    const full = (w: World): void => {
      for (const id of ["a1", "b1"]) put(w, id, { resume_type: "claude_id", resume_token: "t", resume_provenance: "hook", resume_last_probe_status: "resumable", resume_last_verified: "2020-01-01 00:00:00", resume_rotated_from: "t0", resume_rotated_process: "{}" });
    };
    const r = parity(full, (w) => { w.records.clearResumeToken("a1"); return null; }, (w) => { w.registry.clearResumeToken("a1"); return null; });
    const a1 = r.rows.find((x) => (x as { id: string }).id === "a1") as Record<string, unknown>;
    const b1 = r.rows.find((x) => (x as { id: string }).id === "b1") as Record<string, unknown>;
    expect(a1).toMatchObject({ resume_type: null, resume_token: null, resume_provenance: null, resume_last_probe_status: null, resume_rotated_from: null, resume_rotated_process: null, verified: 0 });
    expect(b1).toMatchObject({ resume_token: "t", resume_provenance: "hook", verified: 1, resume_rotated_from: "t0" });
  });
});

describe("launch arming: armedResumeLaunch, recordResumeLaunch, recordResumeLaunchProcess, claudeResumeRotatedFrom", () => {
  it("recordResumeLaunch arms the trimmed id and drops the observed process; null disarms; armedResumeLaunch reads it trimmed", () => {
    const w = world();
    put(w, "a1", { resume_launch_process: "{\"pid\":1}" });
    w.records.recordResumeLaunch("a1", "  tok-5 ");
    expect(row(w, "a1")).toMatchObject({ resume_launch_token: "tok-5", resume_launch_process: null });
    expect(w.records.armedResumeLaunch("a1")).toBe("tok-5");
    w.records.recordResumeLaunch("a1", null);
    expect(w.records.armedResumeLaunch("a1")).toBeNull();
    w.records.recordResumeLaunch("a1", "   ");
    expect(row(w, "a1")["resume_launch_token"]).toBeNull();
    expect(w.records.armedResumeLaunch("no-such")).toBeNull();
    put(w, "a2", { resume_launch_token: "  raw " });
    expect(w.records.armedResumeLaunch("a2")).toBe("raw");
    expect(row(w, "b1")["resume_launch_token"]).toBeNull();
  });

  it("parity: arming and recording the observed process leave the registry's rows", () => {
    const r = parity(() => undefined, (w) => { w.records.recordResumeLaunch("a1", " t "); w.records.recordResumeLaunchProcess("a1", " t ", { pid: 42, startedAt: processStart("Sat Jan  1 12:00:00 2000") }); return w.records.armedResumeLaunch("a1"); },
      (w) => { w.registry.recordResumeLaunch("a1", " t "); w.registry.recordResumeLaunchProcess("a1", " t ", { pid: 42, startedAt: processStart("Sat Jan  1 12:00:00 2000") }); return (w.db.prepare("SELECT resume_launch_token AS t FROM sessions WHERE id = ?").get("a1") as { t: string | null }).t; });
    expect(r.port).toBe("t");
    const w = world(); w.records.recordResumeLaunchProcess("a1", " t ", { pid: 42, startedAt: processStart("Sat Jan  1 12:00:00 2000") });
    expect(JSON.parse(row(w, "a1")["resume_launch_process"] as string)).toEqual({ token: "t", pid: 42, startedAt: "Sat Jan  1 12:00:00 2000" });
  });

  it("claudeResumeRotatedFrom: true only for a Claude row whose hook-recorded rotation started from that id, by the very process the launch observed", () => {
    const proc = JSON.stringify({ pid: 7, startedAt: "Sat Jan  1 12:00:00 2000" });
    const rotated = (w: World): void => {
      put(w, "a1", { resume_type: "claude_id", resume_token: "T2", resume_provenance: "hook", resume_rotated_from: "T1", resume_rotated_process: proc, resume_launch_process: JSON.stringify({ token: "T1", pid: 7, startedAt: "Sat Jan  1 12:00:00 2000" }) });
    };
    const yes = parity(rotated, (w) => w.records.claudeResumeRotatedFrom("a1", " T1 "), (w) => w.registry.claudeResumeRotatedFrom("a1", " T1 "));
    expect(yes.port).toBe(true);
    expect(parity(rotated, (w) => w.records.claudeResumeRotatedFrom("a1", "T3"), (w) => w.registry.claudeResumeRotatedFrom("a1", "T3")).port).toBe(false);
    const notClaude = parity((w) => { rotated(w); put(w, "a1", { resume_type: "codex_id" }); }, (w) => w.records.claudeResumeRotatedFrom("a1", "T1"), (w) => w.registry.claudeResumeRotatedFrom("a1", "T1"));
    expect(notClaude.port).toBe(false);
    const otherProcess = parity((w) => { rotated(w); put(w, "a1", { resume_launch_process: JSON.stringify({ token: "T1", pid: 8, startedAt: "Sat Jan  1 12:00:00 2000" }) }); }, (w) => w.records.claudeResumeRotatedFrom("a1", "T1"), (w) => w.registry.claudeResumeRotatedFrom("a1", "T1"));
    expect(otherProcess.port).toBe(false);
    // workspaces-pocg.15 F3: every non-empty stored start the base accepted still names the process (an ISO instant, a space-suffixed
    // start), compared as it always was; an empty start is still none.
    for (const [startedAt, expected] of [["2020-01-01T00:00:00Z", true], ["Sat Jan  1 12:00:00 2000 ", true], ["", false]] as const) {
      const stored = parity((w) => { rotated(w); put(w, "a1", { resume_rotated_process: JSON.stringify({ pid: 7, startedAt }),
        resume_launch_process: JSON.stringify({ token: "T1", pid: 7, startedAt }) }); }, (w) => w.records.claudeResumeRotatedFrom("a1", "T1"), (w) => w.registry.claudeResumeRotatedFrom("a1", "T1"));
      expect(stored.port, JSON.stringify(startedAt)).toBe(expected);
    }
  });
});

describe("writeResumeToken", () => {
  it("a fault reading the stored state surfaces only when no earlier rule refused (U12c-4d)", () => {
    const w = world();
    const real = w.db.prepare.bind(w.db);
    const prepare = vi.spyOn(w.db, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("SELECT resume_type, resume_token, resume_provenance, resume_last_verified")) throw new Error("stored");
      return real(sql);
    });
    expect(() => w.records.writeResumeToken("a1", "claude_id", "TOK", "hook")).toThrow("stored");
    expect(w.records.writeResumeToken("a1", "claude_id", "  ", "hook")).toEqual({ written: false, reason: "empty_token" });
    expect(() => w.records.recordResumeAttempt("a1", "claude_id", "TOK")).toThrow("stored");
    expect(w.records.recordResumeAttempt("a1", "claude_id", " ")).toBe(false);
    prepare.mockRestore();
  });
  const WRITE = (w: World, prov?: "hook" | "scrape" | "operator" | "adoption", opts?: { allowHeldByOtherSeat?: boolean }) => w.records.writeResumeToken("a1", "claude_id", "tok-new", prov, opts);
  const REG = (w: World, prov?: "hook" | "scrape" | "operator" | "adoption", opts?: { allowHeldByOtherSeat?: boolean }) => w.registry.writeResumeToken("a1", "claude_id", "tok-new", prov, opts);

  it("stores the id with its provenance, stamps freshness and sets resumable, and says written", () => {
    const r = parity(() => undefined, (w) => WRITE(w, "hook"), (w) => REG(w, "hook"));
    expect(r.port).toEqual({ written: true });
    const w = world(); WRITE(w, "hook");
    expect(row(w, "a1")).toMatchObject({ resume_type: "claude_id", resume_token: "tok-new", resume_provenance: "hook", resume_last_probe_status: "resumable", verified: 1 });
  });

  it("refuses an empty id, a lower rank than the stored provenance and an unknown row, each with its own reason and no change", () => {
    const blank = parity(() => undefined, (w) => w.records.writeResumeToken("a1", "claude_id", "  ", "hook"), (w) => w.registry.writeResumeToken("a1", "claude_id", "  ", "hook"));
    expect(blank.port).toEqual({ written: false, reason: "empty_token" });
    const low = parity((w) => { put(w, "a1", { resume_type: "claude_id", resume_token: "kept", resume_provenance: "hook" }); }, (w) => WRITE(w, "scrape"), (w) => REG(w, "scrape"));
    expect(low.port).toEqual({ written: false, reason: "lower_rank" });
    expect(low.rows.find((x) => (x as { id: string }).id === "a1")).toMatchObject({ resume_token: "kept" });
    const none = parity(() => undefined, (w) => w.records.writeResumeToken("no-such", "claude_id", "t", "hook"), (w) => w.registry.writeResumeToken("no-such", "claude_id", "t", "hook"));
    expect(none.port).toEqual({ written: false, reason: "no_row" });
  });

  it("equal and higher ranks overwrite: scrape < adoption < hook < operator", () => {
    const order = ["scrape", "adoption", "hook", "operator"] as const;
    for (const [i, stored] of order.entries()) {
      for (const [j, incoming] of order.entries()) {
        const r = parity((w) => { put(w, "a1", { resume_type: "claude_id", resume_token: "kept", resume_provenance: stored }); }, (w) => WRITE(w, incoming), (w) => REG(w, incoming));
        expect(r.port, `stored ${stored} / new ${incoming}`).toEqual(j >= i ? { written: true } : { written: false, reason: "lower_rank" });
      }
    }
  });

  it("a write with no provenance keeps the stored provenance; the same id re-written does not lift an unproven mark", () => {
    const keep = parity((w) => { put(w, "a1", { resume_provenance: "hook" }); }, (w) => WRITE(w), (w) => REG(w));
    expect(keep.rows.find((x) => (x as { id: string }).id === "a1")).toMatchObject({ resume_provenance: "hook" });
    const same = parity((w) => { put(w, "a1", { resume_type: "claude_id", resume_token: "tok-new", resume_last_probe_status: "unproven" }); }, (w) => WRITE(w, "hook"), (w) => REG(w, "hook"));
    expect(same.rows.find((x) => (x as { id: string }).id === "a1")).toMatchObject({ resume_last_probe_status: "unproven", verified: 0 });
    const changed = parity((w) => { put(w, "a1", { resume_type: "claude_id", resume_token: "old", resume_last_probe_status: "unproven" }); }, (w) => WRITE(w, "hook"), (w) => REG(w, "hook"));
    expect(changed.rows.find((x) => (x as { id: string }).id === "a1")).toMatchObject({ resume_last_probe_status: "resumable", verified: 1 });
  });

  it("a token change clears the rotation record; the same token keeps it", () => {
    const rot = (w: World): void => { put(w, "a1", { resume_type: "claude_id", resume_token: "old", resume_rotated_from: "t0", resume_rotated_process: "{}" }); };
    const changed = parity(rot, (w) => WRITE(w, "hook"), (w) => REG(w, "hook"));
    expect(changed.rows.find((x) => (x as { id: string }).id === "a1")).toMatchObject({ resume_rotated_from: null, resume_rotated_process: null });
    const same = parity((w) => { put(w, "a1", { resume_type: "claude_id", resume_token: "tok-new", resume_rotated_from: "t0", resume_rotated_process: "{}" }); }, (w) => WRITE(w, "hook"), (w) => REG(w, "hook"));
    expect(same.rows.find((x) => (x as { id: string }).id === "a1")).toMatchObject({ resume_rotated_from: "t0" });
  });

  // workspaces-weyo: the same id text under another resume type is another credential, so the adapter applies the rule's plan for a new one:
  // it certifies over an unproven row and clears the rotation recorded for the old credential. Through the port only: the registry's legacy
  // copy (SessionRegistry.writeResumeToken, no production caller) still compares the id text, until U12c-6b deletes it.
  it("the same id text under another type certifies over an unproven row and clears the old credential's rotation", () => {
    const w = world();
    put(w, "a1", { resume_type: "codex_id", resume_token: "tok-new", resume_last_probe_status: "unproven", resume_rotated_from: "t0", resume_rotated_process: "{}" });
    expect(w.records.writeResumeToken("a1", "claude_id", "tok-new", "hook")).toEqual({ written: true });
    expect(row(w, "a1")).toMatchObject({ resume_type: "claude_id", resume_token: "tok-new", resume_last_probe_status: "resumable", verified: 1, resume_rotated_from: null, resume_rotated_process: null });
  });

  it("refuses an id another live seat holds, naming the seat; the operator override writes it anyway; an unreadable holder check refuses", () => {
    const held = (w: World): void => { put(w, "b1", { resume_type: "claude_id", resume_token: "tok-new" }); };
    const refused = parity(held, (w) => WRITE(w, "operator"), (w) => REG(w, "operator"));
    expect(refused.port).toEqual({ written: false, reason: "held_by_other_seat", heldBy: ["seat-b"] });
    const overridden = parity(held, (w) => WRITE(w, "operator", { allowHeldByOtherSeat: true }), (w) => REG(w, "operator", { allowHeldByOtherSeat: true }));
    expect(overridden.port).toEqual({ written: true });
    const w = world(); w.db.exec("DROP TABLE sessions");
    expect(w.records.writeResumeToken("a1", "claude_id", "t", "hook")).toEqual({ written: false, reason: "holders_unreadable" });
  });
});

describe("a service built without the session port", () => {
  const mintedUnprovenMark = (sessionId: string): ResumeUnprovenMark => {
    let minted: ResumeUnprovenMark | undefined;
    markSessionResumeUnproven(
      {
        resumeFactsOf: () => ({ sessionId, nodeId: mintNodeId("node-mark"), resumeType: "claude_id", resumeToken: "tok" }),
        setResumeUnproven: (mark) => { minted = mark; return true; },
      },
      sessionId,
    );
    if (!minted) throw new Error("expected markSessionResumeUnproven to mint a mark");
    return minted;
  };
  it("fails loudly on every resume call", () => {
    for (const call of [
      () => UNAVAILABLE_SESSION_RECORDS.resumeTokenOf("s"), () => { UNAVAILABLE_SESSION_RECORDS.clearResumeToken("s"); }, () => UNAVAILABLE_SESSION_RECORDS.resumeTokenMatches("s", "t", "k"),
      () => UNAVAILABLE_SESSION_RECORDS.sessionRowsHoldingResumeToken("t", "k"), () => UNAVAILABLE_SESSION_RECORDS.resumeFactsOf("s"), () => UNAVAILABLE_SESSION_RECORDS.continuityOutcomeOfSession("s"),
      () => UNAVAILABLE_SESSION_RECORDS.findResumeContextByName("n"), () => UNAVAILABLE_SESSION_RECORDS.recordResumeAttempt("s", "t", "k"), () => UNAVAILABLE_SESSION_RECORDS.setResumeUnproven(mintedUnprovenMark("s")),
      () => UNAVAILABLE_SESSION_RECORDS.confirmResumeProven(mintedResumeProof("s")), () => { UNAVAILABLE_SESSION_RECORDS.markResumeProbeResult("s", "resumable"); }, () => UNAVAILABLE_SESSION_RECORDS.restampResumeFreshness("s", "claude_id", "t"), () => UNAVAILABLE_SESSION_RECORDS.armedResumeLaunch("s"),
      () => { UNAVAILABLE_SESSION_RECORDS.recordResumeLaunch("s", null); }, () => { UNAVAILABLE_SESSION_RECORDS.recordResumeLaunchProcess("s", "k", { pid: 1, startedAt: processStart("Sat Jan  1 12:00:00 2000") }); },
      () => UNAVAILABLE_SESSION_RECORDS.claudeResumeRotatedFrom("s", "k"), () => UNAVAILABLE_SESSION_RECORDS.writeResumeToken("s", "t", "k"),
    ]) expect(call).toThrow(/not wired/);
  });
});

// U12c-4b: the hook-identity primitives the domain decision (resume-identity.ts) reads and writes through the port.
describe("isTokenHeldByAnotherRow and seatHasOtherSession", () => {
  it("another row holding the same id AND type: true; the row's own id, another type, another id: false", () => {
    const w = world();
    put(w, "a1", { resume_type: "claude_id", resume_token: "T" });
    put(w, "b1", { resume_type: "claude_id", resume_token: "T" });
    expect(w.records.isTokenHeldByAnotherRow("a1", "claude_id", "T")).toBe(true);
    expect(w.records.isTokenHeldByAnotherRow("a1", "codex_id", "T")).toBe(false);
    expect(w.records.isTokenHeldByAnotherRow("a1", "claude_id", "U")).toBe(false);
    put(w, "b1", { resume_token: null, resume_type: null });
    expect(w.records.isTokenHeldByAnotherRow("a1", "claude_id", "T")).toBe(false);
  });
  it("the seat has another session row: a has a1 and a2, b has only b1", () => {
    const w = world();
    expect(w.records.seatHasOtherSession(w.a, "a1")).toBe(true);
    expect(w.records.seatHasOtherSession(w.b, "b1")).toBe(false);
    expect(w.records.seatHasOtherSession(w.b, "nobody")).toBe(true);
  });
  it("an unreadable sessions table counts as another session (fail closed)", () => {
    const w = world();
    w.db.exec("DROP TABLE sessions");
    expect(w.records.seatHasOtherSession(w.a, "a1")).toBe(true);
  });
});

describe("resumeIdentityFacts and applyResumeIdentityWrite (the Claude hook write, as the decision plans it)", () => {
  /** The port path a Claude hook takes: read the armed launch as a fact, plan it with the pure decision, apply it. */
  const claudeViaPort = (w: World, token: string, evidence: Parameters<typeof planClaudeLaunch>[2]): boolean => {
    const facts = w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation: null, type: "claude_id", token });
    return w.records.applyResumeIdentityWrite("a1", "claude_id", token, planClaudeLaunch(facts.armedLaunch, token, evidence));
  };
  const EV = (over: Record<string, unknown> = {}) => ({ source: "resume", currentGeneration: true, resumeLaunch: "T1", resumeLaunchFirst: true, launchedProcess: { pid: 7, startedAt: processStart("Sat Jan  1 12:00:00 2000") }, ...over });
  const seedArmed = (w: World): void => { put(w, "a1", { resume_type: "claude_id", resume_token: "T1", resume_provenance: "scrape", resume_launch_token: "T1" }); };
  it("a hook after a resume launch rotates: the new id is written, the launch is consumed, the old token and process are kept", () => {
    const { port, rows } = alone(seedArmed, (w) => claudeViaPort(w, "T2", EV()));
    expect(port).toBe(true);
    const a1 = must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"));
    expect(a1["resume_token"]).toBe("T2");
    expect(a1["resume_launch_token"]).toBeNull();
    expect(a1["resume_rotated_from"]).toBe("T1");
    expect(a1["resume_rotated_process"]).toBe(JSON.stringify({ pid: 7, startedAt: "Sat Jan  1 12:00:00 2000" }));
  });
  it("not the current generation: the launch stays armed and nothing rotates", () => {
    const { rows } = alone(seedArmed, (w) => claudeViaPort(w, "T2", EV({ currentGeneration: false })));
    const a1 = must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"));
    expect(a1["resume_launch_token"]).toBe("T1");
    expect(a1["resume_rotated_from"]).toBeNull();
  });
  it("the process table unreadable and no launched process: the launch stays armed (o9o.72)", () => {
    const ev = EV({ launchedProcess: null, launchedProcessUnknown: true });
    const { rows } = alone(seedArmed, (w) => claudeViaPort(w, "T2", ev));
    expect(must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"))["resume_launch_token"]).toBe("T1");
  });
  it("source is not resume: the launch is consumed but no rotation is recorded", () => {
    const { rows } = alone(seedArmed, (w) => claudeViaPort(w, "T2", EV({ source: "startup" })));
    const a1 = must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"));
    expect(a1["resume_launch_token"]).toBeNull();
    expect(a1["resume_rotated_from"]).toBeNull();
  });
  it("the same id as the launched one: consumed, no rotation", () => {
    const { rows } = alone(seedArmed, (w) => claudeViaPort(w, "T1", EV()));
    expect(must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"))["resume_rotated_from"]).toBeNull();
  });
  it("the launch marker the hook names differs from the armed one: consumed, no rotation", () => {
    const { rows } = alone(seedArmed, (w) => claudeViaPort(w, "T2", EV({ resumeLaunch: "OTHER" })));
    expect(must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"))["resume_rotated_from"]).toBeNull();
  });
  it("a write the rank refuses leaves the armed launch consumed but no rotation (written=false)", () => {
    const seed = (w: World): void => { put(w, "a1", { resume_type: "claude_id", resume_token: "T1", resume_provenance: "operator", resume_launch_token: "T1" }); };
    const { port, rows } = alone(seed, (w) => claudeViaPort(w, "T2", EV()));
    expect(port).toBe(false);
    expect(must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"))["resume_token"]).toBe("T1");
    expect(must((rows as Record<string, unknown>[]).find((r) => r["id"] === "a1"))["resume_rotated_from"], "a refused write rotates nothing").toBeNull();
  });
  it("facts: the armed launch is read trimmed; a blank or absent one is null", () => {
    const w = world();
    const armed = (): string | null => w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation: null, type: "claude_id", token: "T" }).armedLaunch;
    put(w, "a1", { resume_launch_token: "  T1  " });
    expect(armed()).toBe("T1");
    put(w, "a1", { resume_launch_token: "   " });
    expect(armed()).toBeNull();
    put(w, "a1", { resume_launch_token: null });
    expect(armed()).toBeNull();
  });
  it("facts: the seat's tenure, whether the named generation is registered, and nothing thrown when the ledger is gone", () => {
    const w = world();
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    w.records.mintTenure(w.a, "handover", { reservedGeneration: "g-2" });
    const q = (generation: string | null) => w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation, type: "claude_id", token: "T" }).tenure;
    expect(q("g-1")).toEqual({ readable: true, currentGeneration: "g-2", generationRegistered: true });
    expect(q("g-unknown")).toEqual({ readable: true, currentGeneration: "g-2", generationRegistered: false });
    expect(q(null)).toEqual({ readable: true, currentGeneration: "g-2", generationRegistered: false });
    expect(w.records.resumeIdentityFacts({ seat: w.b, session: "b1", generation: "g-1", type: "claude_id", token: "T" }).tenure).toEqual({ readable: true, currentGeneration: null, generationRegistered: false });
    w.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE applied_launch_observations; DROP TABLE applied_launch_observation_invalidations; DROP TABLE occupant_tenures;");
    expect(q("g-1")).toEqual({ readable: false, seatHasOtherSession: true });
    expect(w.records.resumeIdentityFacts({ seat: w.b, session: "b1", generation: "g-1", type: "claude_id", token: "T" }).tenure).toEqual({ readable: false, seatHasOtherSession: false });
  });
  it("facts: an unreadable ledger AND an unreadable other-session read records that fact as null, not true (N1)", () => {
    const w = world();
    w.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE applied_launch_observations; DROP TABLE applied_launch_observation_invalidations; DROP TABLE occupant_tenures;");
    const real = w.db.prepare.bind(w.db);
    const prepare = vi.spyOn(w.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("node_id = ? AND id != ?")) throw new Error("sessions");
      return real(sql);
    });
    expect(w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation: "g-1", type: "claude_id", token: null }).tenure).toEqual({ readable: false, seatHasOtherSession: null });
    prepare.mockRestore();
  });
  it("facts: a fault reading the registered generations cannot unseat the current one (N2)", () => {
    const w = world();
    w.records.mintTenure(w.a, "initial", { reservedGeneration: "g-1" });
    const spy = vi.spyOn(SqliteSessionRecords.prototype, "generationRegisteredOn").mockImplementation(() => { throw new Error("registered"); });
    const q = (generation: string) => w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation, type: "claude_id", token: null }).tenure;
    expect(q("g-1")).toEqual({ readable: true, currentGeneration: "g-1", generationRegistered: true });
    expect(q("g-other")).toMatchObject({ readable: false });
    spy.mockRestore();
  });
  it("facts: the fork claim, the holder fallback when the fork state is unreadable, and null when both are", () => {
    const w = world();
    put(w, "b1", { resume_type: "claude_id", resume_token: "T" });
    const f = () => w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation: null, type: "claude_id", token: "T" });
    expect(f()).toMatchObject({ forkClaimsHeldToken: false, tokenHeldByAnotherRow: false });
    const fork = vi.spyOn(SqliteSessionRecords.prototype, "continuityOutcomeOfSession").mockImplementation(() => { throw new Error("fork state"); });
    expect(f()).toMatchObject({ forkClaimsHeldToken: null, tokenHeldByAnotherRow: true });
    const held = vi.spyOn(SqliteSessionRecords.prototype, "isTokenHeldByAnotherRow").mockImplementation(() => { throw new Error("sessions"); });
    expect(f()).toMatchObject({ forkClaimsHeldToken: null, tokenHeldByAnotherRow: null });
    fork.mockRestore(); held.mockRestore();
    expect(w.records.resumeIdentityFacts({ seat: w.a, session: "a1", generation: null, type: "claude_id", token: null })).toMatchObject({ forkClaimsHeldToken: false, tokenHeldByAnotherRow: false });
  });
  it("the unavailable port throws for each new method", () => {
    expect(() => UNAVAILABLE_SESSION_RECORDS.resumeIdentityFacts({ seat: world().a, session: "a1", generation: null, type: "claude_id", token: "T" })).toThrow();
    expect(() => UNAVAILABLE_SESSION_RECORDS.applyResumeIdentityWrite("a1", "claude_id", "T", null)).toThrow();
  });
});

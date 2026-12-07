import { describe, it, expect, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteResumeTokenFacts } from "../src/adapters/sqlite-resume-token-facts.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { discoverResumeToken as after } from "../src/domain/agent-images/resume-token-discovery.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { nodeId } from "../src/domain/node-id.js";
import type { ResumeTokenFacts } from "../src/domain/agent-images/resume-token-facts.js";

const expected = [
    ["missing", {ok:false, failure:{code:"session_not_found", message:"Source session 'none@parity' not found. Run 'rig ps --nodes' to see what's running."}}],
    ["unsupported", {ok:false, failure:{code:"runtime_unsupported", message:"Source session 'dev-one@parity' has runtime 'pi' which has no native fork primitive. Only claude-code and codex sessions can be forked."}}],
    ["codex stored", {ok:true, result:{runtime:"codex", nativeId:"stored", nodeCwd:"/work"}}],
    ["codex empty", {ok:true, result:{runtime:"codex", nativeId:null, nodeCwd:"/work"}}],
    ["codex external", {ok:true, result:{runtime:"codex", nativeId:"external", nodeCwd:"/work"}}],
    ["claude context", {ok:true, result:{runtime:"claude-code", nativeId:"native", nodeCwd:"/work"}}],
    ["claude mismatch", {ok:true, result:{runtime:"claude-code", nativeId:"saved", nodeCwd:"/work"}}],
    ["missing context table", {ok:true, result:{runtime:"claude-code", nativeId:"saved", nodeCwd:"/work"}}],
  ];

it("the fake and SQLite facts answer the same discovery cases", () => {
 let runtime = "codex", token: string | null = null, context: "matching" | "mismatch" | "missing" = "missing", external = false;
 const facts: ResumeTokenFacts = {
  session: (name) => name === "none@parity" ? null : { nodeId: nodeId("fake"), resumeToken: token },
  node: () => ({ runtime, cwd: "/work" }),
  claudeContext: () => {
   if (context === "missing") throw new Error("missing context");
   return { sessionId: " native ", sessionName: context === "matching" ? "dev-one@parity" : "other" };
  },
  binding: () => external ? { attachmentType: "external_cli", externalSessionName: "external" } : null,
 };
 const rows: unknown[] = [];
 const check = (label: string, value = "dev-one@parity") => { rows.push([label, after(facts, value)]); };
 check("missing", "none@parity"); runtime = "pi"; check("unsupported");
 runtime = "codex"; token = "stored"; check("codex stored"); token = null; check("codex empty");
 external = true; check("codex external"); runtime = "claude-code"; token = "saved";
 context = "matching"; check("claude context"); context = "mismatch"; check("claude mismatch");
 context = "missing"; check("missing context table");
 expect(rows).toEqual(expected);
});

it("uses injected facts and falls back when Claude context is unavailable", () => {
 const facts: ResumeTokenFacts = {
  session: (name) => name === "found" ? { nodeId: nodeId("fake"), resumeToken: "fallback" } : null,
  node: () => ({ runtime: "claude-code", cwd: "/fake" }),
  claudeContext: () => { throw new Error("missing context"); },
  binding: () => null,
 };
 expect(after(facts, "missing")).toMatchObject({ ok: false, failure: { code: "session_not_found" } });
 expect(after(facts, "found")).toEqual({ ok: true, result: { runtime: "claude-code", nativeId: "fallback", nodeCwd: "/fake" } });
});
it("reports each discovery outcome from the stored facts", () => {
 const db = createFullTestDb();
 try {
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigs.createRig("parity");
  const node = rigs.addNode(rig.id, logicalId("dev.one"), { runtime: "codex", cwd: "/work" });
  const name = "dev-one@parity";
  const session = new SessionRegistry(new SqliteSessionRecords(db)).registerSession(node.id, sessionName(name));
  const names = new SqliteSessionNameLookup(db), facts = new SqliteResumeTokenFacts(db, names);
  const rows: unknown[] = [];
  const check = (label: string, value: string) => { const result=after(facts,value); rows.push([label,result]); };
  check("missing", "none@parity");
  db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(node.id); check("unsupported",name);
  db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(node.id);
  db.prepare("UPDATE sessions SET resume_token = 'stored' WHERE id = ?").run(session.id); check("codex stored",name);
  db.prepare("UPDATE sessions SET resume_token = NULL WHERE id = ?").run(session.id); check("codex empty",name);
  db.prepare("INSERT INTO bindings(id,node_id,attachment_type,external_session_name) VALUES(?,?,'external_cli','external')").run("binding",node.id); check("codex external",name);
  db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(node.id);
  db.prepare("UPDATE sessions SET resume_token = 'saved' WHERE id = ?").run(session.id);
  db.prepare("INSERT INTO context_usage(node_id,session_id,session_name) VALUES(?,?,?)").run(node.id," native ",name); check("claude context",name);
  db.prepare("UPDATE context_usage SET session_name = 'other' WHERE node_id = ?").run(node.id); check("claude mismatch",name);
  db.exec("DROP TABLE context_usage"); check("missing context table",name);
  expect(rows).toEqual(expected);
 } finally { db.close(); }
});

describe.each(["fake", "sqlite"] as const)("resume-token facts failure contract: %s", (kind) => {
 function harness() {
  const name = "dev-one@parity";
  if (kind === "fake") {
   let closed = false, failedQuery = false, failedOptional = false, tied = false, mismatched = false, legacy = false, external = false, missingSelectedRow = false;
   const own = {};
   const sessions = [{ id: "aaaa-resume", name, token: "fallback", archived: false, node: nodeId("fake") }];
   const check = () => { if (closed || failedQuery) throw new Error("backend unavailable"); };
   const facts: ResumeTokenFacts = {
    session: (source) => {
     if (mismatched) throw new Error("resume-token discovery: session names must share the same database connection");
     check();
     const matches = sessions.filter((row) => row.name === source);
     const live = matches.filter((row) => !row.archived);
     const candidates = legacy ? matches : live.length ? live : matches;
     if (!candidates.length || missingSelectedRow) return null;
     const latest = candidates.reduce((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)) > 0 ? a : b);
     return { nodeId: latest.node, resumeToken: latest.token };
    },
    node: (id) => { check(); return id === nodeId("fake") ? { runtime: tied ? "codex" : "claude-code", cwd: "/work" } : id === nodeId("old") ? { runtime: "codex", cwd: "/old" } : null; },
    claudeContext: (id) => { check(); if (failedOptional) throw new Error("optional read unavailable"); return id === nodeId("fake") ? { sessionId: "live", sessionName: name } : null; },
    binding: (id) => { check(); return external && id === nodeId("fake") ? { externalSessionName: "external", attachmentType: "external_cli" } : null; },
   };
   return { facts, name, own, node: nodeId("fake"), close: () => { closed = true; }, failQuery: () => { failedQuery = true; }, failOptional: () => { failedOptional = true; }, mismatch: () => { mismatched = true; }, loseSelectedRow: () => { missingSelectedRow = true; }, useLegacy: () => { legacy = true; }, useNoArchiveColumn: () => { legacy = true; }, archiveLive: () => { for (const row of sessions) row.archived = true; }, setExternal: () => { external = true; }, addTie: () => { tied = true; sessions.push({ id: "zzzz-resume-tie", name, token: "highest", archived: false, node: nodeId("fake") }); }, addLiveAndArchived: () => { tied = true; sessions.push({ id: "yyyy-live-tie", name, token: "highest-live", archived: false, node: nodeId("fake") }, { id: "zzzz-archived", name, token: "archived", archived: true, node: nodeId("old") }); } };
  }
  const db = createFullTestDb();
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigs.createRig("parity");
  const node = rigs.addNode(rig.id, logicalId("dev.one"), { runtime: "claude-code", cwd: "/work" });
  const session = new SessionRegistry(new SqliteSessionRecords(db)).registerSession(node.id, sessionName(name));
  db.prepare("UPDATE sessions SET resume_token = 'fallback' WHERE id = ?").run(session.id);
  db.prepare("INSERT INTO context_usage(node_id,session_id,session_name) VALUES(?,?,?)").run(node.id, "live", name);
  const lookup = new SqliteSessionNameLookup(db);
  let facts = new SqliteResumeTokenFacts(db, lookup);
  let other: ReturnType<typeof createFullTestDb> | undefined;
  let legacyDb: ReturnType<typeof createDb> | undefined;
  return { get facts() { return facts; }, name, own: db, node: node.id, close: () => { if (db.open) db.close(); if (other?.open) other.close(); if (legacyDb?.open) legacyDb.close(); }, failQuery: () => { db.exec("ALTER TABLE sessions RENAME TO sessions_unavailable"); }, failOptional: () => { db.exec("DROP TABLE context_usage"); }, mismatch: () => { other = createFullTestDb(); facts = new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(other)); }, loseSelectedRow: () => { const selected = lookup.latest(name); if (!selected) throw new Error("fixture has no session"); vi.spyOn(lookup, "latest").mockReturnValue({ ...selected, id: "missing-selected-row" }); }, setExternal: () => { db.prepare("INSERT INTO bindings(id,node_id,attachment_type,external_session_name) VALUES ('binding',?,'external_cli','external')").run(node.id); }, useLegacy: () => {
   legacyDb = createDb();
   legacyDb.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT, resume_token TEXT)");
   legacyDb.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("yyyy-live-tie", "fake", name, "highest-live");
   legacyDb.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("zzzz-archived", "old", name, "archived");
   facts = new SqliteResumeTokenFacts(legacyDb, new SqliteSessionNameLookup(legacyDb));
  }, useNoArchiveColumn: () => {
   legacyDb = createDb();
   legacyDb.exec("CREATE TABLE rigs (id TEXT); CREATE TABLE nodes (id TEXT, rig_id TEXT); CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT, resume_token TEXT)");
   legacyDb.exec("INSERT INTO rigs VALUES ('r'); INSERT INTO nodes VALUES ('fake','r'),('old','r')");
   legacyDb.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("yyyy-live-tie", "fake", name, "highest-live");
   legacyDb.prepare("INSERT INTO sessions VALUES (?,?,?,?)").run("zzzz-archived", "old", name, "archived");
   facts = new SqliteResumeTokenFacts(legacyDb, new SqliteSessionNameLookup(legacyDb));
  }, archiveLive: () => { rigs.archiveRig(rig.id); }, addTie: () => {
   db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(node.id);
   db.prepare("INSERT INTO sessions(id,node_id,session_name,status,resume_token,created_at) SELECT 'zzzz-resume-tie',node_id,session_name,status,'highest',created_at FROM sessions WHERE id = ?").run(session.id);
  }, addLiveAndArchived: () => {
   db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(node.id);
   db.prepare("INSERT INTO sessions(id,node_id,session_name,status,resume_token,created_at) SELECT 'yyyy-live-tie',node_id,session_name,status,'highest-live',created_at FROM sessions WHERE id = ?").run(session.id);
   const oldRig = rigs.createRig("old");
   const oldNode = rigs.addNode(oldRig.id, logicalId("dev.one"), { runtime: "codex", cwd: "/old" });
   db.prepare("INSERT INTO sessions(id,node_id,session_name,status,resume_token,created_at) SELECT 'zzzz-archived',?,session_name,status,'archived',created_at FROM sessions WHERE id = ?").run(oldNode.id, session.id);
   rigs.archiveRig(oldRig.id);
  } };
 }
 it("returns nothing for a different source name", () => {
  const h = harness(); try { expect(h.facts.session("different@parity")).toBeNull(); } finally { h.close(); }
 });
 it("returns nothing if the selected session row is no longer readable", () => {
  const h = harness(); try { h.loseSelectedRow(); expect(h.facts.session(h.name)).toBeNull(); } finally { h.close(); }
 });
 it("returns nothing for missing node, context and binding facts", () => {
  const h = harness();
  try {
   expect(h.facts.node(nodeId("missing"))).toBeNull();
   expect(h.facts.claudeContext(nodeId("missing"))).toBeNull();
   expect(h.facts.binding(nodeId("missing"))).toBeNull();
  } finally { h.close(); }
 });
 it("reads only the selected node's runtime, context and binding", () => {
  const h = harness();
  try {
   expect(h.facts.node(h.node)).toEqual({ runtime: "claude-code", cwd: "/work" });
   expect(h.facts.claudeContext(h.node)).toEqual({ sessionId: "live", sessionName: h.name });
   expect(h.facts.binding(h.node)).toBeNull();
   h.setExternal();
   expect(h.facts.binding(h.node)).toEqual({ externalSessionName: "external", attachmentType: "external_cli" });
  } finally { h.close(); }
 });
 it("falls back to an archived rig when no live rig matches", () => {
  const h = harness(); try { h.archiveLive(); expect(h.facts.session(h.name)?.resumeToken).toBe("fallback"); } finally { h.close(); }
 });
 it("uses highest id without archive filtering in a legacy topology-free store", () => {
  const h = harness();
  try { h.addLiveAndArchived(); h.useLegacy(); expect(h.facts.session(h.name)?.resumeToken).toBe("archived"); } finally { h.close(); }
 });
 it("uses highest id when topology exists without an archive column", () => {
  const h = harness();
  try { h.addLiveAndArchived(); h.useNoArchiveColumn(); expect(h.facts.session(h.name)?.resumeToken).toBe("archived"); } finally { h.close(); }
 });
 it("prefers live rigs and then the highest live session id", () => {
  const h = harness();
  try {
   h.addLiveAndArchived();
   expect(after(h.facts, h.name)).toEqual({ ok: true, result: { runtime: "codex", nativeId: "highest-live", nodeCwd: "/work" } });
  } finally { h.close(); }
 });
 it("propagates a closed backend", () => {
  const h = harness(); h.close(); expect(() => after(h.facts, h.name)).toThrow();
 });
 it("reports connection identity and refuses a mismatched lookup", () => {
  const h = harness();
  try {
   if (kind === "sqlite") {
    expect(sqliteConnectionOf(h.facts).sharesConnectionWith(h.own)).toBe(true);
    expect(sqliteConnectionOf(h.facts).sharesConnectionWith({})).toBe(false);
   }
   h.mismatch();
   if (kind === "sqlite") {
    expect(sqliteConnectionOf(h.facts).sharesConnectionWith(h.own)).toBe(false);
   }
   expect(() => after(h.facts, h.name)).toThrow("resume-token discovery: session names must share the same database connection");
  } finally { h.close(); }
 });
 it("propagates a failed required query", () => {
  const h = harness(); try { h.failQuery(); expect(() => after(h.facts, h.name)).toThrow(); } finally { h.close(); }
 });
 it("falls back when the optional context query fails", () => {
  const h = harness();
  try {
   expect(after(h.facts, h.name)).toEqual({ ok: true, result: { runtime: "claude-code", nativeId: "live", nodeCwd: "/work" } });
   h.failOptional();
   expect(after(h.facts, h.name)).toEqual({ ok: true, result: { runtime: "claude-code", nativeId: "fallback", nodeCwd: "/work" } });
  } finally { h.close(); }
 });
 it("chooses the highest session id for tied creation times", () => {
  const h = harness();
  try {
   h.addTie();
   expect(after(h.facts, h.name)).toEqual({ ok: true, result: { runtime: "codex", nativeId: "highest", nodeCwd: "/work" } });
  } finally { h.close(); }
 });
});

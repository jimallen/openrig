import { describe, it, expect } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteResumeTokenFacts } from "../src/adapters/sqlite-resume-token-facts.js";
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
  sharesConnectionWith: () => true,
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
  sharesConnectionWith: () => true,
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
  const session = new SessionRegistry(db, new SqliteSessionRecords(db)).registerSession(node.id, sessionName(name));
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
   let closed = false, failedQuery = false, failedOptional = false, tied = false, mismatched = false;
   const own = {};
   const sessions = [{ id: "aaaa-resume", token: "fallback" }];
   const check = () => { if (closed || failedQuery) throw new Error("backend unavailable"); };
   const facts: ResumeTokenFacts = {
    session: () => { if (mismatched) throw new Error("resume-token discovery: session names must share the same database connection"); check(); const latest = sessions.reduce((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)) > 0 ? a : b); return { nodeId: nodeId("fake"), resumeToken: latest.token }; },
    node: () => { check(); return { runtime: tied ? "codex" : "claude-code", cwd: "/work" }; },
    claudeContext: () => { check(); if (failedOptional) throw new Error("optional read unavailable"); return { sessionId: "live", sessionName: name }; },
    binding: () => { check(); return null; },
    sharesConnectionWith: (handle) => handle === own && !mismatched,
   };
   return { facts, name, own, close: () => { closed = true; }, failQuery: () => { failedQuery = true; }, failOptional: () => { failedOptional = true; }, mismatch: () => { mismatched = true; }, addTie: () => { tied = true; sessions.push({ id: "zzzz-resume-tie", token: "highest" }); } };
  }
  const db = createFullTestDb();
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigs.createRig("parity");
  const node = rigs.addNode(rig.id, logicalId("dev.one"), { runtime: "claude-code", cwd: "/work" });
  const session = new SessionRegistry(db, new SqliteSessionRecords(db)).registerSession(node.id, sessionName(name));
  db.prepare("UPDATE sessions SET resume_token = 'fallback' WHERE id = ?").run(session.id);
  db.prepare("INSERT INTO context_usage(node_id,session_id,session_name) VALUES(?,?,?)").run(node.id, "live", name);
  let facts = new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(db));
  let other: ReturnType<typeof createFullTestDb> | undefined;
  return { get facts() { return facts; }, name, own: db, close: () => { if (db.open) db.close(); if (other?.open) other.close(); }, failQuery: () => { db.exec("ALTER TABLE sessions RENAME TO sessions_unavailable"); }, failOptional: () => { db.exec("DROP TABLE context_usage"); }, mismatch: () => { other = createFullTestDb(); facts = new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(other)); }, addTie: () => {
   db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(node.id);
   db.prepare("INSERT INTO sessions(id,node_id,session_name,status,resume_token,created_at) SELECT 'zzzz-resume-tie',node_id,session_name,status,'highest',created_at FROM sessions WHERE id = ?").run(session.id);
  } };
 }
 it("propagates a closed backend", () => {
  const h = harness(); h.close(); expect(() => after(h.facts, h.name)).toThrow();
 });
 it("reports connection identity and refuses a mismatched lookup", () => {
  const h = harness();
  try {
   expect(h.facts.sharesConnectionWith(h.own)).toBe(true);
   expect(h.facts.sharesConnectionWith({})).toBe(false);
   h.mismatch();
   expect(h.facts.sharesConnectionWith(h.own)).toBe(false);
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

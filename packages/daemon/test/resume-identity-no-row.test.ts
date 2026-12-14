// workspaces-dgrz (verify-qa2, sl1 third round): recordHookResumeIdentity reported true for a session id that names no row, though its
// write changed nothing. The write is updateResumeToken, whose contract is "whether a write actually happened"; it now reports
// whether its UPDATE changed a row, so every caller that reads the answer (the hook decision, the adoption audit) hears false for
// a row that does not exist. A re-verified, unchanged token on a real row is still a write (stamp-on-verify, OPR.0.4.3.20 FR-6).
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

import { recordHookResumeIdentity } from "./helpers/hook-identity.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
const SEAT = "dev-worker@norow";
const GEN = "33333333-3333-4333-8333-333333333333";
const NO_ROW = "01NOSUCHSESSIONROW";
const RUNTIMES = [
  { runtime: "claude-code", type: "claude_id", token: "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e0d1",
    claude: { source: "startup", currentGeneration: true, resumeLaunchFirst: true } },
  { runtime: "codex", type: "codex_id", token: "own-thread-00d1", claude: undefined },
] as const;

function fixture() {
  const db: Database.Database = createFullTestDb();
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const node = repo.addNode(repo.createRig("norow").id, mintLogicalId("dev.worker"), { runtime: "claude-code" });
  const reg = new SessionRegistry(new SqliteSessionRecords(db));
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
  return { db, node, reg, count };
}

describe("workspaces-dgrz: a resume-id write that changes no row reports false", () => {
  for (const { runtime, type, token, claude } of RUNTIMES) {
    describe(runtime, () => {
      const input = (sessionId: string, nodeId: NodeId, generation: string | null) =>
        ({ sessionId, nodeId, runtime, type, token, generation, ...(claude ? { claude } : {}) });

      it("a session id that names no row, with no generation: false, and no row appears", () => {
        const f = fixture();
        try {
          expect(recordHookResumeIdentity(f.reg.sessionRecords, input(NO_ROW, f.node.id, null))).toBe(false);
          expect(f.count()).toBe(0);
        } finally { f.db.close(); }
      });

      it("the reviewer's case: an unreadable occupant ledger and an empty sessions table: false", () => {
        const f = fixture();
        try {
          f.db.exec("DROP TABLE occupant_tenures");
          expect(recordHookResumeIdentity(f.reg.sessionRecords, input(NO_ROW, f.node.id, GEN))).toBe(false);
          expect(f.count()).toBe(0);
        } finally { f.db.close(); }
      });

      it("control: the same call on the seat's real row is true and writes the id", () => {
        const f = fixture();
        try {
          const row = f.reg.registerSession(f.node.id, mintSessionName(SEAT), "initial", GEN);
          expect(recordHookResumeIdentity(f.reg.sessionRecords, input(row.id, f.node.id, GEN))).toBe(true);
          expect((f.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(row.id) as { resume_token: string | null })
            .resume_token).toBe(token);
        } finally { f.db.close(); }
      });
    });
  }

  it("updateResumeToken: no row is false; the same token written again on a real row is still a write (stamp-on-verify)", () => {
    const f = fixture();
    try {
      expect(updateResumeToken(f.reg, NO_ROW, "claude_id", "tok-1", "hook")).toBe(false);
      const row = f.reg.registerSession(f.node.id, mintSessionName(SEAT), "initial", GEN);
      expect(updateResumeToken(f.reg, row.id, "claude_id", "tok-1", "hook")).toBe(true);
      expect(updateResumeToken(f.reg, row.id, "claude_id", "tok-1", "hook"), "an unchanged token re-verified").toBe(true);
    } finally { f.db.close(); }
  });
});

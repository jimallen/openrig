// workspaces-8ul: a seat with its own Claude home (spec claude_config_dir, `rig seat set-claude-home`) keeps its conversations only in
// that home, so the resume line OpenRig shows (rig ps's resumeCommand, a node's recovery guidance) must carry CLAUDE_CONFIG_DIR, or a
// manual resume opens the default home and cannot find the conversation. The home is the one the latest conversation was LAUNCHED with
// (sessions.claude_config_dir, the same row as the resume token), not the seat's current choice. Quoted, since it is typed into a shell.
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const CM = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1";

function seat(opts: { runtime?: string; home?: string; codeMode?: boolean } = {}) {
  const db = createFullTestDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessions = new SessionRegistry(new SqliteSessionRecords(db));
  const rig = rigRepo.createRig("r");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
    runtime: opts.runtime ?? "claude-code", cwd: "/repo",
    ...(opts.home ? { claudeConfigDir: opts.home } : {}), ...(opts.codeMode ? { codeMode: true } : {}),
  });
  const session = sessions.registerSession(node.id, mintSessionName("dev-impl@r"));
  db.prepare("UPDATE sessions SET resume_type = ?, resume_token = 'conv-1' WHERE id = ?").run(opts.runtime === "codex" ? "codex_id" : "claude_id", session.id);
  const list = () => must(inventoryOver(db).ofRig(rig.id).find((e) => e.logicalId === "dev.impl"));
  const guidance = () => must(must(inventoryOver(db).detail(rig.id, mintLogicalId("dev.impl"))).recoveryGuidance);
  return { db, rigRepo, node, list, guidance };
}

describe("workspaces-8ul: the resume line carries the seat's own Claude home", () => {
  it("rig ps's resumeCommand and the node's recovery guidance (native line and picker) export the home, quoted", () => {
    const { db, list, guidance } = seat({ home: "/home/u/.claude-seat" });
    expect(list().resumeCommand).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume 'conv-1'");
    expect(guidance().commands).toEqual([
      "CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume 'conv-1' --name='dev-impl@r'",
      "cd /repo",
      "CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume",
    ]);
    db.close();
  });

  it("a home with a space and a quote stays one shell word", () => {
    const { db, list } = seat({ home: "/home/u/it's a home" });
    expect(list().resumeCommand).toBe(`CLAUDE_CONFIG_DIR='/home/u/it'"'"'s a home' claude --resume 'conv-1'`);
    db.close();
  });

  it("with Code Mode, both variables are set", () => {
    const { db, list, guidance } = seat({ home: "/home/u/.claude-seat", codeMode: true });
    expect(list().resumeCommand).toBe(`CLAUDE_CONFIG_DIR='/home/u/.claude-seat' ${CM} claude --resume 'conv-1'`);
    expect(guidance().commands[2]).toBe(`CLAUDE_CONFIG_DIR='/home/u/.claude-seat' ${CM} claude --resume`);
    db.close();
  });

  it("the home is the one the conversation was launched with, not the seat's later choice (set-claude-home restarts nothing)", () => {
    const { db, rigRepo, node, list, guidance } = seat({ home: "/home/u/.claude-old" });
    expect(rigRepo.setNodeClaudeConfigDir(node.id, "/home/u/.claude-new")).toBe(true);
    expect(list().resumeCommand).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-old' claude --resume 'conv-1'");
    expect(guidance().commands[0]).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-old' claude --resume 'conv-1' --name='dev-impl@r'");
    db.close();
  });

  it("control: a seat on the daemon's own home exports nothing, as before", () => {
    const { db, list, guidance } = seat();
    expect(list().resumeCommand).toBe("claude --resume 'conv-1'");
    expect(guidance().commands).toEqual(["claude --resume 'conv-1' --name='dev-impl@r'", "cd /repo", "claude --resume"]);
    db.close();
  });

  it("control: a launch on the daemon's own home stays unexported after the seat later chose a home", () => {
    const { db, rigRepo, node, list } = seat();
    rigRepo.setNodeClaudeConfigDir(node.id, "/home/u/.claude-later");
    expect(list().resumeCommand).toBe("claude --resume 'conv-1'");
    db.close();
  });

  // workspaces-vf4pb.1 (CoS ruling 3): the resumed-conversation lock. The resume line follows the conversation's recorded Code Mode
  // (sessions.code_mode), never the seat's declaration: each case below declares the opposite of what was recorded.
  it("recorded ON: a conversation launched in Code Mode resumes with it, though the seat never declared it", () => {
    const { db, list, guidance } = seat({ home: "/home/u/.claude-seat" });
    db.prepare("UPDATE sessions SET code_mode = 1").run();
    expect(list().resumeCommand).toBe(`CLAUDE_CONFIG_DIR='/home/u/.claude-seat' ${CM} claude --resume 'conv-1'`);
    expect(guidance().commands[0]).toBe(`CLAUDE_CONFIG_DIR='/home/u/.claude-seat' ${CM} claude --resume 'conv-1' --name='dev-impl@r'`);
    db.close();
  });

  it("recorded OFF: a conversation launched without Code Mode resumes exactly as at base, though the seat declares it", () => {
    const { db, list, guidance } = seat({ home: "/home/u/.claude-seat", codeMode: true });
    db.prepare("UPDATE sessions SET code_mode = 0").run();
    expect(list().resumeCommand).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume 'conv-1'");
    expect(guidance().commands[0]).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume 'conv-1' --name='dev-impl@r'");
    db.close();
  });

  it("NO RECORD: a conversation with no recorded mode resumes exactly as at base, though the seat declares it", () => {
    const { db, list, guidance } = seat({ home: "/home/u/.claude-seat", codeMode: true });
    db.prepare("UPDATE sessions SET code_mode = NULL").run();
    expect(list().resumeCommand).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume 'conv-1'");
    expect(guidance().commands[0]).toBe("CLAUDE_CONFIG_DIR='/home/u/.claude-seat' claude --resume 'conv-1' --name='dev-impl@r'");
    db.close();
  });

  it("a codex seat's resume line never carries CLAUDE_CONFIG_DIR", () => {
    const { db, list } = seat({ runtime: "codex" });
    expect(list().resumeCommand).not.toContain("CLAUDE_CONFIG_DIR");
    expect(list().resumeCommand).toContain("resume 'conv-1'");
    db.close();
  });
});

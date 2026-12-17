// Readers of a running Claude conversation's own files key on the home its session was LAUNCHED with (sessions.claude_config_dir),
// not the seat's current choice: `rig seat set-claude-home` restarts nothing. And the daemon wires those readers in (startup.ts).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { seatClaudeHomeReaders } from "../src/adapters/seat-claude-home-readers.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const DAEMON = "/h/.claude";

function fixture() {
  const db = createFullTestDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const rig = rigRepo.createRig("r");
  return { db, rigRepo, registry, rig, readers: seatClaudeHomeReaders(db, DAEMON) };
}

describe("a session records the Claude home it was launched with", () => {
  it("a launch records the seat's home then; a later set-claude-home changes the seat, not the running session", () => {
    const f = fixture();
    const node = f.rigRepo.addNode(f.rig.id, mintLogicalId("dev.cel"), { runtime: "claude-code", cwd: "/w", claudeConfigDir: "/h/cel" });
    const first = f.registry.registerSession(node.id, mintSessionName("dev-cel@r"));
    expect(f.readers.launchedHomeOfSession(first.id)).toBe("/h/cel");
    f.rigRepo.setNodeClaudeConfigDir(node.id, null);
    expect(f.readers.homeOfSession(first.id), "the running process is still on the home it started on").toBe("/h/cel");
    expect(f.readers.homeOfRunningNode(node.id)).toBe("/h/cel");
    const next = f.registry.registerSession(node.id, mintSessionName("dev-cel@r"));
    expect(f.readers.launchedHomeOfSession(next.id), "the next launch is on the daemon's own").toBeNull();
    expect(f.readers.homeOfRunningNode(node.id)).toBe(DAEMON);
    f.db.close();
  });

  it("a handover successor OpenRig launched records the home; a session the person started and OpenRig claimed records none", () => {
    const f = fixture();
    const node = f.rigRepo.addNode(f.rig.id, mintLogicalId("dev.cel"), { runtime: "claude-code", cwd: "/w", claudeConfigDir: "/h/cel" });
    expect(f.readers.launchedHomeOfSession(f.registry.registerClaimedSession(node.id, "dev-cel@r", "handover", null, "launched").id)).toBe("/h/cel");
    expect(f.readers.launchedHomeOfSession(f.registry.registerClaimedSession(node.id, "dev-cel@r", "adopt", null, "claimed").id)).toBeNull();
    f.db.close();
  });

  it("a session launched on the daemon's own home reads as that home (no recorded home is the daemon's, never another seat's)", () => {
    const f = fixture();
    const plain = f.rigRepo.addNode(f.rig.id, mintLogicalId("dev.plain"), { runtime: "claude-code", cwd: "/w" });
    const session = f.registry.registerSession(plain.id, mintSessionName("dev-plain@r"));
    expect(f.readers.launchedHomeOfSession(session.id)).toBeNull();
    expect(f.readers.homeOfSession(session.id)).toBe(DAEMON);
    expect(f.readers.homeOfSession("no-such-session")).toBe(DAEMON);
    f.db.close();
  });

  it("names the daemon's home for a seat with no session, and every launched or chosen home's projects/ once", () => {
    const f = fixture();
    const a = f.rigRepo.addNode(f.rig.id, mintLogicalId("dev.a"), { runtime: "claude-code", cwd: "/w", claudeConfigDir: "/h/a" });
    f.registry.registerSession(a.id, mintSessionName("dev-a@r"));
    f.rigRepo.setNodeClaudeConfigDir(a.id, "/h/b");
    f.rigRepo.addNode(f.rig.id, mintLogicalId("dev.c"), { runtime: "claude-code", cwd: "/w", claudeConfigDir: "/h/a" });
    expect(f.readers.homeOfRunningNode(f.rigRepo.addNode(f.rig.id, mintLogicalId("dev.n"), { runtime: "claude-code", cwd: "/w" }).id)).toBe(DAEMON);
    expect(f.readers.homeOfRunningNode(undefined)).toBe(DAEMON);
    expect(f.readers.seatProjectsRoots()).toEqual([path.join("/h/a", "projects"), path.join("/h/b", "projects")]);
    f.db.close();
  });
});

// The daemon's own wiring, read from its source (as provider-c4-reactive-tap-census.test.ts does): each reader of a seat's Claude files
// goes through the launched-home readers, and the per-home login read selects that home.
describe("startup wires each reader of a seat's Claude files to the seat's launched home", () => {
  const startup = readFileSync(path.join(import.meta.dirname, "../src/startup.ts"), "utf8");
  it.each([
    // workspaces-oqgv: the daemon's own selection is named once, since the protected paths list it too, beside the default
    // ~/.claude it falls back to (N5: the default is protected even when CLAUDE_CONFIG_DIR names another home).
    ["the daemon's home", "const daemonHome = os.homedir();"],
    ["the default Claude home", "const defaultClaudeHome = nodePath.join(daemonHome, \".claude\");"],
    ["the daemon's own selection", "const daemonClaudeHome = process.env[\"CLAUDE_CONFIG_DIR\"] ?? defaultClaudeHome;"],
    ["the readers, over the daemon's own selection", "seatClaudeHomeReaders(db, daemonClaudeHome)"],
    ["the self-report rung's sessions/ dir", "nodePath.join(seatClaudeHomes.homeOfRunningNode(seatNodeId), \"sessions\")"],
    ["the continuity transcript lookup", "const claudeRoot = seatClaudeHomes.homeOfSession(sessionId);"],
    ["the shutdown capture and resume probe", "seatClaudeConfigDir: (session) => seatClaudeHomes.launchedHomeOfSession(session.sessionId)"],
    ["rig ask's session search", "seatClaudeProjectsRoots: () => seatClaudeHomes.seatProjectsRoots()"],
    // workspaces-ilu0 slice 2: the native-Claude flag and the identity reader behind the usage windows are handed the real host, never an empty one.
    ["the native-Claude flag's host", "const nativeClaudeEnabled = nativeClaudeFlag(openSettingsStore(), hostEnvironment, settingsFileSignature);"],
    ["the usage windows' auth identity reader's host", "readIdentity: claudeAuthStatusReader(nodeRunClaudeAuthStatus, hostEnvironment, nodeClaudeExecutableFiles, { launchPath: process.env[\"PATH\"], home: daemonHome, claudeConfigDir: process.env[\"CLAUDE_CONFIG_DIR\"], clock: systemClock }),"],
    ["the per-home login read","readClaudeHomeIdentity: (home: string) => claudeAuthStatusReader(nodeRunClaudeAuthStatus, hostEnvironment, nodeClaudeExecutableFiles, { launchPath: process.env[\"PATH\"], home: daemonHome, claudeConfigDir: home, clock: systemClock })()"],
  ])("%s", (_label, wiring) => {
    expect(startup).toContain(wiring);
  });
  // The lines above hold only if nothing beside them selects another home: the readers are built once, and each name is bound once.
  it.each([
    ["the readers are built once", /\bseatClaudeHomeReaders\(/g],
    ["the daemon's own selection is bound once", /\b(?:const|let|var)\s+daemonClaudeHome\b/g],
    ["the default Claude home is bound once", /\b(?:const|let|var)\s+defaultClaudeHome\b/g],
  ])("%s", (_label, site) => {
    expect(startup.match(site)?.length).toBe(1);
  });
});

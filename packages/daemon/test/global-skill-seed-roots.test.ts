import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createDaemon } from "../src/startup.js";
import { PluginVendorService, globalSkillSeedRoots } from "../src/domain/plugin-vendor-service.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import { SqliteClaudeManagedLaunchStore, nodeClaudeManagedLaunchFiles } from "../src/adapters/sqlite-claude-managed-launch.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { createFullTestDb } from "./helpers/test-app.js";

// workspaces-vj3vg: OpenRig's global skill seeds (the openrig-core router openrig-skills, refocusing, and the rigs guide)
// must reach every Claude home a seat launches with, not only the user's default ~/.claude. A seat on its own
// claude_config_dir (Code Mode needs one) reads its user skills from <that home>/skills.
const SEEDS = ["openrig-skills", "refocusing", "rigs"] as const;
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(os.tmpdir(), "vj3vg-seed-"));
  roots.push(root);
  vi.stubEnv("OPENRIG_HOME", join(root, "openrig"));
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  vi.spyOn(os, "homedir").mockReturnValue(root);
  vi.spyOn(PluginVendorService.prototype, "attemptAutoFetch").mockResolvedValue();
  return root;
}

function seeded(home: string): string[] {
  return SEEDS.filter((skill) => existsSync(join(home, "skills", skill, "SKILL.md")));
}

describe("global skill seeds reach every Claude home a seat launches with (workspaces-vj3vg)", () => {
  it("control: the user's default Claude home gets every seed", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { db } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      expect(seeded(join(root, ".claude"))).toEqual([...SEEDS]);
    } finally { db.close(); }
  });

  it("the daemon's own selected Claude home (CLAUDE_CONFIG_DIR) gets every seed", async () => {
    const root = fixture();
    const daemonHome = join(root, "claude-daemon");
    mkdirSync(daemonHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", daemonHome);
    const { db } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      expect(seeded(daemonHome)).toEqual([...SEEDS]);
    } finally { db.close(); }
  });

  it("a seat's own claude_config_dir, known at daemon start, gets every seed", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const dbPath = join(root, "openrig.sqlite");
    const first = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    first.db.close();
    const seatHome = join(root, "claude-seat");
    mkdirSync(seatHome);
    const raw = new Database(dbPath);
    raw.prepare("INSERT INTO rigs (id, name) VALUES ('rig-vj3vg', 'vj3vg')").run();
    raw.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-vj3vg', 'rig-vj3vg', 'build.impl', 'claude-code', ?)").run(seatHome);
    const seatRows = raw.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE claude_config_dir IS NOT NULL").all();
    raw.close();
    expect(seatRows).toEqual([{ dir: seatHome }]);
    const { db } = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    try {
      expect(readFileSync(join(root, ".claude", "skills", "openrig-skills", "SKILL.md"), "utf8")).toContain("openrig-skills");
      expect(seeded(seatHome)).toEqual([...SEEDS]);
    } finally { db.close(); }
  });

  it("a seat whose own home is set after daemon start gets every seed at its launch (the adapter seam the launch and restore use)", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { db, deps } = await createDaemon({ dbPath: join(root, "openrig.sqlite"), tmuxExec: () => Promise.resolve("") });
    try {
      const seatHome = join(root, "claude-seat-late");
      mkdirSync(seatHome);
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-late', 'late')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-late', 'rig-late', 'build.impl', 'claude-code', ?)").run(seatHome);
      const adapter = deps.runtimeAdapters?.["claude-code"];
      if (!(adapter instanceof ClaudeCodeAdapter)) throw new Error("the daemon's claude-code adapter is not a ClaudeCodeAdapter");
      expect(seeded(seatHome)).toEqual([]);
      expect(adapter.ensureGlobalSkillSeeds({ nodeId: mintNodeId("node-late") })).toEqual([]);
      expect(seeded(seatHome)).toEqual([...SEEDS]);
      // A seat without a home of its own is left to daemon start: nothing is written for it.
      expect(adapter.ensureGlobalSkillSeeds({ nodeId: mintNodeId("node-none") })).toEqual([]);
    } finally { db.close(); }
  });

  it("the o9o.17 guards hold in a seat home: an unversioned copy and a link are left alone, a linked home is refused", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const dbPath = join(root, "openrig.sqlite");
    const first = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    first.db.close();
    const ownedHome = join(root, "claude-owned");
    mkdirSync(join(ownedHome, "skills", "openrig-skills"), { recursive: true });
    writeFileSync(join(ownedHome, "skills", "openrig-skills", "SKILL.md"), "the owner's own copy\n");
    const canon = join(root, "canon-refocusing");
    mkdirSync(canon);
    writeFileSync(join(canon, "SKILL.md"), "a shared canon\n");
    symlinkSync(canon, join(ownedHome, "skills", "refocusing"));
    const realHome = join(root, "claude-real");
    mkdirSync(realHome);
    const linkedHome = join(root, "claude-linked");
    symlinkSync(realHome, linkedHome);
    const raw = new Database(dbPath);
    raw.prepare("INSERT INTO rigs (id, name) VALUES ('rig-g', 'g')").run();
    raw.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-owned', 'rig-g', 'a.one', 'claude-code', ?)").run(ownedHome);
    raw.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-linked', 'rig-g', 'a.two', 'claude-code', ?)").run(linkedHome);
    raw.close();
    const { db } = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    try {
      expect(readFileSync(join(ownedHome, "skills", "openrig-skills", "SKILL.md"), "utf8")).toBe("the owner's own copy\n");
      expect(readFileSync(join(canon, "SKILL.md"), "utf8")).toBe("a shared canon\n");
      expect(seeded(ownedHome)).toEqual(["openrig-skills", "refocusing", "rigs"]);
      expect(existsSync(join(ownedHome, "skills", "rigs", ".openrig-vendor-version"))).toBe(true);
      expect(existsSync(join(realHome, "skills"))).toBe(false);
    } finally { db.close(); }
  });

  // review-273 F1: the guard walks from a trusted root (the user's home, else the filesystem root), so a linked Claude home
  // or a linked ancestor of one is refused, not written through. The user's default home is the in-row control.
  it("F1: a daemon home (CLAUDE_CONFIG_DIR) that is a link is not written through; the default home still gets every seed", async () => {
    const root = fixture();
    const realHome = join(root, "claude-daemon-real");
    mkdirSync(realHome);
    const linkedHome = join(root, "claude-daemon-link");
    symlinkSync(realHome, linkedHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", linkedHome);
    const errors: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    const { db } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      expect(existsSync(join(realHome, "skills"))).toBe(false);
      expect(seeded(join(root, ".claude"))).toEqual([...SEEDS]);
      // The refusal is not silent: the daemon log names the link, once per seed it refused.
      expect(errors.filter((line) => line.includes(`${linkedHome} is a symlink`))).toHaveLength(SEEDS.length);
    } finally { errorSpy.mockRestore(); db.close(); }
  });

  it("F1: a seat home under a linked parent, set after daemon start, is not written through at its launch", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { db, deps } = await createDaemon({ dbPath: join(root, "openrig.sqlite"), tmuxExec: () => Promise.resolve("") });
    try {
      const realSeat = join(root, "real-parent", "seat");
      mkdirSync(realSeat, { recursive: true });
      symlinkSync(join(root, "real-parent"), join(root, "linked-parent"));
      const plainSeat = join(root, "plain-parent", "seat");
      mkdirSync(plainSeat, { recursive: true });
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-f1', 'f1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-linked', 'rig-f1', 'build.impl', 'claude-code', ?)").run(join(root, "linked-parent", "seat"));
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-plain', 'rig-f1', 'build.qa', 'claude-code', ?)").run(plainSeat);
      const adapter = deps.runtimeAdapters?.["claude-code"];
      if (!(adapter instanceof ClaudeCodeAdapter)) throw new Error("the daemon's claude-code adapter is not a ClaudeCodeAdapter");
      const linkedWarnings = adapter.ensureGlobalSkillSeeds({ nodeId: mintNodeId("node-linked") });
      expect(existsSync(join(realSeat, "skills"))).toBe(false);
      // The launch is told, naming the link, once per seed it refused.
      expect(linkedWarnings.filter((line) => line.includes(`${join(root, "linked-parent")} is a symlink`))).toHaveLength(SEEDS.length);
      expect(adapter.ensureGlobalSkillSeeds({ nodeId: mintNodeId("node-plain") })).toEqual([]);
      expect(seeded(plainSeat)).toEqual([...SEEDS]);
    } finally { db.close(); }
  });
});

describe("globalSkillSeedRoots (workspaces-vj3vg)", () => {
  it("lists the default roots, the daemon home and each seat home once each, in that order", () => {
    expect(globalSkillSeedRoots({ userHome: "/u", daemonClaudeHome: "/d", seatClaudeHomes: ["/s/a", "/s/b/", "/s/a"] })).toEqual([
      { dir: "/u/.claude/skills", guardedFrom: "/u" }, { dir: "/u/.agents/skills", guardedFrom: "/u" }, { dir: "/d/skills", guardedFrom: "/" },
      { dir: "/s/a/skills", guardedFrom: "/" }, { dir: "/s/b/skills", guardedFrom: "/" },
    ]);
  });

  it("a home that is the daemon's and a seat's own is seeded once, under the seat home's anchor", () => {
    expect(globalSkillSeedRoots({ userHome: "/u", daemonClaudeHome: "/u/.claude", seatClaudeHomes: ["/u/.claude", "/h/seat"] })).toEqual([
      { dir: "/u/.claude/skills", guardedFrom: "/u" }, { dir: "/u/.agents/skills", guardedFrom: "/u" }, { dir: "/h/seat/skills", guardedFrom: "/" },
    ]);
  });
});

describe("the launch and restore paths seed a seat's own Claude home (workspaces-vj3vg)", () => {
  const SEAT = mintSessionName("build-impl@openrig");
  function mockTmux() {
    return mockShellCommand(tmuxStub({
      sendText: vi.fn<(session: string, text: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const })),
      hasSession: vi.fn(() => Promise.resolve(true)),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      sendKeys: vi.fn<(session: string, keys: string[]) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const })),
    }));
  }
  class SeatHomed extends ClaudeManagedLaunch {
    private readonly home: string | null;
    constructor(home: string | null) {
      super(new SqliteClaudeManagedLaunchStore(createFullTestDb()), nodeClaudeManagedLaunchFiles, {}, {}, () => [], createNodeCliProbe());
      this.home = home;
    }
    override boundCwd(): string { return "/project"; }
    override seatConfigDir(): string | null { return this.home; }
    override knownSeatHomes(): string[] { return []; }
    override configPaths(): { configDir: string; statePath: string } { return { configDir: this.home ?? "/fixture", statePath: "/fixture/.claude.json" }; }
    override prepare() {
      return Promise.resolve({ assertCurrent: () => { return; }, configDir: this.home ?? "/fixture", executable: "/opt/claude.exe",
        command: (args: readonly string[]) => `claude ${args.join(" ")}` });
    }
  }
  const memFs = (): ClaudeAdapterFsOps => {
    const files: Map<string, string> = new Map();
    return {
      readFile: (p: string) => { const v = files.get(p); if (v === undefined) throw new Error(`not found: ${p}`); return v; },
      writeFile: (p: string, c: string) => { files.set(p, c); },
      rewriteGuarded: (p, _policy, mutate) => { const next = mutate(files.get(p) ?? null); if (next !== null) files.set(p, next); return { ok: true, written: next !== null, path: p }; },
      exists: (p: string) => files.has(p), lstat: (p: string) => files.has(p) ? "file" : null,
      mkdirp: () => { return; }, copyFile: () => { return; }, listFiles: () => [], homedir: "/home/u",
    };
  };
  const binding = (extra: Partial<NodeBinding> = {}): NodeBinding => ({
    id: "b1", nodeId: mintNodeId("n1"), tmuxSession: SEAT, tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/project", ...extra,
  });
  const launch = async (home: string | null, extra: Partial<NodeBinding>, opts: { resumeToken?: string } = {}) => {
    const seeds: string[] = [];
    const adapter = new ClaudeCodeAdapter({ tmux: mockTmux(), fsOps: memFs(), sleep: () => Promise.resolve(), sessionIdFactory: () => "sess-1",
      claudeManagedLaunch: new SeatHomed(home), seedGlobalSkills: (claudeHome) => { seeds.push(claudeHome); return []; } });
    const result = await adapter.launchHarness(binding(extra), { name: SEAT, ...opts });
    expect(result.ok ? "launched" : result.error).toBe("launched");
    return seeds;
  };

  it("a fresh, a resumed and a managed launch of a seat on its own home seed that home", async () => {
    expect(await launch("/seat-home", {})).toEqual(["/seat-home"]);
    expect(await launch("/seat-home", {}, { resumeToken: "tok-1" })).toEqual(["/seat-home"]);
    expect(await launch("/seat-home", { permissionMode: "bypassPermissions" })).toEqual(["/seat-home"]);
  });

  it("control: a seat without a home of its own seeds nothing at launch (daemon start seeds the homes it runs on)", async () => {
    expect(await launch(null, {})).toEqual([]);
  });

  it("a seeding that throws is logged and the launch goes ahead", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => { return; });
    const tmux = mockTmux();
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: memFs(), sleep: () => Promise.resolve(), sessionIdFactory: () => "sess-1",
      claudeManagedLaunch: new SeatHomed("/seat-home"), seedGlobalSkills: () => { throw new Error("disk full"); } });
    const result = await adapter.launchHarness(binding(), { name: SEAT });
    expect(result.ok ? "launched" : result.error).toBe("launched");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("global skills: not seeded into /seat-home: disk full"));
  });

  it.each([[undefined], [true]])("a restore seeds the seat's own home whatever code_mode says (codeMode=%s)", async (codeMode) => {
    const asked: unknown[] = [];
    await new ClaudeResumeAdapter(mockTmux(), { settleMs: 1, prepareGlobalSkills: (b) => { asked.push(b); return []; } })
      .resume(SEAT, "claude_id", "tok-1", "/repo", undefined, undefined, undefined, mintNodeId("node-7"), undefined, undefined, undefined, undefined, undefined, undefined, codeMode);
    expect(asked).toEqual([{ nodeId: "node-7" }]);
  });
});

it("the test setup never hands an in-process daemon the runner's own Claude home (workspaces-vj3vg)", () => {
  expect(process.env["CLAUDE_CONFIG_DIR"]).toBeUndefined();
});

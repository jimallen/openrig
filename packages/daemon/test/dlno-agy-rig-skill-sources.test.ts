import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps } from "../src/adapters/agy-runtime-adapter.js";
import { agySkillSourceLookup } from "../src/adapters/agy-skill-source-lookup.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId } from "../src/domain/logical-id.js";
import { agySeatPaths } from "../src/adapters/agy-protocol.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { isRigSkillSourcesError, resolveRigSkillSourceDirs, resolveSeatRigSkillSources, rigSkillSourcesErrors } from "../src/domain/rig-skill-sources.js";
import { readTrustedSeatSpec } from "../src/domain/seat-mcp-servers.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makeRealAgyFsOps(): AgyAdapterFsOps {
  const listFiles = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string, pre: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name), path.join(pre, e.name));
        else out.push(pre ? path.join(pre, e.name) : e.name);
      }
    };
    walk(dir, "");
    return out;
  };
  const lstat = (p: string): "file" | "directory" | "symlink" | "other" | null => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
  return {
    readFile: (p) => fs.readFileSync(p, "utf8"),
    readFileBytes: (p) => fs.readFileSync(p),
    writeFile: (p, c) => { fs.writeFileSync(p, c, "utf8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    readdir: (d) => fs.readdirSync(d),
    listFiles,
    removeFile: (p) => { fs.unlinkSync(p); },
    removeEmptyDir: (p) => {
      try {
        fs.rmdirSync(p);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOTEMPTY") return false;
        throw err;
      }
    },
    realpath: (p) => fs.realpathSync(p),
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, m) => { fs.chmodSync(p, m); },
    lstat,
    mkdir0700: (p) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p, c, mode = 0o600) => {
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      fs.writeFileSync(p, c, { mode });
      fs.chmodSync(p, mode);
    },
    writeFileBytesAtomic: (p, c, mode = 0o600) => {
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      fs.writeFileSync(p, c, { mode });
      fs.chmodSync(p, mode);
    },
    guardedRead: nodeGuardedReadOps,
  };
}

function makeFakeTmux(): { tmux: TmuxAdapter; sendShellCommand: ReturnType<typeof vi.fn> } {
  const readyPane = "? for shortcuts   auto · Gemini 4 Neon · high";
  const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
  const tmux = stubOf<TmuxAdapter>({
    hostKind: "tmux",
    sendShellCommand,
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("agy")),
    capturePaneContent: vi.fn(() => Promise.resolve(readyPane)),
    getPanePid: vi.fn(() => Promise.resolve(4242)),
  });
  return { tmux, sendShellCommand };
}

function seedAgyDaemonHome(root: string): string {
  const daemonHome = path.join(root, "daemon-home");
  fs.mkdirSync(path.join(daemonHome, ".gemini", "antigravity"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(daemonHome, ".gemini", "config", "skills", "ambient-personal-skill"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(daemonHome, ".gemini", "config", "skills", "ambient-personal-skill", "SKILL.md"), "# Ambient Personal\n");
  fs.writeFileSync(path.join(daemonHome, ".gemini", "antigravity", "mcp_config.json"), "{}");
  return daemonHome;
}

function buildReleaseFixture(opts: { skillSourcesYaml?: string; symlinkEscape?: boolean } = {}) {
  const root = makeTempDir("dlno5-f1-");
  const releaseDir = path.join(root, "release");
  const rigDir = path.join(releaseDir, "rigs", "jims-team");
  const agentDir = path.join(releaseDir, "agents", "engineer");
  const skillsDir = path.join(releaseDir, "skills");
  const seatCwd = path.join(root, "project", ".workspaces", "build-impl");
  const stateRoot = path.join(root, "openrig-state", "agy");
  const daemonHome = seedAgyDaemonHome(root);

  fs.mkdirSync(rigDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(skillsDir, "house-doctrine"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(skillsDir, "lessons"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(seatCwd, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });

  fs.writeFileSync(path.join(skillsDir, "house-doctrine", "SKILL.md"), "# House Doctrine\nCanonical team doctrine.\n");
  fs.writeFileSync(path.join(skillsDir, "lessons", "SKILL.md"), "# Lessons\nShared team lessons.\n");
  if (opts.symlinkEscape) {
    const outsideDir = path.join(root, "outside-secret");
    fs.mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(outsideDir, "SKILL.md"), "# Outside secret\n");
    fs.symlinkSync(outsideDir, path.join(skillsDir, "escaped-skill"));
  }

  const rigYamlPath = path.join(rigDir, "rig.yaml");
  const skillSourcesBlock = opts.skillSourcesYaml ?? 'skill_sources:\n  - "../../skills"\n';
  fs.writeFileSync(
    rigYamlPath,
    `version: "0.2"
name: jims-team
${skillSourcesBlock}pods:
  - id: build
    label: Build
    members:
      - id: impl
        agent_ref: "local:../../agents/engineer"
        runtime: agy
        profile: default
        cwd: "."
    edges: []
edges: []
`,
  );

  const db = createFullTestDb();
  const { repository: rigRepo } = composeRigRepository(db);
  const rig = rigRepo.createRig("proj");
  rigRepo.setRigSpecSource(rig.id, rigYamlPath);
  const node = rigRepo.addNode(rig.id, logicalId("build.impl"), { runtime: "agy", cwd: seatCwd });
  const nodeId = node.id;
  const sessionName = mintSessionName("build-impl@proj");
  new SqliteSessionRecords(db).registerSession(nodeId, sessionName, { kind: "fresh" });

  return { root, releaseDir, rigDir, rigYamlPath, skillsDir, seatCwd, stateRoot, daemonHome, db, rigRepo, nodeId, sessionName };
}

describe("workspaces-dlno.5 F1: rig.yaml skill_sources declaration and agy default launch", () => {
  it("RigSpecSchema accepts and normalizes top-level skill_sources, and rejects invalid entries", () => {
    const base = {
      version: "0.2",
      name: "jims-team",
      pods: [
        {
          id: "build",
          label: "Build",
          members: [
            { id: "impl", agent_ref: "local:../../agents/engineer", runtime: "agy", profile: "default", cwd: "." },
          ],
          edges: [],
        },
      ],
      edges: [],
    };

    const valid = RigSpecSchema.validate({ ...base, skill_sources: ["../../skills"] });
    expect(valid.valid, JSON.stringify(valid.errors)).toBe(true);
    expect(RigSpecSchema.normalize({ ...base, skill_sources: ["../../skills"] }).skillSources).toEqual(["../../skills"]);
    expect(RigSpecSchema.normalize(base).skillSources).toBeUndefined();

    expect(RigSpecSchema.validate({ ...base, skill_sources: "../../skills" }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: [""] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: [" ../../skills"] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: ["../../skills\n"] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: ["../../skills", "../../skills"] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: ["/abs/../etc"] }).valid).toBe(false);
    // F1a: absolute skill_sources entries are refused outright in schema (even without "..")
    expect(RigSpecSchema.validate({ ...base, skill_sources: ["/any/dir"] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: ["/home/op/.gemini/config/skills"] }).valid).toBe(false);
    expect(RigSpecSchema.validate({ ...base, skill_sources: ["C:\\skills"] }).valid).toBe(false);
  });

  it("resolveRigSkillSourceDirs confines relative paths to specTreeRoot and refuses escapes and absolute paths (F1a)", () => {
    const root = makeTempDir("dlno5-f1-confine-");
    const releaseDir = path.join(root, "release");
    const rigDir = path.join(releaseDir, "rigs", "jims-team");
    const skillsDir = path.join(releaseDir, "skills");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(rigDir, { recursive: true });
    fs.mkdirSync(path.join(releaseDir, "agents"), { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(releaseDir, "link-out"));

    const fsOps = { exists: (p: string) => fs.existsSync(p), realpath: (p: string) => fs.realpathSync(p) };

    const ok = resolveRigSkillSourceDirs(["../../skills"], rigDir, fsOps);
    expect(ok).toEqual({ ok: true, sources: [{ sourceRoot: skillsDir }] });

    const escapeLexical = resolveRigSkillSourceDirs(["../../../outside"], rigDir, fsOps);
    expect(escapeLexical.ok).toBe(false);
    if (!escapeLexical.ok) expect(escapeLexical.error).toContain("outside spec tree root");

    const escapeSymlink = resolveRigSkillSourceDirs(["../../link-out"], rigDir, fsOps);
    expect(escapeSymlink.ok).toBe(false);
    if (!escapeSymlink.ok) expect(escapeSymlink.error).toContain("outside spec tree root");

    // F1a: absolute entries are refused outright even when pointing to an existing dir (outside OR inside specTreeRoot)
    const absOutside = resolveRigSkillSourceDirs([outsideDir], rigDir, fsOps);
    expect(absOutside.ok).toBe(false);
    if (!absOutside.ok) expect(absOutside.error).toMatch(/absolute/i);

    const absInside = resolveRigSkillSourceDirs([skillsDir], rigDir, fsOps);
    expect(absInside.ok).toBe(false);
    if (!absInside.ok) expect(absInside.error).toMatch(/absolute/i);
  });

  it("N1: every error rigSkillSourcesErrors produces is recognised as a skill_sources error, and no other schema error is", () => {
    const bad: unknown[] = ["x", Array.from({ length: 1000 }, () => "a"), [1], [""], [" a"], ["a\u0001"], ["a".repeat(5000)], ["/abs"], ["a", "a"], ["../x/../y"]];
    const produced = bad.flatMap((raw) => rigSkillSourcesErrors(raw));
    expect(produced.length).toBeGreaterThan(0);
    expect(produced.filter((e) => !isRigSkillSourcesError(e))).toEqual([]);
    const other = RigSpecSchema.validate({ version: "0.2", name: "r", pods: "nope" });
    expect(other.valid).toBe(false);
    if (!other.valid) {
      expect(other.errors.length).toBeGreaterThan(0);
      expect(other.errors.filter((e) => isRigSkillSourcesError(e))).toEqual([]);
    }
  });

  it("F1a end-to-end: rig.yaml declaring an absolute skill_sources path (e.g. ambient ~/.gemini/config/skills) is refused in preflight and launch and never copied", async () => {
    const f = buildReleaseFixture();
    try {
      const ambientSkillsDir = path.join(f.daemonHome, ".gemini", "config", "skills");
      const rigYaml = fs.readFileSync(f.rigYamlPath, "utf8").replace('"../../skills"', JSON.stringify(ambientSkillsDir));
      fs.writeFileSync(f.rigYamlPath, rigYaml, "utf8");

      const lookup = agySkillSourceLookup(f.db, f.rigRepo, {
        trustedSpecRoots: () => [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
        envSources: [],
      });
      const { tmux, sendShellCommand } = makeFakeTmux();
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: makeRealAgyFsOps(),
        stateRoot: f.stateRoot,
        statusHookPath: "/nonexistent/hook.mjs",
        daemonHome: f.daemonHome,
        platform: "linux",
        explicitSkillSources: lookup,
        sleep: () => Promise.resolve(),
        readinessPollMs: 1,
        readinessAttempts: 2,
      });

      const preflight = adapter.preflightFreshLaunch(
        { nodeId: f.nodeId, tmuxSession: f.sessionName, cwd: f.seatCwd },
        { name: f.sessionName },
      );
      expect(preflight.ok).toBe(false);
      // N1: refused because the schema's own skill_sources error was read, not degraded to a warning with env sources.
      if (!preflight.ok) expect(preflight.error).toMatch(/Refused: .*skill_sources\[0\]: .*absolute/);

      const launched = await adapter.launchHarness(
        {
          id: "b-1",
          nodeId: f.nodeId,
          attachmentType: "tmux",
          tmuxSession: f.sessionName,
          tmuxWindow: null,
          tmuxPane: "%1",
          updatedAt: timeTextOf(""),
          cwd: f.seatCwd,
        },
        { name: f.sessionName },
      );
      expect(launched.ok).toBe(false);
      expect(sendShellCommand).not.toHaveBeenCalled();

      const resume = new AgyResumeAdapter(
        tmux,
        makeRealAgyFsOps(),
        { stateRoot: f.stateRoot, statusHookPath: "/nonexistent/hook.mjs" },
        {
          daemonHome: f.daemonHome,
          platform: "linux",
          explicitSkillSources: lookup,
          sleep: () => Promise.resolve(),
          pollMs: 1,
          maxWaitMs: 50,
        },
      );
      const resumed = await resume.resume(
        f.sessionName,
        "agy_id",
        "11111111-2222-4333-8444-555555555555",
        f.seatCwd,
        "floor",
      );
      expect(resumed.ok).toBe(false);
      expect(sendShellCommand).not.toHaveBeenCalled();

      const seat = agySeatPaths(f.stateRoot, f.sessionName);
      expect(fs.existsSync(path.join(seat.skillsDir, "ambient-personal-skill", "SKILL.md"))).toBe(false);
    } finally {
      f.db.close();
    }
  });

  it("default agy launch with zero OPENRIG_AGY_SKILL_SOURCES delivers house-doctrine from rig.yaml skill_sources (and excludes ambient skills)", async () => {
    const f = buildReleaseFixture();
    try {
      const lookup = agySkillSourceLookup(f.db, f.rigRepo, {
        trustedSpecRoots: () => [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
        envSources: [],
      });
      const { tmux } = makeFakeTmux();
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: makeRealAgyFsOps(),
        stateRoot: f.stateRoot,
        statusHookPath: "/nonexistent/hook.mjs",
        daemonHome: f.daemonHome,
        platform: "linux",
        explicitSkillSources: lookup,
        sleep: () => Promise.resolve(),
        readinessPollMs: 1,
        readinessAttempts: 2,
      });

      const binding: NodeBinding = {
        id: "b-1",
        nodeId: f.nodeId,
        attachmentType: "tmux",
        tmuxSession: f.sessionName,
        tmuxWindow: null,
        tmuxPane: "%1",
        updatedAt: timeTextOf(""),
        cwd: f.seatCwd,
      };

      const preflight = adapter.preflightFreshLaunch(
        { nodeId: f.nodeId, tmuxSession: f.sessionName, cwd: f.seatCwd },
        { name: f.sessionName },
      );
      expect(preflight).toEqual({ ok: true });

      const launched = await adapter.launchHarness(binding, { name: f.sessionName });
      expect(launched.ok, JSON.stringify(launched)).toBe(true);

      const seat = agySeatPaths(f.stateRoot, f.sessionName);
      const houseDoctrinePath = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
      const lessonsPath = path.join(seat.skillsDir, "lessons", "SKILL.md");
      const ambientSkillPath = path.join(seat.skillsDir, "ambient-personal-skill", "SKILL.md");
      expect(fs.existsSync(houseDoctrinePath)).toBe(true);
      expect(fs.readFileSync(houseDoctrinePath, "utf8")).toContain("Canonical team doctrine.");
      expect(fs.existsSync(lessonsPath)).toBe(true);
      expect(fs.existsSync(ambientSkillPath)).toBe(false);
    } finally {
      f.db.close();
    }
  });

  it("agy resume also projects house-doctrine from rig.yaml skill_sources with zero env vars", async () => {
    const f = buildReleaseFixture();
    try {
      const lookup = agySkillSourceLookup(f.db, f.rigRepo, {
        trustedSpecRoots: () => [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
        envSources: [],
      });
      const { tmux } = makeFakeTmux();
      const resume = new AgyResumeAdapter(
        tmux,
        makeRealAgyFsOps(),
        { stateRoot: f.stateRoot, statusHookPath: "/nonexistent/hook.mjs" },
        {
          daemonHome: f.daemonHome,
          platform: "linux",
          explicitSkillSources: lookup,
          sleep: () => Promise.resolve(),
          pollMs: 1,
          maxWaitMs: 50,
        },
      );

      const resumed = await resume.resume(
        f.sessionName,
        "agy_id",
        "11111111-2222-4333-8444-555555555555",
        f.seatCwd,
        "floor",
      );
      expect(resumed.ok, JSON.stringify(resumed)).toBe(true);

      const seat = agySeatPaths(f.stateRoot, f.sessionName);
      expect(fs.existsSync(path.join(seat.skillsDir, "house-doctrine", "SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(seat.skillsDir, "ambient-personal-skill", "SKILL.md"))).toBe(false);
    } finally {
      f.db.close();
    }
  });

  it("unset skill_sources in rig.yaml keeps today (projects zero skills)", async () => {
    const f = buildReleaseFixture({ skillSourcesYaml: "" });
    try {
      const lookup = agySkillSourceLookup(f.db, f.rigRepo, {
        trustedSpecRoots: () => [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
        envSources: [],
      });
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeFakeTmux().tmux,
        fsOps: makeRealAgyFsOps(),
        stateRoot: f.stateRoot,
        statusHookPath: "/nonexistent/hook.mjs",
        daemonHome: f.daemonHome,
        platform: "linux",
        explicitSkillSources: lookup,
        sleep: () => Promise.resolve(),
        readinessPollMs: 1,
        readinessAttempts: 2,
      });

      const launched = await adapter.launchHarness(
        {
          id: "b-1",
          nodeId: f.nodeId,
          attachmentType: "tmux",
          tmuxSession: f.sessionName,
          tmuxWindow: null,
          tmuxPane: "%1",
          updatedAt: timeTextOf(""),
          cwd: f.seatCwd,
        },
        { name: f.sessionName },
      );
      expect(launched.ok, JSON.stringify(launched)).toBe(true);

      const seat = agySeatPaths(f.stateRoot, f.sessionName);
      expect(fs.readdirSync(seat.skillsDir)).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  it("refuses fail-closed in preflight (before --stop) and launch when rig.yaml skill_sources escapes specTreeRoot or contains a symlink escape", async () => {
    const fEscape = buildReleaseFixture({ skillSourcesYaml: 'skill_sources:\n  - "../../../outside"\n' });
    const fSymlink = buildReleaseFixture({ symlinkEscape: true });
    try {
      for (const f of [fEscape, fSymlink]) {
        const lookup = agySkillSourceLookup(f.db, f.rigRepo, {
          trustedSpecRoots: () => [f.root],
          io: PERMISSIVE_JUDGE_IO,
          recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
          envSources: [],
        });
        const { tmux, sendShellCommand } = makeFakeTmux();
        const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
          tmux,
          fsOps: makeRealAgyFsOps(),
          stateRoot: f.stateRoot,
          statusHookPath: "/nonexistent/hook.mjs",
          daemonHome: f.daemonHome,
          platform: "linux",
          explicitSkillSources: lookup,
          sleep: () => Promise.resolve(),
          readinessPollMs: 1,
          readinessAttempts: 2,
        });

        const preflight = adapter.preflightFreshLaunch(
          { nodeId: f.nodeId, tmuxSession: f.sessionName, cwd: f.seatCwd },
          { name: f.sessionName },
        );
        expect(preflight.ok).toBe(false);

        const launched = await adapter.launchHarness(
          {
            id: "b-1",
            nodeId: f.nodeId,
            attachmentType: "tmux",
            tmuxSession: f.sessionName,
            tmuxWindow: null,
            tmuxPane: "%1",
            updatedAt: timeTextOf(""),
            cwd: f.seatCwd,
          },
          { name: f.sessionName },
        );
        expect(launched.ok).toBe(false);
        expect(sendShellCommand).not.toHaveBeenCalled();
      }
    } finally {
      fEscape.db.close();
      fSymlink.db.close();
    }
  });

  it("never loads skill_sources from an untrusted spec_source (returns empty sources + warning)", () => {
    const f = buildReleaseFixture();
    try {
      const lookup = agySkillSourceLookup(f.db, f.rigRepo, {
        trustedSpecRoots: () => [path.join(f.root, "some-other-trusted-root")],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
        envSources: [],
      });
      const resolved = lookup(f.sessionName, f.nodeId);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.sources).toEqual([]);
        expect(resolved.warning).toContain("Rig skill_sources could not be read");
      }
    } finally {
      f.db.close();
    }
  });

  it("workspaces-hbsa: readTrustedSeatSpec emits typed invalid_skill_sources kind and resolveSeatRigSkillSources fails closed even when error message wording changes", () => {
    const f = buildReleaseFixture();
    try {
      const ambientSkillsDir = path.join(f.daemonHome, ".gemini", "config", "skills");
      const rigYaml = fs.readFileSync(f.rigYamlPath, "utf8").replace('"../../skills"', JSON.stringify(ambientSkillsDir));
      fs.writeFileSync(f.rigYamlPath, rigYaml, "utf8");

      const exactDepthRoot = () => path.join(f.root, "shared-docs", "rigs");
      const seatNode = { logicalId: logicalId("build.impl"), cwd: f.seatCwd };

      // 1. Real readTrustedSeatSpec returns typed kind "invalid_skill_sources" (not generic "unavailable").
      const read = readTrustedSeatSpec({
        specSource: f.rigYamlPath,
        rigName: "jims-team",
        node: seatNode,
        purpose: "rig skill_sources",
        surgeMembers: true,
        trustedSpecRoots: [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: exactDepthRoot,
      });
      expect(read.ok).toBe(false);
      if (!read.ok) {
        expect(read.kind).toBe("invalid_skill_sources");
        expect(read.validationErrors).toEqual(expect.arrayContaining([expect.stringMatching(/^skill_sources/)]));
      }

      // 2. Operator-named --spec file with invalid skill_sources returns typed kind "file_invalid_skill_sources".
      const operatorRead = readTrustedSeatSpec({
        specSource: null,
        operatorSpecFile: f.rigYamlPath,
        rigName: "jims-team",
        node: seatNode,
        purpose: "rig skill_sources",
        surgeMembers: true,
        trustedSpecRoots: [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: exactDepthRoot,
      });
      expect(operatorRead.ok).toBe(false);
      if (!operatorRead.ok) {
        expect(operatorRead.kind).toBe("file_invalid_skill_sources");
        expect(operatorRead.validationErrors).toEqual(read.ok ? undefined : read.validationErrors);
      }

      // 3. Wording-change test: wrap the REAL readTrustedSeatSpec result and completely replace
      //    read.message so it contains neither "it no longer validates" nor "skill_sources".
      //    resolveSeatRigSkillSources MUST still fail closed (ok: false), never degrade to warning + envSources.
      const rewordedMessage = "trusted rig spec rejected by policy";
      const envFallback = [{ sourceRoot: path.join(f.root, "skills") }];
      const resolved = resolveSeatRigSkillSources({
        specSource: f.rigYamlPath,
        rigName: "jims-team",
        node: seatNode,
        trustedSpecRoots: [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: exactDepthRoot,
        envSources: envFallback,
        readSpec: (args) => {
          const actual = readTrustedSeatSpec(args);
          return actual.ok ? actual : { ...actual, message: rewordedMessage };
        },
      });
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.error).toBe(`Refused: ${rewordedMessage}`);
      }

      // 4. Negative control: an unrelated schema error (missing version, valid skill_sources) stays kind "unavailable"
      //    and keeps the warning + envSources path in resolveSeatRigSkillSources.
      const otherErrorYaml = fs
        .readFileSync(f.rigYamlPath, "utf8")
        .replace(JSON.stringify(ambientSkillsDir), '"../../skills"')
        .replace(/^version:.*$/m, "version: \"\"");
      fs.writeFileSync(f.rigYamlPath, otherErrorYaml, "utf8");

      const otherRead = readTrustedSeatSpec({
        specSource: f.rigYamlPath,
        rigName: "jims-team",
        node: seatNode,
        purpose: "rig skill_sources",
        surgeMembers: true,
        trustedSpecRoots: [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: exactDepthRoot,
      });
      expect(otherRead.ok).toBe(false);
      if (!otherRead.ok) {
        expect(otherRead.kind).toBe("unavailable");
        expect(otherRead.validationErrors).toEqual(expect.arrayContaining([expect.stringContaining("version")]));
      }
      const otherResolved = resolveSeatRigSkillSources({
        specSource: f.rigYamlPath,
        rigName: "jims-team",
        node: seatNode,
        trustedSpecRoots: [f.root],
        io: PERMISSIVE_JUDGE_IO,
        recordedExactDepthRoot: exactDepthRoot,
        envSources: envFallback,
      });
      expect(otherResolved.ok).toBe(true);
      if (otherResolved.ok) {
        expect(otherResolved.sources).toEqual(envFallback);
        expect(otherResolved.warning).toContain("Rig skill_sources could not be read");
      }
    } finally {
      f.db.close();
    }
  });
});

// workspaces-dlno.5 F1 (verify-sec round 2): the seat's projected set follows the CURRENT rig.yaml declaration through the
// stored-spec lookup. Declared -> a different source, then -> unset, on launch and on resume: every withdrawn file leaves the
// seat (and its emptied directory), while a persona-written skill and an unmanaged file beside a managed one stay.
describe("workspaces-dlno.5 F1: a withdrawn rig.yaml skill_sources skill leaves the agy seat", () => {
  const DECLARED = 'skill_sources:\n  - "../../skills"\n';

  function redeclare(rigYamlPath: string, block: string): void {
    const before = fs.readFileSync(rigYamlPath, "utf8");
    const current = /skill_sources:\n(?: {2}- .*\n)+/.exec(before)?.[0] ?? "";
    const after = current ? before.replace(current, block) : before.replace("pods:\n", `${block}pods:\n`);
    expect(after).not.toBe(before);
    fs.writeFileSync(rigYamlPath, after);
  }

  function seedOtherWriters(skillsDir: string): { persona: string; unmanaged: string } {
    const persona = path.join(skillsDir, "persona-skill", "SKILL.md");
    const unmanaged = path.join(skillsDir, "house-doctrine", "NOTES.md");
    fs.mkdirSync(path.dirname(persona), { recursive: true, mode: 0o700 });
    fs.writeFileSync(persona, "# Persona skill\n");
    fs.writeFileSync(unmanaged, "operator notes\n");
    return { persona, unmanaged };
  }

  function lookupFor(f: ReturnType<typeof buildReleaseFixture>) {
    return agySkillSourceLookup(f.db, f.rigRepo, {
      trustedSpecRoots: () => [f.root],
      io: PERMISSIVE_JUDGE_IO,
      recordedExactDepthRoot: () => path.join(f.root, "shared-docs", "rigs"),
      envSources: [],
    });
  }

  function seedSecondSource(releaseDir: string): void {
    fs.mkdirSync(path.join(releaseDir, "skills-b", "beta"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(releaseDir, "skills-b", "beta", "SKILL.md"), "# Beta\n");
  }

  function manifestPaths(manifestPath: string): string[] {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { files: { path: string }[] };
    return parsed.files.map((entry) => entry.path);
  }

  it("launch: declared -> different source -> unset, through the stored spec, reconciles the seat to exactly the declaration", async () => {
    const f = buildReleaseFixture({ skillSourcesYaml: DECLARED });
    try {
      seedSecondSource(f.releaseDir);
      const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux: makeFakeTmux().tmux,
        fsOps: makeRealAgyFsOps(),
        stateRoot: f.stateRoot,
        statusHookPath: "/nonexistent/hook.mjs",
        daemonHome: f.daemonHome,
        platform: "linux",
        explicitSkillSources: lookupFor(f),
        sleep: () => Promise.resolve(),
        readinessPollMs: 1,
        readinessAttempts: 2,
      });
      const binding: NodeBinding = {
        id: "b-1", nodeId: f.nodeId, attachmentType: "tmux", tmuxSession: f.sessionName, tmuxWindow: null,
        tmuxPane: "%1", updatedAt: timeTextOf(""), cwd: f.seatCwd,
      };
      const target = { nodeId: f.nodeId, tmuxSession: f.sessionName, cwd: f.seatCwd };
      const seat = agySeatPaths(f.stateRoot, f.sessionName);
      const house = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
      const lessonsDir = path.join(seat.skillsDir, "lessons");
      const beta = path.join(seat.skillsDir, "beta", "SKILL.md");

      const first = await adapter.launchHarness(binding, { name: f.sessionName });
      expect(first.ok, JSON.stringify(first)).toBe(true);
      expect(fs.existsSync(house)).toBe(true);
      expect(fs.existsSync(path.join(lessonsDir, "SKILL.md"))).toBe(true);
      expect(manifestPaths(seat.explicitSkillsManifestPath)).toEqual(["house-doctrine/SKILL.md", "lessons/SKILL.md"]);
      const others = seedOtherWriters(seat.skillsDir);

      redeclare(f.rigYamlPath, 'skill_sources:\n  - "../../skills-b"\n');
      expect(adapter.preflightFreshLaunch(target, { name: f.sessionName })).toEqual({ ok: true });
      const second = await adapter.launchHarness(binding, { name: f.sessionName });
      expect(second.ok, JSON.stringify(second)).toBe(true);
      expect(fs.existsSync(beta)).toBe(true);
      expect(fs.existsSync(house)).toBe(false);
      expect(fs.existsSync(lessonsDir)).toBe(false);
      expect(fs.readFileSync(others.unmanaged, "utf8")).toBe("operator notes\n");
      expect(fs.readFileSync(others.persona, "utf8")).toBe("# Persona skill\n");
      expect(manifestPaths(seat.explicitSkillsManifestPath)).toEqual(["beta/SKILL.md"]);

      redeclare(f.rigYamlPath, "");
      expect(adapter.preflightFreshLaunch(target, { name: f.sessionName })).toEqual({ ok: true });
      const third = await adapter.launchHarness(binding, { name: f.sessionName });
      expect(third.ok, JSON.stringify(third)).toBe(true);
      expect(fs.existsSync(path.join(seat.skillsDir, "beta"))).toBe(false);
      expect(fs.readdirSync(seat.skillsDir).sort()).toEqual(["house-doctrine", "persona-skill"]);
      expect(fs.readdirSync(path.join(seat.skillsDir, "house-doctrine"))).toEqual(["NOTES.md"]);
      expect(manifestPaths(seat.explicitSkillsManifestPath)).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  it("resume: declared -> different source -> unset, through the stored spec, reconciles the seat to exactly the declaration", async () => {
    const f = buildReleaseFixture({ skillSourcesYaml: DECLARED });
    try {
      seedSecondSource(f.releaseDir);
      const resume = new AgyResumeAdapter(
        makeFakeTmux().tmux,
        makeRealAgyFsOps(),
        { stateRoot: f.stateRoot, statusHookPath: "/nonexistent/hook.mjs" },
        { daemonHome: f.daemonHome, platform: "linux", explicitSkillSources: lookupFor(f), sleep: () => Promise.resolve(), pollMs: 1, maxWaitMs: 50 },
      );
      const resumeOnce = () => resume.resume(f.sessionName, "agy_id", "11111111-2222-4333-8444-555555555555", f.seatCwd, "floor");
      const seat = agySeatPaths(f.stateRoot, f.sessionName);
      const house = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
      const beta = path.join(seat.skillsDir, "beta", "SKILL.md");

      const first = await resumeOnce();
      expect(first.ok, JSON.stringify(first)).toBe(true);
      expect(fs.existsSync(house)).toBe(true);
      expect(manifestPaths(seat.explicitSkillsManifestPath)).toEqual(["house-doctrine/SKILL.md", "lessons/SKILL.md"]);
      const others = seedOtherWriters(seat.skillsDir);

      redeclare(f.rigYamlPath, 'skill_sources:\n  - "../../skills-b"\n');
      const second = await resumeOnce();
      expect(second.ok, JSON.stringify(second)).toBe(true);
      expect(fs.existsSync(beta)).toBe(true);
      expect(fs.existsSync(house)).toBe(false);
      expect(fs.existsSync(path.join(seat.skillsDir, "lessons"))).toBe(false);
      expect(manifestPaths(seat.explicitSkillsManifestPath)).toEqual(["beta/SKILL.md"]);

      redeclare(f.rigYamlPath, "");
      const third = await resumeOnce();
      expect(third.ok, JSON.stringify(third)).toBe(true);
      expect(fs.existsSync(path.join(seat.skillsDir, "beta"))).toBe(false);
      expect(manifestPaths(seat.explicitSkillsManifestPath)).toEqual([]);
      expect(fs.readdirSync(seat.skillsDir).sort()).toEqual(["house-doctrine", "persona-skill"]);
      expect(fs.readFileSync(others.unmanaged, "utf8")).toBe("operator notes\n");
      expect(fs.readFileSync(others.persona, "utf8")).toBe("# Persona skill\n");
    } finally {
      f.db.close();
    }
  });
});

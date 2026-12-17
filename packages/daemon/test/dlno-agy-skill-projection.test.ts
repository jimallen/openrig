// workspaces-dlno.5 + workspaces-2j5m: Option 3B explicit agy skill projection, ambient exclude manifest
// retirement, default-on per-seat HOME on supported platforms, and read-only preflight symlink checks before --stop.
// Threat line: Allowing ambient ~/.gemini/config/skills/ leakage or unvalidated symlinks in skill projection
// re-opens the oc6z ambient-customization bypass; conversely, enabling per-seat HOME without explicit
// house-skill projection silently drops house-doctrine and lessons from jims-team agy seats.
import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { agySeatPaths, preflightAgyExplicitSkills, projectAgyExplicitSkills, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import {
  AGY_EXPLICIT_SKILLS_MAX_DEPTH,
  AGY_EXPLICIT_SKILLS_MAX_FILE_BYTES,
  AGY_EXPLICIT_SKILLS_MAX_FILES,
  AGY_EXPLICIT_SKILLS_MAX_TOTAL_BYTES,
  agyPerSeatHomePaths,
  defaultAgyPerSeatHomeEnabled,
  isAgyPerSeatHomeActive,
  isSafeAgySkillName,
  parseAgySkillSourceDirs,
  validateAgyExplicitSkillSource,
  validateAgySkillEntryContainment,
} from "../src/domain/provider/agy/agy-seat-home.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { must } from "./helpers/must.js";

function makeRealFsOps(): AgyAdapterFsOps {
  const lstat = (p: string): AgyLstatKind => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    readFileBytes: (p) => fs.readFileSync(p),
    writeFile: (p, content) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    mkdir0700: (p) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    writeFileBytesAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    lstat,
    realpath: (p) => fs.realpathSync(p),
    readdir: (dir) => fs.readdirSync(dir),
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
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, mode) => { fs.chmodSync(p, mode); },
    guardedRead: nodeGuardedReadOps,
  };
}

function makeTmux(): { tmux: AgyTmuxSurface; sentCommands: string[] } {
  const sentCommands: string[] = [];
  const tmux: AgyTmuxSurface = {
    sendShellCommand: vi.fn((_session: string, command: string) => {
      sentCommands.push(command);
      return Promise.resolve({ ok: true as const });
    }),
    hasSession: vi.fn(() => Promise.resolve(true)),
    getPaneCommand: vi.fn(() => Promise.resolve("agy")),
    capturePaneContent: vi.fn(() => Promise.resolve("? for shortcuts   auto · Gemini 4 Neon · high")),
  };
  return { tmux, sentCommands };
}

function makeBinding(cwd: string, session = "build-impl@openrig"): NodeBinding {
  return {
    id: "binding-dlno-5",
    nodeId: mintNodeId("node-dlno-5"),
    tmuxSession: mintSessionName(session),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-08T15:00:00.000Z"),
    cwd,
    model: "gemini-4-neon-high",
  };
}

function writeFileDeep(filePath: string, content: string | Uint8Array, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

function createFixture() {
  const root = mkTemp(path.join(os.tmpdir(), "dlno-5-skills-"));
  const daemonHome = path.join(root, "daemon-home");
  const openrigHome = path.join(root, "openrig-home");
  const stateRoot = path.join(openrigHome, "state", "agy");
  const cwd = path.join(root, "repo");
  const operatorGeminiConfigDir = path.join(daemonHome, ".gemini", "config");

  fs.mkdirSync(daemonHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });

  // Operator auth seeds + global hooks.json + ambient operator skill (must NEVER leak to lean seats).
  writeFileDeep(path.join(daemonHome, ".gemini", "antigravity-cli", "jetski_state.pbtxt"), "account: op-v1\n");
  writeFileDeep(path.join(daemonHome, ".gemini", "antigravity-cli", "installation_id"), "install-id-v1\n");
  writeFileDeep(path.join(daemonHome, ".config", "antigravity", "credential-user-scope"), "scope-v1\n");
  writeFileDeep(
    path.join(operatorGeminiConfigDir, "hooks.json"),
    JSON.stringify({ "personal-hook": { SessionStart: [{ type: "command", command: "echo personal" }] } }),
  );
  writeFileDeep(
    path.join(operatorGeminiConfigDir, "skills", "personal-ambient-skill", "SKILL.md"),
    "# personal ambient skill\n",
  );
  return { root, daemonHome, openrigHome, stateRoot, cwd, operatorGeminiConfigDir };
}

describe("workspaces-dlno.5 + workspaces-2j5m: default-on per-seat HOME, Option 3B explicit skill projection, exclude retirement, and preflight symlink checks", () => {
  it("domain helpers default per-seat HOME on for linux only, validate explicit skill sources, and enforce h07j physical containment", () => {
    expect(defaultAgyPerSeatHomeEnabled("linux")).toBe(true);
    expect(defaultAgyPerSeatHomeEnabled("darwin")).toBe(false);
    expect(defaultAgyPerSeatHomeEnabled("win32")).toBe(false);

    expect(isAgyPerSeatHomeActive({ platform: "linux", daemonHome: "/home/op" })).toBe(true);
    expect(isAgyPerSeatHomeActive({ perSeatHome: false, platform: "linux", daemonHome: "/home/op" })).toBe(false);
    expect(isAgyPerSeatHomeActive({ platform: "darwin", daemonHome: "/Users/op" })).toBe(false);
    expect(isAgyPerSeatHomeActive({ perSeatHome: true, platform: "darwin", daemonHome: "/Users/op" })).toBe(false);

    expect(isSafeAgySkillName("house-doctrine")).toBe(true);
    expect(isSafeAgySkillName("..")).toBe(false);
    expect(isSafeAgySkillName("a/b")).toBe(false);
    expect(isSafeAgySkillName("a\\b")).toBe(false);
    expect(isSafeAgySkillName("")).toBe(false);

    expect(validateAgyExplicitSkillSource({ sourceRoot: "/opt/skills", skillNames: ["house-doctrine", "lessons"] })).toEqual({
      ok: true,
      sourceRoot: "/opt/skills",
      skillNames: ["house-doctrine", "lessons"],
    });
    expect(validateAgyExplicitSkillSource({ sourceRoot: "relative/skills" }).ok).toBe(false);
    expect(validateAgyExplicitSkillSource({ sourceRoot: "/opt/../etc" }).ok).toBe(false);
    expect(validateAgyExplicitSkillSource({ sourceRoot: "/opt/skills", skillNames: ["../escape"] }).ok).toBe(false);

    expect(validateAgySkillEntryContainment({
      sourceRealRoot: "/opt/skills",
      entryLabel: 'skill "house-doctrine"',
      nominalPath: "/opt/skills/house-doctrine",
      entryRealPath: "/opt/skills/house-doctrine",
    })).toEqual({ ok: true });
    expect(validateAgySkillEntryContainment({
      sourceRealRoot: "/opt/skills",
      entryLabel: 'skill "evil"',
      nominalPath: "/opt/skills/evil",
      entryRealPath: "/opt/skills-evil/SKILL.md",
    }).ok).toBe(false);

    expect(parseAgySkillSourceDirs(undefined)).toEqual([]);
    expect(parseAgySkillSourceDirs("   ")).toEqual([]);
    expect(parseAgySkillSourceDirs(`/opt/a${path.delimiter}/opt/b`)).toEqual([
      { sourceRoot: "/opt/a" },
      { sourceRoot: "/opt/b" },
    ]);
  });

  it("default launch on linux activates per-seat HOME, lifts global hooks.json refusal, leaves $SEAT_HOME/.gemini/config/skills/ empty, writes no .agents/skills.json exclude manifest, and removes stale pre-isolation manifests", async () => {
    const f = createFixture();
    const { tmux, sentCommands } = makeTmux();
    const binding = makeBinding(f.cwd);
    const seat = agySeatPaths(f.stateRoot, must(binding.tmuxSession));

    // Seed a stale pre-dlno.5 skills.json exclude manifest to verify it is cleaned up rather than kept/rewritten.
    writeFileDeep(seat.skillsManifestPath, JSON.stringify({ exclude: ["house-doctrine"] }));

    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      // perSeatHome intentionally omitted: defaults to true on linux
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const res = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const homePaths = agyPerSeatHomePaths(seat.seatDir, seat.daemonDir, f.daemonHome);
    expect(sentCommands[0]).toContain(`HOME=${homePaths.homeDir}`);

    // Lean seat: $SEAT_HOME/.gemini/config/skills/ is empty / absent; zero operator skill leakage.
    const seatGlobalSkillsDir = path.join(homePaths.homeDir, ".gemini", "config", "skills");
    expect(fs.existsSync(seatGlobalSkillsDir) ? fs.readdirSync(seatGlobalSkillsDir) : []).toEqual([]);
    expect(fs.existsSync(path.join(seat.skillsDir, "personal-ambient-skill"))).toBe(false);

    // Retired ambient exclude manifests are NOT written (and stale skills.json was removed).
    expect(fs.existsSync(seat.skillsManifestPath)).toBe(false);
    expect(fs.existsSync(seat.pluginsManifestPath)).toBe(false);
    expect(fs.existsSync(seat.rulesManifestPath)).toBe(false);
    expect(fs.existsSync(seat.agentsManifestPath)).toBe(false);
  });

  it("explicit opt-in skill source projects declared skill directories into <seatDir>/workspace/.agents/skills/ (zero symlinks, supports symlinked release root) and refuses any entry whose symlink escapes the declared source root", async () => {
    const f = createFixture();
    const releaseSkillsReal = path.join(f.root, "agents-release", "releases", "r1", "skills");
    const releaseSkillsLink = path.join(f.root, "agents-release", "current-skills");
    writeFileDeep(path.join(releaseSkillsReal, "house-doctrine", "SKILL.md"), "# House Doctrine\n");
    writeFileDeep(path.join(releaseSkillsReal, "lessons", "SKILL.md"), "# Lessons\n");
    writeFileDeep(path.join(releaseSkillsReal, "lessons", "references", "guide.md"), "guide text\n");
    fs.symlinkSync(releaseSkillsReal, releaseSkillsLink);

    const { tmux } = makeTmux();
    const adapterOpts = {
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      explicitSkillSources: [{ sourceRoot: releaseSkillsLink }],
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    };
    const adapter = new AgyRuntimeAdapter(adapterOpts);
    const binding = makeBinding(f.cwd);
    const res = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(res.ok, JSON.stringify(res)).toBe(true);

    const seat = agySeatPaths(f.stateRoot, must(binding.tmuxSession));
    const projectedDoctrine = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
    const projectedLessons = path.join(seat.skillsDir, "lessons", "SKILL.md");
    const projectedRef = path.join(seat.skillsDir, "lessons", "references", "guide.md");
    expect(fs.readFileSync(projectedDoctrine, "utf-8")).toBe("# House Doctrine\n");
    expect(fs.readFileSync(projectedLessons, "utf-8")).toBe("# Lessons\n");
    expect(fs.readFileSync(projectedRef, "utf-8")).toBe("guide text\n");
    // Zero symlinks inside <seatDir>/workspace/.agents/skills or <seatHome>
    expect(fs.lstatSync(path.join(seat.skillsDir, "house-doctrine")).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(projectedDoctrine).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(seat.homeDir, ".gemini", "config", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(seat.skillsDir, "personal-ambient-skill"))).toBe(false);

    // 1. Escaping directory symlink pointing outside declared source root -> refused fail-closed.
    const outsideDir = path.join(f.root, "outside-secret");
    writeFileDeep(path.join(outsideDir, "SKILL.md"), "# Secret\n");
    const evilSourceRoot = path.join(f.root, "evil-skills-dir");
    fs.mkdirSync(evilSourceRoot, { recursive: true, mode: 0o700 });
    fs.symlinkSync(outsideDir, path.join(evilSourceRoot, "escaped-skill"));

    const evilBinding = makeBinding(f.cwd, "evil-seat@openrig");
    const evilAdapter = new AgyRuntimeAdapter({
      ...adapterOpts,
      explicitSkillSources: [{ sourceRoot: evilSourceRoot }],
    });
    const evilRes = await evilAdapter.launchHarness(evilBinding, { name: must(evilBinding.tmuxSession) });
    expect(evilRes.ok).toBe(false);
    if (!evilRes.ok) {
      expect(evilRes.error).toMatch(/outside declared source root/i);
    }
    const evilSeat = agySeatPaths(f.stateRoot, must(evilBinding.tmuxSession));
    expect(fs.existsSync(path.join(evilSeat.skillsDir, "escaped-skill"))).toBe(false);

    // 2. Escaping nested file symlink inside an otherwise legitimate skill -> refused fail-closed.
    const outsideFile = path.join(f.root, "outside-token.txt");
    writeFileDeep(outsideFile, "secret-token\n");
    const nestedEvilRoot = path.join(f.root, "nested-evil-skills");
    writeFileDeep(path.join(nestedEvilRoot, "good-skill", "SKILL.md"), "# Good\n");
    fs.mkdirSync(path.join(nestedEvilRoot, "good-skill", "references"), { recursive: true, mode: 0o700 });
    fs.symlinkSync(outsideFile, path.join(nestedEvilRoot, "good-skill", "references", "leak.md"));

    const nestedBinding = makeBinding(f.cwd, "nested-evil@openrig");
    const nestedAdapter = new AgyRuntimeAdapter({
      ...adapterOpts,
      explicitSkillSources: [{ sourceRoot: nestedEvilRoot }],
    });
    const nestedPreflight = nestedAdapter.preflightFreshLaunch(nestedBinding, { name: must(nestedBinding.tmuxSession) });
    expect(nestedPreflight.ok).toBe(false);
    if (!nestedPreflight.ok) expect(nestedPreflight.error).toMatch(/outside declared source root/i);
    const nestedRes = await nestedAdapter.launchHarness(nestedBinding, { name: must(nestedBinding.tmuxSession) });
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) expect(nestedRes.error).toMatch(/outside declared source root/i);
  });

  it("workspaces-2j5m: preflightFreshLaunch refuses symlinked per-seat HOME auth seed, ancestor, and target read-only before --stop", () => {
    const f = createFixture();
    const { tmux } = makeTmux();
    const outsideSeed = path.join(f.root, "outside-seed.pbtxt");
    writeFileDeep(outsideSeed, "stolen: true\n");

    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding(f.cwd);

    // 1. Symlinked auth seed source under daemonHome
    const seedSrc = path.join(f.daemonHome, ".gemini", "antigravity-cli", "jetski_state.pbtxt");
    fs.unlinkSync(seedSrc);
    fs.symlinkSync(outsideSeed, seedSrc);

    const srcPreflight = adapter.preflightFreshLaunch(binding, { name: must(binding.tmuxSession) });
    expect(srcPreflight.ok).toBe(false);
    if (!srcPreflight.ok) expect(srcPreflight.error).toMatch(/symlink|jetski_state\.pbtxt/i);
    // Strictly read-only: stateRoot remains untouched
    expect(fs.readdirSync(f.stateRoot)).toEqual([]);

    // Restore clean seed source
    fs.unlinkSync(seedSrc);
    writeFileDeep(seedSrc, "account: op-v1\n");

    // 2. Symlinked target onboarding.json under seatHome
    const seat = agySeatPaths(f.stateRoot, must(binding.tmuxSession));
    const homePaths = agyPerSeatHomePaths(seat.seatDir, seat.daemonDir, f.daemonHome);
    fs.mkdirSync(path.dirname(homePaths.onboardingPath), { recursive: true, mode: 0o700 });
    fs.symlinkSync(outsideSeed, homePaths.onboardingPath);

    const dstPreflight = adapter.preflightFreshLaunch(binding, { name: must(binding.tmuxSession) });
    expect(dstPreflight.ok).toBe(false);
    if (!dstPreflight.ok) expect(dstPreflight.error).toMatch(/symlink|onboarding\.json/i);

    // 3. Clean target onboarding.json -> preflight passes without creating restore-child-home.sh
    fs.unlinkSync(homePaths.onboardingPath);
    const cleanPreflight = adapter.preflightFreshLaunch(binding, { name: must(binding.tmuxSession) });
    expect(cleanPreflight).toEqual({ ok: true });
    expect(fs.existsSync(homePaths.childHomeRestoreScriptPath)).toBe(false);
  });

  it("AgyResumeAdapter parity: defaults perSeatHome on for linux, lifts hooks.json refusal, projects explicit skills, and writes no .agents/skills.json", async () => {
    const f = createFixture();
    const houseSkillsRoot = path.join(f.root, "resume-house-skills");
    writeFileDeep(path.join(houseSkillsRoot, "house-doctrine", "SKILL.md"), "# Resume Doctrine\n");

    const { tmux, sentCommands } = makeTmux();
    const resume = new AgyResumeAdapter(
      tmux,
      makeRealFsOps(),
      { stateRoot: f.stateRoot, statusHookPath: path.join(f.root, "agy-status-hook.mjs") },
      {
        operatorGeminiConfigDir: f.operatorGeminiConfigDir,
        daemonHome: f.daemonHome,
        platform: "linux",
        explicitSkillSources: [{ sourceRoot: houseSkillsRoot }],
        // perSeatHome intentionally omitted
        sleep: () => Promise.resolve(),
        pollMs: 1,
        maxWaitMs: 50,
      },
    );
    const session = mintSessionName("resume-default@openrig");
    const res = await resume.resume(session, "agy_id", "11111111-2222-4333-8444-555555555555", f.cwd);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const seat = agySeatPaths(f.stateRoot, session);
    expect(sentCommands[0]).toContain(`HOME=${seat.homeDir}`);
    expect(fs.existsSync(seat.skillsManifestPath)).toBe(false);
    expect(fs.existsSync(path.join(seat.homeDir, ".gemini", "config", "skills"))).toBe(false);
    expect(fs.readFileSync(path.join(seat.skillsDir, "house-doctrine", "SKILL.md"), "utf-8")).toBe("# Resume Doctrine\n");
  });

  it("F1b: refuses hardlinked regular file (nlink > 1) inside a declared skill in preflight and launch, never copying outside content", async () => {
    const f = createFixture();
    const outsideSecret = path.join(f.root, "outside-hardlink-secret.txt");
    writeFileDeep(outsideSecret, "TOP_SECRET_HARDLINK_PAYLOAD\n");

    const hardlinkSkillsRoot = path.join(f.root, "hardlink-skills");
    writeFileDeep(path.join(hardlinkSkillsRoot, "house-doctrine", "SKILL.md"), "# House Doctrine\n");
    fs.mkdirSync(path.join(hardlinkSkillsRoot, "house-doctrine", "references"), { recursive: true, mode: 0o700 });
    fs.linkSync(outsideSecret, path.join(hardlinkSkillsRoot, "house-doctrine", "references", "leaked.md"));

    const { tmux, sentCommands } = makeTmux();
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      explicitSkillSources: [{ sourceRoot: hardlinkSkillsRoot }],
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding(f.cwd, "hardlink-seat@openrig");

    const preflight = adapter.preflightFreshLaunch(binding, { name: must(binding.tmuxSession) });
    expect(preflight.ok).toBe(false);
    if (!preflight.ok) expect(preflight.error).toMatch(/hard link/i);

    const launched = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(launched.ok).toBe(false);
    if (!launched.ok) expect(launched.error).toMatch(/hard link/i);
    expect(sentCommands).toHaveLength(0);

    const seat = agySeatPaths(f.stateRoot, must(binding.tmuxSession));
    expect(fs.existsSync(path.join(seat.skillsDir, "house-doctrine", "references", "leaked.md"))).toBe(false);

    // Copy-time descriptor re-check: file has nlink === 1 during preflight, then becomes hardlinked
    // right before the copy-time openNoFollow -> copy-time fstat(fd) MUST refuse with zero writes.
    const toctouRoot = path.join(f.root, "toctou-hardlink-skills");
    const targetFile = path.join(toctouRoot, "house-doctrine", "SKILL.md");
    const hardlinkAlias = path.join(f.root, "toctou-outside-alias.md");
    writeFileDeep(targetFile, "# Clean at preflight\n");

    const seatToctou = agySeatPaths(f.stateRoot, "toctou-seat@openrig");
    let openCount = 0;
    const baseOps = makeRealFsOps();
    const toctouOps: AgyAdapterFsOps = {
      ...baseOps,
      guardedRead: {
        ...nodeGuardedReadOps,
        openNoFollow: (p: string) => {
          openCount += 1;
          // 1st open is preflight inspectAgySkillFileOnFd; 2nd open is copy-time readAgySkillFileOnFd.
          if (openCount === 2 && !fs.existsSync(hardlinkAlias)) {
            fs.linkSync(p, hardlinkAlias);
          }
          return nodeGuardedReadOps.openNoFollow(p);
        },
      },
    };
    expect(() => projectAgyExplicitSkills(toctouOps, f.stateRoot, seatToctou, [{ sourceRoot: toctouRoot }])).toThrow(/hard links at copy time/i);
    expect(openCount).toBe(2);
    expect(fs.existsSync(path.join(seatToctou.skillsDir, "house-doctrine", "SKILL.md"))).toBe(false);

    // Fail-closed when guardedRead is omitted for explicit skill sources
    const { guardedRead: omittedGuard, ...unguardedOps } = baseOps;
    expect(omittedGuard).toBeDefined();
    const unguardedPreflight = preflightAgyExplicitSkills(unguardedOps, f.stateRoot, seatToctou, [{ sourceRoot: toctouRoot }]);
    expect(unguardedPreflight.ok).toBe(false);
    if (!unguardedPreflight.ok) expect(unguardedPreflight.error).toMatch(/guardedRead/i);
  });

  it("F1c: refuses explicit skill trees exceeding file-count cap, total byte cap, per-file byte cap, or depth cap in preflight with zero files copied", async () => {
    const f = createFixture();
    const { tmux, sentCommands } = makeTmux();

    // Verify exported default caps carry clear headroom over the measured house skills tree
    // (65 skills, 498 files, 3,086,215 bytes, max subdir depth 4, largest file 61,540 bytes).
    expect(AGY_EXPLICIT_SKILLS_MAX_FILES).toBe(2_000);
    expect(AGY_EXPLICIT_SKILLS_MAX_TOTAL_BYTES).toBe(16 * 1024 * 1024);
    expect(AGY_EXPLICIT_SKILLS_MAX_FILE_BYTES).toBe(1 * 1024 * 1024);
    expect(AGY_EXPLICIT_SKILLS_MAX_DEPTH).toBe(12);

    // 1. File-count cap (>2000 files, e.g. 2001 files) refused in preflight & launch
    const manyFilesRoot = path.join(f.root, "many-files-skills");
    const manySkillDir = path.join(manyFilesRoot, "flood-skill");
    writeFileDeep(path.join(manySkillDir, "SKILL.md"), "# Flood\n");
    const refsDir = path.join(manySkillDir, "refs");
    fs.mkdirSync(refsDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 2000; i += 1) {
      fs.writeFileSync(path.join(refsDir, `f-${String(i)}.txt`), "x");
    }

    const countAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      explicitSkillSources: [{ sourceRoot: manyFilesRoot }],
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const countBinding = makeBinding(f.cwd, "count-cap@openrig");
    const countPreflight = countAdapter.preflightFreshLaunch(countBinding, { name: must(countBinding.tmuxSession) });
    expect(countPreflight.ok).toBe(false);
    if (!countPreflight.ok) expect(countPreflight.error).toMatch(/maximum file count|file count/i);

    const countLaunched = await countAdapter.launchHarness(countBinding, { name: must(countBinding.tmuxSession) });
    expect(countLaunched.ok).toBe(false);
    expect(sentCommands).toHaveLength(0);
    const countSeat = agySeatPaths(f.stateRoot, must(countBinding.tmuxSession));
    expect(fs.existsSync(path.join(countSeat.skillsDir, "flood-skill"))).toBe(false);

    // 2. Total byte cap (>16 MiB across files each under 1 MiB) refused in preflight & launch
    const manyBytesRoot = path.join(f.root, "many-bytes-skills");
    const bigSkillDir = path.join(manyBytesRoot, "heavy-skill");
    writeFileDeep(path.join(bigSkillDir, "SKILL.md"), "# Heavy\n");
    const blobsDir = path.join(bigSkillDir, "blobs");
    fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 17; i += 1) {
      const p = path.join(blobsDir, `blob-${String(i)}.bin`);
      fs.writeFileSync(p, "");
      fs.truncateSync(p, 1_000_000); // 17 * 1,000,000 = 17,000,000 B > 16 MiB (16,777,216 B)
    }

    const bytesAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      explicitSkillSources: [{ sourceRoot: manyBytesRoot }],
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const bytesBinding = makeBinding(f.cwd, "bytes-cap@openrig");
    const bytesPreflight = bytesAdapter.preflightFreshLaunch(bytesBinding, { name: must(bytesBinding.tmuxSession) });
    expect(bytesPreflight.ok).toBe(false);
    if (!bytesPreflight.ok) expect(bytesPreflight.error).toMatch(/maximum total size|total size|byte/i);

    const bytesLaunched = await bytesAdapter.launchHarness(bytesBinding, { name: must(bytesBinding.tmuxSession) });
    expect(bytesLaunched.ok).toBe(false);
    expect(sentCommands).toHaveLength(0);
    const bytesSeat = agySeatPaths(f.stateRoot, must(bytesBinding.tmuxSession));
    expect(fs.existsSync(path.join(bytesSeat.skillsDir, "heavy-skill"))).toBe(false);

    // 3. Single per-file byte cap (>1 MiB) refused in preflight
    const singleBigRoot = path.join(f.root, "single-big-skills");
    writeFileDeep(path.join(singleBigRoot, "one-big", "SKILL.md"), "# One Big\n");
    const bigFile = path.join(singleBigRoot, "one-big", "oversize.bin");
    fs.writeFileSync(bigFile, "");
    fs.truncateSync(bigFile, AGY_EXPLICIT_SKILLS_MAX_FILE_BYTES + 1);
    const singleBigPreflight = preflightAgyExplicitSkills(
      makeRealFsOps(),
      f.stateRoot,
      agySeatPaths(f.stateRoot, "single-big@openrig"),
      [{ sourceRoot: singleBigRoot }],
    );
    expect(singleBigPreflight.ok).toBe(false);
    if (!singleBigPreflight.ok) expect(singleBigPreflight.error).toMatch(/per-file limit/i);

    // 4. Directory depth cap (>12 nested subdirs) refused in preflight
    const deepRoot = path.join(f.root, "deep-skills");
    writeFileDeep(path.join(deepRoot, "deep-skill", "SKILL.md"), "# Deep\n");
    let nested = path.join(deepRoot, "deep-skill");
    for (let d = 0; d < AGY_EXPLICIT_SKILLS_MAX_DEPTH + 1; d += 1) {
      nested = path.join(nested, `d${String(d)}`);
    }
    writeFileDeep(path.join(nested, "leaf.md"), "too deep\n");
    const deepPreflight = preflightAgyExplicitSkills(
      makeRealFsOps(),
      f.stateRoot,
      agySeatPaths(f.stateRoot, "deep-seat@openrig"),
      [{ sourceRoot: deepRoot }],
    );
    expect(deepPreflight.ok).toBe(false);
    if (!deepPreflight.ok) expect(deepPreflight.error).toMatch(/maximum directory depth/i);
  });
});

// workspaces-dlno.5 F1 (verify-sec round 2): reconciliation deletes only what the projector recorded and still owns, and never
// deletes through a link.
describe("workspaces-dlno.5 F1: explicit skill reconciliation is bounded by the projector's own record", () => {
  function reconcileFixture() {
    const f = createFixture();
    const source = path.join(f.root, "release-skills");
    writeFileDeep(path.join(source, "house-doctrine", "SKILL.md"), "# House Doctrine\n");
    writeFileDeep(path.join(source, "house-doctrine", "references", "guide.md"), "guide\n");
    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    const declared = [{ sourceRoot: source }];
    const outside = path.join(f.root, "outside");
    writeFileDeep(path.join(outside, "SKILL.md"), "outside bytes\n");
    writeFileDeep(path.join(outside, "guide.md"), "outside guide\n");
    return { f, seat, declared, outside };
  }

  it("an empty declaration withdraws every recorded file and its emptied directories, and records nothing", () => {
    const { f, seat, declared } = reconcileFixture();
    const fsOps = makeRealFsOps();
    expect(projectAgyExplicitSkills(fsOps, f.stateRoot, seat, declared).projected).toEqual(["house-doctrine"]);
    const result = projectAgyExplicitSkills(fsOps, f.stateRoot, seat, []);
    expect(result).toEqual({ projected: [], removed: ["house-doctrine/SKILL.md", "house-doctrine/references/guide.md"] });
    expect(fs.readdirSync(seat.skillsDir)).toEqual([]);
    expect(JSON.parse(fs.readFileSync(seat.explicitSkillsManifestPath, "utf8"))).toEqual({ version: 1, files: [] });
  });

  it("an empty declaration with no record writes nothing (today's behaviour)", () => {
    const { f, seat } = reconcileFixture();
    expect(projectAgyExplicitSkills(makeRealFsOps(), f.stateRoot, seat, [])).toEqual({ projected: [], removed: [] });
    expect(fs.existsSync(seat.explicitSkillsManifestPath)).toBe(false);
  });

  it("keeps a recorded path whose bytes another writer replaced (a persona or startup skill), and stops recording it", () => {
    const { f, seat, declared } = reconcileFixture();
    const fsOps = makeRealFsOps();
    projectAgyExplicitSkills(fsOps, f.stateRoot, seat, declared);
    const replaced = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
    fs.writeFileSync(replaced, "# persona's own house-doctrine\n");
    const result = projectAgyExplicitSkills(fsOps, f.stateRoot, seat, []);
    expect(result.removed).toEqual(["house-doctrine/references/guide.md"]);
    expect(fs.readFileSync(replaced, "utf8")).toBe("# persona's own house-doctrine\n");
    expect(fs.readdirSync(path.join(seat.skillsDir, "house-doctrine"))).toEqual(["SKILL.md"]);
    expect(JSON.parse(fs.readFileSync(seat.explicitSkillsManifestPath, "utf8"))).toEqual({ version: 1, files: [] });
  });

  it("refuses, in preflight and in projection, a withdrawn recorded file that is now a symlink, and never touches the link or its target", () => {
    const { f, seat, declared, outside } = reconcileFixture();
    const fsOps = makeRealFsOps();
    projectAgyExplicitSkills(fsOps, f.stateRoot, seat, declared);
    const managed = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
    fs.unlinkSync(managed);
    fs.symlinkSync(path.join(outside, "SKILL.md"), managed);

    const pre = preflightAgyExplicitSkills(fsOps, f.stateRoot, seat, []);
    expect(pre.ok).toBe(false);
    expect(pre.ok ? "" : pre.error).toMatch(/managed explicit agy skill file .*SKILL\.md" is now a symlink/);
    expect(() => projectAgyExplicitSkills(fsOps, f.stateRoot, seat, [])).toThrow(/is now a symlink/);
    expect(fs.lstatSync(managed).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8")).toBe("outside bytes\n");
    expect(fs.existsSync(path.join(seat.skillsDir, "house-doctrine", "references", "guide.md"))).toBe(true);
  });

  it("the adapter's preflight (before --stop) and launch refuse a withdrawn recorded file that became a symlink, with an EMPTY declaration", async () => {
    const { f, declared, outside } = reconcileFixture();
    let current: readonly { sourceRoot: string }[] = declared;
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux: makeTmux().tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: path.join(f.root, "agy-status-hook.mjs"),
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      explicitSkillSources: () => current,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const binding = makeBinding(f.cwd);
    const first = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const seat = agySeatPaths(f.stateRoot, must(binding.tmuxSession));
    const managed = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
    fs.unlinkSync(managed);
    fs.symlinkSync(path.join(outside, "SKILL.md"), managed);

    current = [];
    const pre = adapter.preflightFreshLaunch(binding, { name: must(binding.tmuxSession) });
    expect(pre.ok).toBe(false);
    expect(pre.ok ? "" : pre.error).toMatch(/is now a symlink/);
    const launched = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(launched.ok).toBe(false);
    expect(fs.lstatSync(managed).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8")).toBe("outside bytes\n");
  });

  it("refuses a withdrawn recorded file whose skill directory became a symlink, deleting nothing through it", () => {
    const { f, seat, declared, outside } = reconcileFixture();
    const fsOps = makeRealFsOps();
    projectAgyExplicitSkills(fsOps, f.stateRoot, seat, declared);
    const skillDir = path.join(seat.skillsDir, "house-doctrine");
    fs.rmSync(path.join(skillDir, "references", "guide.md"));
    fs.rmdirSync(path.join(skillDir, "references"));
    fs.unlinkSync(path.join(skillDir, "SKILL.md"));
    fs.rmdirSync(skillDir);
    fs.symlinkSync(outside, skillDir);

    expect(preflightAgyExplicitSkills(fsOps, f.stateRoot, seat, []).ok).toBe(false);
    expect(() => projectAgyExplicitSkills(fsOps, f.stateRoot, seat, [])).toThrow(/is a symlink, not a real directory/);
    expect(fs.readdirSync(outside).sort()).toEqual(["SKILL.md", "guide.md"]);
  });

  it("refuses an unreadable record (corrupt JSON, or a link) instead of guessing what it owns", () => {
    const { f, seat, declared, outside } = reconcileFixture();
    const fsOps = makeRealFsOps();
    projectAgyExplicitSkills(fsOps, f.stateRoot, seat, declared);
    fs.writeFileSync(seat.explicitSkillsManifestPath, "{not json");
    expect(preflightAgyExplicitSkills(fsOps, f.stateRoot, seat, []).ok).toBe(false);
    expect(() => projectAgyExplicitSkills(fsOps, f.stateRoot, seat, [])).toThrow(/is not valid JSON/);
    fs.unlinkSync(seat.explicitSkillsManifestPath);
    fs.symlinkSync(path.join(outside, "SKILL.md"), seat.explicitSkillsManifestPath);
    expect(() => projectAgyExplicitSkills(fsOps, f.stateRoot, seat, [])).toThrow(/manifest .* is a symlink, not a regular file/);
    expect(fs.existsSync(path.join(seat.skillsDir, "house-doctrine", "SKILL.md"))).toBe(true);
    fs.unlinkSync(seat.explicitSkillsManifestPath);
    fs.symlinkSync(path.join(outside, "absent.json"), seat.explicitSkillsManifestPath);
    expect(preflightAgyExplicitSkills(fsOps, f.stateRoot, seat, []).ok).toBe(false);
    expect(() => projectAgyExplicitSkills(fsOps, f.stateRoot, seat, [])).toThrow(/manifest .* is a symlink, not a regular file/);
    expect(fs.existsSync(path.join(seat.skillsDir, "house-doctrine", "SKILL.md"))).toBe(true);
  });

  it("fs ops with no lstat: an empty declaration with no record is a no-op, and an existing record still refuses", () => {
    const { f, seat, declared } = reconcileFixture();
    const noLstat = { ...makeRealFsOps() };
    delete noLstat.lstat;
    expect(preflightAgyExplicitSkills(noLstat, f.stateRoot, seat, []).ok).toBe(true);
    expect(projectAgyExplicitSkills(noLstat, f.stateRoot, seat, [])).toEqual({ projected: [], removed: [] });
    expect(fs.existsSync(seat.explicitSkillsManifestPath)).toBe(false);
    projectAgyExplicitSkills(makeRealFsOps(), f.stateRoot, seat, declared);
    expect(preflightAgyExplicitSkills(noLstat, f.stateRoot, seat, []).ok).toBe(false);
    expect(() => projectAgyExplicitSkills(noLstat, f.stateRoot, seat, [])).toThrow(/lstat is required/);
    expect(fs.existsSync(path.join(seat.skillsDir, "house-doctrine", "SKILL.md"))).toBe(true);
  });

  it("records a file before writing it, so a failure part-way through never leaves a projected file unrecorded", () => {
    const { f, seat, declared } = reconcileFixture();
    const real = makeRealFsOps();
    let writes = 0;
    const failing = {
      ...real,
      writeFileBytesAtomic: (p: string, content: Uint8Array, mode?: number) => {
        writes += 1;
        if (writes === 2) throw new Error("disk full");
        if (!real.writeFileBytesAtomic) throw new Error("Expected real.writeFileBytesAtomic");
        real.writeFileBytesAtomic(p, content, mode);
      },
    };
    expect(() => projectAgyExplicitSkills(failing, f.stateRoot, seat, declared)).toThrow(/disk full/);
    const recorded = (JSON.parse(fs.readFileSync(seat.explicitSkillsManifestPath, "utf8")) as { files: { path: string }[] }).files.map((e) => e.path);
    expect(recorded).toEqual(["house-doctrine/SKILL.md", "house-doctrine/references/guide.md"]);
    const result = projectAgyExplicitSkills(real, f.stateRoot, seat, []);
    expect(result.removed).toEqual(["house-doctrine/SKILL.md"]);
    // No file survives; the directory the failed write had already created stays empty (rmdir walks up only from a removed file).
    expect(fs.readdirSync(seat.skillsDir, { recursive: true }).filter((e) => fs.lstatSync(path.join(seat.skillsDir, String(e))).isFile())).toEqual([]);
  });
});


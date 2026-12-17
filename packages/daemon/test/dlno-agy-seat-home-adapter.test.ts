// workspaces-dlno.4: real-fs adapter tests for agy per-seat HOME isolation (1A + 2A + AGY_STATE_FOLDER protection).
// Threat line: Disabling the oc6z/dlno.1 global-hooks refusal without active symlink-free per-seat HOME isolation —
// or leaking an unguarded BASH_ENV into child test runners — lets operator hooks/permissions execute inside seats
// or corrupts child-process HOME.
import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { agySeatPaths, buildAgyLaunchState, copyAgyConversationIntoSeatHome, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { FilePathSafetyError, PathSafety, type AllowlistRoot } from "../src/domain/files/path-safety.js";
import { AGY_STATE_FOLDER, instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";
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
    readdir: (dir) => fs.readdirSync(dir),
    removeFile: (p) => { fs.unlinkSync(p); },
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, mode) => { fs.chmodSync(p, mode); },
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
    id: "binding-dlno-4",
    nodeId: mintNodeId("node-dlno-4"),
    tmuxSession: mintSessionName(session),
    tmuxWindow: null,
    tmuxPane: null,
    updatedAt: timeTextOf("2026-12-08T10:00:00.000Z"),
    cwd,
    model: "gemini-4-neon-high",
  };
}

function writeFileDeep(filePath: string, content: string | Uint8Array, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

function createFixture(): {
  root: string;
  daemonHome: string;
  openrigHome: string;
  stateRoot: string;
  cwd: string;
  operatorGeminiConfigDir: string;
} {
  const root = mkTemp(path.join(os.tmpdir(), "dlno-4-adapter-"));
  const daemonHome = path.join(root, "daemon-home");
  const openrigHome = path.join(root, "openrig-home");
  const stateRoot = path.join(openrigHome, "state", "agy");
  const cwd = path.join(root, "repo");
  const operatorGeminiConfigDir = path.join(daemonHome, ".gemini", "config");

  fs.mkdirSync(daemonHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });

  // Seed realistic operator auth files + global hooks.json that triggers dlno.1 when perSeatHome is off.
  writeFileDeep(path.join(daemonHome, ".gemini", "antigravity-cli", "jetski_state.pbtxt"), "account: op-v1\n");
  writeFileDeep(path.join(daemonHome, ".gemini", "antigravity-cli", "installation_id"), "install-id-v1\n");
  writeFileDeep(path.join(daemonHome, ".config", "antigravity", "credential-user-scope"), "scope-v1\n");
  writeFileDeep(path.join(daemonHome, ".gitconfig"), "[user]\n\tname = Operator\n");
  writeFileDeep(
    path.join(operatorGeminiConfigDir, "hooks.json"),
    JSON.stringify({ "personal-hook": { SessionStart: [{ type: "command", command: "echo personal" }] } }),
  );
  return { root, daemonHome, openrigHome, stateRoot, cwd, operatorGeminiConfigDir };
}

describe("workspaces-dlno.4 adapter: per-seat HOME isolation, 2A resume copy-in, and AGY_STATE_FOLDER protection", () => {
  it("lifts dlno.1 global-hooks refusal on linux with perSeatHome: true, writes 0700/0600 confined seeds + cache/onboarding.json (no config.json) + restore-child-home.sh, refreshes on change, and emits the 1A env block", async () => {
    const f = createFixture();
    const { tmux, sentCommands } = makeTmux();
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: "/opt/openrig/agy-status-hook.mjs",
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      daemonXdgConfigHome: path.join(f.daemonHome, ".config"),
      platform: "linux",
      perSeatHome: true,
      readinessPollMs: 1,
      readinessAttempts: 3,
      sleep: () => Promise.resolve(),
    });

    const binding = makeBinding(f.cwd);
    const result = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(true);

    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    expect(fs.statSync(seat.homeDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(seat.childHomeRestoreScriptPath).mode & 0o777).toBe(0o600);

    // Auth seeds copied with 0600, onboarding seeded at cache/onboarding.json (NOT config/config.json).
    const jetskiTarget = path.join(seat.homeDir, ".gemini", "antigravity-cli", "jetski_state.pbtxt");
    const installTarget = path.join(seat.homeDir, ".gemini", "antigravity-cli", "installation_id");
    const scopeTarget = path.join(seat.homeDir, ".config", "antigravity", "credential-user-scope");
    const onboardingTarget = path.join(seat.homeDir, ".gemini", "antigravity-cli", "cache", "onboarding.json");
    const configJsonTarget = path.join(seat.homeDir, ".gemini", "config", "config.json");

    expect(fs.readFileSync(jetskiTarget, "utf-8")).toBe("account: op-v1\n");
    expect(fs.readFileSync(installTarget, "utf-8")).toBe("install-id-v1\n");
    expect(fs.readFileSync(scopeTarget, "utf-8")).toBe("scope-v1\n");
    expect(fs.statSync(jetskiTarget).mode & 0o777).toBe(0o600);
    expect(fs.statSync(installTarget).mode & 0o777).toBe(0o600);
    expect(fs.statSync(scopeTarget).mode & 0o777).toBe(0o600);
    expect(fs.statSync(onboardingTarget).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(onboardingTarget, "utf-8"))).toEqual({
      consumerOnboardingComplete: true,
      enterpriseOnboardingComplete: true,
      onboardingComplete: true,
    });
    expect(fs.existsSync(configJsonTarget)).toBe(false);

    // Settings JSON trusts ONLY cwd and workspaceDir (never homeDir or daemonDir).
    const settingsRaw = fs.readFileSync(seat.settingsPath, "utf-8");
    expect(settingsRaw).not.toContain(seat.homeDir);
    expect(settingsRaw).not.toContain(seat.daemonDir);

    // Command includes HOME, XDG_*, HEAVY_RUN_DIR, GIT_CONFIG_GLOBAL, and BASH_ENV.
    const cmd = sentCommands[0] ?? "";
    expect(cmd).toContain(`HOME=${seat.homeDir}`);
    expect(cmd).toContain(`XDG_CONFIG_HOME=${path.join(seat.homeDir, ".config")}`);
    expect(cmd).toContain(`XDG_CACHE_HOME=${path.join(f.daemonHome, ".cache")}`);
    expect(cmd).toContain(`XDG_STATE_HOME=${path.join(f.daemonHome, ".local", "state")}`);
    expect(cmd).toContain(`XDG_DATA_HOME=${path.join(f.daemonHome, ".local", "share")}`);
    expect(cmd).toContain(`HEAVY_RUN_DIR=${path.join(f.daemonHome, ".local", "state", "heavy-run")}`);
    expect(cmd).toContain(`GIT_CONFIG_GLOBAL=${path.join(f.daemonHome, ".gitconfig")}`);
    expect(cmd).toContain(`BASH_ENV=${seat.childHomeRestoreScriptPath}`);

    // If a seeded file becomes world-readable or source updates, next launch refreshes and re-tightens to 0600.
    fs.chmodSync(scopeTarget, 0o644);
    writeFileDeep(path.join(f.daemonHome, ".gemini", "antigravity-cli", "jetski_state.pbtxt"), "account: op-v2\n");
    const relaunch = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(relaunch.ok).toBe(true);
    expect(fs.readFileSync(jetskiTarget, "utf-8")).toBe("account: op-v2\n");
    expect(fs.statSync(scopeTarget).mode & 0o777).toBe(0o600);
  });

  it("keeps the dlno.1 fail-closed fence intact when perSeatHome is false OR on darwin (launch & resume parity)", async () => {
    const f = createFixture();
    const { tmux } = makeTmux();
    const binding = makeBinding(f.cwd);
    const cid = "705349ac-40ac-46d1-a221-9edf4ef707b4";

    // perSeatHome: false on linux -> MUST refuse global hooks.json
    const offAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: "/opt/openrig/agy-status-hook.mjs",
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      perSeatHome: false,
    });
    const offLaunch = await offAdapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(offLaunch.ok).toBe(false);
    if (!offLaunch.ok) expect(offLaunch.error).toContain("hooks.json");

    // perSeatHome: true on darwin -> MUST still refuse global hooks.json (Linux-only per C2)
    const darwinAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: "/opt/openrig/agy-status-hook.mjs",
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "darwin",
      perSeatHome: true,
    });
    const darwinLaunch = await darwinAdapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(darwinLaunch.ok).toBe(false);
    if (!darwinLaunch.ok) expect(darwinLaunch.error).toContain("hooks.json");

    // Resume parity: AgyResumeAdapter with perSeatHome: false or darwin MUST also refuse global hooks.json
    const darwinResume = new AgyResumeAdapter(
      tmux,
      makeRealFsOps(),
      { stateRoot: f.stateRoot, statusHookPath: "/opt/openrig/agy-status-hook.mjs" },
      {
        operatorGeminiConfigDir: f.operatorGeminiConfigDir,
        daemonHome: f.daemonHome,
        platform: "darwin",
        perSeatHome: true,
      },
    );
    const resumeRes = await darwinResume.resume(must(binding.tmuxSession), "agy_id", cid, f.cwd);
    expect(resumeRes.ok).toBe(false);
    if (!resumeRes.ok) expect(resumeRes.message).toContain("hooks.json");
  });

  it("performs lazy one-time per-<cid> copy-in on resume (DB + -wal/-shm + .pb + brain/<cid>/ + annotations/implicit), skips conversation_summaries.db & history.jsonl, and never overwrites an existing seat conversation", async () => {
    const f = createFixture();
    const cid = "705349ac-40ac-46d1-a221-9edf4ef707b4";
    const otherCid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const srcCli = path.join(f.daemonHome, ".gemini", "antigravity-cli");

    const dbBytes = Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x00, 0x01, 0x02]);
    writeFileDeep(path.join(srcCli, "conversations", `${cid}.db`), dbBytes);
    writeFileDeep(path.join(srcCli, "conversations", `${cid}.db-wal`), Buffer.from([0xde, 0xad]));
    writeFileDeep(path.join(srcCli, "conversations", `${cid}.db-shm`), Buffer.from([0xbe, 0xef]));
    writeFileDeep(path.join(srcCli, "conversations", `${cid}.pb`), Buffer.from([0x0a, 0x0b]));
    writeFileDeep(path.join(srcCli, "conversations", `${otherCid}.db`), "other-seat-secret");
    writeFileDeep(path.join(srcCli, "brain", cid, "notes.md"), "# turn 1 memory\n");
    writeFileDeep(path.join(srcCli, "brain", cid, ".system_generated", "logs", "transcript.jsonl"), "{\"ok\":true}\n");
    writeFileDeep(path.join(srcCli, "annotations", `${cid}.pb`), "ann-bytes");
    writeFileDeep(path.join(srcCli, "implicit", `${cid}.json`), "{\"imp\":1}");
    // Shared singletons MUST NEVER be copied
    writeFileDeep(path.join(srcCli, "conversation_summaries.db"), "shared-summaries-must-not-copy");
    writeFileDeep(path.join(srcCli, "history.jsonl"), "shared-history-must-not-copy\n");

    const { tmux, sentCommands } = makeTmux();
    const resumeAdapter = new AgyResumeAdapter(
      tmux,
      makeRealFsOps(),
      { stateRoot: f.stateRoot, statusHookPath: "/opt/openrig/agy-status-hook.mjs" },
      {
        operatorGeminiConfigDir: f.operatorGeminiConfigDir,
        daemonHome: f.daemonHome,
        platform: "linux",
        perSeatHome: true,
        pollMs: 1,
        maxWaitMs: 10,
        sleep: () => Promise.resolve(),
      },
    );

    const session = mintSessionName("build-impl@openrig");
    const res1 = await resumeAdapter.resume(session, "agy_id", cid, f.cwd);
    expect(res1.ok).toBe(true);

    const seat = agySeatPaths(f.stateRoot, session);
    const dstCli = path.join(seat.homeDir, ".gemini", "antigravity-cli");
    expect(fs.readFileSync(path.join(dstCli, "conversations", `${cid}.db`))).toEqual(dbBytes);
    expect(fs.readFileSync(path.join(dstCli, "conversations", `${cid}.db-wal`))).toEqual(Buffer.from([0xde, 0xad]));
    expect(fs.readFileSync(path.join(dstCli, "conversations", `${cid}.db-shm`))).toEqual(Buffer.from([0xbe, 0xef]));
    expect(fs.readFileSync(path.join(dstCli, "conversations", `${cid}.pb`))).toEqual(Buffer.from([0x0a, 0x0b]));
    expect(fs.readFileSync(path.join(dstCli, "brain", cid, "notes.md"), "utf-8")).toBe("# turn 1 memory\n");
    expect(fs.readFileSync(path.join(dstCli, "brain", cid, ".system_generated", "logs", "transcript.jsonl"), "utf-8")).toBe("{\"ok\":true}\n");
    expect(fs.readFileSync(path.join(dstCli, "annotations", `${cid}.pb`), "utf-8")).toBe("ann-bytes");
    expect(fs.readFileSync(path.join(dstCli, "implicit", `${cid}.json`), "utf-8")).toBe("{\"imp\":1}");
    expect(fs.statSync(path.join(dstCli, "conversations", `${cid}.db`)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dstCli, "brain", cid)).mode & 0o777).toBe(0o700);

    // Must NOT copy other conversations or shared singletons; source stays intact (non-destructive).
    expect(fs.existsSync(path.join(dstCli, "conversations", `${otherCid}.db`))).toBe(false);
    expect(fs.existsSync(path.join(dstCli, "conversation_summaries.db"))).toBe(false);
    expect(fs.existsSync(path.join(dstCli, "history.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(srcCli, "conversations", `${cid}.db`))).toBe(true);

    // Resume command carries per-seat HOME + BASH_ENV.
    expect(sentCommands[0] ?? "").toContain(`HOME=${seat.homeDir}`);
    expect(sentCommands[0] ?? "").toContain(`BASH_ENV=${seat.childHomeRestoreScriptPath}`);

    // One-time copy guarantee: mutating seat's local copy must NOT be overwritten on a second resume.
    const progressed = Buffer.from("seat-progressed-turn-2");
    fs.writeFileSync(path.join(dstCli, "conversations", `${cid}.db`), progressed, { mode: 0o600 });
    const res2 = await resumeAdapter.resume(session, "agy_id", cid, f.cwd);
    expect(res2.ok).toBe(true);
    expect(fs.readFileSync(path.join(dstCli, "conversations", `${cid}.db`))).toEqual(progressed);
  });

  it("refuses symlinks in source auth seeds and inside source brain/<cid>/ on copy-in (launch & resume)", async () => {
    const f = createFixture();
    const secretFile = path.join(f.root, "outside-secret.txt");
    writeFileDeep(secretFile, "top-secret");

    // 1. Symlinked auth seed must fail closed
    const jetskiSrc = path.join(f.daemonHome, ".gemini", "antigravity-cli", "jetski_state.pbtxt");
    fs.unlinkSync(jetskiSrc);
    fs.symlinkSync(secretFile, jetskiSrc);

    const { tmux } = makeTmux();
    const binding = makeBinding(f.cwd, "sym-auth@openrig");
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: "/opt/openrig/agy-status-hook.mjs",
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      platform: "linux",
      perSeatHome: true,
    });
    const authRes = await adapter.launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) expect(authRes.error).toMatch(/symlink/i);

    // Restore auth seed; plant symlink inside brain/<cid>/ and test launchHarness({ resumeToken })
    fs.unlinkSync(jetskiSrc);
    writeFileDeep(jetskiSrc, "account: clean\n");
    const cid = "11111111-2222-4333-8444-555555555555";
    const srcCli = path.join(f.daemonHome, ".gemini", "antigravity-cli");
    writeFileDeep(path.join(srcCli, "conversations", `${cid}.db`), "db-bytes");
    fs.mkdirSync(path.join(srcCli, "brain", cid), { recursive: true, mode: 0o700 });
    fs.symlinkSync(secretFile, path.join(srcCli, "brain", cid, "escape.md"));

    const symBinding = makeBinding(f.cwd, "sym-brain@openrig");
    const brainRes = await adapter.launchHarness(symBinding, { name: must(symBinding.tmuxSession), resumeToken: cid });
    expect(brainRes.ok).toBe(false);
    if (!brainRes.ok) expect(brainRes.error).toMatch(/symlink/i);
  });

  it("pins AGY_STATE_FOLDER ('state/agy') in instanceCredentialPaths so file routes refuse reads and writes inside <seatHome> auth seeds", () => {
    expect(AGY_STATE_FOLDER).toBe(path.join("state", "agy"));
    const f = createFixture();
    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    const seedPath = path.join(seat.homeDir, ".config", "antigravity", "credential-user-scope");
    writeFileDeep(seedPath, "secret-scope");

    const io = createNodeFileIo();
    const protectedPaths = instanceCredentialPaths(f.openrigHome, {
      legacyRiggedHome: path.join(f.root, "legacy-rigged"),
      dbPath: null,
      transcriptsRoots: [],
    });
    expect(protectedPaths.folders).toContain(path.join(f.openrigHome, AGY_STATE_FOLDER));

    const roots: AllowlistRoot[] = [{ name: "home", canonicalPath: fs.realpathSync(f.openrigHome) }];
    const safety = new PathSafety(roots, io.reader, protectedPaths);
    const rel = path.relative(f.openrigHome, seedPath);

    let readCode = "resolved";
    try { safety.resolveFile("home", rel); } catch (err) { readCode = err instanceof FilePathSafetyError ? err.code : String(err); }
    expect(readCode).toBe("path_protected");

    let writeCode = "resolved";
    try { safety.resolvePath("home", rel); } catch (err) { writeCode = err instanceof FilePathSafetyError ? err.code : String(err); }
    expect(writeCode).toBe("path_protected");
  });

  function createF1MultiConversationFixture() {
    const f = createFixture();
    const cidA = "11111111-2222-4333-8444-555555555555";
    const cidASamePrefix = "11111111-9999-4333-8444-555555555555";
    const cidB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const cidC = "abcdef00-1111-4222-8333-444444444444";
    const srcCli = path.join(f.daemonHome, ".gemini", "antigravity-cli");

    for (const cid of [cidA, cidASamePrefix, cidB, cidC]) {
      writeFileDeep(path.join(srcCli, "conversations", `${cid}.db`), `db-${cid}`);
      writeFileDeep(path.join(srcCli, "brain", cid, "notes.md"), `brain-${cid}`);
      writeFileDeep(path.join(srcCli, "annotations", `${cid}.pbtxt`), `ann-${cid}`);
      writeFileDeep(path.join(srcCli, "implicit", `${cid}.pb`), `imp-${cid}`);
    }
    writeFileDeep(path.join(srcCli, "annotations", cidA), "ann-exact-no-ext");
    writeFileDeep(path.join(srcCli, "annotations", `${cidA}-sibling.pbtxt`), "ann-prefix-sibling-must-not-copy");
    writeFileDeep(path.join(srcCli, "annotations", `${cidA}2.pbtxt`), "ann-suffix-digit-must-not-copy");
    writeFileDeep(path.join(srcCli, "annotations", `${cidA}.`), "ann-trailing-dot-must-not-copy");
    writeFileDeep(path.join(srcCli, "implicit", `${cidA}-other.pb`), "imp-prefix-sibling-must-not-copy");
    writeFileDeep(path.join(srcCli, "implicit", `${cidA}x.pb`), "imp-suffix-char-must-not-copy");
    return { ...f, cidA, cidASamePrefix, cidB, cidC, srcCli };
  }

  for (const [label, badToken] of [
    ["dot '.'", "."],
    ["short token 'a'", "a"],
    ["8-hex prefix '11111111'", "11111111"],
  ] as const) {
    it(`F1: refuses ${label} fail-closed in copy-in, resume, and launch without copying any files`, async () => {
      const f = createF1MultiConversationFixture();
      const badSeat = agySeatPaths(f.stateRoot, `reject-${badToken.replace(/[^a-z0-9]/gi, "x")}@openrig`);
      expect(() =>
        copyAgyConversationIntoSeatHome(makeRealFsOps(), f.stateRoot, badSeat, {
          daemonHome: f.daemonHome,
          resumeToken: badToken,
        }),
      ).toThrow();
      expect(fs.existsSync(badSeat.homeDir)).toBe(false);

      const { tmux, sentCommands } = makeTmux();
      const resumeAdapter = new AgyResumeAdapter(
        tmux,
        makeRealFsOps(),
        { stateRoot: f.stateRoot, statusHookPath: "/opt/openrig/agy-status-hook.mjs" },
        {
          operatorGeminiConfigDir: f.operatorGeminiConfigDir,
          daemonHome: f.daemonHome,
          platform: "linux",
          perSeatHome: true,
          pollMs: 1,
          maxWaitMs: 10,
          sleep: () => Promise.resolve(),
        },
      );
      const res = await resumeAdapter.resume(mintSessionName("f1-resume@openrig"), "agy_id", badToken, f.cwd);
      expect(res.ok).toBe(false);
      expect(sentCommands).toHaveLength(0);

      const launchAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: makeRealFsOps(),
        stateRoot: f.stateRoot,
        statusHookPath: "/opt/openrig/agy-status-hook.mjs",
        operatorGeminiConfigDir: f.operatorGeminiConfigDir,
        daemonHome: f.daemonHome,
        platform: "linux",
        perSeatHome: true,
      });
      const binding = makeBinding(f.cwd, "f1-launch@openrig");
      const launchRes = await launchAdapter.launchHarness(binding, { name: must(binding.tmuxSession), resumeToken: badToken });
      expect(launchRes.ok).toBe(false);
      expect(sentCommands).toHaveLength(0);
    });
  }

  it("F1: full UUID copies ONLY exact <cid> and <cid>.<ext> entries and never copies siblings sharing a prefix", () => {
    const f = createF1MultiConversationFixture();
    const okSeat = agySeatPaths(f.stateRoot, "f1-ok@openrig");
    const copyRes = copyAgyConversationIntoSeatHome(makeRealFsOps(), f.stateRoot, okSeat, {
      daemonHome: f.daemonHome,
      resumeToken: f.cidA,
    });
    expect(copyRes.copied).toBe(true);
    const dstCli = path.join(okSeat.homeDir, ".gemini", "antigravity-cli");
    expect(fs.readFileSync(path.join(dstCli, "conversations", `${f.cidA}.db`), "utf-8")).toBe(`db-${f.cidA}`);
    expect(fs.readFileSync(path.join(dstCli, "brain", f.cidA, "notes.md"), "utf-8")).toBe(`brain-${f.cidA}`);
    expect(fs.readFileSync(path.join(dstCli, "annotations", f.cidA), "utf-8")).toBe("ann-exact-no-ext");
    expect(fs.readFileSync(path.join(dstCli, "annotations", `${f.cidA}.pbtxt`), "utf-8")).toBe(`ann-${f.cidA}`);
    expect(fs.readFileSync(path.join(dstCli, "implicit", `${f.cidA}.pb`), "utf-8")).toBe(`imp-${f.cidA}`);

    for (const other of [f.cidASamePrefix, f.cidB, f.cidC]) {
      expect(fs.existsSync(path.join(dstCli, "conversations", `${other}.db`)), other).toBe(false);
      expect(fs.existsSync(path.join(dstCli, "brain", other, "notes.md")), other).toBe(false);
      expect(fs.existsSync(path.join(dstCli, "annotations", `${other}.pbtxt`)), other).toBe(false);
      expect(fs.existsSync(path.join(dstCli, "implicit", `${other}.pb`)), other).toBe(false);
    }
    expect(fs.existsSync(path.join(dstCli, "annotations", `${f.cidA}-sibling.pbtxt`))).toBe(false);
    expect(fs.existsSync(path.join(dstCli, "annotations", `${f.cidA}2.pbtxt`))).toBe(false);
    expect(fs.existsSync(path.join(dstCli, "annotations", `${f.cidA}.`))).toBe(false);
    expect(fs.existsSync(path.join(dstCli, "implicit", `${f.cidA}-other.pb`))).toBe(false);
    expect(fs.existsSync(path.join(dstCli, "implicit", `${f.cidA}x.pb`))).toBe(false);
  });
});

// workspaces-dlno.7: agy 1.5.30/1.5.31 mark a signed-in HOME with a 0-byte ~/.gemini/antigravity-unified-session, and their login
// writes no .config/antigravity/credential-user-scope (measured with `agy login --status` in the dlno.6 private instance,
// 2026-12-15). A seat HOME without the marker launches to agy's login screen.
describe("workspaces-dlno.7: the per-seat HOME auth seed carries agy's signed-in marker", () => {
  function launchAdapter(f: ReturnType<typeof createFixture>, tmux: AgyTmuxSurface): AgyRuntimeAdapter {
    return new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps: makeRealFsOps(),
      stateRoot: f.stateRoot,
      statusHookPath: "/opt/openrig/agy-status-hook.mjs",
      operatorGeminiConfigDir: f.operatorGeminiConfigDir,
      daemonHome: f.daemonHome,
      daemonXdgConfigHome: path.join(f.daemonHome, ".config"),
      platform: "linux",
      perSeatHome: true,
      readinessPollMs: 1,
      readinessAttempts: 3,
      sleep: () => Promise.resolve(),
    });
  }
  const markerRel = path.join(".gemini", "antigravity-unified-session");

  it("seeds the 0-byte signed-in marker 0600 into the seat HOME, and a login without credential-user-scope still launches", async () => {
    const f = createFixture();
    writeFileDeep(path.join(f.daemonHome, markerRel), "");
    fs.unlinkSync(path.join(f.daemonHome, ".config", "antigravity", "credential-user-scope"));
    const { tmux } = makeTmux();
    const binding = makeBinding(f.cwd);
    const result = await launchAdapter(f, tmux).launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(true);

    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    const marker = path.join(seat.homeDir, markerRel);
    expect(fs.lstatSync(marker).isFile()).toBe(true);
    expect(fs.statSync(marker).size).toBe(0);
    expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(seat.homeDir, ".gemini", "antigravity-cli", "jetski_state.pbtxt"), "utf-8")).toBe("account: op-v1\n");
    expect(fs.readFileSync(path.join(seat.homeDir, ".gemini", "antigravity-cli", "installation_id"), "utf-8")).toBe("install-id-v1\n");
    expect(fs.existsSync(path.join(seat.homeDir, ".config", "antigravity", "credential-user-scope"))).toBe(false);
  });

  it("refuses a signed-in marker that is a symbolic link, before any seat is launched", async () => {
    const f = createFixture();
    writeFileDeep(path.join(f.root, "elsewhere"), "");
    fs.symlinkSync(path.join(f.root, "elsewhere"), path.join(f.daemonHome, markerRel));
    const { tmux, sentCommands } = makeTmux();
    const binding = makeBinding(f.cwd);
    const result = await launchAdapter(f, tmux).launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(`auth seed source "${path.join(f.daemonHome, markerRel)}"`);
    expect(sentCommands).toEqual([]);
  });

  it("a seated HOME that agy still treats as signed out fails the launch visibly as login_required (agy 1.5.31 pane), never a silent wait", async () => {
    const f = createFixture();
    writeFileDeep(path.join(f.daemonHome, markerRel), "");
    const { tmux } = makeTmux();
    // Verbatim tail of the pane agy 1.5.31 showed in the dlno.6 real run (real-run3.txt): no "your", no "Google OAuth".
    tmux.capturePaneContent = vi.fn(() => Promise.resolve("Select login method:\n> 1. Continue with Google\n  2. Use enterprise SSO\n↑/↓ Navigate · enter Select"));
    const binding = makeBinding(f.cwd);
    const result = await launchAdapter(f, tmux).launchHarness(binding, { name: must(binding.tmuxSession) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error).toContain("agy launch blocked (login_required)");
      expect(result.paneTail).toContain("Select login method");
    }
  });
});

// workspaces-dlno.6 item 2: a seat's own conversations under <seatHome>/.gemini/antigravity-cli/ survive the routine paths
// (relaunch, resume) and are refused by the file routes like the rest of the seat's state.
describe("workspaces-dlno.6: per-seat agy conversations are kept across relaunch and resume, and refused by the file routes", () => {
  const cid = "705349ac-40ac-46d1-a221-9edf4ef707b4";
  const otherCid = "11111111-2222-4333-8444-555555555555";

  function seatConversationFiles(seatHome: string): Map<string, string> {
    const cli = path.join(seatHome, ".gemini", "antigravity-cli");
    const out: Map<string, string> = new Map();
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else out.set(path.relative(cli, full), fs.readFileSync(full).toString("base64"));
      }
    };
    for (const sub of ["conversations", "brain", "annotations"]) if (fs.existsSync(path.join(cli, sub))) walk(path.join(cli, sub));
    return out;
  }

  function adapters(f: ReturnType<typeof createFixture>) {
    const { tmux } = makeTmux();
    const runtime = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux, fsOps: makeRealFsOps(), stateRoot: f.stateRoot, statusHookPath: "/opt/openrig/agy-status-hook.mjs",
      operatorGeminiConfigDir: f.operatorGeminiConfigDir, daemonHome: f.daemonHome, platform: "linux", perSeatHome: true,
      readinessPollMs: 1, readinessAttempts: 3, sleep: () => Promise.resolve(),
    });
    const resume = new AgyResumeAdapter(tmux, makeRealFsOps(), { stateRoot: f.stateRoot, statusHookPath: "/opt/openrig/agy-status-hook.mjs" }, {
      operatorGeminiConfigDir: f.operatorGeminiConfigDir, daemonHome: f.daemonHome, platform: "linux", perSeatHome: true,
      pollMs: 1, maxWaitMs: 10, sleep: () => Promise.resolve(),
    });
    return { runtime, resume };
  }

  it("a relaunch and a resume leave the seat's own conversation, brain transcript and annotations byte-identical, even when the operator holds an older copy", async () => {
    const f = createFixture();
    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    const seatCli = path.join(seat.homeDir, ".gemini", "antigravity-cli");
    const opCli = path.join(f.daemonHome, ".gemini", "antigravity-cli");
    writeFileDeep(path.join(seatCli, "conversations", `${cid}.db`), "seat-turn-9");
    writeFileDeep(path.join(seatCli, "conversations", `${cid}.pb`), "seat-pb-9");
    writeFileDeep(path.join(seatCli, "conversations", `${otherCid}.db`), "seat-other-3");
    writeFileDeep(path.join(seatCli, "brain", cid, ".system_generated", "logs", "transcript.jsonl"), "{\"turn\":9}\n");
    writeFileDeep(path.join(seatCli, "annotations", `${cid}.pb`), "seat-ann-9");
    // The operator's copy is older and different: any overwrite from it is visible.
    writeFileDeep(path.join(opCli, "conversations", `${cid}.db`), "operator-turn-1");
    writeFileDeep(path.join(opCli, "conversations", `${cid}.pb`), "operator-pb-1");
    writeFileDeep(path.join(opCli, "brain", cid, ".system_generated", "logs", "transcript.jsonl"), "{\"turn\":1}\n");
    const before = seatConversationFiles(seat.homeDir);
    expect(before.size).toBe(5);

    const { runtime, resume } = adapters(f);
    const binding = makeBinding(f.cwd);
    expect((await runtime.launchHarness(binding, { name: must(binding.tmuxSession) })).ok).toBe(true);
    expect((await runtime.launchHarness(binding, { name: must(binding.tmuxSession) })).ok).toBe(true);
    const session = mintSessionName("build-impl@openrig");
    expect((await resume.resume(session, "agy_id", cid, f.cwd)).ok).toBe(true);
    expect((await resume.resume(session, "agy_id", otherCid, f.cwd)).ok).toBe(true);

    expect(seatConversationFiles(seat.homeDir)).toEqual(before);
  });

  it("a seat that holds only <cid>.pb already holds the conversation: resume copies nothing in", async () => {
    const f = createFixture();
    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    const seatCli = path.join(seat.homeDir, ".gemini", "antigravity-cli");
    const opCli = path.join(f.daemonHome, ".gemini", "antigravity-cli");
    writeFileDeep(path.join(seatCli, "conversations", `${cid}.pb`), "seat-pb-only");
    writeFileDeep(path.join(opCli, "conversations", `${cid}.db`), "operator-db");
    writeFileDeep(path.join(opCli, "conversations", `${cid}.pb`), "operator-pb");
    writeFileDeep(path.join(opCli, "brain", cid, "notes.md"), "operator-brain");

    const { resume } = adapters(f);
    expect((await resume.resume(mintSessionName("build-impl@openrig"), "agy_id", cid, f.cwd)).ok).toBe(true);

    expect([...seatConversationFiles(seat.homeDir).entries()]).toEqual([[path.join("conversations", `${cid}.pb`), Buffer.from("seat-pb-only").toString("base64")]]);
  });

  it.each([
    ["a seat conversation database", path.join("conversations", `${cid}.db`)],
    ["a seat brain transcript", path.join("brain", cid, ".system_generated", "logs", "transcript.jsonl")],
  ])("%s under <seatHome> is refused by the file routes for a read and a write, under a root over the instance home", (_label, rel) => {
    const f = createFixture();
    const seat = agySeatPaths(f.stateRoot, "build-impl@openrig");
    const file = path.join(seat.homeDir, ".gemini", "antigravity-cli", rel);
    writeFileDeep(file, "conversation-bytes");
    const safety = new PathSafety([{ name: "home", canonicalPath: fs.realpathSync(f.openrigHome) }], createNodeFileIo().reader,
      instanceCredentialPaths(f.openrigHome, { legacyRiggedHome: path.join(f.root, "legacy-rigged"), dbPath: null, transcriptsRoots: [] }));
    const codeOf = (fn: () => unknown): string => {
      try { fn(); return "resolved"; } catch (err) { return err instanceof FilePathSafetyError ? err.code : String(err); }
    };
    const relToHome = path.relative(f.openrigHome, file);
    expect(codeOf(() => safety.resolveFile("home", relToHome))).toBe("path_protected");
    expect(codeOf(() => safety.resolvePath("home", relToHome))).toBe("path_protected");
  });

  it("N1 (verify-qa): readTranscriptPath hands back a per-seat brain transcript path, under the seat HOME, unchanged", () => {
    const f = createFixture();
    const { runtime } = adapters(f);
    const session = "build-impl@openrig";
    const seat = agySeatPaths(f.stateRoot, session);
    const brainTranscript = path.join(seat.homeDir, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs", "transcript.jsonl");
    writeFileDeep(brainTranscript, '{"step":1}\n');
    const nowMs = Date.now();
    writeFileDeep(seat.launchPath, JSON.stringify(buildAgyLaunchState("launch-n1", session, nowMs)));
    writeFileDeep(seat.statusPath, JSON.stringify({
      version: 1, sessionName: session, launchId: "launch-n1", ready: true, conversationId: cid, transcriptPath: brainTranscript,
      updatedAt: new Date(nowMs).toISOString(), statusUpdatedAt: nowMs,
    }));
    expect(runtime.readTranscriptPath(session)).toBe(brainTranscript);
    expect(brainTranscript.startsWith(`${seat.homeDir}${path.sep}`)).toBe(true);
  });
});

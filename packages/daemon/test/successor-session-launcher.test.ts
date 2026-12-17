import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { getSeatCwdFault, type SeatCwdFault } from "../src/domain/cwd-resolution.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { prepareHermeticEnv } from "./helpers/hermetic-env.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import type { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { collectAllowlistedProviderAuthEnv } from "../src/domain/provider/provider-credential-forwarding.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxOptionDefaultsApplier } from "../src/adapters/tmux-option-defaults.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { hostCodexWithTrustedHook, secondDaemonPolicyFor, type HostCodexFixture } from "./helpers/codex-shared-config-fixture.js";
import type { CodexConfigWritePolicy } from "../src/domain/provider/codex/codex-config-write-policy.js";
import { nodeShimFiles } from "../src/adapters/node-shim-files.js";
import { __shimSource } from "../src/domain/git-worktree-shim.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// The private-pane regression below requires local tmux and zsh; no live server is contacted.
const ZSH = spawnSync("sh", ["-c", "command -v zsh"], { encoding: "utf8" }).stdout.trim();
const HAS_TMUX = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

describe("SuccessorSessionLauncher", () => {
  let db: Database.Database;
  let discoveryRepo: DiscoveryRepository;
  let createSession: ReturnType<typeof vi.fn<TmuxAdapter["createSession"]>>;
  let listPanes: ReturnType<typeof vi.fn<TmuxAdapter["listPanes"]>>;
  let killSession: ReturnType<typeof vi.fn<TmuxAdapter["killSession"]>>;
  let respawnPane: ReturnType<typeof vi.fn<TmuxAdapter["respawnPane"]>>;
  let holdPane: ReturnType<typeof vi.fn<TmuxAdapter["holdPane"]>>;
  let signalPaneProcess: ReturnType<typeof vi.fn<TmuxAdapter["signalPaneProcess"]>>;
  let isPaneDead: ReturnType<typeof vi.fn<TmuxAdapter["isPaneDead"]>>;
  let launchHarness: ReturnType<typeof vi.fn<RuntimeAdapter["launchHarness"]>>;
  let checkReady: ReturnType<typeof vi.fn<RuntimeAdapter["checkReady"]>>;
  let getDefaultShell: ReturnType<typeof vi.fn<TmuxAdapter["getDefaultShell"]>>;
  let getPaneCommand: ReturnType<typeof vi.fn<TmuxAdapter["getPaneCommand"]>>;
  let capturePaneContent: ReturnType<typeof vi.fn<TmuxAdapter["capturePaneContent"]>>;
  // Per-seat codex homes need a WRITABLE openrig home in tests (was "/home",
  // unwritable, which silently skipped seeding).
  let seatHomes: string;

  beforeEach(() => {
    seatHomes = fs.mkdtempSync(path.join(os.tmpdir(), "ssl-openrig-home-"));
    db = createFullTestDb();
    discoveryRepo = new SqliteDiscoveryRepository(db);
    createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: true }));
    listPanes = vi.fn<TmuxAdapter["listPanes"]>(() => Promise.resolve([{ id: "%7", index: 0, cwd: "/w", width: 80, height: 24, active: true }]));
    killSession = vi.fn<TmuxAdapter["killSession"]>(() => Promise.resolve({ ok: true }));
    respawnPane = vi.fn<TmuxAdapter["respawnPane"]>(() => Promise.resolve({ ok: true }));
    holdPane = vi.fn<TmuxAdapter["holdPane"]>(() => Promise.resolve({ ok: true }));
    signalPaneProcess = vi.fn<TmuxAdapter["signalPaneProcess"]>(() => Promise.resolve({ ok: true }));
    // KI-14: default = healthy pane; the respawned pane comes up as a blank shell.
    getDefaultShell = vi.fn<TmuxAdapter["getDefaultShell"]>(() => Promise.resolve("/bin/zsh"));
    getPaneCommand = vi.fn<TmuxAdapter["getPaneCommand"]>(() => Promise.resolve("zsh"));
    // workspaces-o9o.3: the successor pane a not-ready failure quotes; empty by default, so no suffix.
    capturePaneContent = vi.fn<TmuxAdapter["capturePaneContent"]>(() => Promise.resolve(""));
    // Cutover: default = retiree exits gracefully (dead right after SIGTERM), so no forced fallback.
    isPaneDead = vi.fn<TmuxAdapter["isPaneDead"]>(() => Promise.resolve(true));
    // A live successor is launched via the runtime adapter (launchHarness + readiness), not left as a
    // bare shell. Default mock: launches ready with a scraped resume token.
    launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true, resumeToken: "codex-thread-xyz", resumeType: "codex_id" }));
    checkReady = vi.fn<RuntimeAdapter["checkReady"]>(() => Promise.resolve({ ready: true }));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(seatHomes, { recursive: true, force: true });
  });

  function fakeAdapter(runtime: string): RuntimeAdapter {
    return stubOf<RuntimeAdapter>({ runtime, launchHarness, checkReady });
  }

  function launcher(
    tmuxOptionDefaults?: TmuxOptionDefaultsApplier,
    sharedCodexHome = "/daemon-codex",
    overrides: Partial<ConstructorParameters<typeof SuccessorSessionLauncher>[2]> = {},
  ): SuccessorSessionLauncher {
    const tmux = stubOf<TmuxAdapter>({ createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, capturePaneContent });
    return new SuccessorSessionLauncher(tmux, discoveryRepo, { monotonicClock: { nowMs: () => Date.now() }, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, clock: systemClock,
      sessionEnv: { OPENRIG_HOME: seatHomes, HOME: "/daemon-home", CODEX_HOME: sharedCodexHome },
      newId: () => "01ABCDEFG",
      runtimeAdapters: { codex: fakeAdapter("codex") },
      readinessTimeoutMs: 50,
      seatCwdFault: () => null, // "/w" is a fake path: the folder check is a fake, never the disk
      sleep: async () => { await Promise.resolve(); },
      exitPollMs: 1,
      exitTimeoutMs: 5,
      tmuxOptionDefaults,
      ...overrides,
    });
  }

  it("31qf.3 refuses cutover before touching the retiree when the internal final check fails", async () => {
    const beforeTermination = vi.fn(() => Promise.resolve(false));
    const beforeReplacement = vi.fn();
    const result = await launcher().createSuccessor({
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"), beforeTermination, beforeReplacement,
    });
    expect(result).toMatchObject({ ok: false, code: "renewal_deferred", replacementStarted: false });
    expect(beforeTermination).toHaveBeenCalledOnce();
    expect(beforeReplacement).not.toHaveBeenCalled();
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
  });

  it("refuses a relative shared Codex home before starting a successor", async () => {
    const result = await launcher(undefined, "relative-codex-home").createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(result).toMatchObject({ ok: false, code: "codex_home_invalid", replacementStarted: false });
    expect(createSession).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
  });

  it("refuses the cutover before touching the retiree when its start marker cannot be recorded", async () => {
    const marker = vi.fn(() => { throw new Error("event log unavailable"); });
    const result = await launcher().createSuccessor({
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
      beforeReplacement: marker,
    });
    expect(result).toMatchObject({ ok: false, code: "handover_start_unrecorded", replacementStarted: false });
    expect(marker).toHaveBeenCalledOnce();
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(holdPane).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
  });

  it("preserves an operator's Beads actor during handover", async () => {
    const result = await launcher(undefined, undefined, { sessionEnv: { BEADS_ACTOR: "parent-seat" }, runtimeSessionEnv: { codex: { BEADS_ACTOR: "operator-choice" } } }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(result.ok).toBe(true);
    expect((must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env["BEADS_ACTOR"]).toBe("operator-choice");
  });

  it("uses the filtered provider environment for the successor", async () => {
    const filtered = collectAllowlistedProviderAuthEnv("OPENAI_API_KEY,OPENAI_API_KEY_EXTRA,openai_api_key,OTHER_SECRET", {
      OPENAI_API_KEY: "synthetic", OPENAI_API_KEY_EXTRA: "synthetic-extra", openai_api_key: "synthetic-lower", OTHER_SECRET: "synthetic-other",
    });
    const result = await launcher(undefined, undefined, { sessionEnv: { OPENRIG_HOME: seatHomes, ...filtered } }).createSuccessor({
      beforeReplacement: () => { return; }, node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(result.ok).toBe(true);
    const env = must(must(respawnPane.mock.calls[0])[2]).env;
    expect(env).toMatchObject({ OPENAI_API_KEY: "synthetic" });
    expect(env).not.toHaveProperty("OPENAI_API_KEY_EXTRA");
    expect(env).not.toHaveProperty("openai_api_key");
    expect(env).not.toHaveProperty("OTHER_SECRET");
  });

  // workspaces-pocg.2 group 2 (battery H7): the successor's transient launch binding names the host it runs on, from the HostEnvironment the launcher was given.
  it.each([["hc", { attachmentType: "hc", tmuxPane: null, terminalAddress: "%42" }], ["tmux", { attachmentType: "tmux", tmuxPane: "%42" }]] as const)(
    "the successor's launch binding follows the host (%s)", async (hostKind, expected) => {
      listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
      const res = await launcher(undefined, undefined, { host: fixedHostEnvironment({ hostKind }) }).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-impl@rig"),
      });
      expect(res.ok).toBe(true);
      expect(must(launchHarness.mock.calls[0])[0]).toMatchObject(expected);
    });

  it("MONEY PROOF (0.5.2-07): the successor's launch binding carries the SPEC-pinned model, not the runtime default", async () => {
    // Boot cheap → hand over → the successor LAUNCH must carry the spec's model. The adapter emits
    // -m/--model from binding.model (51-07 A1); this pins that the handover FEEDS it the spec model.
    // Absent = the founder-designed topology silently drifts from its spec at every handover.
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", model: "gpt-5.4-cheap" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = must(launchHarness.mock.calls[0])[0] as { model?: string };
    expect(binding.model).toBe("gpt-5.4-cheap");
  });

  it("workspaces-8en0: a successor's seat credential rides its respawn env and is not unset; without one, the retiree's is unset", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const claude = { "claude-code": fakeAdapter("claude-code") };
    const credential = `orseat1_${"s".repeat(43)}`;
    expect((await launcher(undefined, "/daemon-codex", { runtimeAdapters: claude }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w", claudeConfigDir: seatHomes },
      departingSessionName: mintSessionName("dev-impl@rig"), occupantGeneration: "gen-2", seatCredential: credential,
    })).ok).toBe(true);
    const opts = must(respawnPane.mock.calls[0])[2] as { env: Record<string, string>; unsetEnv?: string[] };
    expect(opts.env["OPENRIG_SEAT_CREDENTIAL"]).toBe(credential);
    expect(opts.env["OPENRIG_OCCUPANT_GENERATION"]).toBe("gen-2");
    expect(opts).not.toHaveProperty("unsetEnv");
  });

  it("the successor runs on the seat's own Claude home; a seat without one exports none; a gone home refuses before the retiree is touched", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const claude = { "claude-code": fakeAdapter("claude-code") };
    const ok = await launcher(undefined, "/daemon-codex", { runtimeAdapters: claude }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w", claudeConfigDir: seatHomes },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(ok.ok).toBe(true);
    expect((must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env["CLAUDE_CONFIG_DIR"]).toBe(seatHomes);
    // workspaces-8en0: this successor carries no seat credential, so the retiree's is unset (the only name unset here).
    expect((must(respawnPane.mock.calls[0])[2] as { unsetEnv?: string[] }).unsetEnv).toEqual(["OPENRIG_SEAT_CREDENTIAL"]);

    respawnPane.mockClear();
    await launcher(undefined, "/daemon-codex", { runtimeAdapters: claude }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect((must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    // A seat with no home of its own (e.g. after set-claude-home --clear) removes the session's earlier value (tmux keeps it).
    expect((must(respawnPane.mock.calls[0])[2] as { unsetEnv?: string[] }).unsetEnv).toEqual(["CLAUDE_CONFIG_DIR", "OPENRIG_SEAT_CREDENTIAL"]);

    respawnPane.mockClear(); signalPaneProcess.mockClear();
    const refused = await launcher(undefined, "/daemon-codex", {
      runtimeAdapters: claude,
      seatCwdFault: (dir) => (dir === "/w" ? null : getSeatCwdFault(dir, nodeCwdFs)),
    }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w", claudeConfigDir: path.join(seatHomes, "gone") },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(refused).toMatchObject({ ok: false, code: "claude_config_dir_missing", replacementStarted: false });
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
  });

  // workspaces-o9o.10 review, finding 1: a handover launches the successor without NodeLauncher, so it must give the same
  // no-model warning a fresh launch gives for a Claude seat with its own home and no model of its own.
  it("warns, and still launches, when a Claude seat's own home sets no model and the seat has none (workspaces-o9o.10)", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const claudeHomeRead = { exists: (p: string) => fs.existsSync(p), isDirectory: (p: string) => fs.statSync(p).isDirectory(), readFile: (p: string) => fs.readFileSync(p, "utf8") };
    const adapters = { "claude-code": fakeAdapter("claude-code"), stub: fakeAdapter("stub") };
    const noModel = (warnings: string[] | undefined) => (warnings ?? []).filter((w) => w.includes("sets no model"));
    const settings = path.join(seatHomes, "settings.json");
    for (const runtime of ["claude-code", "stub"]) {
      const res = await launcher(undefined, "/daemon-codex", { runtimeAdapters: adapters, claudeHomeRead }).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("node-1"), runtime, cwd: "/w", claudeConfigDir: seatHomes },
        departingSessionName: mintSessionName("dev-impl@rig"),
      });
      expect(res.ok).toBe(true);
      const found = res.ok ? noModel(res.warnings) : [];
      expect(found).toHaveLength(1);
      expect(must(found[0]).startsWith(`${settings} sets no model and the seat has none of its own, `)).toBe(true);
      expect(found[0]).toContain("Pin one with: rig seat set-model dev-impl@rig --model <model>");
    }

    // Controls: a seat with a model of its own, and a home whose settings.json sets one, get no warning.
    const withModel = await launcher(undefined, "/daemon-codex", { runtimeAdapters: adapters, claudeHomeRead }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w", claudeConfigDir: seatHomes, model: "opus" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(withModel.ok && noModel(withModel.warnings)).toEqual([]);
    const codexSeat = await launcher(undefined, "/daemon-codex", { claudeHomeRead }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", claudeConfigDir: seatHomes },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(codexSeat.ok && noModel(codexSeat.warnings)).toEqual([]);
    fs.writeFileSync(settings, JSON.stringify({ model: "sonnet" }));
    const homeSetsOne = await launcher(undefined, "/daemon-codex", { runtimeAdapters: adapters, claudeHomeRead }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w", claudeConfigDir: seatHomes },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(homeSetsOne.ok && noModel(homeSetsOne.warnings)).toEqual([]);
  });

  // OF-115: a profile withheld for carrying a seat identity, and a per-seat home that could not be made, are told in the
  // handover result, as a fresh launch tells them. (Before, the first was a console line and the second was silent.)
  it("tells the handover result which codex profile was withheld, by name and variable, never by value", async () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), "ssl-shared-codex-"));
    try {
      fs.writeFileSync(path.join(shared, "of115.config.toml"), '[shell_environment_policy.set]\nOPENRIG_SESSION_NAME = "other-seat-value@rig"\n');
      const res = await launcher(undefined, shared).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-impl@rig"),
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("expected ok");
      const told = (res.warnings ?? []).filter((w) => w.includes("of115.config.toml"));
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("OPENRIG_SESSION_NAME");
      expect(told[0]).not.toContain("other-seat-value");
    } finally {
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });

  // OF-183: the successor's CODEX_HOME symlinks the host-wide config.toml, so a handover used to mirror hook trust into it.
  describe("OF-183 the shared Codex config.toml on a codex handover", () => {
    let fx: HostCodexFixture;
    beforeEach(() => { fx = hostCodexWithTrustedHook("ssl-of183-"); });
    afterEach(() => { fx.cleanup(); });

    const handOver = async (policy?: CodexConfigWritePolicy) => {
      const res = await launcher(undefined, fx.codexHome, {
        sessionEnv: { OPENRIG_HOME: fx.scratchOpenrigHome, HOME: "/daemon-home", CODEX_HOME: fx.codexHome },
        ...(policy ? { codexConfigWritePolicy: policy } : {}),
      }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res.ok).toBe(true);
    };

    it("a handover by a daemon that is not the host's installed one leaves the shared config.toml byte-identical", async () => {
      const before = fs.readFileSync(fx.config);
      await handOver(secondDaemonPolicyFor(fx));
      expect(fs.readFileSync(fx.config).equals(before)).toBe(true);
    });

    it("CONTROL: with no restriction the same handover mirrors the seat's hook trust into the shared file", async () => {
      const before = fs.readFileSync(fx.config);
      await handOver();
      expect(fs.readFileSync(fx.config).equals(before)).toBe(false);
    });
  });

  // workspaces-o5hv (Jim, 2026-12-01: refuse; reverses o9o.151's shared-home fallback for this case). This row was "tells the handover
  // result when the per-seat codex home could not be made, and still hands over": the same blocked home now stops the handover before
  // the retiree is touched, naming the failure, so the successor never starts on the shared home.
  it("workspaces-o5hv: a per-seat codex home that cannot be made (ENOTDIR) stops the handover before the retiree is touched, naming the failure", async () => {
    fs.writeFileSync(path.join(seatHomes, "codex-seats"), "not a directory");
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
      occupantGeneration: "g-1",
    });
    expect(res).toMatchObject({ ok: false, code: "codex_seat_home_failed", step: "resolve_pane", replacementStarted: false });
    if (res.ok) throw new Error("expected a refusal");
    expect(res.message).toContain("ENOTDIR");
    expect(res.message).toContain("never launches on the shared");
    expect(res.message).toContain("left as it is");
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("workspaces-jbbpg: a regular file at this seat's own codex home stops handover with codex_seat_home_failed before touching the retiree", async () => {
    const seatHome = codexSeatHomePath(seatHomes, mintSessionName("dev-impl@rig"));
    fs.mkdirSync(path.dirname(seatHome), { recursive: true });
    fs.writeFileSync(seatHome, "blocking file");
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
      occupantGeneration: "g-1",
    });
    expect(res).toMatchObject({ ok: false, code: "codex_seat_home_failed", step: "resolve_pane", replacementStarted: false });
    if (res.ok) throw new Error("expected a refusal");
    expect(res.message).toContain("not a directory");
    expect(res.message).toContain("left as it is");
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it.skipIf(process.getuid?.() === 0)("workspaces-o5hv: a seat-home link that cannot be made (EACCES) stops the handover before the retiree is touched", async () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), "ssl-o5hv-shared-"));
    const seatHome = codexSeatHomePath(seatHomes, mintSessionName("dev-impl@rig"));
    try {
      fs.writeFileSync(path.join(shared, "AGENTS.md"), "shared agents notes\n");
      fs.mkdirSync(seatHome, { recursive: true });
      fs.chmodSync(seatHome, 0o500); // the seat home exists but takes no new link
      const res = await launcher(undefined, shared).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-impl@rig"),
        occupantGeneration: "g-1",
      });
      expect(res).toMatchObject({ ok: false, code: "codex_seat_home_failed", step: "resolve_pane", replacementStarted: false });
      if (res.ok) throw new Error("expected a refusal");
      expect(res.message).toContain("EACCES");
      expect(signalPaneProcess).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
    } finally {
      fs.chmodSync(seatHome, 0o700);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });

  it("o9o.123: the successor launch's own warnings ride the handover result (a Code Mode answer it did not write)", async () => {
    launchHarness.mockResolvedValueOnce({ ok: true, warnings: ["code_mode: /h/.claude.json already answers codeModeCaveatsAcceptedV1=false"] });
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.warnings).toEqual(["code_mode: /h/.claude.json already answers codeModeCaveatsAcceptedV1=false"]);
  });

  it("a healthy codex handover carries no seat-home warning", async () => {
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.warnings).toBeUndefined();
  });

  it("the successor carries the resolved kernel operational default", async () => {
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", kernelAuthority: true, launchPosture: "full_bypass" },
      departingSessionName: mintSessionName("dev-impl@kernel"),
    });
    expect(res.ok).toBe(true);
    expect(must(launchHarness.mock.calls[0])[0]).toMatchObject({ kernelAuthority: true, launchPosture: "full_bypass" });
  });

  it("the successor keeps the saved non-interruptive rig choice", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", nonInterruptive: true, launchPosture: "full_bypass" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    expect(must(launchHarness.mock.calls[0])[0]).toMatchObject({ nonInterruptive: true, launchPosture: "full_bypass" });
  });

  it("#75: the successor's launch binding carries the configured effort", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", effort: "high" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = must(launchHarness.mock.calls[0])[0] as { effort?: string };
    expect(binding.effort).toBe("high");
  });

  it.each([[true], [undefined]])("the successor's launch binding carries the seat's remote_control declaration (%s)", async (remoteControl) => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", ...(remoteControl ? { remoteControl } : {}) },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    const binding = must(launchHarness.mock.calls[0])[0];
    if (remoteControl) expect(binding.remoteControl).toBe(true);
    else expect("remoteControl" in binding).toBe(false);
    const opts = must(must(respawnPane.mock.calls[0])[2]);
    if (remoteControl) expect(opts.remoteControl).toBe(true);
    else expect("remoteControl" in opts).toBe(false);
  });

  it.each([[true], [undefined]])("the successor's launch binding carries the seat's code_mode declaration (%s) (workspaces-o9o.123)", async (codeMode) => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", ...(codeMode ? { codeMode } : {}) },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    const binding = must(launchHarness.mock.calls[0])[0];
    if (codeMode) expect(binding.codeMode).toBe(true);
    else expect("codeMode" in binding).toBe(false);
  });

  it.each([[true], [undefined]])("the Claude successor carries its Chrome declaration (%s)", async (chrome) => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher(undefined, undefined, { runtimeAdapters: { "claude-code": fakeAdapter("claude-code") } }).createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "claude-code", cwd: "/w", ...(chrome ? { chrome } : {}) },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    expect(must(launchHarness.mock.calls[0])[0].chrome).toBe(chrome);
  });

  it.each([[true], [undefined]])("the successor's launch binding carries the seat's ask_in_modal declaration (%s)", async (askInModal) => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w", ...(askInModal ? { askInModal } : {}) },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });
    expect(res.ok).toBe(true);
    const binding = must(launchHarness.mock.calls[0])[0];
    if (askInModal) expect(binding.askInModal).toBe(true);
    else expect("askInModal" in binding).toBe(false);
  });

  it("CUTOVER: terminates the retiree then respawns (no -k) into the DEPARTING pane (preserved name, same pane id)", async () => {
    // A SEAT = one durable tmux session; the successor takes over the retiree's EXACT pane so native
    // scrollback survives. The retiree is terminated IN PLACE first (remain-on-exit → graceful SIGTERM),
    // then respawn-pane WITHOUT -k reuses the dead pane (respawn -k would CLEAR scrollback). No fresh
    // new-session, no -h shuffle: the canonical session name is preserved and the pane id is unchanged.
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);

    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");

    // No fresh session — the retiree's pane is reused in place.
    expect(createSession).not.toHaveBeenCalled();
    // The DEPARTING session's pane is resolved (to take it over), then respawned in place.
    expect(listPanes).toHaveBeenCalledWith("dev-impl@rig");
    expect(respawnPane).toHaveBeenCalledTimes(1);
    const [paneTarget, command, opts] = must(respawnPane.mock.calls[0]);
    expect(paneTarget).toBe("%42");
    // KI-14: EXPLICIT blank shell — an undefined command re-runs the pane's creation command,
    // which on adopted panes is a full `codex … resume <old-token>` invocation.
    expect(command).toBe("/bin/zsh");
    expect(opts).toMatchObject({ cwd: "/w" });
    // Identity env carries the PRESERVED canonical session name (never a -h successor name) + the
    // daemon session env (self-identify + activity report like a launched seat).
    expect(opts?.env).toMatchObject({
      OPENRIG_NODE_ID: "node-1",
      OPENRIG_SESSION_NAME: "dev-impl@rig",
      BEADS_ACTOR: "dev-impl@rig",
      OPENRIG_RUNTIME: "codex",
      OPENRIG_HOME: seatHomes,
      HOME: "/daemon-home",
      // per-seat codex home OVERRIDES the sessionEnv projection (the fix for
      // shared app-server env freezing — the successor keeps the canonical
      // name, so the seat home keys on it too)
      CODEX_HOME: path.join(seatHomes, "codex-seats", "dev-impl@rig"),
    });

    // Retiree terminated IN PLACE before the respawn: remain-on-exit set, then GRACEFUL SIGTERM; the
    // pane went dead on the first probe, so NO forced KILL. respawn happens only after the pane is dead.
    expect(holdPane).toHaveBeenCalledWith("%42");
    expect(signalPaneProcess).toHaveBeenCalledWith("%42", "TERM");
    expect(signalPaneProcess).not.toHaveBeenCalledWith("%42", "KILL");
    expect(must(holdPane.mock.invocationCallOrder[0])).toBeLessThan(must(signalPaneProcess.mock.invocationCallOrder[0]));
    expect(must(respawnPane.mock.invocationCallOrder[0])).toBeGreaterThan(must(signalPaneProcess.mock.invocationCallOrder[0]));

    // launchHarness drives the harness into the SAME preserved session/pane; readiness ran; the
    // launch resume token is captured + returned (persisted at commit by the composer, never here).
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const [binding, launchOpts] = must(launchHarness.mock.calls[0]);
    expect(binding).toMatchObject({ tmuxSession: "dev-impl@rig", tmuxPane: "%42", cwd: "/w" });
    expect(launchOpts).toMatchObject({ name: "dev-impl@rig" });
    expect(checkReady).toHaveBeenCalled();
    expect(res.resumeToken).toBe("codex-thread-xyz");
    expect(res.resumeType).toBe("codex_id");
    expect(res.tmuxSession).toBe("dev-impl@rig");
    expect(res.tmuxPane).toBe("%42");
    // Order: resolve departing pane → terminate → respawn in place → launch the harness into it.
    expect(must(respawnPane.mock.invocationCallOrder[0])).toBeGreaterThan(must(listPanes.mock.invocationCallOrder[0]));
    expect(must(launchHarness.mock.invocationCallOrder[0])).toBeGreaterThan(must(respawnPane.mock.invocationCallOrder[0]));

    // Recorded as an ACTIVE, UNMANAGED discovery candidate on the PRESERVED name (commit rebinds to it);
    // no binding/session rows are created here — the commit is the sole rebind.
    const row = discoveryRepo.getDiscoveredSession(res.discoveredId);
    expect(row).toMatchObject({ tmuxSession: "dev-impl@rig", tmuxPane: "%42", status: "active", claimedNodeId: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bindings").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("o9o.151 ruling (a): a shared Codex login the rule refuses stops the handover before the retiree is touched", async () => {
    const codex = fs.mkdtempSync(path.join(os.tmpdir(), "successor-refused-codex-"));
    try {
      fs.writeFileSync(path.join(codex, "auth.json"), '{"note":"login"}');
      fs.chmodSync(path.join(codex, "auth.json"), 0o644);
      const result = await launcher(undefined, codex).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-impl@rig"),
        occupantGeneration: "g-1",
      });
      expect(result).toMatchObject({ ok: false, code: "seat_credential_refused", replacementStarted: false });
      expect(signalPaneProcess).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(codex, { recursive: true, force: true });
    }
  });

  it("carries the supplied generation exactly and never lets ambient session env override it", async () => {
    const tmux = stubOf<TmuxAdapter>({ createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, capturePaneContent });
    const subject = new SuccessorSessionLauncher(tmux, discoveryRepo, { monotonicClock: { nowMs: () => Date.now() }, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, clock: systemClock,
      sessionEnv: { OPENRIG_OCCUPANT_GENERATION: "stale-ambient-generation" },
      newId: () => "01ABCDEFG",
      runtimeAdapters: { codex: fakeAdapter("codex") },
      readinessTimeoutMs: 50,
      seatCwdFault: () => null, // "/w" is a fake path: the folder check is a fake, never the disk
      sleep: async () => { await Promise.resolve(); },
      exitPollMs: 1,
      exitTimeoutMs: 5,
    });

    const result = await subject.createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
      occupantGeneration: "reserved-generation",
    });

    expect(result.ok).toBe(true);
    expect(must(respawnPane.mock.calls[0])[2]?.env?.["OPENRIG_OCCUPANT_GENERATION"]).toBe("reserved-generation");
  });

  it("CUTOVER forced fallback: retiree survives graceful SIGTERM → bounded SIGKILL, then respawns", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    // The pane stays live through the graceful window; only the forced KILL makes it dead.
    let killed = false;
    signalPaneProcess.mockImplementation((_p: string, sig: string) => { if (sig === "KILL") killed = true; return Promise.resolve({ ok: true }); });
    isPaneDead.mockImplementation(() => Promise.resolve(killed));

    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });

    expect(res.ok).toBe(true);
    expect(signalPaneProcess).toHaveBeenCalledWith("%42", "TERM");
    expect(signalPaneProcess).toHaveBeenCalledWith("%42", "KILL"); // graceful failed → forced fallback
    expect(respawnPane).toHaveBeenCalledTimes(1); // respawn only after the pane died (post-KILL)
    expect(launchHarness).toHaveBeenCalledTimes(1);
  });

  it("retiree NEVER exits (survives TERM and KILL) → structured retiree_not_terminated, NO respawn (never clobber a live retiree)", async () => {
    isPaneDead.mockResolvedValue(false); // never becomes dead
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "create_successor", code: "retiree_not_terminated" });
    expect(signalPaneProcess).toHaveBeenCalledWith("%7", "TERM");
    expect(signalPaneProcess).toHaveBeenCalledWith("%7", "KILL");
    // The pane never died → we NEVER respawn (respawn over a live retiree would fail/clobber) and never launch.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("preserves structured tmux failures when process/pane truth cannot prove cutover", async () => {
    holdPane.mockResolvedValue({ ok: false, code: "option_failed", message: "remain rejected" });
    signalPaneProcess.mockImplementation((_pane: string, signal: string) => Promise.resolve({
      ok: false,
      code: "signal_failed",
      message: `${signal} rejected`,
    }));
    isPaneDead.mockResolvedValue(false);

    const result = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("a@r"),
    });

    expect(result).toMatchObject({ ok: false, code: "retiree_not_terminated", replacementStarted: false });
    expect((result as { message: string }).message).toContain("pane hold: remain rejected");
    expect((result as { message: string }).message).toContain("TERM: TERM rejected");
    expect((result as { message: string }).message).toContain("KILL: KILL rejected");
  });

  it("marks physical replacement before respawn when remain-on-exit fails but TERM removes the pane", async () => {
    const replacementStarted = vi.fn();
    holdPane.mockResolvedValue({ ok: false, code: "unknown", message: "option rejected" });
    signalPaneProcess.mockResolvedValue({ ok: true });
    isPaneDead.mockResolvedValue(true); // production adapter: a known-missing pane proves the retiree is gone
    respawnPane.mockResolvedValue({ ok: false, code: "session_not_found", message: "can't find pane" });

    const result = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("a@r"),
      onReplacementStarted: replacementStarted,
    });

    expect(result).toMatchObject({ ok: false, replacementStarted: true });
    expect(replacementStarted).toHaveBeenCalledTimes(1);
    expect(must(replacementStarted.mock.invocationCallOrder[0])).toBeLessThan(must(respawnPane.mock.invocationCallOrder[0]));
  });

  it("UNWIND INVARIANT: a failed successor launch NEVER kills the retiree's preserved session — it stays re-wakeable from its session file", async () => {
    // The new safety invariant (cutover): the retiree exits in place; its provider session file is the
    // durable wake target. So when the successor's launch/readiness FAILS after the respawn, unwind must
    // NOT killSession the preserved seat (that would destroy the recoverable state) — it returns a
    // structured start_agent failure and leaves the re-wakeable shell in the pane.
    launchHarness.mockResolvedValue({ ok: false, error: "codex binary not found" });

    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
    });

    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_launch_failed" });
    expect((res as { message: string }).message).toContain("codex binary not found");
    // The preserved seat's session is NEVER killed on unwind (retiree state stays recoverable).
    expect(killSession).not.toHaveBeenCalled();
    // No discovery candidate was committed for a failed successor.
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("readiness timeout → structured start_agent failure, preserved seat NOT killed, no candidate", async () => {
    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready" });
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  // workspaces-o9o.3: a successor that never becomes ready says what its pane showed, redacted.
  it("readiness timeout quotes the successor pane's last lines, with secret-shaped tokens redacted (workspaces-o9o.3)", async () => {
    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    const token = "sk-" + "proj0123456789abcdefXYZ";
    capturePaneContent.mockResolvedValue(`KEY=${token}\n[oh-my-zsh] Would you like to update? [Y/n] codex\n`);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready" });
    if (res.ok) throw new Error("unreachable");
    expect(res.message).toContain("pane: KEY=[REDACTED] | [oh-my-zsh] Would you like to update? [Y/n] codex");
    expect(res.message).not.toContain(token);
  });

  it("reads the successor pane with wrapped lines joined, so a soft-wrapped token is redacted whole (workspaces-o9o.3 review)", async () => {
    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    capturePaneContent.mockImplementation((_s: string, _n?: number, opts?: { joinWrappedLines?: boolean }) =>
      Promise.resolve(opts?.joinWrappedLines ? "KEY sk-abcdefghijklmnopqrstuvwxyz0123\n" : "KEY sk-abcdefghijklm\nnopqrstuvwxyz0123\n"));
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    if (res.ok) throw new Error("unreachable");
    expect(res.message).toContain("pane: KEY [REDACTED]");
    expect(res.message).not.toContain("nopqrstuvwxyz0123");
  });

  it("an attention gate keeps its own reason and quotes no pane (workspaces-o9o.3)", async () => {
    checkReady.mockResolvedValue({ ready: false, reason: "Codex is waiting for workspace trust approval.", code: "trust_gate" });
    capturePaneContent.mockResolvedValue("Do you trust the files in this folder? [Y/n]\n");
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_attention_required",
      message: "Successor did not become a ready agent: Codex is waiting for workspace trust approval." });
  });

  describe("readiness deadline", () => {
    it("reads the injected monotonic clock during readiness polling", async () => {
      const clock = { nowMs: vi.fn(() => 10_000) };
      checkReady.mockResolvedValueOnce({ ready: false }).mockResolvedValueOnce({ ready: true });
      const res = await launcher(undefined, "/daemon-codex", { monotonicClock: clock }).createSuccessor({
        beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r"),
      });
      expect(res.ok).toBe(true);
      expect(clock.nowMs.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
    });

    afterEach(() => vi.useRealTimers());

    function timedLauncher(timeoutMs?: number, readinessSettings?: Pick<SettingsStore, "resolveOne">): SuccessorSessionLauncher {
      const tmux = stubOf<TmuxAdapter>({ createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, capturePaneContent });
      return new SuccessorSessionLauncher(tmux, discoveryRepo, { monotonicClock: { nowMs: () => Date.now() }, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, clock: systemClock,
        runtimeAdapters: { codex: fakeAdapter("codex") },
        readinessTimeoutMs: timeoutMs ?? (readinessSettings ? undefined : 30_000),
        readinessSettings,
        readinessWarning: (message) => { process.stderr.write(message); },
        seatCwdFault: () => null,
        sleep: (ms) => { vi.setSystemTime(Date.now() + ms);  return Promise.resolve(); },
      });
    }

    it("uses the configured window for successor readiness", async () => {
      checkReady.mockImplementation(() => Promise.resolve().then(() => ({ ready: Date.now() >= 40_000 })));
      const readinessSettings: Pick<SettingsStore, "resolveOne"> = {
        resolveOne: () => ({ value: 45, source: "file", defaultValue: 30 }),
      };

      const res = await timedLauncher(undefined, readinessSettings).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r"),
      });

      expect(res.ok).toBe(true);
      expect(Date.now()).toBe(45_000);
    });

    it("falls back to the 30-second window with a warning when the settings read throws", async () => {
      checkReady.mockImplementation(() => Promise.resolve().then(() => ({ ready: Date.now() >= 20_000 })));
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const readinessSettings: Pick<SettingsStore, "resolveOne"> = {
        resolveOne: () => { throw new Error("config.json is not valid JSON"); },
      };

      try {
        const res = await timedLauncher(undefined, readinessSettings).createSuccessor({ beforeReplacement: () => { return; },
          node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r"),
        });

        expect(res.ok).toBe(true);
        expect(Date.now()).toBe(30_000);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("falling back to 30s default"));
      } finally {
        stderr.mockRestore();
      }
    });

    it("accepts a successor ready after 20 seconds within the 30-second allowance", async () => {
      checkReady.mockImplementation(() => Promise.resolve().then(() => ({ ready: Date.now() >= 20_000 })));

      const res = await timedLauncher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });

      expect(res.ok).toBe(true);
      expect(Date.now()).toBe(30_000);
      expect(discoveryRepo.listDiscovered()).toHaveLength(1);
      expect(killSession).not.toHaveBeenCalled();
    });

    it("waits the full allowance and reports the deadline probe's reason when never ready", async () => {
      const probeTimes: number[] = [];
      checkReady.mockImplementation(() => {
        probeTimes.push(Date.now());
        return Promise.resolve({ ready: false, reason: Date.now() < 30_000 ? "starting" : "still starting at deadline" });
      });

      const res = await timedLauncher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });

      expect(Date.now()).toBe(30_000);
      expect(probeTimes).toEqual([0, 1000, 3000, 7000, 15_000, 30_000]);
      expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready", message: "Successor did not become a ready agent: readiness timeout after 30s: still starting at deadline" });
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
      expect(killSession).not.toHaveBeenCalled();
    });

    it("uses the remaining time when the allowance is shorter than the initial delay", async () => {
      const probeTimes: number[] = [];
      checkReady.mockImplementation(() => {
        probeTimes.push(Date.now());
        return Promise.resolve({ ready: Date.now() >= 250 });
      });

      const res = await timedLauncher(500).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });

      expect(res.ok).toBe(true);
      expect(Date.now()).toBe(500);
      expect(probeTimes).toEqual([0, 500]);
    });

    it("preserves an attention blocker first observed at the deadline", async () => {
      checkReady.mockImplementation(() => Promise.resolve().then(() => Date.now() < 30_000
        ? { ready: false, reason: "starting" }
        : { ready: false, code: "trust_gate", reason: "trust prompt" }));

      const res = await timedLauncher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });

      expect(Date.now()).toBe(30_000);
      expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_attention_required", message: "Successor did not become a ready agent: trust prompt" });
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
      expect(killSession).not.toHaveBeenCalled();
    });
  });

  it("checkReady THROWS (adapter/socket error) → structured start_agent failure, preserved seat NOT killed, no candidate", async () => {
    // A THROWN readiness probe must not reject createSuccessor with an unstructured error, and — under
    // the cutover invariant — must not kill the preserved seat either.
    checkReady.mockRejectedValue(new Error("tmux socket closed"));
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_readiness_failed" });
    expect((res as { message: string }).message).toContain("tmux socket closed");
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("readiness reports attention_required (auth/trust gate) → structured failure, preserved seat NOT killed", async () => {
    checkReady.mockResolvedValue({ ready: false, code: "trust_gate", reason: "trust prompt" });
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_attention_required" });
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("no runtime adapter for the seat's runtime → structured failure, preserved seat NOT killed", async () => {
    const tmux = stubOf<TmuxAdapter>({ createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, capturePaneContent });
    const noAdapter = new SuccessorSessionLauncher(tmux, discoveryRepo, { monotonicClock: { nowMs: () => Date.now() }, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, clock: systemClock, newId: () => "01ABCDEFG", runtimeAdapters: {}, exitPollMs: 1, exitTimeoutMs: 5, seatCwdFault: () => null });
    const res = await noAdapter.createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_runtime_unsupported" });
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("respawn-pane failure → structured create_successor failure (no kill, no candidate)", async () => {
    // If the in-place respawn itself fails, there is no successor; return a structured create_successor
    // error and do NOT kill the pane — the seat stays re-wakeable from its session file.
    respawnPane.mockResolvedValue({ ok: false, code: "no_server", message: "no server running" });
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "create_successor", code: "no_server" });
    expect((res as { message: string }).message).toContain("no server running");
    expect(launchHarness).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("no resolvable departing pane → structured resolve_pane failure BEFORE any respawn (seat untouched)", async () => {
    listPanes.mockResolvedValue([]);
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: null }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "resolve_pane", code: "pane_unresolved" });
    // Nothing was respawned/killed — the live retiree is wholly untouched.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("listPanes THROWS → STRUCTURED resolve_pane failure (no rejection), no respawn, seat untouched", async () => {
    listPanes.mockRejectedValue(new Error("socket permission denied"));
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: null }, departingSessionName: mintSessionName("a@r") });
    expect(res).toMatchObject({ ok: false, step: "resolve_pane", code: "pane_probe_failed" });
    expect((res as { message: string }).message).toContain("socket permission denied");
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("cleanup marks the candidate vanished WITHOUT killing the preserved session", async () => {
    // Cutover cleanup unwinds a downstream failure (delivery/verify) — but the successor occupies the
    // retiree's preserved pane, so cleanup must NEVER killSession (that destroys the recoverable seat).
    const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: null }, departingSessionName: mintSessionName("a@r") });
    if (!res.ok) throw new Error("expected ok");
    await launcher().cleanup(res.tmuxSession, res.discoveredId);
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.getDiscoveredSession(res.discoveredId)?.status).toBe("vanished");
  });

  describe("hc cutover: a respawn can change the pane's address, and everything after it follows the new one", () => {
    const pane = (id: string) => [{ id, index: 0, cwd: "/w", width: 200, height: 120, active: true }];

    it("probes, launches into and reports the pane the session names AFTER the respawn, never the retiree's id", async () => {
      listPanes.mockResolvedValueOnce(pane("t5")).mockResolvedValue(pane("t6"));
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: true, tmuxPane: "t6", tmuxSession: "dev-impl@rig" });
      expect(must(respawnPane.mock.calls[0])[0], "the respawn is aimed at the retiree's pane").toBe("t5");
      expect(holdPane.mock.calls.map((c) => c[0]), "the retiree is held and stopped by its own id").toEqual(["t5"]);
      expect(getPaneCommand.mock.calls.map((c) => c[0]), "the blank-shell check reads the new pane").toEqual(["t6"]);
      const binding = must(launchHarness.mock.calls[0])[0] as { tmuxPane?: string | null };
      expect(binding.tmuxPane).toBe("t6");
      expect(discoveryRepo.listDiscovered()[0]).toMatchObject({ tmuxSession: "dev-impl@rig", tmuxPane: "t6" });
    });

    it("a session that has no pane after the respawn is refused before any launch, as a respawn already happened", async () => {
      listPanes.mockResolvedValueOnce(pane("t5")).mockResolvedValue([]);
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "pane_unresolved", step: "create_successor", replacementStarted: true });
      expect(launchHarness).not.toHaveBeenCalled();
      expect(killSession).not.toHaveBeenCalled();
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
    });

    it("a probe that throws after the respawn is the same structured refusal", async () => {
      listPanes.mockResolvedValueOnce(pane("t5")).mockRejectedValue(new Error("core went away"));
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "pane_probe_failed", step: "create_successor", replacementStarted: true });
      expect((res as { message: string }).message).toContain("core went away");
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("a foreground hc has not named yet is waited for, within the exit bound, and then accepted when it is a shell", async () => {
      // Measured on a private hc core: a respawned terminal names no foreground for 150 to 300 ms.
      let asked = 0;
      getPaneCommand.mockImplementation(() => Promise.resolve(++asked <= 4 ? null : "zsh"));
      const res = await launcher(undefined, "/daemon-codex", { exitPollMs: 1, exitTimeoutMs: 20 }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res.ok).toBe(true);
      expect(getPaneCommand).toHaveBeenCalledTimes(5);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("a foreground that never appears is refused after the bound, not waited for forever", async () => {
      getPaneCommand.mockResolvedValue(null);
      const res = await launcher(undefined, "/daemon-codex", { exitPollMs: 1, exitTimeoutMs: 10 }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect(getPaneCommand.mock.calls.length).toBeGreaterThan(2);
      expect(getPaneCommand.mock.calls.length).toBeLessThanOrEqual(14);
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("workspaces-7ra: the respawn's own env wrapper, before it execs the shell, is waited for like an unnamed foreground", async () => {
      // hc respawns a seat as `env -u ... <shell> -l` (hc-lifecycle.ts): until env execs the shell, the foreground hc names
      // is `env`. Under full-suite load that window outlasted the two quick reads, and a healthy blank shell was refused
      // ('is running "env" instead of a blank shell', seat-handover-cutover-e2e at d1582ca72).
      for (let i = 0; i < 4; i++) getPaneCommand.mockResolvedValueOnce("env");
      getPaneCommand.mockResolvedValue("zsh");
      const res = await launcher(undefined, "/daemon-codex", { exitPollMs: 1, exitTimeoutMs: 20 }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res.ok).toBe(true);
      expect(getPaneCommand).toHaveBeenCalledTimes(5);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("workspaces-7ra: an env wrapper that execs a NON-shell is still refused, naming what it became", async () => {
      for (let i = 0; i < 3; i++) getPaneCommand.mockResolvedValueOnce("env");
      getPaneCommand.mockResolvedValue("node");
      const res = await launcher(undefined, "/daemon-codex", { exitPollMs: 1, exitTimeoutMs: 20 }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect((res as { message: string }).message).toContain('is running "node"');
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("workspaces-7ra: an env wrapper that never execs is refused after the same bound, naming env", async () => {
      getPaneCommand.mockResolvedValue("env");
      const res = await launcher(undefined, "/daemon-codex", { exitPollMs: 1, exitTimeoutMs: 10 }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect((res as { message: string }).message).toContain('is running "env"');
      // Exactly the bound the unnamed foreground gets (verify-qa nit): the two quick reads, then ceil(exitTimeoutMs / exitPollMs) = 10 polls.
      expect(getPaneCommand).toHaveBeenCalledTimes(12);
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("waits for a shell's delayed locale initialization to finish before launching", async () => {
      let elapsed = 0;
      const sleep = vi.fn((ms: number) => { elapsed += ms; return Promise.resolve(); });
      getPaneCommand.mockImplementation(() => Promise.resolve(elapsed < 3 ? "locale" : "zsh"));
      const res = await launcher(undefined, "/daemon-codex", { sleep, exitPollMs: 1, exitTimeoutMs: 10 }).createSuccessor({
        beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig"),
      });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(elapsed).toBe(3);
      expect(launchHarness).toHaveBeenCalledOnce();
    });

    it.runIf(HAS_TMUX && ZSH.length > 0 && process.platform !== "win32")("waits for a real private shell initialization command to finish", async () => {
      const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env["PATH"] } });
      const root = scaffold.home;
      const env = { ...scaffold.tmuxEnv, ZDOTDIR: root };
      const tmux = (...args: string[]) => execFileSync("tmux", ["-S", scaffold.tmuxSocketPath, "-f", "/dev/null", ...args], { env, encoding: "utf8", timeout: 3_000 }).trim();
      const gate = path.join(root, "gate.cjs");
      const started = path.join(root, "started");
      const release = path.join(root, "release");
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      fs.writeFileSync(gate, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(started)}, "ready"); const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(poll); process.exit(0); } }, 10); setTimeout(() => process.exit(1), 10000).unref();\n`);
      fs.writeFileSync(path.join(root, ".zshrc"), `${quote(process.execPath)} ${quote(gate)}\n`);
      const observed: string[] = [];
      const runnerName = path.basename(process.execPath);
      let sleeps = 0;
      try {
        tmux("new-session", "-d", "-s", "exbue", "/bin/sh");
        const pane = tmux("display-message", "-p", "-t", "=exbue", "#{pane_id}");
        getDefaultShell.mockResolvedValue(ZSH);
        respawnPane.mockImplementation(async () => {
          tmux("respawn-pane", "-k", "-t", pane, `${quote(ZSH)} -i`);
          // workspaces-ikmp6: waitBound uses 1.00x below load 20; spawning tmux + zsh -i + node gate.cjs
          // hit 1,949 ms in g91 (load 22.83) and 1,725 ms in g92 (load 20.56) against the 1,250 ms base.
          // 5,000 ms base gives ~2.5x low-load headroom while still failing fast on a stuck shell init.
          const bound = waitBound(5_000);
          while (!bound.expired()) {
            if (fs.existsSync(started) && tmux("display-message", "-p", "-t", pane, "#{pane_current_command}") === runnerName) return { ok: true };
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          throw waitTimedOut("private shell did not enter its initialization command", bound);
        });
        getPaneCommand.mockImplementation(() => {
          const command = tmux("display-message", "-p", "-t", pane, "#{pane_current_command}");
          observed.push(command);
          return Promise.resolve(command);
        });
        const sleep = async () => {
          if (++sleeps === 3) fs.writeFileSync(release, "go");
          await new Promise((resolve) => setTimeout(resolve, 25));
        };
        const result = await launcher(undefined, "/daemon-codex", { sleep, exitPollMs: 1, exitTimeoutMs: 100 }).createSuccessor({
          beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig"),
        });
        expect(observed.slice(0, 2)).toEqual([runnerName, runnerName]);
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(sleeps).toBeGreaterThanOrEqual(3);
        expect(launchHarness).toHaveBeenCalledOnce();
      } finally {
        fs.writeFileSync(release, "stop");
        scaffold.cleanup();
      }
    }, 30_000);

    it("refuses a named non-shell that persists through the bounded wait", async () => {
      getPaneCommand.mockResolvedValue("node");
      const sleep = vi.fn(() => Promise.resolve());
      const res = await launcher(undefined, "/daemon-codex", { sleep, exitPollMs: 1, exitTimeoutMs: 10 }).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect((res as { message: string }).message).toContain('is running "node"');
      expect(getPaneCommand).toHaveBeenCalledTimes(12);
      expect(sleep).toHaveBeenCalledTimes(11);
      expect(launchHarness).not.toHaveBeenCalled();
    });
  });

  describe("KI-14 (5.3 wave-1): fresh must produce a VERIFIED blank shell, never the pane's baked-in command", () => {
    // The live defect (2026-08-22 reinstall wave, four Codex seats): tmux `respawn-pane` WITHOUT a
    // command re-runs the pane's CREATION (or last-respawn) command — and adopted/hand-recovered
    // panes carry `codex … resume <old-token>` as that command, so a "fresh" respawn boots the OLD
    // context while every downstream label reports fresh. These mocks model the real tmux
    // semantics: respawn with no command → the pane re-runs its baked-in codex resume (foreground
    // "node", the codex wrapper); respawn with an explicit shell → the pane is that shell.
    let paneStartCommandRerun: string;
    beforeEach(() => {
      paneStartCommandRerun = "node"; // the baked-in `codex … resume <old>` wrapper
      getDefaultShell.mockResolvedValue("/bin/zsh");
      getPaneCommand.mockImplementation(() => Promise.resolve().then(() => {
        const call = respawnPane.mock.calls[respawnPane.mock.calls.length - 1];
        const explicit = call?.[1];
        if (explicit && explicit.length > 0) return explicit.split("/").pop() ?? explicit;
        return paneStartCommandRerun; // tmux re-ran the pane's original command
      }));
    });

    it("respawns with an EXPLICIT default shell — never `undefined`, which re-runs the pane's creation command", async () => {
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-guard@rig"),
      });
      expect(res.ok).toBe(true);
      // The whole defect: `undefined` here delegates the successor's identity to pane history.
      const [, command] = must(respawnPane.mock.calls[0]);
      expect(command).toBe("/bin/zsh");
      // And the launch only proceeded because the pane was VERIFIED to be a shell.
      expect(getPaneCommand).toHaveBeenCalled();
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("a pane that still boots a NON-shell after respawn → structured successor_pane_not_blank; launchHarness NEVER runs; seat preserved", async () => {
      // Hostile/poisoned pane: whatever we respawn, the foreground comes up as the old codex wrapper
      // (e.g. tmux default-command poisoning, or a respawn the server ignored). The fresh contract is
      // a VERIFIED blank slate or a LOUD refusal — never a launch into a resumed context that then
      // gets stamped complete.
      getPaneCommand.mockResolvedValue("node");
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-guard@rig"),
      });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank", step: "create_successor", replacementStarted: true });
      expect((res as { message: string }).message).toContain("node");
      // The old context must never be driven as if it were the fresh successor.
      expect(launchHarness).not.toHaveBeenCalled();
      // Unwind invariant: never kill the preserved seat; no candidate registered.
      expect(killSession).not.toHaveBeenCalled();
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
    });

    it("r2 B1 regression: a configured NON-listed default shell (tcsh) is a VALID blank — never a false successor_pane_not_blank after the retiree is gone", async () => {
      // r2's behavioral proof (tmux 3.6a): default-shell /bin/tcsh → pane_current_command "tcsh".
      // The verifier must accept the basename of the shell the launcher ITSELF selected — a
      // hard-coded set rejecting the configured shell refuses a valid blank pane AFTER the
      // destructive cutover already happened.
      getDefaultShell.mockResolvedValue("/bin/tcsh");
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-guard@rig"),
      });
      expect(res.ok).toBe(true);
      const [, command] = must(respawnPane.mock.calls[0]);
      expect(command).toBe("/bin/tcsh");
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("r2-B1: an arbitrary configured default shell is accepted when the pane comes up as exactly that shell", async () => {
      // The generalization r2 asked for: the launcher chose the respawn command, so the pane
      // reporting that command's basename IS the verified blank slate — for any configured shell,
      // not only the enumerated common set. (Mock semantics: getPaneCommand echoes the basename of
      // the explicit respawn command.)
      getDefaultShell.mockResolvedValue("/opt/oddshells/bin/osh");
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-guard@rig"),
      });
      expect(res.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("r2-B1: a login-shell '-' prefix on pane_current_command still reads as the blank shell", async () => {
      getPaneCommand.mockResolvedValue("-zsh");
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-guard@rig"),
      });
      expect(res.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("getDefaultShell unavailable → falls back to /bin/sh rather than an undefined respawn", async () => {
      getDefaultShell.mockResolvedValue(null);
      const res = await launcher().createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-guard@rig"),
      });
      expect(res.ok).toBe(true);
      const [, command] = must(respawnPane.mock.calls[0]);
      expect(command).toBe("/bin/sh");
    });
  });

  // OF-124: respawn-pane starts in $HOME when the folder it is handed is gone, so a handover would put the successor in the
  // wrong place with no error. The handover must refuse before the live retiree is touched.
  describe("a seat whose folder is gone (OF-124)", () => {
    function launcherWith(seatCwdFault?: (cwd: string) => SeatCwdFault | null): SuccessorSessionLauncher {
      const tmux = stubOf<TmuxAdapter>({ createSession, listPanes, killSession, respawnPane, holdPane, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, capturePaneContent });
      return new SuccessorSessionLauncher(tmux, discoveryRepo, { monotonicClock: { nowMs: () => Date.now() }, host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, clock: systemClock,
        sessionEnv: { OPENRIG_HOME: seatHomes }, newId: () => "01ABCDEFG", runtimeAdapters: { codex: fakeAdapter("codex") },
        readinessTimeoutMs: 50, sleep: async () => { await Promise.resolve(); }, exitPollMs: 1, exitTimeoutMs: 5,
        ...(seatCwdFault ? { seatCwdFault } : {}),
      });
    }
    const nothingTouched = () => {
      expect(listPanes).not.toHaveBeenCalled();
      expect(holdPane).not.toHaveBeenCalled();
      expect(signalPaneProcess).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
      expect(killSession).not.toHaveBeenCalled();
      expect(launchHarness).not.toHaveBeenCalled();
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
    };

    it("a missing folder is refused as seat_cwd_unusable before the retiree is probed, stopped or respawned", async () => {
      const res = await launcherWith(() => ({ kind: "missing" })).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/gone" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toEqual({
        ok: false, code: "seat_cwd_unusable", step: "resolve_pane", replacementStarted: false,
        message: "dev-impl@rig was not handed over: its cwd '/gone' does not exist, and a seat launched there would silently start in $HOME. Create the folder /gone, then retry the handover. Nothing was stopped.",
      });
      nothingTouched();
    });

    it("a folder that is a file is told what is wrong, not to create it", async () => {
      const res = await launcherWith(() => ({ kind: "not_directory", what: "is not a directory" })).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/a-file" }, departingSessionName: mintSessionName("dev-impl@rig") });
      expect(res).toMatchObject({ ok: false, code: "seat_cwd_unusable", replacementStarted: false });
      expect((res as { message: string }).message).toContain("Fix /a-file: it is not a directory");
      expect((res as { message: string }).message).not.toContain("Create the folder");
      nothingTouched();
    });

    it("the folder is judged where the successor would be respawned, and a seat with no recorded cwd has nothing to judge", async () => {
      const judged: string[] = [];
      const probe = (cwd: string) => { judged.push(cwd); return null; };
      expect((await launcherWith(probe).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: "/w" }, departingSessionName: mintSessionName("a@r") })).ok).toBe(true);
      expect(judged).toEqual(["/w"]);
      expect(must(must(respawnPane.mock.calls[0])[2]).cwd).toBe("/w");
      judged.length = 0;
      expect((await launcherWith(probe).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: null }, departingSessionName: mintSessionName("b@r") })).ok).toBe(true);
      expect(judged).toEqual([]);
    });

    it("with the node cwd port the real disk decides: an existing directory hands over, a deleted one is refused", async () => {
      const here = fs.mkdtempSync(path.join(os.tmpdir(), "ssl-seat-cwd-"));
      const realDiskFault = (dir: string) => getSeatCwdFault(dir, nodeCwdFs);
      try {
        expect((await launcherWith(realDiskFault).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: here }, departingSessionName: mintSessionName("a@r") })).ok).toBe(true);
        respawnPane.mockClear(); listPanes.mockClear();
        fs.rmSync(here, { recursive: true });
        const res = await launcherWith(realDiskFault).createSuccessor({ beforeReplacement: () => { return; }, node: { id: mintNodeId("n"), runtime: "codex", cwd: here }, departingSessionName: mintSessionName("a@r") });
        expect(res).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
        expect(respawnPane).not.toHaveBeenCalled();
        expect(listPanes).not.toHaveBeenCalled();
      } finally { fs.rmSync(here, { recursive: true, force: true }); }
    });
  });

  // workspaces-o9o.50 (verify-qa, attempt 2): a handover successor gets the same git worktree shim a fresh launch does.
  // Measured at base 936abf41b and at 792305f6: the respawn PATH was the daemon's own (/usr/bin:/bin), no <home>/rig-bin.
  describe("the git worktree shim at a handover (workspaces-o9o.50)", () => {
    const shimEnv = () => ({ OPENRIG_HOME: seatHomes, HOME: "/daemon-home", CODEX_HOME: "/daemon-codex", PATH: "/usr/bin:/bin" });
    const respawnPath = () => (must(respawnPane.mock.calls[0])[2] as { env: Record<string, string> }).env["PATH"];
    const handOver = (overrides: Partial<ConstructorParameters<typeof SuccessorSessionLauncher>[2]>) =>
      launcher(undefined, "/daemon-codex", { sessionEnv: shimEnv(), ...overrides }).createSuccessor({ beforeReplacement: () => { return; },
        node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
        departingSessionName: mintSessionName("dev-impl@rig"),
      });

    it("the successor's respawn PATH starts with <home>/rig-bin, and the shim there is the package's, mode 0755", async () => {
      const res = await handOver({ shimFiles: nodeShimFiles });
      expect(res.ok).toBe(true);
      expect(respawnPath()).toBe(`${path.join(seatHomes, "rig-bin")}:/usr/bin:/bin`);
      const shim = path.join(seatHomes, "rig-bin", "git");
      expect(fs.readFileSync(shim, "utf8")).toBe(__shimSource());
      expect(fs.statSync(shim).mode & 0o777).toBe(0o755);
    });

    it("a refused shim (rig-bin is a symlink) is a successor warning; the handover goes on with the PATH it had", async () => {
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "ssl-shim-elsewhere-"));
      try {
        fs.symlinkSync(elsewhere, path.join(seatHomes, "rig-bin"));
        const res = await handOver({ shimFiles: nodeShimFiles });
        expect(res.ok).toBe(true);
        expect(respawnPath()).toBe("/usr/bin:/bin");
        expect(fs.readdirSync(elsewhere)).toEqual([]);
        expect(res.ok && res.warnings).toEqual([expect.stringMatching(/^worktree shim materialization failed \(git worktree shim: refused .*rig-bin is a symlink\); the successor launches without the placement shim$/)]);
      } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
    });

    it("control: a launcher given no shim port writes nothing and leaves the PATH as it was", async () => {
      const res = await handOver({});
      expect(res.ok).toBe(true);
      expect(respawnPath()).toBe("/usr/bin:/bin");
      expect(fs.existsSync(path.join(seatHomes, "rig-bin"))).toBe(false);
    });
  });
});

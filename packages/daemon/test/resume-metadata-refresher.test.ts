import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { describe, it, expect, vi } from "vitest";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { seedCodexThreads } from "./helpers/codex-state.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry, type ResumeTokenWrite } from "../src/domain/session-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    getPanePid: vi.fn(async () => null),
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: vi.fn(async () => null),
    capturePaneContent: vi.fn(async () => null),
    ...overrides,
  });
}

function createCodexLogsDb(homeDir: string, pid: number, threadId: string, dbName = "logs_1.sqlite"): void {
  const codexDir = nodePath.join(homeDir, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  seedCodexThreads(homeDir, [threadId]);
  const db = new Database(nodePath.join(codexDir, dbName));
  try {
    db.exec(`
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        ts_nanos INTEGER NOT NULL,
        process_uuid TEXT NOT NULL,
        thread_id TEXT
      );
    `);
    db.prepare(
      "INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, ?, ?, ?)"
    ).run(
      1,
      1,
      `pid:${pid}:test-process`,
      threadId
    );
  } finally {
    db.close();
  }
}

describe("ResumeMetadataRefresher", () => {
  // OF-160 (z5 review F1): pin the guard IN the refresher itself — the default probe (no injected
  // probeClaudeResume) must refuse a token outside the typed-word set BEFORE any pane work, so a
  // paste-end marker in a stored token can never reach a probe pane. Removing the isTypedResumeWord
  // guard at resume-metadata-refresher.ts:304 fails this row (the earlier resume-token-validation
  // row pins only the predicate).
  it("OF-160 invariant: the default resume probe refuses a paste-marked token without touching tmux", async () => {
    const db = createFullTestDb();
    try {
      const registry = new SessionRegistry(db);
      const markSpy = vi.spyOn(registry, "markResumeProbeResult");
      const tmux = mockTmux();
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(), sessionRecords: new SqliteSessionRecords(registry.db, registry), tmuxAdapter: tmux, sleep: async () => {} });

      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code",
          resumeType: "claude_id", resumeToken: "abc\u001b[201~123", cwd: "/repo" },
      ]);

      expect(markSpy).toHaveBeenCalledWith("sess-1", "inconclusive");
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(tmux.sendText).not.toHaveBeenCalled();
      expect(tmux.sendKeys).not.toHaveBeenCalled();
      // The probe verdict is a stale-marker write, and with no session row it is a no-op UPDATE —
      // nothing else was persisted.
      expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it("PERF FIX 2 — the periodic snapshot refresh is SINGLE-ATTEMPT per codex seat: no x8 retry burst under failing discovery", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
      markResumeProbeResult: vi.fn(),
    });
    let panePidCalls = 0;
    let sleeps = 0;
    const tmux = mockTmux({ getPanePid: vi.fn(async () => { panePidCalls += 1; return 900; }) });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: tmux,
      // pane exists but NO codex descendant → discovery FAILS every attempt (the burst trigger).
      listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }],
      readCodexThreadIdByPid: () => undefined,
      sleep: async () => { sleeps += 1; },
    });

    await refresher.refresh(
      [{ sessionId: "s1", sessionName: mintSessionName("codex@r"), runtime: "codex", resumeType: null, resumeToken: null }],
      { fillNullOnly: true },
    );

    // The 5m periodic snapshot path (fillNullOnly) is SINGLE-ATTEMPT per codex seat: ONE pane probe,
    // ZERO retry sleeps even when discovery fails — NOT the pre-fix x8 burst (8 probes + 7 sleeps).
    // OPR.0.5.3.10 mini-req 2. A regression to the 8-attempt loop on the recurring tick flips these.
    expect(panePidCalls).toBe(1);
    expect(sleeps).toBe(0);
  });

  it("refreshes missing Codex resume token from the live child process", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
    });
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-qa@demo-rig"),
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from a nested wrapper -> vendor codex process tree", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
    });
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "node /opt/homebrew/bin/codex -s workspace-write -C /project" },
        { pid: 902, ppid: 901, command: "/opt/homebrew/lib/node_modules/@openai/codex/vendor/codex/codex -s workspace-write -C /project" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 902 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-qa@demo-rig"),
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from the child process home directory", async () => {
    const tempRoot = mkTemp(nodePath.join(os.tmpdir(), "rigged-codex-refresh-"));
    const actualHome = nodePath.join(tempRoot, "actual-home");
    createCodexLogsDb(actualHome, 901, "019d45c3-e909-7152-b52e-34edab4070ed");

    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
    });
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      homeDir: "/wrong-home",
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-qa@demo-rig"),
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from the current versioned logs database", async () => {
    const tempRoot = mkTemp(nodePath.join(os.tmpdir(), "rigged-codex-refresh-"));
    const actualHome = nodePath.join(tempRoot, "actual-home");
    createCodexLogsDb(actualHome, 901, "019d45c3-e909-7152-b52e-34edab4070ed", "logs_2.sqlite");

    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
    });
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      homeDir: "/wrong-home",
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-qa@demo-rig"),
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("skips sessions that already have a resume token", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
      clearResumeToken: vi.fn(),
    });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-qa@demo-rig"),
        runtime: "codex",
        resumeType: "codex_id",
        resumeToken: "existing-token",
      },
    ]);

    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.6.02 S1 EXCLUSION — the ephemeral native-resume PROBE session
  // (`rigged-refresh-*`) is NOT a real operator/agent seat, so it must NEVER
  // receive the tmux option defaults. The refresher is deliberately not wired
  // with the shared applier; this pins that the refresh path calls no tmux
  // option-setter across a run (mouse/status/set-clipboard/copy-command).
  it("EXCLUSION: the probe/refresh path never applies tmux option defaults", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
      clearResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    });
    const setSessionOption = vi.fn(async () => ({ ok: true as const }));
    const setServerOption = vi.fn(async () => ({ ok: true as const }));
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux({ setSessionOption, setServerOption } as Partial<TmuxAdapter>),
      // deterministic probe verdict so we exercise the refresh path without a
      // brittle live native-probe; the exclusion is about option-setters.
      probeClaudeResume: async () => "not_resumable" as const,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-design@demo-rig"),
        runtime: "claude-code",
        resumeType: "claude_native",
        resumeToken: "abc-123",
      },
    ]);

    expect(setSessionOption).not.toHaveBeenCalled();
    expect(setServerOption).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-6 §2.1b — the default (teardown/legacy) validate path now MARKS
  // STALE instead of clearing: a present-but-not-resumable token stays in the ledger.
  it("marks a not-resumable Claude token STALE without clearing it (FR-6 §2.1b)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
      clearResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    });
    const probeClaudeResume = vi.fn(async () => "not_resumable" as const);
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: mintSessionName("dev-design@demo-rig"),
        runtime: "claude-code",
        resumeType: "claude_id",
        resumeToken: "abc-123",
        cwd: "/repo",
      },
    ]);

    expect(probeClaudeResume).toHaveBeenCalledWith("dev-design@demo-rig", "abc-123", "/repo", null);
    expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-1", "not_resumable");
    expect(sessionRegistry.clearResumeToken).not.toHaveBeenCalled(); // token SURVIVES for FR-6 to surface
    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
  });

  it("stamps a resumable Claude token verified via the validate path (FR-6 §2.1b)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false),
      writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })),
      clearResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      probeClaudeResume: async () => "resumable" as const,
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "abc-123", cwd: "/repo" },
    ]);
    expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-1", "resumable");
    expect(sessionRegistry.clearResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-4 — Claude sidecar null-fill during snapshot refresh.
  it("FR-4: null-fills a Claude token from the sidecar session_id (scrape)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz" } }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
  });

  // workspaces-dnec, verify-qa2 F5: a derived token the registry refuses (another live node's row holds it) used to vanish silently
  // on this best-effort path. It is logged, once per seat and reason, naming the holder and never the token.
  it("FR-4: a sidecar token another live seat holds is not written, and the daemon log says so once", async () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db);
      const registry = new SessionRegistry(db);
      const held = "0199c0de-0000-7000-8000-00000000f5f5";
      const mine = registry.registerSession(rigs.addNode(rigs.createRig("one").id, mintLogicalId("dev.a"), { runtime: "claude-code" }).id, mintSessionName("dev-a@one"));
      const holder = registry.registerSession(rigs.addNode(rigs.createRig("two").id, mintLogicalId("dev.c"), { runtime: "claude-code" }).id, mintSessionName("dev-c@two"));
      forceSessionStatus(registry, holder.id, "running");
      expect(registry.updateResumeToken(holder.id, "claude_id", held, "hook")).toBe(true);
      const warn = vi.fn();
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(registry.db, registry),
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: held } }) },
        warn,
      });
      const sessions = [{ sessionId: mine.id, sessionName: mintSessionName("dev-a@one"), runtime: "claude-code", resumeType: null, resumeToken: null }];
      await refresher.refresh(sessions);
      await refresher.refresh(sessions);
      expect((db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(mine.id) as { resume_token: string | null }).resume_token).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("dev-a@one: the resume token was not recorded: another seat already holds it (dev-c@two)");
      expect(warn.mock.calls[0]![0]).not.toContain(held);
    } finally { db.close(); }
  });

  // #421: a sidecar sampled before the pane's current Claude process started is from an
  // earlier process; it must not fill the token.
  it.each([
    ["does not fill from a sample taken before the process started", -3_600_000, false],
    ["fills from a sample taken after the process started", 60_000, true],
  ])("FR-4: %s", async (_label, offsetMs, fills) => {
    const processStart = "Fri Oct  2 11:00:00 2026";
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const claudeProcessStartedAt = vi.fn(async () => processStart);
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } }) },
      claudeProcessStartedAt,
    } as never);
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    if (fills) expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
    else expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    expect(claudeProcessStartedAt).toHaveBeenCalledWith("seat@rig");
  });

  it("FR-4: a missing/parse-error sidecar leaves the Claude token null (no write, no throw)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: false as const, reason: "missing_sidecar" }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: an empty sidecar session_id is not written (honest null)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "   " } }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: a Claude session with a PRESENT token is validated, NOT sidecar-filled", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn(), markResumeProbeResult: vi.fn() });
    const readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "should-not-be-used" } }));
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar },
      probeClaudeResume: async () => "resumable",
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "existing-tok" },
    ]);
    expect(readSidecar).not.toHaveBeenCalled(); // present token → validate branch, no null-fill
    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: no contextUsageStore wired → Claude null-fill is a silent no-op (back-compat)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(), sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry), tmuxAdapter: mockTmux() });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-4 (rev1 fix) — the RECURRING snapshot-refresh mode: fill-null only,
  // never clear a present token (rev1-r2), never spawn a `claude --resume` probe (rev1-r1).
  it("FR-4 rev1: fillNullOnly NEVER clears a present Claude token AND NEVER spawns a resume probe", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    // Probe would say not_resumable — the default path would clear; fillNullOnly must not even call it.
    const probeClaudeResume = vi.fn(async () => "not_resumable" as const);
    const readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "unused" } }));
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      contextUsageStore: { readSidecar },
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "present-tok", cwd: "/repo" },
    ], { fillNullOnly: true });
    expect(probeClaudeResume).not.toHaveBeenCalled();                // rev1-r1: no `claude --resume` spawn on the recurring path
    expect(sessionRegistry.clearResumeToken).not.toHaveBeenCalled(); // rev1-r2: present-but-not-resumable token SURVIVES for FR-6
    expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    // OPR.0.4.3.20 FR-6.1 — the present token IS now re-derived (pure sidecar read) for the
    // equal-value freshness check. Here the derived value ("unused") does NOT match the stored
    // token ("present-tok"), so nothing is re-stamped — the FR-4 invariants (no probe, no clear,
    // no clobber) still hold even while re-deriving.
    expect(readSidecar).toHaveBeenCalled();
  });

  it("FR-4 rev1: fillNullOnly still null-fills a Claude token from the sidecar (lightweight, no probe)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const probeClaudeResume = vi.fn(async () => "resumable" as const);
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz" } }) },
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
    expect(probeClaudeResume).not.toHaveBeenCalled();                // still no probe — null-fill is a pure sidecar read
  });

  it("FR-4 rev1: fillNullOnly still null-fills a Codex token via captureCodexThreadId (lightweight pid-log read)", async () => {
    const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn() });
    const tmux = mockTmux({ getPanePid: vi.fn(async () => 900) });
    const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
      sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-x", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(sessionRegistry.writeResumeToken).toHaveBeenCalledWith("sess-x", "codex_id", "019d45c3-e909-7152-b52e-34edab4070ed", "scrape");
  });

  // OPR.0.4.3.20 FR-6.1 — periodic freshness re-stamp for present-and-valid tokens.
  // Equal-value pure-read derive → markResumeProbeResult("resumable"); different/absent →
  // no-op (no re-stamp, no clobber); no probe/spawn on the fillNullOnly path.
  describe("FR-6.1 periodic freshness re-stamp", () => {
    it("Codex present + equal derive → re-stamps freshness via markResumeProbeResult('resumable'), no clobber", async () => {
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => 900) }),
        listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
        readCodexThreadIdByPid: (pid) => (pid === 901 ? "codex-tok-A" : undefined),
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-1", "resumable");
      expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled(); // freshness-only, never re-writes the token
    });

    it("Codex present + DIFFERENT derive → no re-stamp, no clobber (left honest)", async () => {
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => 900) }),
        listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
        readCodexThreadIdByPid: (pid) => (pid === 901 ? "codex-tok-B" : undefined), // rolled/changed
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    });

    it("Codex present + ABSENT derive (no pane pid) → no-op", async () => {
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => null) }),
        listProcesses: () => [],
        readCodexThreadIdByPid: () => undefined,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    });

    it("Claude present + equal sidecar derive → re-stamps freshness, NO probe, no clobber", async () => {
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const probeClaudeResume = vi.fn(async () => "resumable" as const);
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-A" } }) },
        probeClaudeResume,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-c", "resumable");
      expect(probeClaudeResume).not.toHaveBeenCalled(); // NO heavyweight claude --resume on the periodic path
      expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    });

    // #421: an equal token in a sample taken before the pane's current Claude process started is
    // an earlier process's evidence; it must not refresh the stored token's freshness.
    it.each([
      ["does not re-stamp from a sample taken before the process started", -3_600_000, false],
      ["re-stamps from a sample taken after the process started", 60_000, true],
    ])("Claude present + equal sidecar derive: %s", async (_label, offsetMs, restamps) => {
      const processStart = "Fri Oct  2 11:00:00 2026";
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const claudeProcessStartedAt = vi.fn(async () => processStart);
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-A", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } }) },
        claudeProcessStartedAt,
        probeClaudeResume: vi.fn(async () => "resumable" as const),
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      if (restamps) expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-c", "resumable");
      else expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(claudeProcessStartedAt).toHaveBeenCalledWith("dev-design@demo-rig");
    });

    it("Claude present + DIFFERENT sidecar derive → no re-stamp, no probe, no clobber", async () => {
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const probeClaudeResume = vi.fn(async () => "resumable" as const);
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-B" } }) },
        probeClaudeResume,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(probeClaudeResume).not.toHaveBeenCalled();
      expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    });

    it("Claude present + sidecar unreadable (parse-error/not ok) → no-op, no probe", async () => {
      const sessionRegistry = stubOf<SessionRegistry>({
      isForkClaimingHeldToken: vi.fn(() => false), writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), markResumeProbeResult: vi.fn() });
      const probeClaudeResume = vi.fn(async () => "resumable" as const);
      const refresher = new ResumeMetadataRefresher({ host: fixedHostEnvironment(),
        sessionRecords: new SqliteSessionRecords(sessionRegistry.db, sessionRegistry),
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: false as const, reason: "missing" }) },
        probeClaudeResume,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(probeClaudeResume).not.toHaveBeenCalled();
      expect(sessionRegistry.writeResumeToken).not.toHaveBeenCalled();
    });
  });
});

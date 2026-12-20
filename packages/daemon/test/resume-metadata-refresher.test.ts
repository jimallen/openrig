import { nodeResumeMetadataFiles } from "../src/adapters/node-resume-metadata-files.js";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { describe, it, expect, vi } from "vitest";
import { ResumeMetadataRefresher, type ResumeMetadataFiles } from "../src/domain/resume-metadata-refresher.js";
import { seedCodexThreads } from "./helpers/codex-state.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { ResumeTokenWrite } from "../src/domain/resume-token-policy.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";
import { psStartText } from "./helpers/process-start-instant.js";

const noopSleep = () => Promise.resolve();

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    getPanePid: vi.fn(() => Promise.resolve(null)),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve(null)),
    capturePaneContent: vi.fn(() => Promise.resolve(null)),
    // The real adapter's session-name rule (workspaces-43k2.69): the probe session is named by the terminal.
    sessionNameFrom: (label: string) => TmuxAdapter.prototype.sessionNameFrom(label),
    ...overrides,
  });
}

function mockRecords() {
  const continuityOutcomeOfSession = vi.fn<SessionRecords["continuityOutcomeOfSession"]>(() => null);
  const sessionRowsHoldingResumeToken = vi.fn<SessionRecords["sessionRowsHoldingResumeToken"]>(() => []);
  const writeResumeToken = vi.fn((): ResumeTokenWrite => ({ written: true }));
  const clearResumeToken = vi.fn();
  const markResumeProbeResult = vi.fn();
  const restampResumeFreshness = vi.fn(() => true);
  const records = stubOf<SessionRecords>({
    continuityOutcomeOfSession,
    sessionRowsHoldingResumeToken,
    writeResumeToken,
    clearResumeToken,
    markResumeProbeResult,
    restampResumeFreshness,
  });
  return {
    records,
    continuityOutcomeOfSession,
    sessionRowsHoldingResumeToken,
    writeResumeToken,
    clearResumeToken,
    markResumeProbeResult,
    restampResumeFreshness,
  };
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
      `pid:${String(pid)}:test-process`,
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
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const records = registry.sessionRecords;
      const markSpy = vi.spyOn(records, "markResumeProbeResult");
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmux({ createSession, sendText, sendKeys });
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock, sessionRecords: records, tmuxAdapter: tmux, sleep: noopSleep });

      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code",
          resumeType: "claude_id", resumeToken: "abc\u001b[201~123", cwd: "/repo" },
      ]);

      expect(markSpy).toHaveBeenCalledWith("sess-1", "inconclusive");
      expect(createSession).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      // The probe verdict is a stale-marker write, and with no session row it is a no-op UPDATE —
      // nothing else was persisted.
      expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });

  it("PERF FIX 2 — the periodic snapshot refresh is SINGLE-ATTEMPT per codex seat: no x8 retry burst under failing discovery", async () => {
    const { records } = mockRecords();
    let panePidCalls = 0;
    let sleeps = 0;
    const tmux = mockTmux({ getPanePid: vi.fn(() => { panePidCalls += 1; return Promise.resolve(900); }) });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: tmux,
      // pane exists but NO codex descendant → discovery FAILS every attempt (the burst trigger).
      listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }],
      readCodexThreadIdByPid: () => undefined,
      sleep: () => { sleeps += 1; return Promise.resolve(); },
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
    const { records, writeResumeToken } = mockRecords();
    const tmux = mockTmux({
      getPanePid: vi.fn(() => Promise.resolve(900)),
    });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: noopSleep,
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

    expect(writeResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from a nested wrapper -> vendor codex process tree", async () => {
    const { records, writeResumeToken } = mockRecords();
    const tmux = mockTmux({
      getPanePid: vi.fn(() => Promise.resolve(900)),
    });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "node /opt/homebrew/bin/codex -s workspace-write -C /project" },
        { pid: 902, ppid: 901, command: "/opt/homebrew/lib/node_modules/@openai/codex/vendor/codex/codex -s workspace-write -C /project" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 902 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: noopSleep,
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

    expect(writeResumeToken).toHaveBeenCalledWith(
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

    const { records, writeResumeToken } = mockRecords();
    const tmux = mockTmux({
      getPanePid: vi.fn(() => Promise.resolve(900)),
    });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      homeDir: "/wrong-home",
      sleep: noopSleep,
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

    expect(writeResumeToken).toHaveBeenCalledWith(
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

    const { records, writeResumeToken } = mockRecords();
    const tmux = mockTmux({
      getPanePid: vi.fn(() => Promise.resolve(900)),
    });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      homeDir: "/wrong-home",
      sleep: noopSleep,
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

    expect(writeResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("skips sessions that already have a resume token", async () => {
    const { records, writeResumeToken } = mockRecords();
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      sleep: noopSleep,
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

    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.6.02 S1 EXCLUSION — the ephemeral native-resume PROBE session
  // (`rigged-refresh-*`) is NOT a real operator/agent seat, so it must NEVER
  // receive the tmux option defaults. The refresher is deliberately not wired
  // with the shared applier; this pins that the refresh path calls no tmux
  // option-setter across a run (mouse/status/set-clipboard/copy-command).
  it("EXCLUSION: the probe/refresh path never applies tmux option defaults", async () => {
    const { records } = mockRecords();
    const setSessionOption = vi.fn(() => Promise.resolve({ ok: true as const }));
    const setServerOption = vi.fn(() => Promise.resolve({ ok: true as const }));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux({ setSessionOption, setServerOption }),
      // deterministic probe verdict so we exercise the refresh path without a
      // brittle live native-probe; the exclusion is about option-setters.
      probeClaudeResume: () => Promise.resolve("not_resumable" as const),
      sleep: noopSleep,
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
    const { records, writeResumeToken, clearResumeToken, markResumeProbeResult } = mockRecords();
    const probeClaudeResume = vi.fn(() => Promise.resolve("not_resumable" as const));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      sleep: noopSleep,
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
    expect(markResumeProbeResult).toHaveBeenCalledWith("sess-1", "not_resumable");
    expect(clearResumeToken).not.toHaveBeenCalled(); // token SURVIVES for FR-6 to surface
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("stamps a resumable Claude token verified via the validate path (FR-6 §2.1b)", async () => {
    const { records, clearResumeToken, markResumeProbeResult } = mockRecords();
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      probeClaudeResume: () => Promise.resolve("resumable" as const),
      sleep: noopSleep,
    });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "abc-123", cwd: "/repo" },
    ]);
    expect(markResumeProbeResult).toHaveBeenCalledWith("sess-1", "resumable");
    expect(clearResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-4 — Claude sidecar null-fill during snapshot refresh.
  it("FR-4: null-fills a Claude token from the sidecar session_id (scrape)", async () => {
    const { records, writeResumeToken } = mockRecords();
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz" } }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
  });

  // workspaces-dnec, verify-qa2 F5: a derived token the registry refuses (another live node's row holds it) used to vanish silently
  // on this best-effort path. It is logged, once per seat and reason, naming the holder and never the token.
  it("FR-4: a sidecar token another live seat holds is not written, and the daemon log says so once", async () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const held = "0199c0de-0000-7000-8000-00000000f5f5";
      const mine = registry.registerSession(rigs.addNode(rigs.createRig("one").id, mintLogicalId("dev.a"), { runtime: "claude-code" }).id, mintSessionName("dev-a@one"));
      const holder = registry.registerSession(rigs.addNode(rigs.createRig("two").id, mintLogicalId("dev.c"), { runtime: "claude-code" }).id, mintSessionName("dev-c@two"));
      forceSessionStatus(registry, holder.id, "running");
      expect(updateResumeToken(registry, holder.id, "claude_id", held, "hook")).toBe(true);
      const warn = vi.fn();
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: registry.sessionRecords,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: held } }) },
        warn,
      });
      const sessions = [{ sessionId: mine.id, sessionName: mintSessionName("dev-a@one"), runtime: "claude-code", resumeType: null, resumeToken: null }];
      await refresher.refresh(sessions);
      await refresher.refresh(sessions);
      expect((db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(mine.id) as { resume_token: string | null }).resume_token).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(must(warn.mock.calls[0])[0]).toContain("dev-a@one: the resume token was not recorded: another seat already holds it (dev-c@two)");
      expect(must(warn.mock.calls[0])[0]).not.toContain(held);
    } finally { db.close(); }
  });

  // #421: a sidecar sampled before the pane's current Claude process started is from an
  // earlier process; it must not fill the token.
  it.each([
    ["does not fill from a sample taken before the process started", -3_600_000, false],
    ["fills from a sample taken after the process started", 60_000, true],
  ])("FR-4: %s", async (_label, offsetMs, fills) => {
    const processStart = "Fri Oct  2 11:00:00 2026";
    const { records, writeResumeToken } = mockRecords();
    const claudeProcessStartedAt = vi.fn(() => Promise.resolve(processStart));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } }) },
      claudeProcessStartedAt,
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    if (fills) expect(writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
    else expect(writeResumeToken).not.toHaveBeenCalled();
    expect(claudeProcessStartedAt).toHaveBeenCalledWith("seat@rig");
  });

  it("FR-4: a missing/parse-error sidecar leaves the Claude token null (no write, no throw)", async () => {
    const { records, writeResumeToken } = mockRecords();
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: false as const, reason: "missing_sidecar" }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: an empty sidecar session_id is not written (honest null)", async () => {
    const { records, writeResumeToken } = mockRecords();
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "   " } }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: a Claude session with a PRESENT token is validated, NOT sidecar-filled", async () => {
    const { records, writeResumeToken } = mockRecords();
    const readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "should-not-be-used" } }));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar },
      probeClaudeResume: () => Promise.resolve("resumable"),
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "existing-tok" },
    ]);
    expect(readSidecar).not.toHaveBeenCalled(); // present token → validate branch, no null-fill
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: no contextUsageStore wired → Claude null-fill is a silent no-op (back-compat)", async () => {
    const { records, writeResumeToken } = mockRecords();
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock, sessionRecords: records, tmuxAdapter: mockTmux() });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-4 (rev1 fix) — the RECURRING snapshot-refresh mode: fill-null only,
  // never clear a present token (rev1-r2), never spawn a `claude --resume` probe (rev1-r1).
  it("FR-4 rev1: fillNullOnly NEVER clears a present Claude token AND NEVER spawns a resume probe", async () => {
    const { records, writeResumeToken, clearResumeToken } = mockRecords();
    // Probe would say not_resumable — the default path would clear; fillNullOnly must not even call it.
    const probeClaudeResume = vi.fn(() => Promise.resolve("not_resumable" as const));
    const readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "unused" } }));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      contextUsageStore: { readSidecar },
      sleep: noopSleep,
    });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "present-tok", cwd: "/repo" },
    ], { fillNullOnly: true });
    expect(probeClaudeResume).not.toHaveBeenCalled();                // rev1-r1: no `claude --resume` spawn on the recurring path
    expect(clearResumeToken).not.toHaveBeenCalled(); // rev1-r2: present-but-not-resumable token SURVIVES for FR-6
    expect(writeResumeToken).not.toHaveBeenCalled();
    // OPR.0.4.3.20 FR-6.1 — the present token IS now re-derived (pure sidecar read) for the
    // equal-value freshness check. Here the derived value ("unused") does NOT match the stored
    // token ("present-tok"), so nothing is re-stamped — the FR-4 invariants (no probe, no clear,
    // no clobber) still hold even while re-deriving.
    expect(readSidecar).toHaveBeenCalled();
  });

  it("FR-4 rev1: fillNullOnly still null-fills a Claude token from the sidecar (lightweight, no probe)", async () => {
    const { records, writeResumeToken } = mockRecords();
    const probeClaudeResume = vi.fn(() => Promise.resolve("resumable" as const));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz" } }) },
      sleep: noopSleep,
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(writeResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
    expect(probeClaudeResume).not.toHaveBeenCalled();                // still no probe — null-fill is a pure sidecar read
  });

  it("FR-4 rev1: fillNullOnly still null-fills a Codex token via captureCodexThreadId (lightweight pid-log read)", async () => {
    const { records, writeResumeToken } = mockRecords();
    const tmux = mockTmux({ getPanePid: vi.fn(() => Promise.resolve(900)) });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: noopSleep,
    });
    await refresher.refresh([
      { sessionId: "sess-x", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(writeResumeToken).toHaveBeenCalledWith("sess-x", "codex_id", "019d45c3-e909-7152-b52e-34edab4070ed", "scrape");
  });

  it("FR-4 rev1: a Codex thread id another seat already holds is not written (the port's held-token answer decides)", async () => {
    const heldToken = "019d45c3-e909-7152-b52e-34edab4070ed";
    const continuityOutcomeOfSession = vi.fn<SessionRecords["continuityOutcomeOfSession"]>(() => "forked");
    const sessionRowsHoldingResumeToken = vi.fn<SessionRecords["sessionRowsHoldingResumeToken"]>(() => [{
      sessionId: "sess-parent",
      nodeId: mintNodeId("node-parent"),
      sessionName: mintSessionName("dev-parent@demo-rig"),
      resumeToken: heldToken,
      hasLiveRig: true,
    }]);
    const writeResumeToken = vi.fn((): ResumeTokenWrite => ({ written: true }));
    const records = stubOf<SessionRecords>({
      continuityOutcomeOfSession, sessionRowsHoldingResumeToken, writeResumeToken, clearResumeToken: vi.fn() });
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
      sessionRecords: records,
      tmuxAdapter: mockTmux({ getPanePid: vi.fn(() => Promise.resolve(900)) }),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? heldToken : undefined,
      sleep: noopSleep,
    });
    await refresher.refresh([
      { sessionId: "sess-x", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(continuityOutcomeOfSession).toHaveBeenCalledWith("sess-x");
    expect(sessionRowsHoldingResumeToken).toHaveBeenCalledWith("codex_id", heldToken);
    expect(writeResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-6.1 — periodic freshness re-stamp for present-and-valid tokens.
  // Equal-value pure-read derive → restampResumeFreshness (workspaces-ry8a); different/absent →
  // no-op (no re-stamp, no clobber); no probe/spawn on the fillNullOnly path.
  describe("FR-6.1 periodic freshness re-stamp", () => {
    it("Codex present + equal derive → re-stamps freshness via restampResumeFreshness, no clobber", async () => {
      const { records, writeResumeToken, restampResumeFreshness } = mockRecords();
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(() => Promise.resolve(900)) }),
        listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
        readCodexThreadIdByPid: (pid) => (pid === 901 ? "codex-tok-A" : undefined),
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(restampResumeFreshness).toHaveBeenCalledWith("sess-1", "codex_id", "codex-tok-A");
      expect(writeResumeToken).not.toHaveBeenCalled(); // freshness-only, never re-writes the token
    });

    it("Codex present + DIFFERENT derive → no re-stamp, no clobber (left honest)", async () => {
      const { records, writeResumeToken, restampResumeFreshness } = mockRecords();
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(() => Promise.resolve(900)) }),
        listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
        readCodexThreadIdByPid: (pid) => (pid === 901 ? "codex-tok-B" : undefined), // rolled/changed
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(restampResumeFreshness).not.toHaveBeenCalled();
      expect(writeResumeToken).not.toHaveBeenCalled();
    });

    it("Codex present + ABSENT derive (no pane pid) → no-op", async () => {
      const { records, writeResumeToken, restampResumeFreshness } = mockRecords();
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(() => Promise.resolve(null)) }),
        listProcesses: () => [],
        readCodexThreadIdByPid: () => undefined,
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: mintSessionName("dev-qa@demo-rig"), runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(restampResumeFreshness).not.toHaveBeenCalled();
      expect(writeResumeToken).not.toHaveBeenCalled();
    });

    it("Claude present + equal sidecar derive → re-stamps freshness, NO probe, no clobber", async () => {
      const { records, writeResumeToken, restampResumeFreshness } = mockRecords();
      const probeClaudeResume = vi.fn(() => Promise.resolve("resumable" as const));
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-A" } }) },
        probeClaudeResume,
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(restampResumeFreshness).toHaveBeenCalledWith("sess-c", "claude_id", "claude-tok-A");
      expect(probeClaudeResume).not.toHaveBeenCalled(); // NO heavyweight claude --resume on the periodic path
      expect(writeResumeToken).not.toHaveBeenCalled();
    });

    // #421: an equal token in a sample taken before the pane's current Claude process started is
    // an earlier process's evidence; it must not refresh the stored token's freshness.
    it.each([
      ["does not re-stamp from a sample taken before the process started", -3_600_000, false],
      ["re-stamps from a sample taken after the process started", 60_000, true],
    ])("Claude present + equal sidecar derive: %s", async (_label, offsetMs, restamps) => {
      const processStart = "Fri Oct  2 11:00:00 2026";
      const { records, restampResumeFreshness } = mockRecords();
      const claudeProcessStartedAt = vi.fn(() => Promise.resolve(processStart));
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-A", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } }) },
        claudeProcessStartedAt,
        probeClaudeResume: vi.fn(() => Promise.resolve("resumable" as const)),
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      if (restamps) expect(restampResumeFreshness).toHaveBeenCalledWith("sess-c", "claude_id", "claude-tok-A");
      else expect(restampResumeFreshness).not.toHaveBeenCalled();
      expect(claudeProcessStartedAt).toHaveBeenCalledWith("dev-design@demo-rig");
    });

    it("Claude present + DIFFERENT sidecar derive → no re-stamp, no probe, no clobber", async () => {
      const { records, writeResumeToken, restampResumeFreshness } = mockRecords();
      const probeClaudeResume = vi.fn(() => Promise.resolve("resumable" as const));
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-B" } }) },
        probeClaudeResume,
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(restampResumeFreshness).not.toHaveBeenCalled();
      expect(probeClaudeResume).not.toHaveBeenCalled();
      expect(writeResumeToken).not.toHaveBeenCalled();
    });

    it("Claude present + sidecar unreadable (parse-error/not ok) → no-op, no probe", async () => {
      const { records, writeResumeToken, restampResumeFreshness } = mockRecords();
      const probeClaudeResume = vi.fn(() => Promise.resolve("resumable" as const));
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: undefined, host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock,
        sessionRecords: records,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: false as const, reason: "missing" }) },
        probeClaudeResume,
        sleep: noopSleep,
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(restampResumeFreshness).not.toHaveBeenCalled();
      expect(probeClaudeResume).not.toHaveBeenCalled();
      expect(writeResumeToken).not.toHaveBeenCalled();
    });
  });
});

// workspaces-pocg.32.8 (F005 part 2): the directory a session without a cwd resolves against is an input the composition root supplies,
// never the daemon process's own cwd. Both former process.cwd() sites are driven: the probe session and a relative Claude config dir.
describe("workspaces-pocg.32.8: a session with no cwd uses the injected working directory", () => {
  it("resolves a session with underscores in its seat name without spawning a tmux probe session", async () => {
    const { records } = mockRecords();
    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: false as const, code: "probe_refused", message: "stop here" }));
    const inspectClaudeConversation = vi.fn<ResumeMetadataFiles["inspectClaudeConversation"]>(() => ({ kind: "absent" as const }));
    const refresher = new ResumeMetadataRefresher({ claudeConfigDir: "/claude-home", host: fixedHostEnvironment(), sessionRecords: records,
      tmuxAdapter: mockTmux({ createSession }), files: { readBoundedSessionFile: () => undefined, inspectClaudeConversation },
      sleep: noopSleep, workingDirectory: () => "/injected", clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev_design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "abc-123", cwd: null },
    ]);
    expect(createSession).not.toHaveBeenCalled();
    expect(inspectClaudeConversation).toHaveBeenCalledTimes(1);
    expect(inspectClaudeConversation.mock.calls[0]?.[0]).toEqual({ configDir: "/claude-home", cwd: "/injected", resumeToken: "abc-123" });
  });

  it.each([null, "."])("a session with no cwd inspects the injected working directory's project slug (cwd %s)", async (cwd) => {
    const { records } = mockRecords();
    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: false as const, code: "probe_refused", message: "stop here" }));
    const inspectClaudeConversation = vi.fn<ResumeMetadataFiles["inspectClaudeConversation"]>(() => ({ kind: "absent" as const }));
    const refresher = new ResumeMetadataRefresher({ claudeConfigDir: "/claude-home", host: fixedHostEnvironment(), sessionRecords: records,
      tmuxAdapter: mockTmux({ createSession }), files: { readBoundedSessionFile: () => undefined, inspectClaudeConversation },
      sleep: noopSleep, workingDirectory: () => "/injected", clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "abc-123", cwd },
    ]);
    expect(createSession).not.toHaveBeenCalled();
    expect(inspectClaudeConversation).toHaveBeenCalledTimes(1);
    expect(inspectClaudeConversation.mock.calls[0]?.[0]).toEqual({ configDir: "/claude-home", cwd: "/injected", resumeToken: "abc-123" });
  });

  // verify-qa2 N1: "." and "" are no cwd at the probe (resolveProbeCwd), so the config dir treats them the same way.
  it.each([null, ".", ""])("a session with cwd %j resolves a relative Claude config dir against the injected working directory", async (cwd) => {
    const { records } = mockRecords();
    const startedAt = psStartText(Date.parse("2020-01-01T01:00:00.000Z")); // stamped as the domain stamps a dated start (workspaces-43k2.99)
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "bash", command: "bash", startedAt },
      { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "claude", command: "claude --name dev-design@demo-rig", startedAt },
    ];
    const readBoundedSessionFile = vi.fn<ResumeMetadataFiles["readBoundedSessionFile"]>(() => undefined);
    const refresher = new ResumeMetadataRefresher({ claudeConfigDir: "relative-claude", host: fixedHostEnvironment(), sessionRecords: records,
      tmuxAdapter: mockTmux({ getPanePid: vi.fn(() => Promise.resolve(900)) }), listClaudeProcesses: vi.fn(() => Promise.resolve(rows)),
      files: { readBoundedSessionFile, inspectClaudeConversation: () => ({ kind: "absent" as const }) }, probeClaudeResume: () => Promise.resolve("resumable" as const), sleep: noopSleep,
      workingDirectory: () => "/injected", clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: mintSessionName("dev-design@demo-rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "abc-123", cwd },
    ]);
    expect(readBoundedSessionFile).toHaveBeenCalledTimes(1);
    expect(readBoundedSessionFile.mock.calls[0]?.[0]).toBe("/injected/relative-claude/sessions/901.json");
  });
});

// startup.ts is the composition root no unit test runs end to end, so the value it supplies is pinned by its text (the house *-wiring form).
describe("workspaces-pocg.32.8: the composition root supplies the refresher's working directory", () => {
  const WIRED = /new ResumeMetadataRefresher\(\{ workingDirectory: \(\) => process\.cwd\(\), /;
  it("population: startup.ts constructs exactly one ResumeMetadataRefresher, and it passes the daemon's working directory", () => {
    const startup = fs.readFileSync(nodePath.join(import.meta.dirname, "..", "src", "startup.ts"), "utf8");
    expect(startup.match(/new ResumeMetadataRefresher\(/g) ?? []).toHaveLength(1);
    expect(startup).toMatch(WIRED);
  });
  it("positive controls: the pattern rejects another directory and a missing value", () => {
    expect("new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: x })").toMatch(WIRED);
    expect("new ResumeMetadataRefresher({ workingDirectory: () => os.homedir(), files: x })").not.toMatch(WIRED);
    expect("new ResumeMetadataRefresher({ files: x })").not.toMatch(WIRED);
  });
});

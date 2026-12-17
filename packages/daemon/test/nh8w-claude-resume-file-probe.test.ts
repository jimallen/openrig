// workspaces-nh8w (Option B): the Claude resumability check at `rig down` never spawns `claude`
// and never writes to the conversation transcript or CLAUDE_CONFIG_DIR. Instead it performs a
// read-only inspection of <seat CLAUDE_CONFIG_DIR>/projects/<cwd-slug>/<token>.jsonl through
// the ResumeMetadataFiles outbound port.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import {
  claudeConversationFilePath,
  claudeProjectSlug,
  nodeResumeMetadataFiles,
} from "../src/adapters/node-resume-metadata-files.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import {
  ResumeMetadataRefresher,
  evaluateClaudeConversationFile,
  type ResumeMetadataFiles,
} from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";
import { usableSnapshot } from "./helpers/usable-snapshot.js";

const TOKEN = "beff7fef-973b-45de-9f53-19ad87d0fb16";
const VALID_JSONL = `${JSON.stringify({ type: "user", sessionId: TOKEN, message: { role: "user", content: "hi" } })}\n${JSON.stringify({ type: "assistant", sessionId: TOKEN, message: { role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "ok" }] } })}\n`;

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

describe("workspaces-nh8w: read-only Claude conversation file resumability check", () => {
  let db: ReturnType<typeof createDb>;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRecords: SqliteSessionRecords;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SqliteSnapshotRepository;
  let snapshotCapture: SqliteSnapshotCapture;
  let tmpRoot: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRecords = new SqliteSessionRecords(db);
    sessionRegistry = new SessionRegistry(sessionRecords);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    snapshotCapture = new SqliteSnapshotCapture({
      db,
      podRepo: new SqlitePodRepository(db),
      composedRigRepo,
      sessionRegistry,
      sessionRecords,
      eventBus,
      snapshotRepo,
      checkpointStore: new SqliteCheckpointStore(db),
      continuityStates: new SqliteContinuityStates(db),
    });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nh8w-test-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeSeat(opts: { cwd: string | null; token?: string; name?: string }) {
    const rig = rigRepo.createRig("nh8w-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      role: "implementer",
      runtime: "claude-code",
      ...(opts.cwd !== null ? { cwd: opts.cwd } : {}),
    });
    const name = mintSessionName(opts.name ?? "dev-impl@nh8w-rig");
    const session = sessionRegistry.registerSession(node.id, name);
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    updateResumeToken(sessionRegistry, session.id, "claude_id", opts.token ?? TOKEN, "hook");
    return { rig, node, session, name };
  }

  function makeRecordingTmux() {
    const spawned: string[] = [];
    const typed: string[] = [];
    let sent = false;
    const createProbeSession = vi.fn((name: string, cwd?: string) => {
      spawned.push(`createProbeSession:${name}:${cwd ?? ""}`);
      return Promise.resolve({ ok: true as const });
    });
    const createSession = vi.fn((name: string, cwd?: string) => {
      spawned.push(`createSession:${name}:${cwd ?? ""}`);
      return Promise.resolve({ ok: true as const });
    });
    const sendMessage = vi.fn((target: string, text: string) => {
      sent = true;
      typed.push(`${target}:${text}`);
      return Promise.resolve({ ok: true as const });
    });
    const submitInput = vi.fn(() => Promise.resolve({ ok: true as const }));
    const killSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = stubOf<TmuxAdapter>({
      createProbeSession,
      createSession,
      sendMessage,
      submitInput,
      killSession,
      hasSession: vi.fn(() => Promise.resolve(true)),
      getPanePid: vi.fn(() => Promise.resolve(null)),
      getPaneCommand: vi.fn(() => Promise.resolve(sent ? "claude" : "zsh")),
      capturePaneContent: vi.fn(() => Promise.resolve(sent ? "" : "user@host % ")),
      sessionNameFrom: (label: string) => label.replace(/[^A-Za-z0-9_-]/g, "-"),
    });
    return { tmux, spawned, typed, createProbeSession, createSession, sendMessage, submitInput, killSession };
  }

  it("rig down spawns ZERO claude processes and leaves the conversation transcript byte-identical", async () => {
    const seatCwd = path.join(tmpRoot, "Work", ".workspaces", "build-impl");
    const seatClaudeHome = path.join(tmpRoot, "seat-claude");
    const slug = seatCwd.replace(/[^a-zA-Z0-9]/g, "-");
    const projectDir = path.join(seatClaudeHome, "projects", slug);
    fs.mkdirSync(projectDir, { recursive: true });
    const transcriptFile = path.join(projectDir, `${TOKEN}.jsonl`);
    fs.writeFileSync(transcriptFile, VALID_JSONL, "utf8");
    const hashBefore = sha256File(transcriptFile);
    const mtimeBefore = fs.statSync(transcriptFile).mtimeMs;

    const { rig, session } = makeSeat({ cwd: seatCwd });
    const rec = makeRecordingTmux();
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: path.join(tmpRoot, "daemon-claude"),
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => path.join(tmpRoot, "daemon-cwd"),
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    const teardown = new RigTeardownOrchestrator({
      platform: process.platform,
      sessionRecords,
      storage: new SqliteRigTeardownStorage(db),
      files: nodeRigTeardownFiles,
      rigRepo,
      rigRecords: new SqliteRigRecords(db, composedRigRepo),
      eventBus,
      snapshotCapture,
      tmuxAdapter: rec.tmux,
      resumeMetadataRefresher: refresher,
    });

    const result = await teardown.teardown(rig.id);
    expect(result.errors).toEqual([]);
    expect(result.sessionsKilled).toBe(1);

    // Zero probe sessions created, zero claude --resume commands typed.
    expect(rec.spawned).toEqual([]);
    expect(rec.typed).toEqual([]);
    expect(rec.createProbeSession).not.toHaveBeenCalled();
    expect(rec.createSession).not.toHaveBeenCalled();
    expect(rec.sendMessage).not.toHaveBeenCalled();

    // Conversation file untouched (byte-identical and mtime unchanged).
    expect(sha256File(transcriptFile)).toBe(hashBefore);
    expect(fs.statSync(transcriptFile).mtimeMs).toBe(mtimeBefore);

    // Downstream session record & snapshot carry resumable + verified timestamp.
    const updated = must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id));
    expect(updated.resumeToken).toBe(TOKEN);
    expect(updated.resumeLastProbeStatus).toBe("resumable");
    expect(updated.resumeLastVerified).not.toBeNull();
    const snap = usableSnapshot(snapshotRepo.getSnapshot(must(result.snapshotId)));
    const snapSession = must(snap.data.sessions.find((s) => s.id === session.id));
    expect(snapSession.resumeLastProbeStatus).toBe("resumable");
  });

  it("derives Claude's exact cwd-slug rule as measured on Claude Code 2.1.351 and rejects unmeasured cwd classes", () => {
    expect(claudeProjectSlug("/tmp/nh-JGFn8I/work")).toBe("-tmp-nh-JGFn8I-work");
    expect(claudeProjectSlug("/tmp/nh-ymEzK4/work")).toBe("-tmp-nh-ymEzK4-work");
    expect(claudeProjectSlug("/tmp/nh-slug-UNRyoV/Work/.workspaces/my_dir@rig.09"))
      .toBe("-tmp-nh-slug-UNRyoV-Work--workspaces-my-dir-rig-09");
    expect(claudeProjectSlug("/tmp/nh-JGFn8I/work/")).toBe("-tmp-nh-JGFn8I-work");
    expect(claudeProjectSlug("/")).toBe("-");
    // Unmeasured character classes (spaces, non-ASCII, relative paths) fail closed -> null.
    expect(claudeProjectSlug("/tmp/my repo/work")).toBeNull();
    expect(claudeProjectSlug("/tmp/café/work")).toBeNull();
    expect(claudeProjectSlug("relative/work")).toBeNull();
    expect(claudeConversationFilePath("/seat/claude", "/tmp/my repo/work", TOKEN)).toBeNull();
  });

  it.each([
    ["space in cwd", "/tmp/my repo/work", "-tmp-my-repo-work"],
    ["non-ASCII in cwd", "/tmp/café/work", "-tmp-caf--work"],
  ])("unmeasured cwd class (%s) fails closed as inconclusive (never resumable), even if a guessed path has valid JSONL", async (_label, cwd, guessedSlug) => {
    const seatClaudeHome = path.join(tmpRoot, "seat-claude-unmeasured");
    const guessedDir = path.join(seatClaudeHome, "projects", guessedSlug);
    fs.mkdirSync(guessedDir, { recursive: true });
    fs.writeFileSync(path.join(guessedDir, `${TOKEN}.jsonl`), VALID_JSONL, "utf8");

    expect(
      nodeResumeMetadataFiles.inspectClaudeConversation({ configDir: seatClaudeHome, cwd, resumeToken: TOKEN }, 64 * 1024),
    ).toEqual({ kind: "unreadable", reason: "unmeasured_cwd_charset" });

    const { rig, session, name } = makeSeat({ cwd });
    const rec = makeRecordingTmux();
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: undefined,
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    await refresher.refresh([{ sessionId: session.id, sessionName: name, runtime: "claude-code", resumeType: "claude_id", resumeToken: TOKEN, cwd }]);
    expect(rec.spawned).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id)).resumeLastProbeStatus).toBe("inconclusive");
  });

  it("verdict: absent conversation file -> not_resumable (marks stale, keeps token, zero spawn)", async () => {
    const seatCwd = path.join(tmpRoot, "seat-work");
    const seatClaudeHome = path.join(tmpRoot, "seat-claude");
    const { rig, session, name } = makeSeat({ cwd: seatCwd });
    const rec = makeRecordingTmux();
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: undefined,
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });

    const before = must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id));
    await refresher.refresh([{ sessionId: session.id, sessionName: name, runtime: "claude-code", resumeType: "claude_id", resumeToken: TOKEN, cwd: seatCwd }]);
    expect(rec.spawned).toEqual([]);
    const updated = must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id));
    expect(updated.resumeToken).toBe(TOKEN);
    expect(updated.resumeLastProbeStatus).toBe("not_resumable");
    expect(updated.resumeLastVerified).toBe(before.resumeLastVerified);
  });

  it.each([
    ["empty file (0 bytes)", ""],
    ["whitespace-only file", "   \n\t\n"],
    ["malformed JSON", "{not valid json\n"],
    ["JSON primitive instead of object", "42\n"],
    ["JSON array instead of object", "[1, 2, 3]\n"],
  ])("verdict: %s -> not_resumable (fails closed)", async (_label, content) => {
    const seatCwd = path.join(tmpRoot, "seat-work");
    const seatClaudeHome = path.join(tmpRoot, "seat-claude");
    const projectDir = path.join(seatClaudeHome, "projects", seatCwd.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${TOKEN}.jsonl`), content, "utf8");

    const { rig, session, name } = makeSeat({ cwd: seatCwd });
    const rec = makeRecordingTmux();
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: undefined,
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });

    const before = must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id));
    await refresher.refresh([{ sessionId: session.id, sessionName: name, runtime: "claude-code", resumeType: "claude_id", resumeToken: TOKEN, cwd: seatCwd }]);
    expect(rec.spawned).toEqual([]);
    const updated = must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id));
    expect(updated.resumeLastProbeStatus).toBe("not_resumable");
    expect(updated.resumeLastVerified).toBe(before.resumeLastVerified);
  });

  it("verdict: unreadable file (EACCES) and directory at transcript path -> inconclusive (fails closed)", async () => {
    const seatCwd = path.join(tmpRoot, "seat-work");
    const seatClaudeHome = path.join(tmpRoot, "seat-claude");
    const projectDir = path.join(seatClaudeHome, "projects", seatCwd.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(projectDir, { recursive: true });

    // Case 1: directory where <token>.jsonl should be
    const dirToken = "dir-token-1";
    fs.mkdirSync(path.join(projectDir, `${dirToken}.jsonl`), { recursive: true });
    const dirSeat = makeSeat({ cwd: seatCwd, token: dirToken, name: "dir-seat@nh8w-rig" });
    const rec1 = makeRecordingTmux();
    const refresher1 = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec1.tmux,
      claudeConfigDir: undefined,
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    await refresher1.refresh([{ sessionId: dirSeat.session.id, sessionName: dirSeat.name, runtime: "claude-code", resumeType: "claude_id", resumeToken: dirToken, cwd: seatCwd }]);
    expect(rec1.spawned).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(dirSeat.rig.id).find((s) => s.id === dirSeat.session.id)).resumeLastProbeStatus).toBe("inconclusive");

    // Case 2: port returns unreadable (covers EACCES reliably regardless of uid)
    const unreadablePort: ResumeMetadataFiles = {
      readBoundedSessionFile: () => undefined,
      inspectClaudeConversation: vi.fn(() => ({ kind: "unreadable" as const, reason: "EACCES" })),
    };
    const eaccesSeat = makeSeat({ cwd: seatCwd, token: "eacces-tok", name: "eacces-seat@nh8w-rig" });
    const rec2 = makeRecordingTmux();
    const refresher2 = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec2.tmux,
      claudeConfigDir: undefined,
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: unreadablePort,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    await refresher2.refresh([{ sessionId: eaccesSeat.session.id, sessionName: eaccesSeat.name, runtime: "claude-code", resumeType: "claude_id", resumeToken: "eacces-tok", cwd: seatCwd }]);
    expect(rec2.spawned).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(eaccesSeat.rig.id).find((s) => s.id === eaccesSeat.session.id)).resumeLastProbeStatus).toBe("inconclusive");

    // Case 3: real chmod 000 on nodeResumeMetadataFiles when non-root
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const lockedFile = path.join(projectDir, "locked-tok.jsonl");
      fs.writeFileSync(lockedFile, VALID_JSONL, "utf8");
      fs.chmodSync(lockedFile, 0o000);
      try {
        expect(
          nodeResumeMetadataFiles.inspectClaudeConversation(
            { configDir: seatClaudeHome, cwd: seatCwd, resumeToken: "locked-tok" },
            64 * 1024,
          ),
        ).toMatchObject({ kind: "unreadable" });
      } finally {
        fs.chmodSync(lockedFile, 0o600);
      }
    }

    // Case 4: symlink pointing to a valid JSONL file is rejected (lstat + O_NOFOLLOW) -> inconclusive
    const realTarget = path.join(tmpRoot, "real-transcript.jsonl");
    fs.writeFileSync(realTarget, VALID_JSONL, "utf8");
    const linkToken = "symlink-tok-1";
    fs.symlinkSync(realTarget, path.join(projectDir, `${linkToken}.jsonl`));
    expect(
      nodeResumeMetadataFiles.inspectClaudeConversation(
        { configDir: seatClaudeHome, cwd: seatCwd, resumeToken: linkToken },
        64 * 1024,
      ),
    ).toEqual({ kind: "unreadable", reason: "not_a_regular_file" });
  });

  it("F2: FIFO at the conversation transcript path never blocks (self-terminating timeout) and returns inconclusive", async () => {
    const seatCwd = path.join(tmpRoot, "seat-fifo");
    const seatClaudeHome = path.join(tmpRoot, "seat-claude-fifo");
    const slug = must(claudeProjectSlug(seatCwd));
    const projectDir = path.join(seatClaudeHome, "projects", slug);
    fs.mkdirSync(projectDir, { recursive: true });
    const fifoToken = "fifo-tok-1";
    const fifoPath = path.join(projectDir, `${fifoToken}.jsonl`);
    execFileSync("mkfifo", [fifoPath]);

    // Bounded child-process probe: self-terminates via SIGKILL in 2s if openSync ever blocks on a FIFO.
    const adapterModuleUrl = pathToFileURL(
      fileURLToPath(new URL("../src/adapters/node-resume-metadata-files.ts", import.meta.url)),
    ).href;
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { nodeResumeMetadataFiles } from ${JSON.stringify(adapterModuleUrl)};
         const out = nodeResumeMetadataFiles.inspectClaudeConversation(
           { configDir: process.argv[1], cwd: process.argv[2], resumeToken: process.argv[3] },
           65536,
         );
         process.stdout.write(JSON.stringify(out));`,
        seatClaudeHome,
        seatCwd,
        fifoToken,
      ],
      { encoding: "utf8", timeout: 2000, killSignal: "SIGKILL" },
    );
    expect(probe.signal).toBeNull();
    expect(probe.error).toBeUndefined();
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual({ kind: "unreadable", reason: "not_a_regular_file" });

    // End-to-end through ResumeMetadataRefresher: returns inconclusive without blocking or spawning tmux.
    const { rig, session, name } = makeSeat({ cwd: seatCwd, token: fifoToken, name: "fifo-seat@nh8w-rig" });
    const rec = makeRecordingTmux();
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: undefined,
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    await refresher.refresh([{ sessionId: session.id, sessionName: name, runtime: "claude-code", resumeType: "claude_id", resumeToken: fifoToken, cwd: seatCwd }]);
    expect(rec.spawned).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id)).resumeLastProbeStatus).toBe("inconclusive");
  }, 5000);

  it("adapter resolves a relative configDir against cwd when inspecting a Claude conversation", () => {
    const seatCwd = path.join(tmpRoot, "rel-seat");
    const slug = must(claudeProjectSlug(seatCwd));
    const projectDir = path.join(seatCwd, "rel-claude", "projects", slug);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${TOKEN}.jsonl`), VALID_JSONL, "utf8");

    expect(
      nodeResumeMetadataFiles.inspectClaudeConversation(
        { configDir: "rel-claude", cwd: seatCwd, resumeToken: TOKEN },
        64 * 1024,
      ),
    ).toEqual({ kind: "present", sizeBytes: VALID_JSONL.length, head: VALID_JSONL });
  });

  it("fails closed (inconclusive, zero file reads, zero tmux) on hostile tokens or missing files port", async () => {
    const inspectClaudeConversation = vi.fn<ResumeMetadataFiles["inspectClaudeConversation"]>(() => ({
      kind: "present",
      sizeBytes: VALID_JSONL.length,
      head: VALID_JSONL,
    }));
    const rec = makeRecordingTmux();
    const { rig, session, name } = makeSeat({ cwd: tmpRoot, token: "../escape" });
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: path.join(tmpRoot, "claude"),
      workingDirectory: () => tmpRoot,
      files: { readBoundedSessionFile: () => undefined, inspectClaudeConversation },
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });

    await refresher.refresh([{ sessionId: session.id, sessionName: name, runtime: "claude-code", resumeType: "claude_id", resumeToken: "../escape", cwd: tmpRoot }]);
    expect(inspectClaudeConversation).not.toHaveBeenCalled();
    expect(rec.spawned).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id)).resumeLastProbeStatus).toBe("inconclusive");

    // Missing files port fails closed without spawning tmux
    const noPortSeat = makeSeat({ cwd: tmpRoot, token: TOKEN, name: "noport@nh8w-rig" });
    const refresherNoPort = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: rec.tmux,
      claudeConfigDir: path.join(tmpRoot, "claude"),
      workingDirectory: () => tmpRoot,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    await refresherNoPort.refresh([{ sessionId: noPortSeat.session.id, sessionName: noPortSeat.name, runtime: "claude-code", resumeType: "claude_id", resumeToken: TOKEN, cwd: tmpRoot }]);
    expect(rec.spawned).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(noPortSeat.rig.id).find((s) => s.id === noPortSeat.session.id)).resumeLastProbeStatus).toBe("inconclusive");
  });

  it("real TmuxAdapter argv recorder sees zero `claude --resume` or `rigged-refresh-` commands during rig down", async () => {
    const seatCwd = path.join(tmpRoot, "seat-argv");
    const seatClaudeHome = path.join(tmpRoot, "seat-claude-argv");
    const projectDir = path.join(seatClaudeHome, "projects", must(claudeProjectSlug(seatCwd)));
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${TOKEN}.jsonl`), VALID_JSONL, "utf8");

    const recordedArgv: string[] = [];
    const realTmux = new TmuxAdapter((cmd) => {
      recordedArgv.push(cmd);
      return Promise.resolve("");
    });

    const { rig, session } = makeSeat({ cwd: seatCwd });
    const refresher = new ResumeMetadataRefresher({
      host: fixedHostEnvironment({ homeDir: tmpRoot }),
      sessionRecords,
      tmuxAdapter: realTmux,
      claudeConfigDir: path.join(tmpRoot, "daemon-claude"),
      seatClaudeConfigDir: () => seatClaudeHome,
      workingDirectory: () => tmpRoot,
      files: nodeResumeMetadataFiles,
      sleep: () => Promise.resolve(),
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    const teardown = new RigTeardownOrchestrator({
      platform: process.platform,
      sessionRecords,
      storage: new SqliteRigTeardownStorage(db),
      files: nodeRigTeardownFiles,
      rigRepo,
      rigRecords: new SqliteRigRecords(db, composedRigRepo),
      eventBus,
      snapshotCapture,
      tmuxAdapter: realTmux,
      resumeMetadataRefresher: refresher,
    });

    const result = await teardown.teardown(rig.id);
    expect(result.errors).toEqual([]);
    expect(recordedArgv.filter((cmd) => cmd.includes("claude --resume"))).toEqual([]);
    expect(recordedArgv.filter((cmd) => cmd.includes("rigged-refresh-"))).toEqual([]);
    expect(must(sessionRegistry.getSessionsForRig(rig.id).find((s) => s.id === session.id)).resumeLastProbeStatus).toBe("resumable");
  });

  it("evaluateClaudeConversationFile fails closed on an oversized truncated single line", () => {
    expect(evaluateClaudeConversationFile({ kind: "present", sizeBytes: 128 * 1024, head: `{"type":"user","body":"${"x".repeat(64)}` }, 64)).toBe("inconclusive");
    expect(evaluateClaudeConversationFile({ kind: "present", sizeBytes: 128 * 1024, head: "not-json".repeat(16) }, 64)).toBe("not_resumable");
  });
});

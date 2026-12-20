// workspaces-ry8a: OF-162 keeps a fresh Claude launch's id "unproven" until a prompt is seen submitted, because Claude writes the
// transcript only after the first message. The resume refresher re-stamps freshness on EQUAL-VALUE evidence (the status-line
// sidecar, or the pane's live session file, naming the id already stored). That is not proof the conversation was persisted, so it
// must leave the unproven mark alone. Only a real `claude --resume` probe (or the resume-proof rule) lifts it. A stale mark
// (not_resumable / inconclusive) is still re-verified by equal-value evidence (FR-6), and Codex re-stamps are unchanged.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeResumeMetadataFiles } from "../src/adapters/node-resume-metadata-files.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { equalValueEvidenceCertifies } from "../src/domain/resume-token-policy.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { psStartText } from "./helpers/process-start-instant.js";

const CLAUDE_ID = "fe08b428-e2c5-49da-ad48-ea8d604e99c3";
const NAME = "dev-impl@ry8a";
// A start the process table dated, as the domain stamps it (workspaces-43k2.99): the same instant as 2020-01-01T01:00:00Z.
const startedAt = psStartText(Date.parse("2020-01-01T01:00:00Z"));

describe("workspaces-ry8a: equal-value evidence never lifts the OF-162 unproven mark", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let sessionId: string;
  let root: string;

  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const node = rigs.addNode(rigs.createRig("ry8a").id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    sessionId = registry.registerSession(node.id, mintSessionName(NAME)).id;
    forceSessionStatus(registry, sessionId, "running");
    updateResumeToken(registry, sessionId, "claude_id", CLAUDE_ID, "hook");
    root = mkTemp(nodePath.join(os.tmpdir(), "ry8a-unproven-"));
  });
  afterEach(() => { db.close(); });

  const probeOf = () => db.prepare("SELECT resume_token AS token, resume_last_probe_status AS probe, resume_last_verified IS NULL AS neverVerified FROM sessions WHERE id = ?")
    .get(sessionId) as { token: string; probe: string | null; neverVerified: number };
  const session = () => ({ sessionId, sessionName: mintSessionName(NAME), runtime: "claude-code", resumeType: "claude_id", resumeToken: CLAUDE_ID, cwd: root });
  const sidecarNaming = (id: string) => ({ readSidecar: () => ({ ok: true as const, data: { session_id: id } }) });

  /** The teardown path's capture: the pane's live Claude process and its PID-keyed session file naming `id`. */
  function teardownRefresher(id: string, probe = vi.fn(() => Promise.resolve("resumable" as const)), configOverride?: string | null) {
    const configDir = configOverride ?? nodePath.join(root, ".claude");
    const file = nodePath.join(configDir, "sessions", "901.json");
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ name: NAME, sessionId: id }));
    fs.utimesSync(file, new Date("2020-01-01T02:00:00Z"), new Date("2020-01-01T02:00:00Z"));
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "bash", command: "bash", startedAt },
      { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "claude", command: `claude --session-id ${CLAUDE_ID} --name ${NAME}`, startedAt },
    ];
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), host: fixedHostEnvironment(),
      sessionRecords: registry.sessionRecords,
      tmuxAdapter: stubOf<TmuxAdapter>({ getPanePid: vi.fn(() => Promise.resolve(900)) }),
      homeDir: root, claudeConfigDir: configOverride === null ? undefined : configOverride ?? configDir, files: nodeResumeMetadataFiles, listClaudeProcesses: vi.fn(() => Promise.resolve(rows)), probeClaudeResume: probe, clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    return { refresher, probe };
  }

  it("the periodic tick: a sidecar naming the stored id leaves an unproven id unproven", async () => {
    expect(registry.markResumeUnproven(sessionId)).toBe(true);
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
      sessionRecords: registry.sessionRecords, tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: sidecarNaming(CLAUDE_ID), clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([session()], { fillNullOnly: true });
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "unproven", neverVerified: 1 });
  });

  it("the teardown path: the pane's live session file naming the stored id leaves an unproven id unproven", async () => {
    expect(registry.markResumeUnproven(sessionId)).toBe(true);
    const { refresher } = teardownRefresher(CLAUDE_ID);
    await refresher.refresh([session()]);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "unproven", neverVerified: 1 });
  });

  it("uses the injected default Claude home even when the ambient environment names another home", async () => {
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = nodePath.join(root, "ambient-decoy");
    try {
      expect(registry.markResumeUnproven(sessionId)).toBe(true);
      const { refresher, probe } = teardownRefresher(CLAUDE_ID, undefined, null);
      await refresher.refresh([session()]);
      expect(probe).not.toHaveBeenCalled();
      expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "unproven", neverVerified: 1 });
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
    }
  });

  it("reads the explicitly selected Claude home rather than the host default", async () => {
    expect(registry.markResumeUnproven(sessionId)).toBe(true);
    const { refresher, probe } = teardownRefresher(CLAUDE_ID, undefined, nodePath.join(root, "selected-claude"));
    await refresher.refresh([session()]);
    expect(probe).not.toHaveBeenCalled();
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "unproven", neverVerified: 1 });
  });

  it("control: a real resume probe answering resumable lifts the mark", async () => {
    expect(registry.markResumeUnproven(sessionId)).toBe(true);
    const { refresher, probe } = teardownRefresher("33333333-3333-4333-8333-333333333333");
    fs.rmSync(nodePath.join(root, ".claude", "sessions", "901.json"));
    await refresher.refresh([session()]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "resumable", neverVerified: 0 });
  });

  it("control: equal-value evidence still re-verifies a stale (not_resumable) id", async () => {
    registry.sessionRecords.markResumeProbeResult(sessionId, "not_resumable");
    db.prepare("UPDATE sessions SET resume_last_verified = NULL WHERE id = ?").run(sessionId);
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
      sessionRecords: registry.sessionRecords, tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: sidecarNaming(CLAUDE_ID), clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([session()], { fillNullOnly: true });
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "resumable", neverVerified: 0 });
  });

  it("control: a sidecar naming a different id writes nothing", async () => {
    expect(registry.markResumeUnproven(sessionId)).toBe(true);
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
      sessionRecords: registry.sessionRecords, tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: sidecarNaming("44444444-4444-4444-8444-444444444444"), clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([session()], { fillNullOnly: true });
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "unproven", neverVerified: 1 });
  });

  it("restampResumeFreshness: refuses over unproven, re-verifies a stale id, and is false for a missing row", () => {
    const records = registry.sessionRecords;
    expect(registry.markResumeUnproven(sessionId)).toBe(true);
    expect(records.restampResumeFreshness(sessionId, "claude_id", CLAUDE_ID)).toBe(false);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "unproven", neverVerified: 1 });
    records.markResumeProbeResult(sessionId, "inconclusive");
    db.prepare("UPDATE sessions SET resume_last_verified = NULL WHERE id = ?").run(sessionId);
    expect(records.restampResumeFreshness(sessionId, "claude_id", CLAUDE_ID)).toBe(true);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "resumable", neverVerified: 0 });
    expect(records.restampResumeFreshness("no-such-session", "claude_id", CLAUDE_ID)).toBe(false);
  });

  // workspaces-gwp2 Q001: the re-stamp is check-then-act across the refresher's await, so it compares the id the evidence named
  // with the id stored, inside its own transaction.
  it("gwp2: restampResumeFreshness stamps only the id the evidence named", () => {
    const records = registry.sessionRecords;
    records.markResumeProbeResult(sessionId, "not_resumable");
    expect(records.restampResumeFreshness(sessionId, "claude_id", "44444444-4444-4444-8444-444444444444")).toBe(false);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "not_resumable", neverVerified: 0 });
    expect(records.restampResumeFreshness(sessionId, "claude_id", ` ${CLAUDE_ID} `)).toBe(true);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "resumable", neverVerified: 0 });
  });

  it("gwp2 control: the teardown path's live session file re-verifies a stale id it names, without a probe", async () => {
    registry.sessionRecords.markResumeProbeResult(sessionId, "not_resumable");
    db.prepare("UPDATE sessions SET resume_last_verified = NULL WHERE id = ?").run(sessionId);
    const { refresher, probe } = teardownRefresher(CLAUDE_ID);
    await refresher.refresh([session()]);
    expect(probe).not.toHaveBeenCalled();
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "resumable", neverVerified: 0 });
  });

  it("gwp2: an id that rotated while the tick read its evidence is not certified by evidence for the old one", async () => {
    const ROTATED = "55555555-5555-4555-8555-555555555555";
    const records = registry.sessionRecords;
    // The sidecar still names the old id; the row moves to a new id, probed not resumable, before the tick acts on what it read.
    const racing = { readSidecar: () => {
      updateResumeToken(registry, sessionId, "claude_id", ROTATED, "hook");
      records.markResumeProbeResult(sessionId, "not_resumable");
      return { ok: true as const, data: { session_id: CLAUDE_ID } };
    } };
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(), sessionRecords: records,
      tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: racing, clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([session()], { fillNullOnly: true });
    expect(probeOf()).toEqual({ token: ROTATED, probe: "not_resumable", neverVerified: 0 });
  });

  // workspaces-gwp2 F001 (verify-sec2): the durable resume identity is the pair (resume_type, resume_token), so the re-stamp compares
  // the type the evidence came from as well as the id text.
  it("gwp2 F001: restampResumeFreshness refuses the same id text stored under another resume type", () => {
    const records = registry.sessionRecords;
    records.markResumeProbeResult(sessionId, "not_resumable");
    db.prepare("UPDATE sessions SET resume_type = 'codex_id' WHERE id = ?").run(sessionId);
    expect(records.restampResumeFreshness(sessionId, "claude_id", CLAUDE_ID)).toBe(false);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "not_resumable", neverVerified: 0 });
    expect(records.restampResumeFreshness(sessionId, "codex_id", CLAUDE_ID)).toBe(true);
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "resumable", neverVerified: 0 });
  });

  it("gwp2 F001: a row whose resume type changed while the tick read its evidence is not certified by evidence of the old type", async () => {
    const records = registry.sessionRecords;
    // The Claude sidecar names the stored id; the row moves to another resume type with the same id text, probed not resumable, before the
    // tick acts on what it read.
    const racing = { readSidecar: () => {
      db.prepare("UPDATE sessions SET resume_type = 'codex_id' WHERE id = ?").run(sessionId);
      records.markResumeProbeResult(sessionId, "not_resumable");
      return { ok: true as const, data: { session_id: CLAUDE_ID } };
    } };
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(), sessionRecords: records,
      tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: racing, clock: systemClock, monotonicClock: nodeMonotonicClock });
    await refresher.refresh([session()], { fillNullOnly: true });
    expect(probeOf()).toEqual({ token: CLAUDE_ID, probe: "not_resumable", neverVerified: 0 });
    expect((db.prepare("SELECT resume_type AS t FROM sessions WHERE id = ?").get(sessionId) as { t: string }).t).toBe("codex_id");
  });

  it("equalValueEvidenceCertifies: false only over unproven", () => {
    expect([null, "resumable", "not_resumable", "inconclusive", "unproven"].map(equalValueEvidenceCertifies)).toEqual([true, true, true, true, false]);
  });
});

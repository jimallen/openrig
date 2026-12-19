import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { SqliteTranscriptSessions } from "../src/adapters/sqlite-transcript-sessions.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { sessionStopIntentSchema } from "../src/db/migrations/103_session_stop_intent.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { transcriptRoutes } from "../src/routes/transcripts.js";
import { TranscriptReadService } from "../src/domain/transcript-read-service.js";
import { filesRoutes } from "../src/routes/files.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { userLoginPaths } from "../src/domain/user-login-paths.js";
import type { AllowlistRoot, ProtectedPaths } from "../src/domain/files/path-safety.js";
import type { FileIo } from "../src/domain/files/files-ports.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
interface TranscriptRouteBody {
  session?: string;
  content?: string;
  lines?: number;
  matches?: string[];
  error?: string;
  ingestHealth?: Record<string, unknown>;
}

const jsonBody = (res: Response): Promise<TranscriptRouteBody> =>
  res.json() as Promise<TranscriptRouteBody>;

function setupDb(): Database.Database {
  const db = createDb();
  migrate(db, [coreSchema, bindingsSessionsSchema, eventsSchema, snapshotsSchema, checkpointsSchema, resumeMetadataSchema, nodeSpecFieldsSchema, agentspecRebootSchema, externalCliAttachmentSchema, sessionStopIntentSchema]);
  return db;
}

function createApp(opts: {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  transcriptStore: TranscriptStore;
  tmuxAdapter?: TmuxAdapter;
}): Hono<{ Variables: Record<string, unknown> }> {
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo", opts.rigRepo);
    c.set("sessionRegistry", opts.sessionRegistry);
    c.set("transcriptStore", opts.transcriptStore);
    c.set("tmuxAdapter", opts.tmuxAdapter);
    await next();
  });
  app.route("/api/transcripts", transcriptRoutes(new SqliteTranscriptSessions(opts.db, opts.rigRepo)));
  return app;
}

describe("transcript routes", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let tmpDir: string;
  let rotator: TranscriptRotator;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    tmpDir = mkdtempSync(join(tmpdir(), "transcript-routes-"));
    rotator = new TranscriptRotator({ timers: nodeTimerPort });
  });

  afterEach(() => {
    rotator.stopAll();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedRigWithTranscript(content: string) {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    store.ensureTranscriptDir("my-rig");
    const filePath = store.getTranscriptPath("my-rig", "dev-impl@my-rig");
    writeFileSync(filePath, content);

    return { rig, node, session, store };
  }

  it("GET /tail returns 200 with stripped content for existing transcript", async () => {
    const { store } = seedRigWithTranscript("line1\n\x1b[1mline2\x1b[0m\nline3\n");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail?lines=10");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.session).toBe("dev-impl@my-rig");
    expect(body.content).toContain("line2"); // ANSI stripped
    expect(body.content).not.toContain("\x1b[");
  });

  it("keeps the dedicated transcript route working while generic file access refuses a provider conversation", async () => {
    const { store } = seedRigWithTranscript("dedicated route remains available\n");
    const codexHome = join(tmpDir, ".codex");
    mkdirSync(join(codexHome, "sessions"), { recursive: true });
    writeFileSync(join(codexHome, "sessions", "record.jsonl"), "private provider conversation\n");
    const protectedPaths = userLoginPaths({ userHome: tmpDir, codexHomes: [codexHome], claudeHomes: [join(tmpDir, ".claude")], piOperatorLoginDir: null, xdgConfigHome: undefined });
    const app: Hono<{ Variables: { rigRepo: RigRepository; sessionRegistry: SessionRegistry; transcriptStore: TranscriptStore; db: Database.Database; filesAllowlist: AllowlistRoot[]; fileIo: FileIo; protectedPaths: ProtectedPaths } }> = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo", rigRepo);
      c.set("sessionRegistry", sessionRegistry);
      c.set("transcriptStore", store);
      c.set("filesAllowlist", [{ name: "home", canonicalPath: tmpDir }]);
      c.set("fileIo", createNodeFileIo());
      c.set("protectedPaths", protectedPaths);
      await next();
    });
    app.route("/api/files", filesRoutes());
    app.route("/api/transcripts", transcriptRoutes(new SqliteTranscriptSessions(db, rigRepo)));
    const refused = await app.request("/api/files/read?root=home&path=.codex%2Fsessions%2Frecord.jsonl");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "path_protected" });
    const transcript = await app.request("/api/transcripts/dev-impl@my-rig/tail?lines=10");
    expect(transcript.status).toBe(200);
    expect(await transcript.text()).toContain("dedicated route remains available");
  });

  it("GET /tail reports live transcript ingest metadata for a fresh capture", async () => {
    const { store } = seedRigWithTranscript("recent work\n");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail?lines=10");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.ingestHealth).toEqual(expect.objectContaining({
      state: "live",
      runtime: "claude-code",
    }));
  });

  it("GET /tail fails loudly when an existing transcript is stale and capture cannot restart", async () => {
    const { store } = seedRigWithTranscript("old misleading work\n");
    const transcriptPath = store.getTranscriptPath("my-rig", "dev-impl@my-rig");
    const old = new Date(Date.now() - 60_000);
    utimesSync(transcriptPath, old, old);
    const capturePaneContent = vi.fn(() => Promise.resolve(null));
    const app = createApp({
      db,
      rigRepo,
      sessionRegistry,
      transcriptStore: store,
      tmuxAdapter: tmuxStub({ capturePaneContent }),
    });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail?lines=10");
    expect(res.status).toBe(503);
    const body = await jsonBody(res);
    expect(body.error).toContain("Transcript ingest degraded");
    expect(body.error).toContain("claude-code");
    expect(body.ingestHealth).toEqual(expect.objectContaining({
      state: "degraded",
      runtime: "claude-code",
      reason: "capture_stale",
    }));
  });

  it("GET /tail with unknown session returns 404 with guidance", async () => {
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/nonexistent-session/tail");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("not found");
    expect(body.error).toContain("rig ps");
  });

  it("GET /tail with known session but no transcript file returns 404 with guidance", async () => {
    // Create rig + session but NO transcript file
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("No transcript");
    expect(body.error).toContain("rig up");
  });

  it("GET /tail registers a transcript rotation timer for a tmux-bound session with no transcript file", async () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@my-rig" });

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    vi.spyOn(store, "ensureTranscriptDir").mockReturnValue(true);
    // V1 pre-release Item 1: capture-pane returns null (no terminal
    // content yet) so the rotation tick is a no-op write — the
    // transcript file stays empty and readTail returns null, which
    // surfaces as the legacy "started now" 404 to clients polling
    // before the first real capture.
    const capturePaneSpy = vi.fn(() => Promise.resolve(null));
    const app = createApp({
      db,
      rigRepo,
      sessionRegistry,
      transcriptStore: store,
      tmuxAdapter: tmuxStub({ capturePaneContent: capturePaneSpy }),
    });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("started now");
    expect(rotator.getActiveCount()).toBeGreaterThan(0);
    rotator.stopAll();
  });

  it("GET /tail returns warmed content after lazy-start capture when output appears quickly", async () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@my-rig" });

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    vi.spyOn(store, "ensureTranscriptDir").mockReturnValue(true);
    const capturePaneSpy = vi.fn(() => Promise.resolve("READY\n"));
    const app = createApp({
      db,
      rigRepo,
      sessionRegistry,
      transcriptStore: store,
      tmuxAdapter: tmuxStub({ capturePaneContent: capturePaneSpy }),
    });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.content).toBe("READY\n");
    expect(rotator.getActiveCount()).toBeGreaterThan(0);
    rotator.stopAll();
  });

  it("the read service waits 150 ms after starting capture before checking health", async () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    const name = "dev-impl@my-rig";
    sessionRegistry.registerSession(node.id, mintSessionName(name));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name });
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const wait = vi.fn((milliseconds: number) => {
      expect(milliseconds).toBe(150);
      writeFileSync(store.getTranscriptPath("my-rig", name), "READY\n");
      return Promise.resolve();
    });
    const sessions = new SqliteTranscriptSessions(db, rigRepo);
    const resolution = sessions.resolve(name);
    if ("error" in resolution) throw new Error(resolution.error);
    const read = new TranscriptReadService(sessions, store, tmuxStub({ capturePaneContent: () => Promise.resolve(null) }), wait);

    const result = await read.tail(resolution, name, 50);
    expect(wait).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: true, value: "READY\n", ingestHealth: { state: "live" } });
  });

  it("GET /tail lazy-starts capture for a seat bound to an hc terminal, and not for one attached through an external CLI", async () => {
    const rig = rigRepo.createRig("my-rig");
    for (const [logical, session, attachmentType] of [["dev-hc", "dev-hc@my-rig", "hc"], ["dev-ex", "dev-ex@my-rig", "external_cli"]] as const) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(logical), { role: "worker", runtime: "claude-code" });
      sessionRegistry.registerSession(node.id, mintSessionName(session));
      seedSeatBinding(sessionRegistry, node.id, { attachmentType, tmuxSession: session });
    }
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    vi.spyOn(store, "ensureTranscriptDir").mockReturnValue(true);
    const capturePaneSpy = vi.fn(() => Promise.resolve("READY\n"));
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store, tmuxAdapter: tmuxStub({ capturePaneContent: capturePaneSpy }) });

    const hc = await app.request("/api/transcripts/dev-hc@my-rig/tail");
    expect(hc.status).toBe(200);
    expect((await jsonBody(hc)).content).toBe("READY\n");
    expect(capturePaneSpy).toHaveBeenCalledWith("dev-hc@my-rig", expect.any(Number), { joinWrappedLines: true });
    expect(rotator.getActiveCount()).toBeGreaterThan(0);

    capturePaneSpy.mockClear();
    const external = await app.request("/api/transcripts/dev-ex@my-rig/tail");
    expect(external.status).not.toBe(200);
    expect(capturePaneSpy).not.toHaveBeenCalled();
    rotator.stopAll();
  });

  it("GET /tail with non-positive lines normalizes to default", async () => {
    const { store } = seedRigWithTranscript("line1\nline2\nline3\n");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail?lines=-5");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    // Normalized to default 50, response includes the normalized value
    expect(body.lines).toBe(50);
  });

  it("GET /tail with transcripts disabled returns 404 with guidance", async () => {
    seedRigWithTranscript("content");
    const disabledStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: false, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: disabledStore });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("disabled");
  });

  it("GET /grep with matches returns 200 with matched lines", async () => {
    const { store } = seedRigWithTranscript("hello world\ndecision made\nfoo bar\ndecision final\n");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/grep?pattern=decision");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.session).toBe("dev-impl@my-rig");
    expect(body.matches).toHaveLength(2);
    expect(body.matches?.[0]).toBe("decision made");
    expect(body.matches?.[1]).toBe("decision final");
  });

  it("GET /grep keeps the base ingest error for an empty capture", async () => {
    const { store } = seedRigWithTranscript("");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/grep?pattern=decision");
    expect(res.status).toBe(503);
    const body = await jsonBody(res);
    expect(body.ingestHealth).toEqual(expect.objectContaining({ state: "degraded", reason: "capture_empty" }));
    expect(body.error).toContain("state=degraded; reason=capture_empty");
  });

  it("GET /grep does not reclassify a null read after live ingest", async () => {
    const { store } = seedRigWithTranscript("fresh output\n");
    vi.spyOn(store, "grep").mockReturnValue(null);
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/grep?pattern=decision");
    expect(res.status).toBe(503);
    const body = await jsonBody(res);
    expect(body.ingestHealth).toEqual(expect.objectContaining({ state: "live", reason: "capture_fresh" }));
    expect(body.error).toContain("state=live; reason=capture_fresh");
  });

  it("GET /tail and /full classify an empty read after live ingest as capture_empty", async () => {
    const { store } = seedRigWithTranscript("fresh output\n");
    vi.spyOn(store, "readTail").mockReturnValue("");
    vi.spyOn(store, "readFull").mockReturnValue("");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    for (const route of ["tail", "full"]) {
      const res = await app.request(`/api/transcripts/dev-impl@my-rig/${route}`);
      expect(res.status).toBe(503);
      const body = await jsonBody(res);
      expect(body.ingestHealth).toEqual(expect.objectContaining({ state: "degraded", reason: "capture_empty" }));
      expect(body.error).toContain("state=degraded; reason=capture_empty");
    }
  });

  it("GET /grep without pattern returns 400", async () => {
    const { store } = seedRigWithTranscript("content");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/grep");
    expect(res.status).toBe(400);
    const body = await jsonBody(res);
    expect(body.error).toContain("pattern");
  });

  it("GET /tail with ambiguous session name across rigs returns 409", async () => {
    // Create two rigs with same name and same session name
    const rig1 = rigRepo.createRig("my-rig");
    const node1 = rigRepo.addNode(rig1.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@my-rig"));

    const rig2 = rigRepo.createRig("other-rig");
    const node2 = rigRepo.addNode(rig2.id, mintLogicalId("dev-impl2"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, mintSessionName("dev-impl@my-rig"));

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/tail");
    expect(res.status).toBe(409);
    const body = await jsonBody(res);
    expect(body.error).toContain("ambiguous");
  });

  it("GET /tail with one session name in two live rigs of the SAME name returns 409 naming rig and node ids", async () => {
    const seats = [0, 1].map(() => {
      const rig = rigRepo.createRig("my-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
      sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
      return { rig, node };
    });
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    for (const route of ["tail", "grep?pattern=x", "full"]) {
      const res = await app.request(`/api/transcripts/dev-impl@my-rig/${route}`);
      expect(res.status, route).toBe(409);
      const body = await jsonBody(res);
      expect(body.error).toContain("ambiguous");
      for (const s of seats) {
        expect(body.error).toContain(s.rig.id);
        expect(body.error).toContain(s.node.id);
      }
    }
  });

  it("GET /grep with invalid regex returns 400", async () => {
    const { store } = seedRigWithTranscript("content");
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/grep?pattern=[invalid");
    expect(res.status).toBe(400);
    const body = await jsonBody(res);
    expect(body.error).toContain("Invalid grep pattern");
  });

  // ─────────────────────────────────────────────────────────────────────
  // M2c-Daemon — GET /:session/full route tests.
  //
  // Per orch decision approved-option-a-open-local-transcript-full-read-with-redaction
  // (qitem-20260502020833-68e4eca3): full-read route adopts the existing
  // tail/grep posture (open route, daemon-local trust boundary). Redaction
  // is the protective primitive in this slice. The originally-requested
  // session-scoped denial test was reframed by orch to session-resolution
  // failure (404 unknown session), since no caller-identity / session-scope
  // primitive exists in the daemon today.
  //
  // Test plan (4 cases per dispatch + 1 ambiguity bonus per orch easy-case):
  // (a) authorized success → full transcript content in response
  // (b) session-resolution failure → 404 unknown session
  // (c) route-level redaction → synthetic credential patterns absent from wire payload
  // (d) disabled/missing transcript → explicit 404
  // (extra) ambiguity → 409 (matches tail/grep precedent)
  // ─────────────────────────────────────────────────────────────────────

  it("GET /full returns 200 with full transcript content for existing session (success case)", async () => {
    const fixture = "first line\nsecond line\nthird line\n";
    const { store } = seedRigWithTranscript(fixture);
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/full");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.session).toBe("dev-impl@my-rig");
    expect(typeof body.content).toBe("string");
    expect(body.content).toContain("first line");
    expect(body.content).toContain("second line");
    expect(body.content).toContain("third line");
  });

  it("GET /full with unknown session returns 404 (session-resolution failure; reframe per orch)", async () => {
    // Orch reframe: session-scoped denial replaced with session-resolution
    // failure since no caller-identity/session-scope primitive exists.
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/nonexistent-session/full");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("not found");
    expect(body.error).toContain("rig ps");
  });

  it("GET /full applies route-level redaction: synthetic credential patterns absent from wire payload", async () => {
    // Synthetic credentials covering 4 of the 5 v0 patterns (sk-*, gh*_*,
    // github_pat_*, Bearer *). NOT real credentials. Per Quality Lesson v9.
    const fixture = [
      "INFO startup",
      "user pasted token sk-FakeAbCdEfGhIjKlMnOpQr in chat",
      "another sample token ghp_FakeAbCdEfGhIjKlMnOpQrSt was used",
      "fine-grained pat: github_pat_FakeAbCdEfGhIjKlMnOpQrSt",
      "auth header: Bearer FakeAbCdEfGhIjKlMnOpQrStUvWxYz123456",
      "trailing line",
    ].join("\n");
    const { store } = seedRigWithTranscript(fixture);
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/full");
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    // Wire payload MUST NOT contain any of the planted credential patterns.
    expect(body.content).not.toContain("sk-FakeAbCdEfGhIjKlMnOpQr");
    expect(body.content).not.toContain("ghp_FakeAbCdEfGhIjKlMnOpQrSt");
    expect(body.content).not.toContain("github_pat_FakeAbCdEfGhIjKlMnOpQrSt");
    expect(body.content).not.toContain("Bearer FakeAbCdEfGhIjKlMnOpQrStUvWxYz123456");
    // Route-level redaction left a [REDACTED] marker in place of each.
    expect(body.content).toContain("[REDACTED]");
    // Surrounding context preserved (redaction is non-destructive at line level).
    expect(body.content).toContain("INFO startup");
    expect(body.content).toContain("trailing line");
  });

  it("GET /full with transcripts disabled returns 404 with guidance (disabled case)", async () => {
    seedRigWithTranscript("content");
    const disabledStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: false, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: disabledStore });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/full");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("disabled");
  });

  it("GET /full with known session but no transcript file returns 404 with guidance (missing case)", async () => {
    // Create rig + session but NO transcript file.
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/full");
    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.error).toContain("No transcript");
  });

  it("GET /full with ambiguous session name across rigs returns 409 (precedent match with tail/grep)", async () => {
    // Two rigs, same session name → ambiguity 409 (mirrors tail/grep behavior).
    const rig1 = rigRepo.createRig("my-rig");
    const node1 = rigRepo.addNode(rig1.id, mintLogicalId("dev-impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@my-rig"));

    const rig2 = rigRepo.createRig("other-rig");
    const node2 = rigRepo.addNode(rig2.id, mintLogicalId("dev-impl2"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, mintSessionName("dev-impl@my-rig"));

    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const app = createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });

    const res = await app.request("/api/transcripts/dev-impl@my-rig/full");
    expect(res.status).toBe(409);
    const body = await jsonBody(res);
    expect(body.error).toContain("ambiguous");
  });
});

describe("transcript routes: archived rigs do not compete with a live rig for a session name", () => {
  const NAME = "exec-cos@eztrack";
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let tmpDir: string;
  let store: TranscriptStore;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    tmpDir = mkdtempSync(join(tmpdir(), "transcript-routes-archived-"));
    store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
  });

  afterEach(() => {
    store.rotator.stopAll();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function seatIn(rigName: string, archive: boolean, transcript?: string) {
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId("exec-cos"), { role: "orchestrator", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(NAME));
    forceSessionStatus(sessionRegistry, session.id, "running");
    if (transcript !== undefined) {
      store.ensureTranscriptDir(rigName);
      writeFileSync(store.getTranscriptPath(rigName, NAME), transcript);
    }
    if (archive) expect(rigRepo.archiveRig(rig.id)).toBe(true);
    return { rig, node };
  }

  function app() {
    return createApp({ db, rigRepo, sessionRegistry, transcriptStore: store });
  }

  it("serves the live rig's transcript when an older archived rig has the same session name", async () => {
    seatIn("eztrack-old", true, "archived words\n");
    seatIn("eztrack", false, "live words\n");

    const res = await app().request(`/api/transcripts/${NAME}/tail?lines=10`);

    expect(res.status).toBe(200);
    expect((await jsonBody(res)).content).toBe("live words\n");
  });

  it("serves the live rig's transcript when the archived rig's session row is the newest", async () => {
    seatIn("eztrack", false, "live words\n");
    seatIn("eztrack-old", true, "archived words\n");

    const res = await app().request(`/api/transcripts/${NAME}/tail?lines=10`);

    expect(res.status).toBe(200);
    expect((await jsonBody(res)).content).toBe("live words\n");
  });

  it("names only the live rigs in a 409 when two live rigs and an archived rig share the name", async () => {
    seatIn("eztrack-old", true, "archived words\n");
    seatIn("eztrack-a", false, "a\n");
    seatIn("eztrack-b", false, "b\n");

    const res = await app().request(`/api/transcripts/${NAME}/tail`);

    expect(res.status).toBe(409);
    const error = (await jsonBody(res)).error ?? "";
    expect(error).toContain("eztrack-a");
    expect(error).toContain("eztrack-b");
    expect(error).not.toContain("eztrack-old");
  });

  it("keeps serving the archived rig's transcript when it is the only match", async () => {
    seatIn("eztrack-old", true, "archived words\n");

    const res = await app().request(`/api/transcripts/${NAME}/tail?lines=10`);

    expect(res.status).toBe(200);
    expect((await jsonBody(res)).content).toBe("archived words\n");
  });

  it("keeps answering 409 when the only matches are in two archived rigs", async () => {
    seatIn("eztrack-old-1", true, "one\n");
    seatIn("eztrack-old-2", true, "two\n");

    const res = await app().request(`/api/transcripts/${NAME}/tail`);

    expect(res.status).toBe(409);
  });

  // A session row whose node or rig row is gone belongs to no rig, so it neither answers for the
  // name nor counts toward ambiguity. Its id sorts newest so ordering cannot hide it.
  it.each(["node", "rig"] as const)("ignores a session whose %s row is gone beside an archived rig", async (gone) => {
    seatIn("eztrack-old", true, "archived words\n");
    const ghostRig = rigRepo.createRig("ghost");
    const ghostNode = rigRepo.addNode(ghostRig.id, mintLogicalId("exec-ghost"), { role: "orchestrator", runtime: "claude-code" });
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run("ZZZZZZZZZZZZZZZZZZZZZZZZZZ", ghostNode.id, NAME);
    if (gone === "node") db.prepare("DELETE FROM nodes WHERE id = ?").run(ghostNode.id);
    else db.prepare("DELETE FROM rigs WHERE id = ?").run(ghostRig.id);
    db.pragma("foreign_keys = ON");

    const res = await app().request(`/api/transcripts/${NAME}/tail?lines=10`);

    expect(res.status).toBe(200);
    expect((await jsonBody(res)).content).toBe("archived words\n");
  });

  // Two nodes sharing a recorded name in one rig are ambiguous regardless of row ordering.
  it.each([
    ["the later-created node holds the newest session row", true],
    ["the earlier-created node holds the newest session row", false],
  ] as const)("refuses the ambiguous name when %s", async (_label, laterIsNewest) => {
    const rig = rigRepo.createRig("eztrack");
    const first = rigRepo.addNode(rig.id, mintLogicalId("exec-cos-a"), { role: "orchestrator", runtime: "claude-code" });
    const second = rigRepo.addNode(rig.id, mintLogicalId("exec-cos-b"), { role: "orchestrator", runtime: "codex" });
    const [older, newer] = laterIsNewest ? [first, second] : [second, first];
    const insert = db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')");
    insert.run("00000000000000000000000001", older.id, NAME);
    insert.run("00000000000000000000000002", newer.id, NAME);
    store.ensureTranscriptDir("eztrack");
    writeFileSync(store.getTranscriptPath("eztrack", NAME), "words\n");

    const res = await app().request(`/api/transcripts/${NAME}/tail?lines=10`);

    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    if (!body || typeof body !== "object" || !("error" in body) || typeof body.error !== "string") throw new Error("expected an ambiguity error");
    expect(body.error).toMatch(/ambiguous/i);
  });
});

import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { hostOfAdapter, fixedHostEnvironment } from "./helpers/host-environment.js";
import type { HostEnvironment } from "../src/domain/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";

import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { shimDir, type ShimFiles } from "../src/domain/git-worktree-shim.js";
import { nodeShimFiles } from "../src/adapters/node-shim-files.js";
import type { TmuxOptionDefaultsApplier } from "../src/adapters/tmux-option-defaults.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { hostCodexWithTrustedHook, secondDaemonPolicyFor, type HostCodexFixture } from "./helpers/codex-shared-config-fixture.js";
import type { CodexConfigWritePolicy } from "../src/domain/provider/codex/codex-config-write-policy.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName, deriveSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { seatId, type SeatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { SEAT_CREDENTIAL_ENV } from "../src/domain/seat-identity/seat-credential.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";
function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmuxAdapter(overrides?: {
  createSession?: (name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>;
  killSession?: (name: string) => Promise<TmuxResult>;
  listPanes?: (target: string) => Promise<{ id: string }[]>;
}): TmuxAdapter {
  const listPanes = overrides?.listPanes;
  return stubOf<TmuxAdapter>({
    createSession: overrides?.createSession ?? (() => Promise.resolve({ ok: true as const })),
    killSession: overrides?.killSession ?? (() => Promise.resolve({ ok: true as const })),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: listPanes
      ? async (target: string) => (await listPanes(target)).map((p) => ({ id: p.id, index: 0, cwd: "", width: 80, height: 24, active: true }))
      : () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: () => Promise.resolve({ ok: true as const }),
    get submitInput() { return submitAlias(this); },
    sendKeys: () => Promise.resolve({ ok: true as const }),
  });
}

describe("NodeLauncher", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let fakeHomes: string;

  beforeAll(async () => {
    // Hermeticity: codex seat homes are seeded on LAUNCH — point the module's
    // env-resolved roots at a per-suite temp dir so tests never touch the
    // operator's real ~/.openrig / ~/.codex.
    fakeHomes = await fs.mkdtemp(path.join(os.tmpdir(), "nl-homes-"));
    await fs.mkdir(path.join(fakeHomes, ".codex"), { recursive: true });
    await fs.writeFile(path.join(fakeHomes, ".codex", "auth.json"), "{}", { mode: 0o600 }); // o9o.151 F2: Codex writes its login 0600; others-readable is not linked
    process.env["OPENRIG_HOME"] = path.join(fakeHomes, "openrig");
  });

  afterAll(async () => {
    delete process.env["OPENRIG_HOME"];
    await fs.rm(fakeHomes, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = setupDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(() => {
    db.close();
  });

  function createLauncher(
    tmux?: TmuxAdapter,
    sessionEnv?: Record<string, string | undefined>,
    tmuxOptionDefaults?: TmuxOptionDefaultsApplier,
    shimFiles?: ShimFiles,
    launchGenerations = testLaunchGenerations(db),
    host: HostEnvironment = { ...hostOfAdapter(tmux ?? {}), homeDir: () => fakeHomes, openrigHome: () => path.join(fakeHomes, "openrig") },   // the home the suite's beforeEach also names in OPENRIG_HOME
    seatCredentials?: SeatCredentials,
    personaLaunchWriter?: SqlitePersonaLaunchWriter,
  ) {
    return composeNodeLauncher(composedRigRepo, { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
      db,
      sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter: tmux ?? mockTmuxAdapter(),
      host,
      sessionEnv,
      tmuxOptionDefaults,
      shimFiles,
      ...(seatCredentials ? { seatCredentials } : {}),
      ...(personaLaunchWriter ? { personaLaunchWriter } : {}),
    });
  }

  function seedRigWithNode() {
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), {
      role: "worker",
      runtime: "claude-code",
    });
    return { rig, node };
  }

  it("does not launch a replacement node with the same logical id after waiting for a lifecycle lease", async () => {
    const rig = rigRepo.createRig("identity-wait");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "terminal" });
    const guard = new SeatDeliveryGuard({
      recoverActivation: () => undefined,
      preference: (id) => ({ nodeId: id, desired: false, effective: false, pending: false }),
      recordPreferenceChange: () => 1,
      activatePreferenceChange: () => undefined,
    }, () => ({ nodeId: node.id, session: "worker@identity-wait", pane: null, occupant: null }), new NodeDeliveryLeaseScope(), c1SystemClock);
    const tmux = mockTmuxAdapter();
    tmux.deliveryGuard = guard;
    const createSession = vi.spyOn(tmux, "createSession");
    let release!: () => void;
    let entered!: () => void;
    const waiting: Promise<void> = new Promise((resolve) => { release = resolve; });
    const started: Promise<void> = new Promise((resolve) => { entered = resolve; });
    const replacement = guard.lifecycle([node.id], async () => {
      entered();
      await waiting;
      rigRepo.deleteNode(node.id);
      rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "terminal" });
    });
    await started;
    const launch = createLauncher(tmux).launchNodeById(rig.id, node.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await replacement;
    expect(await launch).toMatchObject({ ok: false, code: "node_not_found" });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("commits a fresh persona nonce with the new occupant binding", async () => {
    const { rig, node } = seedRigWithNode();
    const writer = new SqlitePersonaLaunchWriter(db, () => "test-launch-nonce");
    const launched = await createLauncher(undefined, undefined, undefined, undefined, undefined, undefined, undefined, writer).launchNode(rig.id, mintLogicalId("dev1-impl"));
    expect(launched.ok).toBe(true);
    expect(db.prepare("SELECT launch_nonce FROM bindings WHERE node_id = ?").get(node.id)).toEqual({ launch_nonce: "test-launch-nonce" });
  });

  it("keeps launching and leaves persona unknown when the nonce writer fails", async () => {
    const { rig, node } = seedRigWithNode();
    const writer = new SqlitePersonaLaunchWriter(db);
    const begin = vi.spyOn(writer, "beginOccupant").mockImplementation(() => { throw new Error("provenance unavailable"); });
    const launched = await createLauncher(undefined, undefined, undefined, undefined, undefined, undefined, undefined, writer).launchNode(rig.id, mintLogicalId("dev1-impl"));
    expect(launched.ok).toBe(true);
    expect(begin).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT launch_nonce FROM bindings WHERE node_id = ?").get(node.id)).toEqual({ launch_nonce: null });
  });

  it("launch lookup uses the repository paired with the checked connection", async () => {
    const other = composeRigRepository(db);
    const pairedRead = vi.spyOn(rigRepo, "getRig");
    const otherRead = vi.spyOn(other.repository, "getRig");
    const result = await createLauncher().launchNode(mintRigId("absent-paired-rig"), mintLogicalId("seat"));
    expect(result).toMatchObject({ ok: false, code: "node_not_found" });
    expect(pairedRead).toHaveBeenCalledWith(mintRigId("absent-paired-rig"));
    expect(otherRead).not.toHaveBeenCalled();
  });

  it("refuses a persona writer on another database before launching", () => {
    const other = createFullTestDb();
    try {
      expect(() => createLauncher(undefined, undefined, undefined, undefined, undefined, undefined, undefined, new SqlitePersonaLaunchWriter(other)))
        .toThrow("NodeLauncher: personaLaunchWriter must share the same db handle");
    } finally { other.close(); }
  });

  it("refuses a relative shared Codex home before creating a session", async () => {
    const rig = rigRepo.createRig("relative-home-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
    const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    const result = await createLauncher(mockTmuxAdapter({ createSession }), { CODEX_HOME: "relative-codex-home" }).launchNode(rig.id, mintLogicalId("dev"));
    expect(result).toMatchObject({ ok: false, code: "codex_home_invalid" });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("a missing pane at registration immediately projects attention", async () => {
    const { rig } = seedRigWithNode();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // SQLite keeps its real clock; freeze registration safely after that floor.
      vi.setSystemTime(Date.now() + 60_000);
      const result = await createLauncher().launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      expect(inventoryOver(db).ofRig(rig.id)[0]).toMatchObject({
        startupStatus: "attention_required", identityVerdict: { verdict: "pane_missing", reason: "pane_pid_gone" },
      });
    } finally { vi.useRealTimers(); }
  });

  it("happy path: derives name, creates tmux, persists session+binding+event in one txn, notifies", async () => {
    const { rig } = seedRigWithNode();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));

    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(true);
    expect(createSpy).toHaveBeenCalledOnce();

    // DB: session exists
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(1);
    expect(must(sessions[0]).status).toBe("running");

    // DB: binding exists
    const fullRig = rigRepo.getRig(rig.id);
    const launchedNode = must(fullRig).nodes.find((n) => n.logicalId === "dev1-impl");
    expect(must(launchedNode).binding).not.toBeNull();

    // DB: event exists
    const events = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched'")
      .all();
    expect(events).toHaveLength(1);

    // Subscriber notified
    expect(notifications).toHaveLength(1);
    expect(must(notifications[0]).type).toBe("node.launched");
  });

  // OF-183: the seat's CODEX_HOME symlinks the host-wide config.toml, so a launch used to mirror hook trust into it.
  describe("OF-183 the shared Codex config.toml on a codex launch", () => {
    let fx: HostCodexFixture;
    beforeEach(() => { fx = hostCodexWithTrustedHook("nl-of183-"); });
    afterEach(() => { fx.cleanup(); });

    const launchCodexSeat = async (policy?: CodexConfigWritePolicy) => {
      const rig = rigRepo.createRig("of183-rig");
      rigRepo.addNode(rig.id, mintLogicalId("verify-qa"), { role: "qa", runtime: "codex" });
      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: mockTmuxAdapter(), sessionEnv: { OPENRIG_HOME: fx.scratchOpenrigHome, CODEX_HOME: fx.codexHome }, ...(policy ? { codexConfigWritePolicy: policy } : {}), db });
      const result = await launcher.launchNode(rig.id, mintLogicalId("verify-qa"));
      expect(result.ok).toBe(true);
    };

    it("a launch by a daemon that is not the host's installed one leaves the shared config.toml byte-identical", async () => {
      const before = await fs.readFile(fx.config);
      await launchCodexSeat(secondDaemonPolicyFor(fx));
      expect((await fs.readFile(fx.config)).equals(before)).toBe(true);
    });

    it("CONTROL: with no restriction the same launch mirrors the seat's hook trust into the shared file", async () => {
      const before = await fs.readFile(fx.config);
      await launchCodexSeat();
      expect((await fs.readFile(fx.config)).equals(before)).toBe(false);
    });
  });

  it("codex seats launch with a per-seat CODEX_HOME; claude seats get none", async () => {
    const rig = rigRepo.createRig("identity-rig");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa"), { role: "qa", runtime: "codex" });
    rigRepo.addNode(rig.id, mintLogicalId("build-impl"), { role: "worker", runtime: "claude-code" });

    const captured: { name: string; env?: Record<string, string> | undefined }[] = [];
    const createSession = vi.fn(
      (name: string, _cwd?: string, env?: Record<string, string>) => {
        captured.push({ name, env });
        return Promise.resolve({ ok: true as const });
      },
    );
    const launcher = createLauncher(mockTmuxAdapter({ createSession }));

      const codexLaunch = await launcher.launchNode(rig.id, mintLogicalId("verify-qa"));
      expect(codexLaunch.ok).toBe(true);
      const codexSession = codexLaunch.ok ? codexLaunch.sessionName : "";
      const codexEnv = captured.find((c) => c.name === codexSession)?.env;
      // long session names hash-compact to respect the SUN_LEN socket limit —
      // expect via the same helper, not the raw name
      expect(codexEnv?.["CODEX_HOME"]).toBe(
        codexSeatHomePath(must(process.env["OPENRIG_HOME"]), codexSession),
      );
      // identity stamps still present alongside the new CODEX_HOME
      expect(codexEnv?.["OPENRIG_SESSION_NAME"]).toBe(codexSession);
      // the seat home is real and carries the shared auth by symlink
      const auth = await fs.lstat(path.join(must(must(codexEnv)["CODEX_HOME"]), "auth.json"));
      expect(auth.isSymbolicLink()).toBe(true);

      const claudeLaunch = await launcher.launchNode(rig.id, mintLogicalId("build-impl"));
      expect(claudeLaunch.ok).toBe(true);
      const claudeSession = claudeLaunch.ok ? claudeLaunch.sessionName : "";
      const claudeEnv = captured.find((c) => c.name === claudeSession)?.env;
      expect(claudeEnv?.["CODEX_HOME"]).toBeUndefined();
  });

  it("adds runtime-scoped launch env to that runtime's seats only", async () => {
    const rig = rigRepo.createRig("r02");
    rigRepo.addNode(rig.id, mintLogicalId("pi-worker"), { role: "worker", runtime: "pi" });
    rigRepo.addNode(rig.id, mintLogicalId("claude-worker"), { role: "worker", runtime: "claude-code" });
    const envs: Record<string, Record<string, string> | undefined> = {};
    const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: mockTmuxAdapter({ createSession: (name, _cwd, env) => { envs[name] = env; return Promise.resolve({ ok: true }); } }), sessionEnv: { OPENRIG_HOME: "/home" }, runtimeSessionEnv: { pi: { MISTRAL_API_KEY: "pi-only" } }, db });
    const pi = await launcher.launchNode(rig.id, mintLogicalId("pi-worker"));
    const claude = await launcher.launchNode(rig.id, mintLogicalId("claude-worker"));
    expect(pi.ok && claude.ok).toBe(true);
    if (!pi.ok || !claude.ok) return;
    expect(envs[pi.sessionName]).toMatchObject({ OPENRIG_HOME: "/home", MISTRAL_API_KEY: "pi-only" });
    expect(envs[claude.sessionName]).toMatchObject({ OPENRIG_HOME: "/home" });
    expect(envs[claude.sessionName]).not.toHaveProperty("MISTRAL_API_KEY");
  });

  it("launchNode commits the created session's sole live pane with its session and binding", async () => {

    const { rig, node } = seedRigWithNode();
    const listPanes = vi.fn(() => Promise.resolve([{ id: "%fresh" }]));
    const launcher = createLauncher(mockTmuxAdapter({ listPanes }));

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"), { occupantKind: "fresh" });

    expect(result.ok).toBe(true);
    expect(listPanes).toHaveBeenCalledWith(result.ok ? result.sessionName : "");
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%fresh");
    expect(sessionRegistry.currentOccupantTenure(node.id)?.kind).toBe("fresh");
  });

  describe("binding writes follow the host (hc cutover B1)", () => {
    const bindingRow = (nodeId: string) => db.prepare(
      "SELECT attachment_type, tmux_pane, terminal_address FROM bindings WHERE node_id = ?",
    ).get(nodeId) as { attachment_type: string; tmux_pane: string | null; terminal_address: string | null };
    const hcHost = (listPanes: () => Promise<{ id: string }[]>): TmuxAdapter => Object.assign(mockTmuxAdapter({ listPanes }), { hostKind: "hc" as const });

    it("an hc launch files the terminal address, not a tmux pane", async () => {
      const { rig, node } = seedRigWithNode();
      expect((await createLauncher(hcHost(() => Promise.resolve([{ id: "t7" }]))).launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(bindingRow(node.id)).toEqual({ attachment_type: "hc", tmux_pane: null, terminal_address: "t7" });
    });

    it("an hc launch whose FIRST pane observation fails still files the binding as hc, so delivery takes the hc path", async () => {
      const { rig, node } = seedRigWithNode();
      const failing = hcHost(() => Promise.reject(new Error("core unreachable")));
      expect((await createLauncher(failing).launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(bindingRow(node.id)).toEqual({ attachment_type: "hc", tmux_pane: null, terminal_address: null });
    });

    it("a tmux launch whose pane observation fails files a tmux binding with no pane (control)", async () => {
      const { rig, node } = seedRigWithNode();
      expect((await createLauncher(mockTmuxAdapter({ listPanes: () => Promise.reject(new Error("no server")) })).launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(bindingRow(node.id)).toEqual({ attachment_type: "tmux", tmux_pane: null, terminal_address: null });
    });
  });

  describe("workspaces-pocg.10.5.3: the launch transaction's identity record goes through the SeatWriter port", () => {
    class RecordingWriter extends SqliteSeatWriter {
      readonly verdicts: { id: SeatId; identity: SeatIdentity }[] = [];
      failWith: Error | null = null;
      override recordIdentityVerdict(id: SeatId, identity: SeatIdentity): ReturnType<SqliteSeatWriter["recordIdentityVerdict"]> {
        this.verdicts.push({ id, identity });
        if (this.failWith) throw this.failWith;
        return super.recordIdentityVerdict(id, identity);
      }
    }
    const launcherWith = (writer: SqliteSeatWriter, tmux: TmuxAdapter) => composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: writer, launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux), db });
    const failingPanes = () => mockTmuxAdapter({ listPanes: () => Promise.reject(new Error("no server")) });

    it("an unresolved pane reaches the writer once, under the seat's SeatId, with no node id", async () => {
      const { rig, node } = seedRigWithNode();
      const writer = new RecordingWriter(db, sessionRegistry);
      expect((await launcherWith(writer, failingPanes()).launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(writer.verdicts).toHaveLength(1);
      expect(must(writer.verdicts[0]).id).toEqual(seatId(rig.id, mintLogicalId("dev1-impl")));
      expect(JSON.stringify(must(writer.verdicts[0]).identity)).not.toContain(node.id);
      expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts WHERE node_id = ?").get(node.id)).toEqual({ n: 1 });
    });

    it("a resolved pane hands the writer nothing (control)", async () => {
      const { rig } = seedRigWithNode();
      const writer = new RecordingWriter(db, sessionRegistry);
      expect((await launcherWith(writer, mockTmuxAdapter({ listPanes: () => Promise.resolve([{ id: "%1" }]) })).launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(writer.verdicts).toHaveLength(0);
    });

    it("a writer on another connection is refused at construction", () => {
      const other = setupDb();
      try {
        expect(() => launcherWith(new SqliteSeatWriter(other, new SessionRegistry(new SqliteSessionRecords(other))), mockTmuxAdapter())).toThrow(/seatWriter must share the same db handle/);
      } finally { other.close(); }
    });

    it("a writer that throws mid-launch rolls the whole transaction back: no session, binding, tenure, event or identity row", async () => {
      const { rig, node } = seedRigWithNode();
      const snapshot = () => ({
        sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ?").get(node.id),
        binding: db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(node.id) ?? null,
        launched: db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.launched'").get(),
        verdicts: db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get(),
      });
      const before = snapshot();
      const writer = new RecordingWriter(db, sessionRegistry);
      writer.failWith = new Error("writer failed mid-launch");
      const result = await launcherWith(writer, failingPanes()).launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result).toMatchObject({ ok: false, code: "db_error" });
      expect(writer.verdicts).toHaveLength(1);
      expect(snapshot()).toEqual(before);
    });

    it("O1 parity: the launch still registers the session's kind and reserved generation, moves it to running, and applies the held identity, through the registry and the injected ledger", async () => {
      const { rig, node } = seedRigWithNode();
      const generations = testLaunchGenerations(db);
      const applied = vi.spyOn(generations, "applyHeld");
      const result = await createLauncher(mockTmuxAdapter({ listPanes: () => Promise.resolve([{ id: "%1" }]) }), undefined, undefined, undefined, generations).launchNode(rig.id, mintLogicalId("dev1-impl"), { occupantKind: "fresh" });
      expect(result.ok).toBe(true);
      const tenure = sessionRegistry.currentOccupantTenure(node.id);
      expect(tenure?.kind).toBe("fresh");
      const session = db.prepare("SELECT id, status FROM sessions WHERE node_id = ?").get(node.id) as { id: string; status: string };
      expect(session.status).toBe("running");
      expect(applied).toHaveBeenCalledTimes(1);
      expect(applied).toHaveBeenCalledWith(node.id, session.id, tenure?.generationUuid);
    });
  });

  it("derived session name is correct (rig.name + '-' + logicalId)", async () => {
    const { rig } = seedRigWithNode();
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(must(createSpy.mock.calls[0])[0]).toBe("r01-dev1-impl");
  });

  it("passes runtime hook env to tmux session creation without putting it in provider config", async () => {
    const rig = rigRepo.createRig("test-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev-qa"), {
      role: "worker",
      runtime: "codex",
    });
    const createSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }), {
      OPENRIG_URL: "http://127.0.0.1:7644",
      OPENRIG_ACTIVITY_HOOK_TOKEN: "secret-token",
    });

    await launcher.launchNode(rig.id, mintLogicalId("dev-qa"));

    const launchedEnv = must(must(createSpy.mock.calls[0])[2]);
    expect(Object.keys(launchedEnv).sort()).toEqual([
      "BEADS_ACTOR",
      "CODEX_HOME",
      "GIT_EDITOR",
      "GIT_SEQUENCE_EDITOR",
      "OPENRIG_ACTIVITY_HOOK_TOKEN",
      "OPENRIG_NODE_ID",
      "OPENRIG_OCCUPANT_GENERATION",
      "OPENRIG_RUNTIME",
      "OPENRIG_SESSION_NAME",
      "OPENRIG_URL",
    ]);
    expect(typeof launchedEnv["OPENRIG_NODE_ID"]).toBe("string");
    expect(launchedEnv["OPENRIG_SESSION_NAME"]).toBe("r00-test-rig-dev-qa");
    expect(launchedEnv["BEADS_ACTOR"]).toBe("r00-test-rig-dev-qa");
    expect(launchedEnv["GIT_EDITOR"]).toBe("true");
    expect(launchedEnv["GIT_SEQUENCE_EDITOR"]).toBe("true");
    expect(launchedEnv["OPENRIG_RUNTIME"]).toBe("codex");
    expect(typeof launchedEnv["OPENRIG_OCCUPANT_GENERATION"]).toBe("string");
    expect(launchedEnv["OPENRIG_URL"]).toBe("http://127.0.0.1:7644");
    expect(launchedEnv["OPENRIG_ACTIVITY_HOOK_TOKEN"]).toBe("secret-token");
    expect(typeof launchedEnv["CODEX_HOME"]).toBe("string");
  });

  it("carries the exact prelaunch reservation into tmux and registers that same generation", async () => {
    const { rig, node } = seedRigWithNode();
    let launchEnv: Record<string, string> | undefined;
    const launcher = createLauncher(
      mockTmuxAdapter({
        createSession: (_name, _cwd, env) => {
          launchEnv = env;
          return Promise.resolve({ ok: true });
        },
      }),
      { OPENRIG_OCCUPANT_GENERATION: "stale-ambient-generation" },
    );

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(true);
    expect(launchEnv?.["OPENRIG_OCCUPANT_GENERATION"]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(launchEnv?.["OPENRIG_OCCUPANT_GENERATION"]).not.toBe("stale-ambient-generation");
    expect(sessionRegistry.currentOccupantTenure(node.id)?.generationUuid)
      .toBe(launchEnv?.["OPENRIG_OCCUPANT_GENERATION"]);
  });

  describe("workspaces-8en0: the launch's seat credential", () => {
    const credentialsOn = (enforcementEnabled = false) => new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records: new SqliteSessionRecords(db), enforcementEnabled });
    const launcherCapturing = (seatCredentials: SeatCredentials, result: TmuxResult = { ok: true }) => {
      const seen: { env?: Record<string, string> | undefined } = {};
      const launcher = createLauncher(mockTmuxAdapter({ createSession: (_name, _cwd, env) => { seen.env = env; return Promise.resolve(result); } }),
        undefined, undefined, undefined, testLaunchGenerations(db), undefined, seatCredentials);
      return { launcher, seen };
    };

    it("carries a credential minted for the launch's own generation, which acts for the seat once the launch is registered", async () => {
      const { rig, node } = seedRigWithNode();
      const creds = credentialsOn();
      const { launcher, seen } = launcherCapturing(creds);
      expect((await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      const value = seen.env?.[SEAT_CREDENTIAL_ENV];
      expect(value).toMatch(/^orseat1_[A-Za-z0-9_-]{43}$/);
      expect(creds.resolve(value)).toEqual({ kind: "seat", seat: node.id, generation: seen.env?.["OPENRIG_OCCUPANT_GENERATION"], sessionName: "r01-dev1-impl" });
    });

    it("a second launch's credential supersedes the first", async () => {
      const { rig, node } = seedRigWithNode();
      const creds = credentialsOn();
      const first = launcherCapturing(creds);
      await first.launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
      // The seat stopped: its session ended and its binding was cleared, as a stop does before a relaunch.
      db.prepare("UPDATE sessions SET status = 'exited'").run();
      new SqliteSessionRecords(db).clearBinding(node.id);
      const second = launcherCapturing(creds);
      const relaunch = await second.launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(relaunch, JSON.stringify(relaunch)).toMatchObject({ ok: true });
      expect(second.seen.env?.[SEAT_CREDENTIAL_ENV]).not.toBe(first.seen.env?.[SEAT_CREDENTIAL_ENV]);
      expect(creds.resolve(first.seen.env?.[SEAT_CREDENTIAL_ENV])).toEqual({ kind: "stale" });
      expect(creds.resolve(second.seen.env?.[SEAT_CREDENTIAL_ENV])).toMatchObject({ kind: "seat" });
    });

    it("a launch that fails gives its credential back: no row is left", async () => {
      const { rig } = seedRigWithNode();
      const creds = credentialsOn();
      const { launcher, seen } = launcherCapturing(creds, { ok: false, code: "session_exists", message: "x" });
      expect((await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(false);
      expect(seen.env?.[SEAT_CREDENTIAL_ENV]).toBeDefined();
      expect((db.prepare("SELECT COUNT(*) AS n FROM seat_credentials").get() as { n: number }).n).toBe(0);
      expect(creds.resolve(seen.env?.[SEAT_CREDENTIAL_ENV])).toEqual({ kind: "unknown" });
    });

    it("with the tenure ledger unavailable, the launch goes on and carries no credential (fail-open)", async () => {
      const { rig } = seedRigWithNode();
      db.exec("DROP TABLE occupant_tenures");
      const { launcher, seen } = launcherCapturing(credentialsOn());
      expect((await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(seen.env).not.toHaveProperty(SEAT_CREDENTIAL_ENV);
    });

    it("warns on a credential-less launch when an acting route enforces", async () => {
      const { rig } = seedRigWithNode();
      db.exec("DROP TABLE occupant_tenures");
      const { launcher, seen } = launcherCapturing(credentialsOn(true));
      const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining("without a credential")] });
      expect(seen.env).not.toHaveProperty(SEAT_CREDENTIAL_ENV);
    });
  });

  it("keeps launch fail-open and omits generation when the tenure ledger is unavailable", async () => {
    const { rig } = seedRigWithNode();
    db.exec("DROP TABLE occupant_tenures");
    let launchEnv: Record<string, string> | undefined;
    const launcher = createLauncher(mockTmuxAdapter({
      createSession: (_name, _cwd, env) => {
        launchEnv = env;
        return Promise.resolve({ ok: true });
      },
    }));

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(true);
    expect(launchEnv).not.toHaveProperty("OPENRIG_OCCUPANT_GENERATION");
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(1);
  });

  it("explicit sessionName override used when provided", async () => {
    const { rig } = seedRigWithNode();
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"), { sessionName: mintSessionName("r99-custom1-worker") });

    expect(must(createSpy.mock.calls[0])[0]).toBe("r99-custom1-worker");
  });

  it("valid logical IDs 'orchestrator' and 'worker' produce launchable names", async () => {
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, mintLogicalId("orchestrator"), { role: "orchestrator" });
    rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const r1 = await launcher.launchNode(rig.id, mintLogicalId("orchestrator"));
    const r2 = await launcher.launchNode(rig.id, mintLogicalId("worker"));

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(must(createSpy.mock.calls[0])[0]).toBe("r01-orchestrator");
    expect(must(createSpy.mock.calls[1])[0]).toBe("r01-worker");
  });

  it("non-managed rig name is normalized to a managed session name", async () => {
    const rig = rigRepo.createRig("badname");
    rigRepo.addNode(rig.id, mintLogicalId("worker"));
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const result = await launcher.launchNode(rig.id, mintLogicalId("worker"));

    expect(result.ok).toBe(true);
    expect(must(createSpy.mock.calls[0])[0]).toBe("r00-badname-worker");
  });

  it("node not found -> error", async () => {
    const rig = rigRepo.createRig("r01");
    const launcher = createLauncher();

    const result = await launcher.launchNode(rig.id, mintLogicalId("nonexistent"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("node_not_found");
    }
  });

  it("node already bound -> error", async () => {
    const { rig, node } = seedRigWithNode();
    // Pre-bind the node
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "r01-dev1-impl" });
    const launcher = createLauncher();

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("already_bound");
    }
  });

  it("tmux createSession fails -> no DB rows", async () => {
    const { rig } = seedRigWithNode();
    const killSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const launcher = createLauncher(
      mockTmuxAdapter({
        createSession: () => Promise.resolve({
          ok: false as const,
          code: "duplicate_session",
          message: "duplicate session",
        }),
        killSession: killSpy,
      })
    );

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(false);

    // No session/binding/event rows
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(0);
    const fullRig = rigRepo.getRig(rig.id);
    const node = must(fullRig).nodes.find((n) => n.logicalId === "dev1-impl");
    expect(must(node).binding).toBeNull();
    const events = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched'")
      .all();
    expect(events).toHaveLength(0);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("DB transaction fails after session+binding but before event -> rollback all, killSession attempted", async () => {
    const { rig } = seedRigWithNode();
    const killSpy = vi.fn<(name: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });

    // Sabotage the events table so persistWithinTransaction fails AFTER
    // session + binding inserts have already executed within the transaction.
    // This proves rollback removes the session and binding rows too.
    db.exec("DROP TABLE events");
    db.exec(
      "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
    );

    const launcher = createLauncher(
      mockTmuxAdapter({
        createSession: () => Promise.resolve({ ok: true as const }),
        killSession: killSpy,
      })
    );

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(false);
    // killSession was attempted (tmux cleanup)
    expect(killSpy).toHaveBeenCalledOnce();
    // No partial session rows (rolled back)
    const sessions = db.prepare("SELECT * FROM sessions").all();
    expect(sessions).toHaveLength(0);
    // No partial binding rows (rolled back)
    const bindings = db.prepare("SELECT * FROM bindings").all();
    expect(bindings).toHaveLength(0);
    // No event rows (insert failed)
    const events = db.prepare("SELECT * FROM events").all();
    expect(events).toHaveLength(0);
  });

  it("event row exists in DB after launch (atomic with session+binding)", async () => {
    const { rig } = seedRigWithNode();
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    const events = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched' AND rig_id = ?")
      .all(rig.id) as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { type: string; rigId: string; logicalId: string };
    expect(payload.type).toBe("node.launched");
    expect(payload.rigId).toBe(rig.id);
    expect(payload.logicalId).toBe("dev1-impl");
  });

  it("emitted event has correct rigId, nodeId, logicalId, sessionName", async () => {
    const { rig, node } = seedRigWithNode();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(notifications).toHaveLength(1);
    const event = must(notifications[0]);
    expect(event.type).toBe("node.launched");
    if (event.type === "node.launched") {
      expect(event.rigId).toBe(rig.id);
      expect(event.nodeId).toBe(node.id);
      expect(event.logicalId).toBe("dev1-impl");
      expect(event.sessionName).toBe("r01-dev1-impl");
    }
  });

  it("after launch, getRig shows binding for node", async () => {
    const { rig } = seedRigWithNode();
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    const fullRig = rigRepo.getRig(rig.id);
    const node = must(fullRig).nodes.find((n) => n.logicalId === "dev1-impl");
    expect(must(node).binding).not.toBeNull();
    expect(must(must(node).binding).tmuxSession).toBe("r01-dev1-impl");
  });

  it("after launch, getSessionsForRig shows session with correct name", async () => {
    const { rig } = seedRigWithNode();
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(1);
    expect(must(sessions[0]).sessionName).toBe("r01-dev1-impl");
  });

  it("returns the newly created session when older sessions already exist for the node", async () => {
    const { rig, node } = seedRigWithNode();
    const older = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev1-impl"));
    forceSessionStatus(sessionRegistry, older.id, "exited");

    const launcher = createLauncher();
    const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.session.id).not.toBe(older.id);
    expect(result.session.status).toBe("running");

    const sessions = sessionRegistry.getSessionsForRig(rig.id).filter((s) => s.nodeId === node.id);
    const newest = sessions.reduce((latest, session) => (session.id > latest.id ? session : latest));
    expect(result.session.id).toBe(newest.id);
  });

  it("exactly 1 event row and exactly 1 subscriber notification (no duplication)", async () => {
    const { rig } = seedRigWithNode();
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));
    const launcher = createLauncher();

    await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));

    // Exactly 1 DB row
    const eventRows = db
      .prepare("SELECT * FROM events WHERE type = 'node.launched'")
      .all();
    expect(eventRows).toHaveLength(1);

    // Exactly 1 subscriber notification
    expect(notifications).toHaveLength(1);
  });

  it("canonical session name with @ accepted when passed as opts.sessionName", async () => {
    const rig = rigRepo.createRig("auth-feats");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>()
      .mockResolvedValue({ ok: true });
    const launcher = createLauncher(mockTmuxAdapter({ createSession: createSpy }));

    const result = await launcher.launchNode(rig.id, mintLogicalId("dev.impl"), {
      sessionName: mintSessionName("dev-impl@auth-feats"),
    });

    expect(result.ok).toBe(true);
    expect(must(createSpy.mock.calls[0])[0]).toBe("dev-impl@auth-feats");

    // Session persisted with canonical name
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions).toHaveLength(1);
    expect(must(sessions[0]).sessionName).toBe("dev-impl@auth-feats");
  });

  it("constructor throws if services use mismatched db handles", () => {
    const otherDb = createDb();
    migrate(otherDb, [coreSchema, bindingsSessionsSchema, eventsSchema]);
    const otherRepo = composeRigRepository(otherDb);

    expect(
      () =>
        composeNodeLauncher(otherRepo, { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
          db,
          sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
          eventBus,
          tmuxAdapter: mockTmuxAdapter(),
        })
    ).toThrow(/same db handle/);

    otherDb.close();
  });

  describe("transcript integration", () => {
    it("starts the transcript rotation timer on successful launch when TranscriptStore is enabled", async () => {
      const { TranscriptRotator } = await import("../src/domain/transcript-rotation.js");
      const { nodeTimerPort } = await import("../src/adapters/node-timer.js");
      const rotator = new TranscriptRotator({ timers: nodeTimerPort });
      const { rig } = seedRigWithNode();
      const tmux = mockTmuxAdapter({
        createSession: () => Promise.resolve({ ok: true as const }),
      });

      const { TranscriptStore } = await import("../src/domain/transcript-store.js");
      const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/test-transcripts", enabled: true, rotator });
      vi.spyOn(transcriptStore, "ensureTranscriptDir").mockReturnValue(true);

      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux), transcriptStore, db });

      try {
        const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
        expect(result.ok).toBe(true);
        // Rotation timer registered for the launched session.
        expect(rotator.getActiveCount()).toBeGreaterThan(0);
        if (result.ok) {
          expect(result.warnings).toBeUndefined();
        }
      } finally {
        rotator.stopAll();
      }
    });

    it("forwards transcriptStore.loopYield into batched transcript rotation on launch", async () => {
      const { TranscriptRotator } = await import("../src/domain/transcript-rotation.js");
      const { nodeTimerPort } = await import("../src/adapters/node-timer.js");
      const rotator = new TranscriptRotator({ timers: nodeTimerPort });
      const { rig } = seedRigWithNode();
      rigRepo.addNode(rig.id, mintLogicalId("dev2-impl"), { runtime: "claude-code" });

      let releaseCreate!: () => void;
      const createGate: Promise<void> = new Promise((resolve) => { releaseCreate = resolve; });
      let pendingCreates = 0;
      const baseTmux = mockTmuxAdapter({
        createSession: async () => {
          pendingCreates += 1;
          if (pendingCreates === 2) releaseCreate();
          await createGate;
          return { ok: true as const };
        },
      });
      const capturedNames: string[] = [];
      const batchedTmux = Object.assign(baseTmux, {
        readsInCaptureBatch: () => true,
        capturePaneContent: () => Promise.resolve("single\n"),
        capturePanesContent: (targets: readonly string[]) => {
          capturedNames.push(...targets);
          return Promise.resolve(new Map(targets.map((name) => [name, { text: `${name} output\n`, missing: false }])));
        },
      });

      let yieldCalls = 0;
      const writtenPaths: string[] = [];
      const filesMap: Map<string, string> = new Map();
      const memoryFiles = {
        exists: (p: string) => filesMap.has(p),
        stat: (p: string) => ({ size: Buffer.byteLength(filesMap.get(p) ?? "", "utf8"), mtimeMs: 1_000 }),
        makeFolder: () => { return; },
        append: (p: string, text: string) => { filesMap.set(p, (filesMap.get(p) ?? "") + text); },
        readText: (p: string) => filesMap.get(p) ?? "",
        write: (p: string, text: string) => { writtenPaths.push(p); filesMap.set(p, text); },
        rename: (from: string, to: string) => { filesMap.set(to, filesMap.get(from) ?? ""); filesMap.delete(from); },
        openRead: () => { throw new Error("unused"); },
      };
      const { TranscriptStore } = await import("../src/domain/transcript-store.js");
      const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: { pid: 4321, now: () => 1000 },
        files: memoryFiles,
        transcriptsRoot: "/mem-transcripts",
        enabled: true,
        rotator,
        loopYield: {
          yieldToLoop: () => {
            yieldCalls += 1;
            return Promise.resolve();
          },
        },
      });

      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: batchedTmux, host: hostOfAdapter(batchedTmux), transcriptStore, db });

      try {
        const [r1, r2] = await Promise.all([
          launcher.launchNode(rig.id, mintLogicalId("dev1-impl")),
          launcher.launchNode(rig.id, mintLogicalId("dev2-impl")),
        ]);
        expect(r1.ok).toBe(true);
        expect(r2.ok).toBe(true);
        await vi.waitFor(() => { expect(yieldCalls).toBeGreaterThanOrEqual(2); expect(writtenPaths).toHaveLength(2); });
        expect(writtenPaths.every((path) => path.endsWith(".tmp.4321"))).toBe(true);
        expect(capturedNames).toHaveLength(2);
        expect(capturedNames.every((name) => rotator.getLastCaptureAt(name) === 1000)).toBe(true);
      } finally {
        rotator.stopAll();
      }
    });

    it("warns and still succeeds when the transcript directory cannot be created", async () => {
      const { rig } = seedRigWithNode();
      const tmux = mockTmuxAdapter({
        createSession: () => Promise.resolve({ ok: true as const }),
      });

      const { TranscriptStore } = await import("../src/domain/transcript-store.js");
      const { TranscriptRotator } = await import("../src/domain/transcript-rotation.js");
      const { nodeTimerPort } = await import("../src/adapters/node-timer.js");
      const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/test-transcripts", enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
      vi.spyOn(transcriptStore, "ensureTranscriptDir").mockReturnValue(false);

      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux), transcriptStore, db });

      const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.warnings).toBeDefined();
        expect(must(result.warnings).length).toBe(1);
        expect(must(result.warnings)[0]).toContain("Transcript directory creation failed");
      }
    });
  });

  describe("env var projection", () => {
    it.each(["claude-code", "codex", "pi"] as const)("uses the canonical Beads actor for fresh and restored %s seats", async (runtime) => {
      for (const restored of [false, true]) {
        const rig = rigRepo.createRig(`actor-${runtime}-${String(restored)}`);
        rigRepo.addNode(rig.id, mintLogicalId("build-impl"), { role: "worker", runtime });
        const createSession = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
          .mockResolvedValue({ ok: true });
        const result = await createLauncher(mockTmuxAdapter({ createSession })).launchNode(
          rig.id, mintLogicalId("build-impl"), restored ? { continuesConversation: true } : undefined,
        );
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.message);
        expect(must(createSession.mock.calls[0])[2]?.["BEADS_ACTOR"]).toBe(result.sessionName);
      }
    });

    it("does not give a seat the inherited daemon Beads actor", async () => {
      const { rig } = seedRigWithNode();
      const createSession = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
        .mockResolvedValue({ ok: true });
      const result = await createLauncher(mockTmuxAdapter({ createSession }), { BEADS_ACTOR: "operator-choice" })
        .launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      expect(result.ok && must(createSession.mock.calls[0])[2]?.["BEADS_ACTOR"]).toBe(result.ok && result.sessionName);
    });

    it("honors an explicitly injected runtime-specific Beads actor", async () => {
      const { rig } = seedRigWithNode();
      const createSession = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
        .mockResolvedValue({ ok: true });
      const tmux = mockTmuxAdapter({ createSession });
      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux), sessionEnv: { BEADS_ACTOR: "parent-seat" }, runtimeSessionEnv: { "claude-code": { BEADS_ACTOR: "operator-choice" } }, db });
      const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      expect(must(createSession.mock.calls[0])[2]?.["BEADS_ACTOR"]).toBe("operator-choice");
    });

    it("passes OPENRIG_NODE_ID and OPENRIG_SESSION_NAME to createSession", async () => {
      const { rig, node } = seedRigWithNode();
      const createSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>()
        .mockResolvedValue({ ok: true });
      const tmux = mockTmuxAdapter({ createSession: createSpy });
      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux), db });

      const result = await launcher.launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      expect(createSpy).toHaveBeenCalledOnce();

      const envArg = must(createSpy.mock.calls[0])[2];
      expect(envArg).toBeDefined();
      expect(must(envArg)["OPENRIG_NODE_ID"]).toBe(node.id);
      expect(must(envArg)["OPENRIG_SESSION_NAME"]).toContain("dev1-impl");
    });
  });

  // The fork's seat setup (worktree placement shim, per-seat CODEX_HOME) is fail-open: a failure must not
  // stop the launch, but the operator is told through the launch result. Each failure is made real on disk
  // (a regular file where the directory must go) so the production code, not a stub, raises it.
  describe("fork seat-setup warnings reach the launch result", () => {
    const SHIM_MARKER = "worktree shim materialization failed";
    const CODEX_MARKER = "codex per-seat CODEX_HOME seeding failed";

    async function homeWithBlockedDirs(blocks: { shim?: boolean; codex?: boolean }): Promise<string> {
      const home = await fs.mkdtemp(path.join(fakeHomes, "warn-home-"));
      if (blocks.shim) await fs.writeFile(shimDir(home), "not a directory");
      if (blocks.codex) await fs.writeFile(path.join(home, "codex-seats"), "not a directory");
      return home;
    }

    function launchWith(runtime: "codex" | "claude-code", home: string, createSession?: (name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>) {
      const rig = rigRepo.createRig(`warn-${runtime}`);
      rigRepo.addNode(rig.id, mintLogicalId("seat-a"), { role: "worker", runtime });
      const launcher = createLauncher(mockTmuxAdapter(createSession ? { createSession } : undefined), { OPENRIG_HOME: home }, undefined, nodeShimFiles);
      return launcher.launchNode(rig.id, mintLogicalId("seat-a"));
    }

    it("workspaces-egy6.13: with no OPENRIG_HOME in the seat's environment the shim goes under the host's OpenRig home", async () => {
      const home = await fs.mkdtemp(path.join(fakeHomes, "host-home-"));
      const rig = rigRepo.createRig("host-home");
      rigRepo.addNode(rig.id, mintLogicalId("seat-a"), { role: "worker", runtime: "claude-code" });
      const launcher = createLauncher(mockTmuxAdapter(), {}, undefined, nodeShimFiles, undefined, fixedHostEnvironment({ openrigHome: home, homeDir: fakeHomes }));
      const result = await launcher.launchNode(rig.id, mintLogicalId("seat-a"));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect((result.warnings ?? []).some((w) => w.includes(SHIM_MARKER))).toBe(false);
      expect((await fs.stat(shimDir(home))).isDirectory()).toBe(true);
    });

    it("a failed worktree shim is reported and the launch still succeeds", async () => {
      const result = await launchWith("claude-code", await homeWithBlockedDirs({ shim: true }));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.warnings?.filter((w) => w.includes(SHIM_MARKER))).toHaveLength(1);
      expect(result.warnings?.some((w) => w.includes(CODEX_MARKER))).toBe(false);
    });

    // workspaces-o5hv (Jim, 2026-12-01: refuse to launch; reverses o9o.151's shared-home fallback for this case). This row was "a failed
    // per-seat CODEX_HOME is reported and the launch still succeeds": the same blocked home now refuses the launch, names the failure,
    // and makes no session, so no Codex seat runs on the shared home. The other forms of the failure are the rows below it.
    it("workspaces-o5hv: a per-seat CODEX_HOME that cannot be made (ENOTDIR) refuses the launch, names the failure, and creates no session", async () => {
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      const result = await launchWith("codex", await homeWithBlockedDirs({ codex: true }), createSession);
      expect(result).toMatchObject({ ok: false, code: "codex_seat_home_failed" });
      if (result.ok) throw new Error("expected a refusal");
      expect(result.message).toContain("ENOTDIR");
      expect(result.message).toContain("codex-seats");
      expect(result.message).toContain("never launches on the shared");
      expect(createSession).not.toHaveBeenCalled();
    });

    it("workspaces-jbbpg: a regular file at this seat's own CODEX_HOME path refuses the launch with codex_seat_home_failed and creates no session", async () => {
      const home = await fs.mkdtemp(path.join(fakeHomes, "jbbpg-seat-file-"));
      const seatHome = codexSeatHomePath(home, deriveSessionName("warn-codex", mintLogicalId("seat-a")));
      await fs.mkdir(path.dirname(seatHome), { recursive: true });
      await fs.writeFile(seatHome, "blocking file");
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      const result = await launchWith("codex", home, createSession);
      expect(result).toMatchObject({ ok: false, code: "codex_seat_home_failed" });
      if (result.ok) throw new Error("expected a refusal");
      expect(result.message).toContain("not a directory");
      expect(result.message).toContain("never launches on the shared");
      expect(createSession).not.toHaveBeenCalled();
    });

    it.skipIf(process.getuid?.() === 0)("workspaces-o5hv: a per-seat CODEX_HOME the disk refuses (EACCES) refuses the launch and creates no session", async () => {
      const home = await fs.mkdtemp(path.join(fakeHomes, "eacces-home-"));
      await fs.mkdir(path.join(home, "codex-seats"), { mode: 0o500 });
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      try {
        const result = await launchWith("codex", home, createSession);
        expect(result).toMatchObject({ ok: false, code: "codex_seat_home_failed" });
        if (result.ok) throw new Error("expected a refusal");
        expect(result.message).toContain("EACCES");
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        await fs.chmod(path.join(home, "codex-seats"), 0o700);
      }
    });

    it.skipIf(process.getuid?.() === 0)("workspaces-o5hv: a seat-home link that cannot be made refuses the launch and creates no session", async () => {
      const home = await fs.mkdtemp(path.join(fakeHomes, "link-home-"));
      const shared = await fs.mkdtemp(path.join(fakeHomes, "link-shared-"));
      await fs.writeFile(path.join(shared, "AGENTS.md"), "shared agents notes\n");
      const rig = rigRepo.createRig("warn-link");
      rigRepo.addNode(rig.id, mintLogicalId("seat-a"), { role: "worker", runtime: "codex" });
      const seatHome = codexSeatHomePath(home, deriveSessionName("warn-link", mintLogicalId("seat-a")));
      await fs.mkdir(seatHome, { recursive: true });
      await fs.chmod(seatHome, 0o500); // the seat home exists but takes no new link
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      try {
        const result = await createLauncher(mockTmuxAdapter({ createSession }), { OPENRIG_HOME: home, CODEX_HOME: shared }).launchNode(rig.id, mintLogicalId("seat-a"));
        expect(result).toMatchObject({ ok: false, code: "codex_seat_home_failed" });
        if (result.ok) throw new Error("expected a refusal");
        expect(result.message).toContain("EACCES");
        expect(result.message).toContain("AGENTS.md");
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        await fs.chmod(seatHome, 0o700);
      }
    });

    it("workspaces-o5hv: an unexpected error while the seat home is made refuses the launch, naming it, and creates no session", async () => {
      const home = await fs.mkdtemp(path.join(fakeHomes, "unexpected-home-"));
      const rig = rigRepo.createRig("warn-unexpected");
      rigRepo.addNode(rig.id, mintLogicalId("seat-a"), { role: "worker", runtime: "codex" });
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = mockTmuxAdapter({ createSession });
      const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: { read: (file, policy) => TMP_CREDENTIAL_FILES.read(file, policy), inspect: () => { throw new Error("o5hv: the reader broke"); } }, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: { ...hostOfAdapter(tmux), homeDir: () => fakeHomes, openrigHome: () => home }, sessionEnv: { OPENRIG_HOME: home }, db });
      const result = await launcher.launchNode(rig.id, mintLogicalId("seat-a"));
      expect(result).toMatchObject({ ok: false, code: "codex_seat_home_failed" });
      if (result.ok) throw new Error("expected a refusal");
      expect(result.message).toContain("o5hv: the reader broke");
      expect(createSession).not.toHaveBeenCalled();
    });

    it("workspaces-o5hv CONTROL: a seat home that can be made launches on that home, never the shared one, with no seeding warning", async () => {
      const home = await fs.mkdtemp(path.join(fakeHomes, "made-home-"));
      const createSession = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });
      const result = await launchWith("codex", home, createSession);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(must(createSession.mock.calls[0])[2]?.["CODEX_HOME"]).toBe(codexSeatHomePath(home, result.sessionName));
      expect((result.warnings ?? []).some((w) => w.includes(CODEX_MARKER))).toBe(false);
    });

    // OF-115: a profile withheld for carrying a seat identity, and a shared config.toml that sets one, used to be
    // logged on the daemon console only. The launch result now says it, with names and never values.
    it("a profile withheld for carrying a seat identity is reported in the launch result, never its value", async () => {
      const shared = path.join(fakeHomes, ".codex");
      const profile = path.join(shared, "of115.config.toml");
      await fs.writeFile(profile, 'approval_policy = "never"\n[shell_environment_policy.set]\nOPENRIG_SESSION_NAME = "other-seat-value@rig"\n');
      try {
        const result = await launchWith("codex", await homeWithBlockedDirs({}));
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error("expected ok");
        const told = (result.warnings ?? []).filter((w) => w.includes("of115.config.toml"));
        expect(told).toHaveLength(1);
        expect(told[0]).toContain("OPENRIG_SESSION_NAME");
        expect(told[0]).not.toContain("other-seat-value");
      } finally {
        await fs.rm(profile, { force: true });
      }
    });

    it("a shared config.toml that sets a seat identity is reported in the launch result", async () => {
      const config = path.join(fakeHomes, ".codex", "config.toml");
      await fs.writeFile(config, '[shell_environment_policy.set]\nOPENRIG_NODE_ID = "other-node-value"\n');
      try {
        const result = await launchWith("codex", await homeWithBlockedDirs({}));
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error("expected ok");
        const told = (result.warnings ?? []).filter((w) => w.includes("config.toml"));
        expect(told).toHaveLength(1);
        expect(told[0]).toContain("OPENRIG_NODE_ID");
        expect(told[0]).not.toContain("other-node-value");
      } finally {
        await fs.rm(config, { force: true });
      }
    });

    it("a healthy launch carries neither warning", async () => {
      const result = await launchWith("codex", await homeWithBlockedDirs({}));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.warnings).toBeUndefined();
    });

    // workspaces-o5hv: a codex seeding failure now refuses the launch (rows above), so the fork's warning here is the shim's alone.
    it("keeps the fork's warnings and upstream's tmux warnings together", async () => {
      const result = await launchWith(
        "codex",
        await homeWithBlockedDirs({ shim: true }),
        () => Promise.resolve({ ok: true as const, warnings: ["identity cleanup skipped: boom"] }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      // Order is not part of the contract: every consumer of launchNode warnings forwards or spreads them
      // (none indexes by position), so assert the set, each exactly once.
      const warnings = result.warnings ?? [];
      expect(warnings).toHaveLength(2);
      expect(warnings.filter((w) => w.includes(SHIM_MARKER))).toHaveLength(1);
      expect(warnings.filter((w) => w.includes(CODEX_MARKER))).toHaveLength(0);
      expect(warnings.filter((w) => w === "identity cleanup skipped: boom")).toHaveLength(1);
    });
  });

  // OPR.0.4.6.02 S1 — the shared tmux option-defaults applier is invoked on the
  // JUST-CREATED session, and its warnings fold into the launch result.
  describe("tmux option defaults (OPR.0.4.6.02 S1)", () => {
    it("applies option defaults to the created session and folds applier warnings", async () => {
      const { rig } = seedRigWithNode();
      const applyToFreshSession = vi.fn(() => Promise.resolve(['tmux "mouse" option not set for r01-dev1-impl: boom']));
      const applier = stubOf<TmuxOptionDefaultsApplier>({ applyToFreshSession });

      const result = await createLauncher(undefined, undefined, applier).launchNode(rig.id, mintLogicalId("dev1-impl"));

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      // Applied exactly once, to the just-created session name (never a pre-existing one).
      expect(applyToFreshSession).toHaveBeenCalledTimes(1);
      expect(applyToFreshSession).toHaveBeenCalledWith(result.sessionName);
      // The applier's non-fatal warnings ride the launch result.
      expect(result.warnings).toContain('tmux "mouse" option not set for r01-dev1-impl: boom');
    });

    it("folds the session's own non-fatal warnings (the #771 identity cleanup) into the launch result", async () => {
      const { rig } = seedRigWithNode();
      const createSession = vi.fn(() => Promise.resolve({ ok: true as const, warnings: ["identity cleanup skipped: boom"] }));
      const result = await createLauncher(mockTmuxAdapter({ createSession })).launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.warnings).toContain("identity cleanup skipped: boom");
    });

    it("without an applier injected, launch succeeds and applies nothing (existing-behavior safety)", async () => {
      const { rig } = seedRigWithNode();
      const result = await createLauncher().launchNode(rig.id, mintLogicalId("dev1-impl"));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("expected ok");
      expect(result.warnings).toBeUndefined();
    });
  });

  // OF-69: tmux starts a session whose `-c` folder is missing in $HOME with no error. Every launch (first start, restore,
  // relaunch, up --existing, --startup-from stored, the TUI) goes through launchNode, so the folder is judged there.
  describe("seat cwd (OF-69)", () => {
    function seatWithCwd(cwd: string | undefined) {
      const rig = rigRepo.createRig("r01");
      rigRepo.addNode(rig.id, mintLogicalId("dev1-impl"), { role: "worker", runtime: "claude-code", ...(cwd === undefined ? {} : { cwd }) });
      return rig;
    }
    let scratch: string;
    beforeEach(async () => { scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nl-cwd-")); });
    afterEach(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

    it("a deleted seat folder is refused before tmux, with the folder named and nothing recorded", async () => {
      const gone = path.join(scratch, "deleted-after-first-launch");
      const rig = seatWithCwd(gone);
      const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });

      const result = await createLauncher(mockTmuxAdapter({ createSession: createSpy })).launchNode(rig.id, mintLogicalId("dev1-impl"));

      expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect(!result.ok && result.message).toContain(`its cwd '${gone}' does not exist, and a seat launched there would silently start in $HOME`);
      expect(!result.ok && result.message).toContain(`Create the folder ${gone}, then launch it again.`);
      expect(createSpy).not.toHaveBeenCalled();
      expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
      expect(must(must(rigRepo.getRig(rig.id)).nodes[0]).binding).toBeNull();
    });

    it("a seat folder that is a file is refused with what is wrong, not told to create it", async () => {
      const file = path.join(scratch, "a-file");
      await fs.writeFile(file, "x");
      const rig = seatWithCwd(file);
      const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });

      const result = await createLauncher(mockTmuxAdapter({ createSession: createSpy })).launchNode(rig.id, mintLogicalId("dev1-impl"));

      expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect(!result.ok && result.message).toContain(`Fix ${file}: it is not a directory`);
      expect(!result.ok && result.message).not.toContain("Create the folder");
      expect(createSpy).not.toHaveBeenCalled();
    });

    it("an explicit launch cwd is judged in place of the recorded one", async () => {
      const gone = path.join(scratch, "explicit-gone");
      const rig = seatWithCwd(scratch);
      const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });

      const result = await createLauncher(mockTmuxAdapter({ createSession: createSpy })).launchNode(rig.id, mintLogicalId("dev1-impl"), { cwd: gone });

      expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
      expect(!result.ok && result.message).toContain(`its cwd '${gone}'`);
      expect(createSpy).not.toHaveBeenCalled();
    });

    // OF-124: the one folder a launch may make is a project rig's own `.workspaces/<pod>-<member>` (daemon-owned, made by `rig up`).
    describe("a project rig's own workspace (OF-124)", () => {
      function projectSeat(rigName: string, seatDir: string) {
        const rig = rigRepo.createRig(rigName);
        rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code", cwd: seatDir });
        return rig;
      }
      const launch = async (rigId: string, createSpy: (name: string, cwd?: string, env?: Record<string, string>) => Promise<TmuxResult>) =>
        createLauncher(mockTmuxAdapter({ createSession: createSpy })).launchNode(mintRigId(rigId), mintLogicalId("dev.impl"));

      it("a missing workspace folder is made again, then the seat starts in it", async () => {
        const project = path.join(scratch, "myproj");
        await fs.mkdir(project);
        const seatDir = path.join(project, ".workspaces", "dev-impl");
        const rig = projectSeat("myproj", seatDir);
        const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });

        const result = await launch(rig.id, createSpy);

        expect(result.ok).toBe(true);
        expect((await fs.stat(seatDir)).isDirectory()).toBe(true);
        expect(must(createSpy.mock.calls[0])[1]).toBe(seatDir);
      });

      const refused: [string, () => { rigName: string; project: string; seatDir: string }][] = [
        ["a rig not named for the project folder", () => ({ rigName: "someone-else", project: path.join(scratch, "myproj"), seatDir: path.join(scratch, "myproj", ".workspaces", "dev-impl") })],
        ["another seat's folder under .workspaces", () => ({ rigName: "myproj", project: path.join(scratch, "myproj"), seatDir: path.join(scratch, "myproj", ".workspaces", "dev-other") })],
        ["a folder outside .workspaces", () => ({ rigName: "myproj", project: path.join(scratch, "myproj"), seatDir: path.join(scratch, "myproj", "elsewhere", "dev-impl") })],
      ];
      for (const [title, shape] of refused) {
        it(`${title}: refused as before, and nothing is created`, async () => {
          const { rigName, project, seatDir } = shape();
          await fs.mkdir(project);
          const rig = projectSeat(rigName, seatDir);
          const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });

          const result = await launch(rig.id, createSpy);

          expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
          expect(createSpy).not.toHaveBeenCalled();
          expect(await fs.readdir(project)).toEqual([]);
        });
      }

      it("a project folder that is gone is not made", async () => {
        const project = path.join(scratch, "myproj");
        const rig = projectSeat("myproj", path.join(project, ".workspaces", "dev-impl"));
        const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });

        expect(await launch(rig.id, createSpy)).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
        await expect(fs.stat(project)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    it("an existing folder launches there; a seat recorded with no cwd is left to tmux's default", async () => {
      const withDir = seatWithCwd(scratch);
      const createSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });
      expect((await createLauncher(mockTmuxAdapter({ createSession: createSpy })).launchNode(withDir.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(must(createSpy.mock.calls[0])[1]).toBe(scratch);

      db.close();
      db = setupDb();
      composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
      sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      eventBus = new EventBus(new SqliteRigEventLog(db));
      const noCwd = seatWithCwd(undefined);
      const secondSpy = vi.fn<(name: string, cwd?: string) => Promise<TmuxResult>>().mockResolvedValue({ ok: true });
      expect((await createLauncher(mockTmuxAdapter({ createSession: secondSpy })).launchNode(noCwd.id, mintLogicalId("dev1-impl"))).ok).toBe(true);
      expect(must(secondSpy.mock.calls[0])[1]).toBeUndefined();
    });
  });

});

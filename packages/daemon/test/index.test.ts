import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";

const serveMock = vi.fn<(options: { websocket?: unknown; createServer?: unknown; [key: string]: unknown }) => typeof serverMock>();
const createDaemonMock = vi.fn();
const serverMock = { prependListener: vi.fn(), once: vi.fn() };
let signalListenersBefore: { SIGINT: NodeJS.SignalsListener[]; SIGTERM: NodeJS.SignalsListener[] };

vi.mock("@hono/node-server", () => ({
  serve: serveMock,
}));

// OF-208: the real helper, wrapped in a spy so a test can see what startServer hands it.
vi.mock("../src/domain/simulator-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/simulator-lifecycle.js")>();
  return { ...actual, enableRealSimctlIfAllowed: vi.fn(actual.enableRealSimctlIfAllowed) };
});

vi.mock("../src/startup.js", () => ({
  createDaemon: createDaemonMock,
  logStartupPhase: vi.fn(),
}));

// The tailnet detection decides where the daemon listens, so it is controlled here instead of read from the host running the suite
// (sparky has a tailnet address; a CI box does not).
const tailnetIp = vi.hoisted(() => ({ value: null as string | null }));
const ownershipTestRoot = vi.hoisted(() => ({ value: "" }));
const claimedDatabasePaths = vi.hoisted((): { dbPath: string; device: bigint; inode: bigint }[] => []);
vi.mock("../src/daemon-database-claim.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/daemon-database-claim.js")>();
  const { realpathSync } = await import("node:fs");
  const { createDatabaseOwnershipClaim, createCooperativeLockPruner } = await import("../src/adapters/sqlite-database-ownership.js");
  const { default: Database } = await import("better-sqlite3");
  const claim = createDatabaseOwnershipClaim(() => Database, () => ownershipTestRoot.value);
  // workspaces-lwpv: the sweep after listen runs on the same private root as the claim, never on the production one.
  const prune = createCooperativeLockPruner(() => Database, () => ownershipTestRoot.value);
  return {
    ...actual,
    claimDatabaseOwnership: claim,
    claimDaemonDatabase: (dbPath: string) => {
      const identity = actual.claimDaemonDatabase(dbPath, claim);
      if (identity) {
        claimedDatabasePaths.push({
          dbPath: realpathSync(dbPath),
          device: identity.device,
          inode: identity.inode,
        });
      }
      return identity;
    },
    sweepOwnershipLocksCooperatively: (held: Parameters<typeof actual.sweepOwnershipLocksCooperatively>[0]) => actual.sweepOwnershipLocksCooperatively(held, prune),
  };
});
vi.mock("../src/middleware/peer-trust-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/middleware/peer-trust-gate.js")>();
  return { ...actual, detectTailscaleInterface: vi.fn(() => tailnetIp.value), detectTailnetAddresses: vi.fn(() => (tailnetIp.value ? [tailnetIp.value] : [])) };
});

describe("daemon startServer", () => {
  // workspaces-t2sz: Daemon claims retain file identities for the process lifetime while
  // createDaemon is mocked (so no open fd pins the inode). Keep claimed temp roots on disk
  // until this file finishes so ext4 cannot reuse a locked inode on a later test (same rule
  // as s4jl-database-ownership.test.ts).
  const claimedTempDirs: string[] = [];
  afterAll(async () => {
    const fs = await import("node:fs");
    for (const dir of claimedTempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    const openrigHome = process.env["OPENRIG_HOME"];
    if (openrigHome === undefined) throw new Error("fixture OPENRIG_HOME is missing");
    ownershipTestRoot.value = `${openrigHome}/test-db-owner`;
    signalListenersBefore = {
      SIGINT: process.listeners("SIGINT"),
      SIGTERM: process.listeners("SIGTERM"),
    };
    serveMock.mockReset();
    serverMock.prependListener.mockReset();
    serverMock.once.mockReset();
    serveMock.mockReturnValue(serverMock);
    createDaemonMock.mockReset();
    createDaemonMock.mockResolvedValue({
      app: { fetch: vi.fn() },
      contextMonitor: { start: vi.fn(), stop: vi.fn() },
      deps: {},
    });
    delete process.env["OPENRIG_HOST"];
    delete process.env["RIGGED_HOST"];
    delete process.env["OPENRIG_BIND_HOST"];
    // workspaces-06u5: the rows that are not about the bind run on the loopback test listener (D2; this suite's home is private).
    process.env["OPENRIG_TEST_LISTENER"] = "loopback";
    tailnetIp.value = null;
  });

  afterEach(async () => {
    // startServer installs shutdown handlers; keep this mock-only fixture isolated.
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signalListenersBefore[signal].includes(listener)) {
          process.removeListener(signal, listener as () => void);
        }
      }
    }
    delete process.env["OPENRIG_HOST"];
    delete process.env["RIGGED_HOST"];
    delete process.env["OPENRIG_BIND_HOST"];
    delete process.env["OPENRIG_TEST_LISTENER"];
    // workspaces-t2sz: claimDaemonDatabase retains every claimed identity lock for the process lifetime,
    // while createDaemon is mocked so the database file itself is never kept open. No test may delete a
    // claimed database file before afterAll, or ext4 can reuse its freed inode on a later temp DB and
    // self-deadlock this worker on owned_elsewhere.
    const fs = await import("node:fs");
    for (const claimed of claimedDatabasePaths) {
      expect(fs.existsSync(claimed.dbPath), `workspaces-t2sz: claimed database deleted while lock is still held: ${claimed.dbPath}`).toBe(true);
      const st = fs.statSync(claimed.dbPath, { bigint: true });
      expect([st.dev, st.ino], `workspaces-t2sz: claimed database inode changed while lock is still held: ${claimed.dbPath}`).toEqual([claimed.device, claimed.inode]);
    }
  });

  const listenedHosts = (): string[] => serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname);

  it("binds a test home's daemon to the loopback test listener only (workspaces-06u5 D2)", async () => {
    tailnetIp.value = "100.64.7.8";
    const { startServer } = await import("../src/index.js");

    const server = await startServer(7441);

    expect(listenedHosts()).toEqual(["127.0.0.1"]);
    expect(serveMock).toHaveBeenCalledWith(expect.objectContaining({ port: 7441, hostname: "127.0.0.1" }), expect.any(Function));
    expect(server).toBe(serverMock);
    expect(serverMock.prependListener).toHaveBeenCalledWith(
      "request", expect.any(Function),
    );
  });

  // workspaces-06u5 (Jim, 2026-12-03): the daemon listens only on this host's tailnet address, with no loopback listener.
  describe("workspaces-06u5: the daemon listens on the tailnet only", () => {
    beforeEach(() => { delete process.env["OPENRIG_TEST_LISTENER"]; });

    it("a default bind listens on this host's tailnet address alone", async () => {
      tailnetIp.value = "100.64.7.8";
      const { startServer } = await import("../src/index.js");
      expect(await startServer(7441)).toBe(serverMock);
      expect(listenedHosts()).toEqual(["100.64.7.8"]);
    });

    it("with no tailnet address there is no listener, and the log says why (D6)", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => { return; });
      try {
        const { startServer } = await import("../src/index.js");
        expect(await startServer(7441)).toBeNull();
        expect(serveMock).not.toHaveBeenCalled();
        expect(errors.mock.calls.some(([line]) => String(line).includes("has no tailnet address, and the OpenRig daemon listens only on the tailnet"))).toBe(true);
      } finally {
        errors.mockRestore();
      }
    });

    it("an explicit bind to this host's tailnet address listens there", async () => {
      tailnetIp.value = "100.64.7.8";
      process.env["OPENRIG_BIND_HOST"] = "100.64.7.8";
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(listenedHosts()).toEqual(["100.64.7.8"]);
    });

    it.each(["127.0.0.1", "::ffff:127.0.0.1", "0.0.0.0", "192.168.1.20"])("an explicit bind to %s refuses start before anything is created (D1)", async (host) => {
      tailnetIp.value = "100.64.7.8";
      process.env["OPENRIG_BIND_HOST"] = host;
      const { startServer } = await import("../src/index.js");
      await expect(startServer(7441)).rejects.toThrow(`${host} is not one`);
      expect(createDaemonMock).not.toHaveBeenCalled();
      expect(serveMock).not.toHaveBeenCalled();
    });
  });

  it("claims its database's ownership lock before createDaemon opens the database (workspaces-s4jl)", async () => {
    const { startServer } = await import("../src/index.js");
    const { claimDatabaseOwnership } = await import("../src/daemon-database-claim.js");
    const seen: string[] = [];
    createDaemonMock.mockImplementationOnce((opts: { dbPath: string }) => {
      const probe = claimDatabaseOwnership(opts.dbPath, { waitMs: 0 });
      seen.push(`${opts.dbPath} ${probe.kind}`);
      if (probe.kind === "owned") probe.release();
      return Promise.resolve({ app: { fetch: vi.fn() }, contextMonitor: { start: vi.fn(), stop: vi.fn() }, deps: {} });
    });
    await startServer(7441);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/ owned_elsewhere$/);
  });

  it("sweeps the identity lock root once after listen, leaving the lock of the database it claimed (workspaces-lwpv)", async () => {
    const { startServer } = await import("../src/index.js");
    // Earlier rows' starts queued their own sweeps, and moving between rows gives the event loop no turn: drain them first (FIFO).
    await new Promise((resolve) => setImmediate(resolve));
    const log = vi.spyOn(console, "log");
    try {
      await startServer(7441);
      const before = log.mock.calls.filter(([line]) => String(line).startsWith("[db-owner] lock sweep")).length;
      expect(before).toBe(0);
      await new Promise((resolve) => setImmediate(resolve));
      const sweeps = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[db-owner] lock sweep"));
      expect(sweeps, JSON.stringify(sweeps)).toHaveLength(1);
      expect(sweeps[0]).toMatch(/^\[db-owner\] lock sweep: removed \d+, held by another process 0, left \d+ \(.*\b1 held by this process\b.*\)$/);
    } finally {
      log.mockRestore();
    }
  });

  it("gives each listener's serve() its own websocket option while the terminal WebSocket is on, and none otherwise (workspaces-o9o.125)", async () => {
    const { startServer } = await import("../src/index.js");
    await startServer(7441);
    expect(serveMock.mock.calls.length).toBeGreaterThan(0);
    for (const [options] of serveMock.mock.calls) { expect(options).not.toHaveProperty("websocket"); expect(options).not.toHaveProperty("createServer"); }

    serveMock.mockClear();
    let made = 0;
    const createServer = vi.fn();
    const listenerOptions = vi.fn(() => ({ websocket: { server: { listener: ++made } }, createServer }));
    createDaemonMock.mockResolvedValue({
      app: { fetch: vi.fn() },
      contextMonitor: { start: vi.fn(), stop: vi.fn() },
      deps: {},
      listenerOptions,
    });
    await startServer(7442);
    const calls = serveMock.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    expect(listenerOptions).toHaveBeenCalledTimes(calls.length);
    expect(calls.map(([options]) => options.websocket)).toEqual(calls.map((_c, i) => ({ server: { listener: i + 1 } })));
    for (const [options] of calls) expect(options.createServer).toBe(createServer);
  });

  describe("OF-208 real simctl is switched on only by the production entrypoint on the user's own home", () => {
    const enable = vi.fn();
    const savedVitest = process.env["VITEST"];
    beforeEach(() => {
      enable.mockReset();
      createDaemonMock.mockResolvedValue({
        app: { fetch: vi.fn() },
        contextMonitor: { start: vi.fn(), stop: vi.fn() },
        deps: { simulatorLifecycle: { enableRealSimctl: enable, startSweepTimer: vi.fn() } },
      });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      if (savedVitest === undefined) delete process.env["VITEST"]; else process.env["VITEST"] = savedVitest;
    });

    it("an imported startServer (no realSimctl request) never enables it", async () => {
      delete process.env["VITEST"];
      vi.stubEnv("NODE_ENV", "production");
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(enable).not.toHaveBeenCalled();
    });

    it("the production entrypoint's request is refused under a test runner", async () => {
      const { startServer } = await import("../src/index.js");
      await startServer(7441, { realSimctl: true });
      expect(enable).not.toHaveBeenCalled();
    });

    it("startServer hands the helper its own request flag and the daemon's resolved home (the decision itself is unit-tested)", async () => {
      const { startServer } = await import("../src/index.js");
      const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
      const lifecycle = await import("../src/domain/simulator-lifecycle.js");
      const spy = vi.mocked(lifecycle.enableRealSimctlIfAllowed);

      spy.mockClear();
      await startServer(7441, { realSimctl: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(must(spy.mock.calls[0])[1]).toMatchObject({ requested: true, openrigHome: OPENRIG_HOME });
      expect(typeof must(spy.mock.calls[0])[1].userHome).toBe("string");
      expect(must(spy.mock.calls[0])[0]).toHaveProperty("enableRealSimctl", enable);

      spy.mockClear();
      await startServer(7441);
      expect(must(spy.mock.calls[0])[1]).toMatchObject({ requested: undefined });
    });
  });

  it("workspaces-o9o.36: daemon start makes the instance private to its owner (home 0700, a 0664 session file 0600)", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
    const sessions = path.join(OPENRIG_HOME, "state", "pi", "verify-ops@openrig", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const session = path.join(sessions, "a.jsonl");
    fs.writeFileSync(session, "{}\n");
    fs.chmodSync(session, 0o664);
    fs.chmodSync(OPENRIG_HOME, 0o755);
    const { startServer } = await import("../src/index.js");

    await startServer(7441);

    expect({ home: fs.statSync(OPENRIG_HOME).mode & 0o777, session: fs.statSync(session).mode & 0o777 })
      .toEqual({ home: 0o700, session: 0o600 });
  });

  it("workspaces-o9o.36: daemon start makes a transcripts root configured outside the instance private (dirs 0700, files 0600)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-external-transcripts-"));
    try {
      const transcripts = path.join(base, "transcripts");
      const rigDir = path.join(transcripts, "openrig");
      fs.mkdirSync(rigDir, { recursive: true });
      const transcript = path.join(rigDir, "verify-ops@openrig.log");
      fs.writeFileSync(transcript, "pane text\n");
      fs.chmodSync(transcript, 0o664);
      fs.chmodSync(rigDir, 0o775);
      fs.chmodSync(transcripts, 0o775);
      vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", transcripts);
      const { startServer } = await import("../src/index.js");

      await startServer(7441);

      const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
      expect({ root: modeOf(transcripts), rigDir: modeOf(rigDir), transcript: modeOf(transcript) })
        .toEqual({ root: 0o700, rigDir: 0o700, transcript: 0o600 });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it.each([
    ["home", 0], ["home", 1], ["home", 2],
    ["transcripts", 0], ["transcripts", 1], ["transcripts", 2],
    ["database", 0], ["database", 1], ["database", 2],
  ] as const)("reports privacy warning for the %s root with %i failures", async (kind, failureCount) => {
    const path = await import("node:path");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
    const initialization = await import("../src/domain/instance-initialization.js");
    const privacy = await import("../src/domain/instance-privacy.js");
    const root = kind === "home" ? OPENRIG_HOME : kind === "transcripts" ? path.join(OPENRIG_HOME, "external-transcripts") : path.join(OPENRIG_HOME, "external-db");
    const failures = [{ path: path.join(root, "one"), error: "EPERM: first" }, { path: path.join(root, "two"), error: "EPERM: second" }].slice(0, failureCount);
    const log = vi.spyOn(console, "error").mockImplementation(() => { return; });
    const realInitialize = initialization.ensureOpenRigInstance;
    const realSecureRoot = privacy.securePrivateRoot;
    const init = vi.spyOn(initialization, "ensureOpenRigInstance").mockImplementation((opts) => {
      const result = realInitialize(opts);
      return kind === "home" && result.privacy ? { ...result, privacy: { ...result.privacy, failures } } : result;
    });
    const secureRoot = vi.spyOn(privacy, "securePrivateRoot").mockImplementation((p, port) => kind === "transcripts" && p === root
      ? { status: "secured", tightened: 0, failures } : realSecureRoot(p, port));
    const outside = vi.spyOn(privacy, "dbOutsideHome").mockImplementation(() => kind === "database");
    const secureDb = vi.spyOn(privacy, "securePrivateDb").mockReturnValue({ status: "secured", folder: "secured", dir: root, tightened: 0, failures, symlinks: [] });
    if (kind === "transcripts") vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", root);
    try {
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      const warnings = log.mock.calls.map(([message]) => String(message)).filter((message) => message.startsWith("[instance-privacy] could not remove group/other access"));
      const firstPath = path.join(root, "one");
      const expected = failureCount === 0 ? [] : failureCount === 1
        ? [`[instance-privacy] could not remove group/other access from ${firstPath}: EPERM: first`]
        : [`[instance-privacy] could not remove group/other access from ${root}: 2 entries failed; first ${firstPath}: EPERM: first`];
      expect(warnings).toEqual(expected);
      expect(failures).toHaveLength(failureCount);
    } finally {
      init.mockRestore(); secureRoot.mockRestore(); outside.mockRestore(); secureDb.mockRestore(); log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("reports a refused transcripts root using the configured path", async () => {
    const privacy = await import("../src/domain/instance-privacy.js");
    const root = "/fixture-transcripts-refused";
    const realSecure = privacy.securePrivateRoot;
    const secure = vi.spyOn(privacy, "securePrivateRoot").mockImplementation((path, port) => path === root
      ? { status: "refused", tightened: 0, failures: [] } : realSecure(path, port));
    const log = vi.spyOn(console, "error").mockImplementation(() => { return; });
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", root);
    try {
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(secure).toHaveBeenCalledWith(root, expect.anything());
      expect(log).toHaveBeenCalledWith(`[instance-privacy] transcripts path ${root} is the user's home or above it; its modes were left alone`);
    } finally {
      secure.mockRestore();
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  // workspaces-o9o.74: a db configured outside the home (db.path -> OPENRIG_DB), in a folder of its own, is made private at start.
  it("startServer makes an external db's own folder 0700 and its db files 0600", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "o9o74-db-"));
    claimedTempDirs.push(base);
    try {
      const dir = path.join(base, "db");
      fs.mkdirSync(dir);
      const db = path.join(dir, "openrig.sqlite");
      fs.writeFileSync(db, "db");
      fs.writeFileSync(`${db}-wal`, "wal");
      fs.chmodSync(db, 0o664);
      fs.chmodSync(`${db}-wal`, 0o664);
      fs.chmodSync(dir, 0o775);
      vi.stubEnv("OPENRIG_DB", db);
      const { startServer } = await import("../src/index.js");

      await startServer(7441);

      const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
      expect({ dir: modeOf(dir), db: modeOf(db), wal: modeOf(`${db}-wal`) }).toEqual({ dir: 0o700, db: 0o600, wal: 0o600 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // verify-sec o9o.74 finding 2: a db that is a symlink is never followed, and daemon start says so.
  it("startServer names an external db that is a symlink, and leaves its target alone", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "o9o74-dblink-"));
    claimedTempDirs.push(base);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const target = path.join(base, "real.sqlite");
      fs.writeFileSync(target, "db");
      fs.chmodSync(target, 0o644);
      const dir = path.join(base, "db");
      fs.mkdirSync(dir);
      const db = path.join(dir, "openrig.sqlite");
      fs.symlinkSync(target, db);
      vi.stubEnv("OPENRIG_DB", db);
      const { startServer } = await import("../src/index.js");

      await startServer(7441);

      expect(fs.statSync(target).mode & 0o777).toBe(0o644);
      expect(errors.mock.calls.map((call) => String(call[0])).join("\n"))
        .toContain(`${db} is a symlink; its target was not secured; point OPENRIG_DB at a real file`);
    } finally {
      errors.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each(["transcripts", "database"] as const)("refuses an ambiguous %s path before starting the daemon, naming both folders", async (kind) => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "g0ec-ambiguous-"));
    try {
      const lexical = path.join(base, "links", "panes");
      const physical = path.join(base, "actual", "panes");
      fs.mkdirSync(lexical, { recursive: true });
      fs.mkdirSync(physical, { recursive: true });
      fs.mkdirSync(path.join(base, "actual", "nested"));
      fs.symlinkSync(path.join(base, "actual", "nested"), path.join(base, "links", "jump"));
      const spelled = `${base}/links/jump/../panes`;
      const configured = kind === "database" ? `${spelled}/openrig.sqlite` : spelled;
      expect(fs.realpathSync.native(spelled)).toBe(physical);
      if (kind === "transcripts") {
        const { TranscriptStore } = await import("../src/domain/transcript-store.js");
        const { TranscriptRotator } = await import("../src/domain/transcript-rotation.js");
        const { nodeTranscriptFiles } = await import("../src/adapters/node-transcript-files.js");
        const { nodeTimerPort } = await import("../src/adapters/node-timer.js");
        const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: path.resolve(spelled), rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
        expect(store.getTranscriptPath("rig", "worker@rig")).toBe(path.join(lexical, "rig", "worker@rig.log"));
      }
      vi.stubEnv(kind === "database" ? "OPENRIG_DB" : "OPENRIG_TRANSCRIPTS_PATH", configured);
      const { startServer } = await import("../src/index.js");
      const failure = await startServer(7441).then(() => "started", (error: unknown) => (error instanceof Error ? error.message : String(error)));
      expect(failure).toContain(lexical);
      expect(failure).toContain(physical);
      expect(createDaemonMock).not.toHaveBeenCalled();
      expect(serveMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it.each(["transcripts", "database"] as const)("refuses an unresolvable %s path before starting", async (kind) => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "g0ec-unknown-"));
    try {
      fs.mkdirSync(path.join(base, "panes"));
      fs.symlinkSync(path.join(base, "missing"), path.join(base, "dangling"));
      const spelled = `${base}/dangling/../panes`;
      vi.stubEnv(kind === "database" ? "OPENRIG_DB" : "OPENRIG_TRANSCRIPTS_PATH", kind === "database" ? `${spelled}/db.sqlite` : spelled);
      const { startServer } = await import("../src/index.js");
      await expect(startServer(7441)).rejects.toThrow("Cannot compare configured path");
      expect(createDaemonMock).not.toHaveBeenCalled();
      expect(serveMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it.each(["transcripts", "database"] as const)("accepts a %s path through an ordinary symlink when both resolutions agree", async (kind) => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "g0ec-alias-"));
    if (kind === "database") claimedTempDirs.push(base);
    try {
      const target = path.join(base, "target");
      fs.mkdirSync(target);
      const alias = path.join(base, "alias");
      fs.symlinkSync(target, alias);
      vi.stubEnv(kind === "database" ? "OPENRIG_DB" : "OPENRIG_TRANSCRIPTS_PATH", kind === "database" ? path.join(alias, "db.sqlite") : alias);
      const { startServer } = await import("../src/index.js");
      await expect(startServer(7441)).resolves.toBe(serverMock);
      expect(createDaemonMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      if (kind !== "database") fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("does not treat a database inside the instance as external through a symlink alias", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
    const privacy = await import("../src/domain/instance-privacy.js");
    const secure = vi.spyOn(privacy, "securePrivateDb");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "g0ec-home-alias-"));
    try {
      fs.mkdirSync(OPENRIG_HOME, { recursive: true });
      const alias = path.join(base, "alias");
      fs.symlinkSync(OPENRIG_HOME, alias);
      vi.stubEnv("OPENRIG_DB", path.join(alias, `${path.basename(base)}.sqlite`));
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(secure).not.toHaveBeenCalled();
    } finally {
      secure.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // workspaces-t2sz: every held <dev>-<ino>.owner lock in this worker's private lock root must map
  // to a live database file on disk with that exact inode, so concurrent /tmp churn cannot recycle a
  // freed inode into a later OPENRIG_DB test and self-deadlock on owned_elsewhere.
  it("workspaces-t2sz: every held ownership lock in this worker maps to a live claimed database on disk", async () => {
    const fs = await import("node:fs");
    const { startServer } = await import("../src/index.js");
    await startServer(7441);
    expect(claimedDatabasePaths.length).toBeGreaterThan(0);
    const liveKeys: Set<string> = new Set();
    for (const claimed of claimedDatabasePaths) {
      expect(fs.existsSync(claimed.dbPath), `claimed database was deleted while its lock is still held: ${claimed.dbPath}`).toBe(true);
      const st = fs.statSync(claimed.dbPath, { bigint: true });
      expect([st.dev, st.ino]).toEqual([claimed.device, claimed.inode]);
      liveKeys.add(`${st.dev.toString()}-${st.ino.toString()}.owner`);
    }
    const ownerLocks = fs.readdirSync(ownershipTestRoot.value).filter((name) => /^[0-9]+-[0-9]+\.owner$/.test(name));
    expect(ownerLocks.length).toBeGreaterThan(0);
    for (const lockName of ownerLocks) {
      expect(liveKeys.has(lockName), `dangling held lock ${lockName} has no live claimed database on disk`).toBe(true);
    }
  });

  // workspaces-g0ec: the outside-the-home check judged the db path lexically. `<home>/out/../openrig.sqlite` with `out` a link to a
  // folder outside the home reads as inside the home (which is 0700), so the privacy step was skipped; the OS opens the db outside it.
  it("startServer refuses a db whose path reads as inside the home but which the OS opens outside it", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "g0ec-db-"));
    const link = path.join(OPENRIG_HOME, "g0ec-out");
    try {
      const ext = path.join(base, "ext");
      fs.mkdirSync(path.join(ext, "nested"), { recursive: true });
      const real = path.join(ext, "openrig.sqlite");
      fs.writeFileSync(real, "db");
      fs.chmodSync(real, 0o644);
      fs.mkdirSync(OPENRIG_HOME, { recursive: true });
      fs.symlinkSync(path.join(ext, "nested"), link);
      vi.stubEnv("OPENRIG_DB", `${link}/../openrig.sqlite`);
      const { startServer } = await import("../src/index.js");

      await expect(startServer(7441)).rejects.toThrow(ext);
      expect(fs.statSync(real).mode & 0o777).toBe(0o644);
      expect(createDaemonMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // workspaces-annq: Sparky booted before Tailscale was up, bound loopback only, and never rebound, so every stu -> Sparky message
  // failed silently. A default bind that starts loopback-only re-checks for the tailnet address and opens that listener when it appears.
  it("workspaces-annq: a default bind that started with no listener opens the tailnet listener once the tailnet address appears", async () => {
    delete process.env["OPENRIG_TEST_LISTENER"];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(listenedHosts()).toEqual([]);

      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(120_000);

      expect(listenedHosts()).toEqual(["100.64.7.8"]);
      expect(serveMock).toHaveBeenLastCalledWith(expect.objectContaining({ port: 7441, hostname: "100.64.7.8" }), expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("workspaces-annq: the health surface reports waiting, then bound on the tailnet once the late listener is up", async () => {
    delete process.env["OPENRIG_TEST_LISTENER"];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      await startServer(7441);
      const status = (must(createDaemonMock.mock.calls[0])[0] as { bindStatus: () => { hosts: string[]; tailnet: string; tailscaleDetected: boolean } }).bindStatus;
      expect(status()).toMatchObject({ hosts: [], tailnet: "waiting", tailscaleDetected: false });

      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      expect(status().tailnet).toBe("waiting"); // opened, not yet listening
      const onListening = must(serverMock.once.mock.calls.find(([event]) => event === "listening"))[1] as () => void;
      onListening();
      await vi.advanceTimersByTimeAsync(0);
      expect(status()).toMatchObject({ hosts: ["100.64.7.8"], tailnet: "bound", tailscaleDetected: true });

      // Once bound it stops looking: no second listener.
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS * 4);
      expect(serveMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("workspaces-annq: a tailnet listener that fails to open is retried on the next re-check", async () => {
    delete process.env["OPENRIG_TEST_LISTENER"];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => { return; });
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      await startServer(7441);
      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      const onError = must(serverMock.once.mock.calls.find(([event]) => event === "error"))[1] as (err: Error) => void;
      onError(new Error("listen EADDRNOTAVAIL: address not available 100.64.7.8:7441"));
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      expect(listenedHosts()).toEqual(["100.64.7.8", "100.64.7.8"]);
      expect(errors.mock.calls.some(([line]) => String(line).includes("tailnet listener on 100.64.7.8 failed"))).toBe(true);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("workspaces-annq: the test listener never opens a tailnet listener later", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      await startServer(7441);
      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS * 4);
      expect(listenedHosts()).toEqual(["127.0.0.1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // workspaces-annq review F1, rewritten for workspaces-06u5: every listener serves the gated app, so on both listener paths (the tailnet
  // listener bound at startup and the one opened later) a tailnet peer's write needs no token and an outside peer's is refused. The daemon
  // here is the real app (createTestApp); each listener is driven through the fetch it was handed, with the socket node-server would give.
  describe("workspaces-06u5: on both listener paths a tailnet write needs no token and an outside write is refused", () => {
    let closeDb: (() => void) | null = null;
    beforeEach(async () => {
      delete process.env["OPENRIG_TEST_LISTENER"];
      const { createFullTestDb, createTestApp } = await import("./helpers/test-app.js");
      const db = createFullTestDb();
      closeDb = () => db.close();
      createDaemonMock.mockImplementation(() => Promise.resolve({
        app: createTestApp(db).app,
        contextMonitor: { start: vi.fn(), stop: vi.fn() },
        deps: {},
      }));
    });
    afterEach(() => { closeDb?.(); closeDb = null; });

    type ListenerFetch = (request: Request, env: unknown) => Promise<Response>;
    const listenerFetch = (host: string): ListenerFetch => {
      const call = serveMock.mock.calls.find(([o]) => (o as { hostname: string }).hostname === host);
      expect(call).toBeDefined();
      return (must(call)[0] as { fetch: ListenerFetch }).fetch;
    };
    const writeFrom = (fetch: ListenerFetch, address: string) => fetch(
      new Request("http://100.64.7.8:7441/api/queue/create", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
      { incoming: { socket: { remoteAddress: address, localAddress: "100.64.7.8" } }, outgoing: {} },
    );
    const expectTrustDecision = async (fetch: ListenerFetch) => {
      const tailnet = await writeFrom(fetch, "100.64.0.9");
      expect(tailnet.status).not.toBe(401);
      expect(tailnet.status).not.toBe(403);
      const outside = await writeFrom(fetch, "192.168.1.20");
      expect(outside.status).toBe(403);
      expect(await outside.json()).toMatchObject({ error: "outside_tailnet" });
    };

    it("the tailnet listener bound at start", async () => {
      tailnetIp.value = "100.64.7.8";
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(listenedHosts()).toEqual(["100.64.7.8"]);
      await expectTrustDecision(listenerFetch("100.64.7.8"));
    });

    it("the tailnet listener opened later", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      try {
        const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
        await startServer(7441);
        tailnetIp.value = "100.64.7.8";
        await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
        expect(listenedHosts()).toEqual(["100.64.7.8"]);
        await expectTrustDecision(listenerFetch("100.64.7.8"));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("workspaces-06u5: no daemon start writes a terminal token, and createDaemon is handed none", async () => {
    delete process.env["OPENRIG_TEST_LISTENER"];
    tailnetIp.value = "100.64.7.8";
    const { startServer } = await import("../src/index.js");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
    await startServer(7441);
    const fs = await import("node:fs");
    expect(fs.existsSync(`${OPENRIG_HOME}/terminal-token`)).toBe(false);
    const opts = must(createDaemonMock.mock.calls[0])[0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty("terminalBearerToken");
    expect(opts).not.toHaveProperty("bearerToken");
  });

  // The listener callback's first check (listenerAddressProblem): the daemon trusts every tailnet peer with no token, so it must be
  // listening on a tailnet address (or, off the default home, the loopback test listener) and stops itself anywhere else.
  describe("workspaces-06u5: listenerAddressProblem", () => {
    it.each([
      ["default", "100.64.7.8"], ["explicit", "100.64.7.8"], ["default", "fd7a:115c:a1e0::936:1928"], ["test", "127.0.0.1"], ["test", "100.64.7.8"],
    ] as const)("a %s plan listening on %s passes", async (mode, address) => {
      const { listenerAddressProblem } = await import("../src/domain/network/bind-plan.js");
      expect(listenerAddressProblem({ mode }, address)).toBeNull();
    });
    it.each([
      ["default", "127.0.0.1"], ["explicit", "::1"], ["default", "0.0.0.0"], ["explicit", "192.168.1.20"], ["test", "192.168.1.20"], ["test", "::"],
    ] as const)("a %s plan listening on %s stops", async (mode, address) => {
      const { listenerAddressProblem } = await import("../src/domain/network/bind-plan.js");
      expect(listenerAddressProblem({ mode }, address)).toContain(`listening on ${address}, which is not this host's tailnet address`);
    });
  });

});

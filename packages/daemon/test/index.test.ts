import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const serveMock = vi.fn();
const createDaemonMock = vi.fn();
const serverMock = { prependListener: vi.fn(), once: vi.fn() };
let signalListenersBefore: { SIGINT: Function[]; SIGTERM: Function[] };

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

// workspaces-o9o.78: whether the default bind reaches the tailnet decides whether a terminal token is required, so the tailnet
// detection is controlled here instead of read from the host running the suite (sparky has a tailnet address; a CI box does not).
const tailnetIp = vi.hoisted(() => ({ value: null as string | null }));
const ownershipTestRoot = vi.hoisted(() => ({ value: "" }));
vi.mock("../src/daemon-database-claim.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/daemon-database-claim.js")>();
  const { createDatabaseOwnershipClaim } = await import("../src/adapters/sqlite-database-ownership.js");
  const { default: Database } = await import("better-sqlite3");
  const claim = createDatabaseOwnershipClaim(() => Database, () => ownershipTestRoot.value);
  return { ...actual, claimDatabaseOwnership: claim, claimDaemonDatabase: (path: string) => actual.claimDaemonDatabase(path, claim) };
});
vi.mock("../src/middleware/auth-bearer-token.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/middleware/auth-bearer-token.js")>();
  return { ...actual, detectTailscaleInterface: vi.fn(() => tailnetIp.value) };
});

describe("daemon startServer", () => {
  beforeEach(() => {
    ownershipTestRoot.value = `${process.env.OPENRIG_HOME}/test-db-owner`;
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
    delete process.env.OPENRIG_HOST;
    delete process.env.RIGGED_HOST;
    delete process.env.OPENRIG_BIND_HOST;
    delete process.env.OPENRIG_AUTH_BEARER_TOKEN;
    delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
    tailnetIp.value = null;
  });

  afterEach(() => {
    // startServer installs shutdown handlers; keep this mock-only fixture isolated.
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signalListenersBefore[signal].includes(listener)) {
          process.removeListener(signal, listener as () => void);
        }
      }
    }
    delete process.env.OPENRIG_HOST;
    delete process.env.RIGGED_HOST;
    delete process.env.OPENRIG_BIND_HOST;
    delete process.env.OPENRIG_AUTH_BEARER_TOKEN;
    delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
  });

  it("binds the daemon to loopback", async () => {
    const { startServer } = await import("../src/index.js");

    const server = await startServer(7441);

    expect(serveMock).toHaveBeenCalledWith(
      expect.objectContaining({ port: 7441, hostname: "127.0.0.1" }),
      expect.any(Function)
    );
    expect(server).toBe(serverMock);
    expect(serverMock.prependListener).toHaveBeenCalledWith(
      "request", expect.any(Function),
    );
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
      expect(spy.mock.calls[0]![1]).toMatchObject({ requested: true, openrigHome: OPENRIG_HOME, userHome: expect.any(String) });
      expect(spy.mock.calls[0]![0]).toHaveProperty("enableRealSimctl", enable);

      spy.mockClear();
      await startServer(7441);
      expect(spy.mock.calls[0]![1]).toMatchObject({ requested: undefined });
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

  // workspaces-o9o.74: a db configured outside the home (db.path -> OPENRIG_DB), in a folder of its own, is made private at start.
  it("startServer makes an external db's own folder 0700 and its db files 0600", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "o9o74-db-"));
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
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // verify-sec o9o.74 finding 2: a db that is a symlink is never followed, and daemon start says so.
  it("startServer names an external db that is a symlink, and leaves its target alone", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "o9o74-dblink-"));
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
      fs.rmSync(base, { recursive: true, force: true });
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
        const { nodeTranscriptFiles } = await import("../src/adapters/node-transcript-files.js");
        const store = new TranscriptStore({ files: nodeTranscriptFiles(), transcriptsRoot: path.resolve(spelled) });
        expect(store.getTranscriptPath("rig", "worker@rig")).toBe(path.join(lexical, "rig", "worker@rig.log"));
      }
      vi.stubEnv(kind === "database" ? "OPENRIG_DB" : "OPENRIG_TRANSCRIPTS_PATH", configured);
      const { startServer } = await import("../src/index.js");
      const failure = await startServer(7441).then(() => "started", (error: Error) => error.message);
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
      fs.rmSync(base, { recursive: true, force: true });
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
  it("workspaces-annq: a default bind that started loopback-only opens the tailnet listener once the tailnet address appears", async () => {
    process.env.OPENRIG_TERMINAL_BEARER_TOKEN = "terminal-token-from-env";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname)).toEqual(["127.0.0.1"]);

      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(120_000);

      expect(serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname)).toEqual(["127.0.0.1", "100.64.7.8"]);
      expect(serveMock).toHaveBeenLastCalledWith(expect.objectContaining({ port: 7441, hostname: "100.64.7.8" }), expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("workspaces-annq: the health surface reports waiting, then bound with both hosts once the late listener is up", async () => {
    process.env.OPENRIG_TERMINAL_BEARER_TOKEN = "terminal-token-from-env";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      await startServer(7441);
      const status = (createDaemonMock.mock.calls[0]![0] as { bindStatus: () => { hosts: string[]; tailnet: string; tailscaleDetected: boolean } }).bindStatus;
      expect(status()).toMatchObject({ hosts: ["127.0.0.1"], tailnet: "waiting", tailscaleDetected: false });

      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      expect(status().tailnet).toBe("waiting"); // opened, not yet listening
      const onListening = serverMock.once.mock.calls.find(([event]) => event === "listening")![1] as () => void;
      onListening();
      await vi.advanceTimersByTimeAsync(0);
      expect(status()).toMatchObject({ hosts: ["127.0.0.1", "100.64.7.8"], tailnet: "bound", tailscaleDetected: true });

      // Once bound it stops looking: no third listener.
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS * 4);
      expect(serveMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("workspaces-annq: a tailnet listener that fails to open is retried on the next re-check", async () => {
    process.env.OPENRIG_TERMINAL_BEARER_TOKEN = "terminal-token-from-env";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      await startServer(7441);
      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      const onError = serverMock.once.mock.calls.find(([event]) => event === "error")![1] as (err: Error) => void;
      onError(new Error("listen EADDRNOTAVAIL: address not available 100.64.7.8:7441"));
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      expect(serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname)).toEqual(["127.0.0.1", "100.64.7.8", "100.64.7.8"]);
      expect(errors.mock.calls.some(([line]) => String(line).includes("tailnet listener on 100.64.7.8 failed"))).toBe(true);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it("workspaces-annq: an explicit bind never opens a tailnet listener later", async () => {
    process.env.OPENRIG_BIND_HOST = "127.0.0.1";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      await startServer(7441);
      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS * 4);
      expect(serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname)).toEqual(["127.0.0.1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // workspaces-annq review F1: every listener serves the gated app, so a write from the tailnet with no token is refused on both paths:
  // the tailnet listener bound at startup, and the one opened later. The daemon here is the real app (createTestApp) holding the tokens
  // startServer decided; each listener is driven through the fetch it was handed, with the peer address node-server would give it.
  describe("workspaces-annq F1: a tailnet write with no token is refused on both listener paths", () => {
    const TOKEN = "terminal-token-from-env";
    let closeDb: (() => void) | null = null;
    beforeEach(async () => {
      process.env.OPENRIG_TERMINAL_BEARER_TOKEN = TOKEN;
      const { createFullTestDb, createTestApp } = await import("./helpers/test-app.js");
      const db = createFullTestDb();
      closeDb = () => db.close();
      createDaemonMock.mockImplementation((opts: { terminalBearerToken: string | null; bearerToken: string | null }) => Promise.resolve({
        app: createTestApp(db, { terminalBearerToken: opts.terminalBearerToken, missionControlBearerToken: opts.bearerToken }).app,
        contextMonitor: { start: vi.fn(), stop: vi.fn() },
        deps: {},
      }));
    });
    afterEach(() => { closeDb?.(); closeDb = null; });

    type ListenerFetch = (request: Request, env: unknown) => Promise<Response>;
    const listenerFetch = (host: string): ListenerFetch => {
      const call = serveMock.mock.calls.find(([o]) => (o as { hostname: string }).hostname === host);
      expect(call).toBeDefined();
      return (call![0] as { fetch: ListenerFetch }).fetch;
    };
    const writeFrom = (fetch: ListenerFetch, address: string, token?: string) => fetch(
      new Request("http://100.64.7.8:7441/api/queue/create", {
        method: "POST", body: "{}",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      }),
      { incoming: { socket: { remoteAddress: address } }, outgoing: {} },
    );

    // workspaces-lxf5 (option C): this row ended "the loopback listener is unchanged" (a tokenless loopback write passed). Every write
    // now presents the token from loopback too, so both listeners refuse it without the token and pass it with.
    it("the tailnet listener requires a token while loopback passes without it", async () => {
      tailnetIp.value = "100.64.7.8";
      const { startServer } = await import("../src/index.js");
      await startServer(7441);
      expect(serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname)).toEqual(["127.0.0.1", "100.64.7.8"]);
      expect((await writeFrom(listenerFetch("100.64.7.8"), "100.64.0.9")).status).toBe(401);
      expect((await writeFrom(listenerFetch("100.64.7.8"), "100.64.0.9", TOKEN)).status).not.toBe(401);
      expect((await writeFrom(listenerFetch("127.0.0.1"), "127.0.0.1")).status).not.toBe(401);
      expect((await writeFrom(listenerFetch("127.0.0.1"), "127.0.0.1", TOKEN)).status).not.toBe(401);
    });

    it("the tailnet listener opened later refuses it; the token passes", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      try {
        const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
        await startServer(7441);
        tailnetIp.value = "100.64.7.8";
        await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
        expect(serveMock.mock.calls.map(([o]) => (o as { hostname: string }).hostname)).toEqual(["127.0.0.1", "100.64.7.8"]);
        expect((await writeFrom(listenerFetch("100.64.7.8"), "100.64.0.9")).status).toBe(401);
        expect((await writeFrom(listenerFetch("100.64.7.8"), "100.64.0.9", TOKEN)).status).not.toBe(401);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // workspaces-annq (Jim, 2026-11-26: "Always hold the token"): this row was "does not require a terminal bearer token for the default
  // loopback bind" (o9o.78). A default bind opens its tailnet listener later, so it holds the instance's token from the start.
  it("workspaces-annq: a default bind listening on loopback only holds the instance's terminal token from the start", async () => {
    const { startServer } = await import("../src/index.js");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");

    await startServer(7441);

    const fs = await import("node:fs");
    const fileToken = fs.readFileSync(`${OPENRIG_HOME}/terminal-token`, "utf8").trim();
    expect(fileToken).toMatch(/^[0-9a-f]{64}$/);
    expect(createDaemonMock).toHaveBeenCalledWith(expect.objectContaining({ terminalBearerToken: fileToken }));
  });

  // workspaces-lxf5 (option C): this row was "an explicit loopback bind stays tokenless" (workspaces-annq). The write gate now asks
  // loopback writes for the token, so an explicit loopback bind holds the instance's token file like every other bind.
  it("workspaces-lxf5: an explicit loopback bind (OPENRIG_BIND_HOST=127.0.0.1) holds the instance's terminal token", async () => {
    process.env.OPENRIG_BIND_HOST = "127.0.0.1";
    const { startServer } = await import("../src/index.js");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");

    await startServer(7441);

    const fs = await import("node:fs");
    const fileToken = fs.readFileSync(`${OPENRIG_HOME}/terminal-token`, "utf8").trim();
    expect(fileToken).toMatch(/^[0-9a-f]{64}$/);
    expect(createDaemonMock).toHaveBeenCalledWith(expect.objectContaining({ terminalBearerToken: fileToken }));
  });

  // The hazard this guards: a daemon that booted tokenless and then listens on the tailnet stops itself (listenerTokenProblem, the first
  // thing every listener's callback checks). With no token in the environment, the late listener must find the file's token in place.
  it("workspaces-annq: with no token in the environment, the late tailnet listener passes the listener token check", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      const { startServer, TAILNET_RECHECK_INTERVAL_MS } = await import("../src/index.js");
      const { listenerTokenProblem } = await import("../src/domain/terminal-token-policy.js");
      await startServer(7441);
      tailnetIp.value = "100.64.7.8";
      await vi.advanceTimersByTimeAsync(TAILNET_RECHECK_INTERVAL_MS);
      expect((serveMock.mock.calls[1]![0] as { hostname: string }).hostname).toBe("100.64.7.8");
      const token = (createDaemonMock.mock.calls[0]![0] as { terminalBearerToken: string | null }).terminalBearerToken;
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(listenerTokenProblem("100.64.7.8", token)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires the instance's terminal token when the default bind reaches the tailnet (o9o.78: token when non-loopback)", async () => {
    tailnetIp.value = "100.64.7.8";
    const { startServer } = await import("../src/index.js");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");

    await startServer(7441);

    const fs = await import("node:fs");
    const fileToken = fs.readFileSync(`${OPENRIG_HOME}/terminal-token`, "utf8").trim();
    expect(fileToken).toMatch(/^[0-9a-f]{64}$/);
    expect(createDaemonMock).toHaveBeenCalledWith(expect.objectContaining({ terminalBearerToken: fileToken }));
  });

  // workspaces-o9o.78 review F1: an IPv4-mapped loopback is loopback for every bind check, not only the terminal-token policy.
  // workspaces-lxf5: it still starts with no operator token (the bind check), and now holds the instance's terminal token (option C).
  it("an explicit IPv4-mapped loopback bind (::ffff:127.0.0.1) starts with no operator token and holds the instance's terminal token", async () => {
    process.env.OPENRIG_BIND_HOST = "::ffff:127.0.0.1";
    const { startServer } = await import("../src/index.js");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");

    await startServer(7441);

    const fs = await import("node:fs");
    const fileToken = fs.readFileSync(`${OPENRIG_HOME}/terminal-token`, "utf8").trim();
    expect(fileToken).toMatch(/^[0-9a-f]{64}$/);
    expect(createDaemonMock).toHaveBeenCalledWith(expect.objectContaining({ bearerToken: null, terminalBearerToken: fileToken }));
  });

  it("an explicit IPv4-mapped loopback bind with an operator token does not take it as the terminal token", async () => {
    process.env.OPENRIG_BIND_HOST = "::ffff:127.0.0.1";
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "daemon-token";
    const { startServer } = await import("../src/index.js");

    await startServer(7441);

    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");
    const fs = await import("node:fs");
    const fileToken = fs.readFileSync(`${OPENRIG_HOME}/terminal-token`, "utf8").trim();
    expect(fileToken).not.toBe("daemon-token");
    expect(createDaemonMock).toHaveBeenCalledWith(expect.objectContaining({ bearerToken: "daemon-token", terminalBearerToken: fileToken }));
  });

  // workspaces-o9o.78 review F3 (CoS decision (c)): the operator token never stands in for the terminal token. On an explicit public bind
  // the terminal token is <OPENRIG_HOME>/terminal-token, the file the same host's CLI and rig mcp serve already send.
  it("an explicit public bind takes the instance's terminal-token file, never the operator token, for terminal routes", async () => {
    process.env.OPENRIG_BIND_HOST = "0.0.0.0";
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "daemon-token";
    const { startServer } = await import("../src/index.js");
    const { OPENRIG_HOME } = await import("../src/openrig-compat.js");

    await startServer(7441);

    const fs = await import("node:fs");
    const fileToken = fs.readFileSync(`${OPENRIG_HOME}/terminal-token`, "utf8").trim();
    expect(fileToken).toMatch(/^[0-9a-f]{64}$/);
    expect(createDaemonMock).toHaveBeenCalledWith(expect.objectContaining({ bearerToken: "daemon-token", terminalBearerToken: fileToken }));
  });

});

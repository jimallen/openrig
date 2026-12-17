// workspaces-lxf5 review F1 and F2: the protected paths are wired where the daemon is composed (startup.ts createDaemon), not only in
// the hand-built apps of instance-credential-files.test.ts. This file boots the real createDaemon over a root that covers the instance
// home and a database configured outside it (OPENRIG_DB / db.path), then reads through GET /api/files/read: the terminal token, the
// home's database, the configured database with its live WAL sidecars and a login in each seat runtime home (codex-seats, state/pi,
// state/omp) answer 403 path_protected; an ordinary file under each root still reads.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim } from "../src/adapters/sqlite-database-ownership.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

describe("workspaces-lxf5 F1: createDaemon wires the instance's credential files into the file routes", () => {
  const scratch: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("the terminal token, both databases with their sidecars, and the seat runtime homes answer 403 path_protected; an ordinary file reads", async () => {
    // The per-file fixture home (test/hermetic-env.setup.ts) is the home startup.ts captured as OPENRIG_HOME.
    const home = must(process.env["OPENRIG_HOME"]);
    const data = mkdtempSync(join(tmpdir(), "lxf5-startup-db-"));
    scratch.push(data);
    writeFileSync(join(home, "terminal-token"), "secret-terminal-token\n", { mode: 0o600 });
    writeFileSync(join(home, "openrig.sqlite"), "secret-stale-home-database");
    writeFileSync(join(home, "lxf5-ordinary.md"), "# ordinary\n");
    // A seat's own login in each seat runtime home, at the paths startup.ts and codex-seat-home.ts give them.
    for (const seatFile of ["codex-seats/impl@rig/auth.json", "state/pi/qa@rig/agent/auth.json", "state/omp/sec@rig/agent/auth.json", "state/pda/ops@rig/outbox.log"]) {
      mkdirSync(dirname(join(home, seatFile)), { recursive: true });
      writeFileSync(join(home, seatFile), `secret-${seatFile}`);
    }
    mkdirSync(join(data, "notes"));
    writeFileSync(join(data, "notes", "plain.md"), "# plain\n");
    const dbPath = join(data, "custom.sqlite");
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `home:${realpathSync(home)},data:${realpathSync(data)}`);

    // index.ts claims the database before createDaemon; take the same real claim, so the lock file is the one a daemon holds.
    const claimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database, () => join(data, "owner-root"));
    const ownership = claimDatabaseOwnership(dbPath, { waitMs: 0 });
    expect(ownership.kind).toBe("owned");
    const lockJournal = `${dbPath}.owner-journal`;
    if (!existsSync(lockJournal)) writeFileSync(lockJournal, "secret-lock-journal");
    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath });
    try {
      const read = (root: string, path: string) => app.request(`/api/files/read?root=${root}&path=${encodeURIComponent(path)}`);
      const refused: [string, string][] = [
        ["home", "terminal-token"],
        ["home", "openrig.sqlite"],
        ["home", "codex-seats/impl@rig/auth.json"],
        ["home", "state/pi/qa@rig/agent/auth.json"],
        ["home", "state/omp/sec@rig/agent/auth.json"],
        ["home", "state/pda/ops@rig/outbox.log"],
        ["data", "custom.sqlite"],
        // The daemon opened its database in WAL mode, so these two exist on disk while it runs.
        ["data", "custom.sqlite-wal"],
        ["data", "custom.sqlite-shm"],
        // The ownership lock the daemon holds on its database, and its journal (workspaces-s4jl). Opening the lock file inside the
        // daemon and closing it would drop the daemon's POSIX lock (verify-sec2), so a read must be refused before any open.
        ["data", "custom.sqlite.owner"],
        ["data", "custom.sqlite.owner-journal"],
      ];
      for (const [root, path] of refused) {
        const res = await read(root, path);
        const text = await res.text();
        expect(res.status, `${root}/${path}`).toBe(403);
        expect(JSON.parse(text), `${root}/${path}`).toMatchObject({ error: "path_protected" });
        expect(text).not.toContain("secret-");
      }
      // Positive controls: the routes are live under both roots.
      expect((await read("home", "lxf5-ordinary.md")).status).toBe(200);
      expect((await read("data", "notes/plain.md")).status).toBe(200);
    } finally {
      db.close();
      if (ownership.kind === "owned") ownership.release();
    }
  });

  it("refuses the actual database opened through a symlink followed by dot-dot", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwp3-startup-"));
    scratch.push(root);
    mkdirSync(join(root, "actual", "nested"), { recursive: true });
    mkdirSync(join(root, "links"));
    symlinkSync(join(root, "actual", "nested"), join(root, "links", "jump"));
    writeFileSync(join(root, "plain.md"), "ordinary");
    const dbPath = `${root}/links/jump/../private.sqlite`;
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${realpathSync(root)}`);
    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath });
    try {
      expect(existsSync(join(root, "actual", "private.sqlite"))).toBe(true);
      symlinkSync(join(root, "actual", "private.sqlite"), join(root, "database-alias"));
      for (const file of ["actual/private.sqlite", "database-alias"]) {
        const response = await app.request(`/api/files/read?root=all&path=${encodeURIComponent(file)}`);
        expect(response.status, file).toBe(403);
        expect(await response.json()).toMatchObject({ error: "path_protected" });
      }
      expect((await app.request("/api/files/read?root=all&path=plain.md")).status).toBe(200);
    } finally { db.close(); }
  });

  it("refuses the transcript writer's normalized folder and a symlink to it", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwp3-transcript-startup-"));
    scratch.push(root);
    mkdirSync(join(root, "actual", "nested"), { recursive: true });
    mkdirSync(join(root, "links", "panes"), { recursive: true });
    symlinkSync(join(root, "actual", "nested"), join(root, "links", "jump"));
    symlinkSync(join(root, "links", "panes"), join(root, "pane-alias"));
    writeFileSync(join(root, "plain.md"), "ordinary");
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", `${root}/links/jump/../panes`);
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${realpathSync(root)}`);
    const { createDaemon } = await import("../src/startup.js");
    const { app, db, deps } = await createDaemon({ dbPath: join(root, "instance.sqlite") });
    try {
      expect(deps.transcriptStore?.writeBoundaryMarker("rig", mintSessionName("seat@rig"), "private transcript")).toBe(true);
      expect(existsSync(join(root, "links", "panes", "rig", "seat@rig.log"))).toBe(true);
      for (const file of ["links/panes/rig/seat@rig.log", "pane-alias/rig/seat@rig.log"]) {
        const response = await app.request(`/api/files/read?root=all&path=${encodeURIComponent(file)}`);
        expect(response.status, file).toBe(403);
        expect(await response.json()).toMatchObject({ error: "path_protected" });
      }
      expect((await app.request("/api/files/read?root=all&path=plain.md")).status).toBe(200);
    } finally { db.close(); }
  });

  // workspaces-70be (lxf5 residual R6): a pane transcript holds a seat's full terminal output, secrets included. The folder the
  // transcript store writes to is refused: the configured one (OPENRIG_TRANSCRIPTS_PATH / transcripts.path, here outside the home)
  // and the home's default, each for a read and a list; an ordinary file under each root still reads.
  it("70be: the configured transcripts root and the home's default answer 403 path_protected for a read and a list", async () => {
    const home = must(process.env["OPENRIG_HOME"]);
    const outside = mkdtempSync(join(tmpdir(), "70be-startup-transcripts-"));
    scratch.push(outside);
    const transcripts = join(outside, "panes");
    for (const file of [join(transcripts, "rig", "impl.log"), join(home, "transcripts", "rig", "qa.log")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "secret-pane-output\n");
    }
    writeFileSync(join(home, "70be-ordinary.md"), "# ordinary\n");
    writeFileSync(join(outside, "plain.md"), "# plain\n");
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", transcripts);
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `home:${realpathSync(home)},outside:${realpathSync(outside)}`);

    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: join(outside, "openrig.sqlite") });
    try {
      const get = (op: "read" | "list", root: string, path: string) => app.request(`/api/files/${op}?root=${root}&path=${encodeURIComponent(path)}`);
      for (const [op, root, path] of [
        ["read", "outside", "panes/rig/impl.log"], ["list", "outside", "panes"], ["list", "outside", "panes/rig"],
        ["read", "home", "transcripts/rig/qa.log"], ["list", "home", "transcripts"],
      ] as const) {
        const res = await get(op, root, path);
        const text = await res.text();
        expect(res.status, `${op} ${root}/${path}`).toBe(403);
        expect(JSON.parse(text), `${op} ${root}/${path}`).toMatchObject({ error: "path_protected" });
        expect(text).not.toContain("secret-");
      }
      expect((await get("read", "home", "70be-ordinary.md")).status).toBe(200);
      expect((await get("read", "outside", "plain.md")).status).toBe(200);
    } finally {
      db.close();
    }
  });

  // workspaces-70be: with no configured path, the store writes to the compatible state path, which is the legacy ~/.rigged/transcripts
  // when that exists and the home's own folder does not (openrig-compat.ts getCompatibleOpenRigPath). That folder is refused too.
  it("70be: the legacy transcripts root the store falls back to answers 403 path_protected", async () => {
    const userHome = mkdtempSync(join(tmpdir(), "70be-startup-userhome-"));
    scratch.push(userHome);
    const legacyLog = join(userHome, ".rigged", "transcripts", "rig", "impl.log");
    mkdirSync(dirname(legacyLog), { recursive: true });
    writeFileSync(legacyLog, "secret-legacy-pane-output\n");
    writeFileSync(join(userHome, "plain.md"), "# plain\n");
    // A fresh instance home with no transcripts folder of its own, so the compatible state path is the legacy one. OPENRIG_HOME is
    // captured when openrig-compat is first evaluated, so this row loads its own module graph.
    const instance = join(userHome, "instance");
    mkdirSync(instance);
    vi.stubEnv("OPENRIG_HOME", instance);
    vi.resetModules();
    vi.stubEnv("HOME", userHome);
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", "");
    vi.stubEnv("RIGGED_TRANSCRIPTS_PATH", "");
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `user:${realpathSync(userHome)}`);

    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: join(userHome, "openrig.sqlite") });
    try {
      const res = await app.request(`/api/files/read?root=user&path=${encodeURIComponent(".rigged/transcripts/rig/impl.log")}`);
      const text = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ error: "path_protected" });
      expect(text).not.toContain("secret-");
      expect((await app.request("/api/files/read?root=user&path=plain.md")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  });

  // workspaces-70be N1 (folded into oqgv): startServer creates the home's own transcripts folder before createDaemon, so the compatible
  // state path is never the legacy one on a running daemon; legacy ~/.rigged/transcripts is refused anyway, beside the home's folder.
  it("70be N1: legacy ~/.rigged/transcripts answers 403 path_protected while the home's own transcripts folder exists", async () => {
    const userHome = mkdtempSync(join(tmpdir(), "70be-n1-userhome-"));
    scratch.push(userHome);
    const legacyLog = join(userHome, ".rigged", "transcripts", "rig", "impl.log");
    mkdirSync(dirname(legacyLog), { recursive: true });
    writeFileSync(legacyLog, "secret-legacy-pane-output\n");
    writeFileSync(join(userHome, "plain.md"), "# plain\n");
    const instance = join(userHome, "instance");
    mkdirSync(join(instance, "transcripts"), { recursive: true });
    vi.stubEnv("OPENRIG_HOME", instance);
    vi.resetModules();
    vi.stubEnv("HOME", userHome);
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", "");
    vi.stubEnv("RIGGED_TRANSCRIPTS_PATH", "");
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `user:${realpathSync(userHome)}`);

    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: join(userHome, "openrig.sqlite") });
    try {
      for (const target of [".rigged/transcripts/rig/impl.log", ".rigged/transcripts"]) {
        const op = target.endsWith(".log") ? "read" : "list";
        const res = await app.request(`/api/files/${op}?root=user&path=${encodeURIComponent(target)}`);
        const text = await res.text();
        expect(res.status, target).toBe(403);
        expect(JSON.parse(text)).toMatchObject({ error: "path_protected" });
        expect(text).not.toContain("secret-");
      }
      expect((await app.request("/api/files/read?root=user&path=plain.md")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  });

  // workspaces-70be review F001: a relative transcripts path and a relative database mean the daemon process's working directory. Started
  // from another folder than this test's, the daemon refuses exactly the folder its store writes to and the file it opened.
  it("70be F001: a relative transcripts path and database, from the daemon's own working directory, answer 403 path_protected", async () => {
    const startedIn = realpathSync(mkdtempSync(join(tmpdir(), "70be-startup-cwd-")));
    scratch.push(startedIn);
    const testCwd = process.cwd();
    expect(startedIn).not.toBe(testCwd);
    const paneLog = join(startedIn, "panes-rel", "rig", "impl.log");
    mkdirSync(dirname(paneLog), { recursive: true });
    writeFileSync(paneLog, "secret-relative-pane-output\n");
    writeFileSync(join(startedIn, "plain.md"), "# plain\n");
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", "panes-rel");
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `started:${startedIn}`);
    process.chdir(startedIn);
    try {
      const { createDaemon } = await import("../src/startup.js");
      const { app, db } = await createDaemon({ dbPath: "rel.sqlite" });
      try {
        expect(existsSync(join(startedIn, "rel.sqlite"))).toBe(true);
        const get = (op: "read" | "list", path: string) => app.request(`/api/files/${op}?root=started&path=${encodeURIComponent(path)}`);
        for (const [op, path] of [["read", "panes-rel/rig/impl.log"], ["list", "panes-rel"], ["read", "rel.sqlite"], ["read", "rel.sqlite-wal"]] as const) {
          const res = await get(op, path);
          const text = await res.text();
          expect(res.status, `${op} ${path}`).toBe(403);
          expect(JSON.parse(text), `${op} ${path}`).toMatchObject({ error: "path_protected" });
          expect(text).not.toContain("secret-");
        }
        expect((await get("read", "plain.md")).status).toBe(200);
      } finally {
        db.close();
      }
    } finally {
      process.chdir(testCwd);
    }
  });

  // workspaces-70be F7: OPENRIG_HOME stays relative when the launch folder was gone before daemon-cwd-anchor could rebase it; every
  // reader in the process then means the daemon's working directory. The home's token, database and transcripts folder are refused
  // there, so the list neither throws on the relative home nor protects a folder elsewhere.
  it("70be F7: a relative OPENRIG_HOME, from the daemon's own working directory, refuses the home's transcripts, database and token", async () => {
    const startedIn = realpathSync(mkdtempSync(join(tmpdir(), "70be-startup-home-")));
    scratch.push(startedIn);
    const testCwd = process.cwd();
    expect(startedIn).not.toBe(testCwd);
    const paneLog = join(startedIn, "home-rel", "transcripts", "rig", "qa.log");
    mkdirSync(dirname(paneLog), { recursive: true });
    writeFileSync(paneLog, "secret-home-pane-output\n");
    writeFileSync(join(startedIn, "home-rel", "terminal-token"), "secret-terminal-token\n", { mode: 0o600 });
    // An older daemon's activity hook token, left in the home (06u5 D3: no daemon writes one now, but the file routes still refuse it).
    writeFileSync(join(startedIn, "home-rel", "activity-hook-token"), "secret-activity-hook-token\n", { mode: 0o600 });
    writeFileSync(join(startedIn, "plain.md"), "# plain\n");
    vi.stubEnv("OPENRIG_HOME", "home-rel");
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", undefined);
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `started:${startedIn}`);
    process.chdir(startedIn);
    // OPENRIG_HOME is captured when openrig-compat is first evaluated, so this row loads its own module graph.
    vi.resetModules();
    try {
      const { createDaemon } = await import("../src/startup.js");
      const { app, db } = await createDaemon({ dbPath: join(startedIn, "home-rel", "openrig.sqlite") });
      try {
        // 06u5 D3: the daemon writes no activity hook token now; the one seeded above is an older daemon's. That the daemon used the relative
        // home is shown below: the seeded transcript and tokens there are refused while plain.md beside them, in the same root, is served.
        expect(readFileSync(join(startedIn, "home-rel", "activity-hook-token"), "utf8")).toBe("secret-activity-hook-token\n");
        const get = (op: "read" | "list", path: string) => app.request(`/api/files/${op}?root=started&path=${encodeURIComponent(path)}`);
        for (const [op, path] of [
          ["read", "home-rel/transcripts/rig/qa.log"], ["list", "home-rel/transcripts"], ["read", "home-rel/openrig.sqlite"], ["read", "home-rel/terminal-token"], ["read", "home-rel/activity-hook-token"],
        ] as const) {
          const res = await get(op, path);
          const text = await res.text();
          expect(res.status, `${op} ${path}`).toBe(403);
          expect(JSON.parse(text), `${op} ${path}`).toMatchObject({ error: "path_protected" });
          expect(text).not.toContain("secret-");
        }
        expect((await get("read", "plain.md")).status).toBe(200);
      } finally {
        db.close();
      }
    } finally {
      process.chdir(testCwd);
      vi.resetModules();
    }
  });

  // workspaces-70be: with transcripts off, history still reads the compatible state path (startup.ts HistoryQuery), so that folder is
  // refused even when a configured path is named: here the legacy ~/.rigged/transcripts, beside a configured folder.
  it("70be: with transcripts disabled, the compatible root history reads is refused beside the configured one", async () => {
    const userHome = mkdtempSync(join(tmpdir(), "70be-startup-disabled-"));
    scratch.push(userHome);
    const legacyLog = join(userHome, ".rigged", "transcripts", "rig", "impl.log");
    mkdirSync(dirname(legacyLog), { recursive: true });
    writeFileSync(legacyLog, "secret-legacy-pane-output\n");
    writeFileSync(join(userHome, "plain.md"), "# plain\n");
    // A fresh instance home with no transcripts folder of its own, so the compatible state path is the legacy one. OPENRIG_HOME is
    // captured when openrig-compat is first evaluated, so this row loads its own module graph.
    const instance = join(userHome, "instance");
    mkdirSync(instance);
    vi.stubEnv("OPENRIG_HOME", instance);
    vi.resetModules();
    vi.stubEnv("HOME", userHome);
    vi.stubEnv("OPENRIG_TRANSCRIPTS_ENABLED", "false");
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", join(userHome, "panes"));
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `user:${realpathSync(userHome)}`);

    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: join(userHome, "openrig.sqlite") });
    try {
      const res = await app.request(`/api/files/read?root=user&path=${encodeURIComponent(".rigged/transcripts/rig/impl.log")}`);
      const text = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ error: "path_protected" });
      expect(text).not.toContain("secret-");
      expect((await app.request("/api/files/read?root=user&path=plain.md")).status).toBe(200);
    } finally {
      db.close();
      vi.resetModules();
    }
  });
});

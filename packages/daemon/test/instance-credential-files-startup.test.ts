// workspaces-lxf5 review F1 and F2: the protected paths are wired where the daemon is composed (startup.ts createDaemon), not only in
// the hand-built apps of instance-credential-files.test.ts. This file boots the real createDaemon over a root that covers the instance
// home and a database configured outside it (OPENRIG_DB / db.path), then reads through GET /api/files/read: the terminal token, the
// home's database, the configured database with its live WAL sidecars and a login in each seat runtime home (codex-seats, state/pi,
// state/omp) answer 403 path_protected; an ordinary file under each root still reads.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("workspaces-lxf5 F1: createDaemon wires the instance's credential files into the file routes", () => {
  const scratch: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("the terminal token, both databases with their sidecars, and the seat runtime homes answer 403 path_protected; an ordinary file reads", async () => {
    // The per-file fixture home (test/hermetic-env.setup.ts) is the home startup.ts captured as OPENRIG_HOME.
    const home = process.env["OPENRIG_HOME"]!;
    const data = mkdtempSync(join(tmpdir(), "lxf5-startup-db-"));
    scratch.push(data);
    writeFileSync(join(home, "terminal-token"), "secret-terminal-token\n", { mode: 0o600 });
    writeFileSync(join(home, "openrig.sqlite"), "secret-stale-home-database");
    writeFileSync(join(home, "lxf5-ordinary.md"), "# ordinary\n");
    // A seat's own login in each seat runtime home, at the paths startup.ts and codex-seat-home.ts give them.
    for (const seatFile of ["codex-seats/impl@rig/auth.json", "state/pi/qa@rig/agent/auth.json", "state/omp/sec@rig/agent/auth.json"]) {
      mkdirSync(dirname(join(home, seatFile)), { recursive: true });
      writeFileSync(join(home, seatFile), `secret-${seatFile}`);
    }
    mkdirSync(join(data, "notes"));
    writeFileSync(join(data, "notes", "plain.md"), "# plain\n");
    const dbPath = join(data, "custom.sqlite");
    vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `home:${realpathSync(home)},data:${realpathSync(data)}`);

    // index.ts claims the database before createDaemon; take the same real claim, so the lock file is the one a daemon holds.
    const { claimDatabaseOwnership } = await import("../src/daemon-database-claim.js");
    const ownership = claimDatabaseOwnership(dbPath, { waitMs: 0 });
    expect(ownership.kind).toBe("owned");
    const lockJournal = `${dbPath}.owner-journal`;
    if (!existsSync(lockJournal)) writeFileSync(lockJournal, "secret-lock-journal");
    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath });
    try {
      const read = (root: string, path: string) => app.request(`/api/files/read?root=${root}&path=${encodeURIComponent(path)}`);
      const refused: Array<[string, string]> = [
        ["home", "terminal-token"],
        ["home", "openrig.sqlite"],
        ["home", "codex-seats/impl@rig/auth.json"],
        ["home", "state/pi/qa@rig/agent/auth.json"],
        ["home", "state/omp/sec@rig/agent/auth.json"],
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
});

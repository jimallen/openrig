// workspaces-egy6.15 (F017): the CLI's lifecycle status and destroy helpers read the daemon's state through the daemon's reads, not their own SQL
// over its private schema, and `rig status` finds the database the way `rig start` and the origin read do: through one resolver.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLifecycleDescription } from "../src/daemon-lifecycle-status.js";
import { readLocalOrigin } from "../src/local-origin.js";
import { resolveLocalDaemonDbPath } from "../src/local-db-path.js";

let home: string;
let dbPath: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "egy615-"));
  dbPath = join(home, "source.sqlite");
  vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_DB", ""); vi.stubEnv("RIGGED_DB", "");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

function seedLifecycle(file: string, stoppedAt: string | null) {
  const db = new Database(file);
  db.exec(`CREATE TABLE daemon_lifecycle (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), boot_epoch TEXT NOT NULL, started_at TEXT NOT NULL, last_heartbeat_at TEXT, stopped_at TEXT)`);
  db.prepare("INSERT INTO daemon_lifecycle VALUES (1, 'ep', '2026-11-25T00:00:00.000Z', '2026-11-25T00:05:00.000Z', ?)").run(stoppedAt);
  db.close();
}
const configure = (path: string) => { writeFileSync(join(home, "config.json"), JSON.stringify({ db: { path } })); };

describe("rig status reads the database the way every other local read does", () => {
  it("a db.path set in the config file is read with OPENRIG_DB unset (it was ignored before)", () => {
    seedLifecycle(dbPath, "2026-11-25T00:06:00.000Z"); configure(dbPath);
    expect(readLifecycleDescription()).toMatchObject({ kind: "clean-shutdown", stoppedAt: "2026-11-25T00:06:00.000Z" });
  });

  it("an explicit OPENRIG_DB wins over the config file", () => {
    const other = join(home, "other.sqlite");
    seedLifecycle(other, null); seedLifecycle(dbPath, "2026-11-25T00:06:00.000Z"); configure(dbPath);
    vi.stubEnv("OPENRIG_DB", other);
    expect(readLifecycleDescription().kind).toBe("no-clean-shutdown");
  });

  it("with nothing configured, the database the last launch chose is read", () => {
    seedLifecycle(dbPath, "2026-11-25T00:06:00.000Z");
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ db: dbPath }));
    expect(readLifecycleDescription().kind).toBe("clean-shutdown");
  });

  it("a launch record the credential rule refuses reads as unknown, never another database", () => {
    seedLifecycle(join(home, "openrig.sqlite"), "2026-11-25T00:06:00.000Z");
    writeFileSync(join(home, "real-launch.json"), JSON.stringify({ db: dbPath }));
    symlinkSync(join(home, "real-launch.json"), join(home, "daemon.json"));
    expect(resolveLocalDaemonDbPath()).toEqual({ ok: false, reason: "launch-record-refused" });
    expect(readLifecycleDescription().kind).toBe("unknown");
  });

  it("status and the origin read resolve the same file", () => {
    seedLifecycle(dbPath, null); configure(dbPath);
    const db = new Database(dbPath);
    db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT, minted_at TEXT, reconciled_at TEXT)");
    db.prepare("INSERT INTO self_host_identity VALUES (1, 'host-a1b2c3d4', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')").run();
    db.close();
    expect(resolveLocalDaemonDbPath()).toEqual({ ok: true, path: dbPath });
    expect(readLocalOrigin()).toBe("host-a1b2c3d4");
    expect(readLifecycleDescription().kind).toBe("no-clean-shutdown");
  });

  it("a stored time the daemon would not accept reads as unknown, not as a raw string", () => {
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE daemon_lifecycle (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), boot_epoch TEXT NOT NULL, started_at TEXT NOT NULL, last_heartbeat_at TEXT, stopped_at TEXT);
             INSERT INTO daemon_lifecycle VALUES (1, 'ep', 'yesterday', NULL, NULL);`);
    db.close(); configure(dbPath);
    expect(readLifecycleDescription().kind).toBe("unknown");
  });
});

describe("the CLI holds no SQL over the daemon's database", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
    });
  }
  it("no .prepare( call in packages/cli/src", () => {
    const root = fileURLToPath(new URL("../src", import.meta.url));
    const all = sources(root);
    expect(all.length, "control: the population is the real source tree").toBeGreaterThan(100);
    expect(all.filter((f) => readFileSync(f, "utf8").includes('.prepare(')).map((f) => f.slice(root.length))).toEqual([]);
  });

  it("the two reads come from the daemon surfaces", () => {
    const src = (n: string) => readFileSync(fileURLToPath(new URL(`../src/${n}`, import.meta.url)), "utf8");
    expect(src("daemon-lifecycle-status.ts")).toContain('from "@openrig/daemon/daemon-lifecycle"');
    expect(src("destroy-helpers.ts")).toContain('from "@openrig/daemon/managed-sessions"');
  });
});

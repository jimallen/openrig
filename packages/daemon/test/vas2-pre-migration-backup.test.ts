import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { inspectPendingMigrations, migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDaemon } from "../src/startup.js";
import {
  DEFAULT_PRE_MIGRATION_BACKUP_KEEP,
  PRE_MIGRATION_BACKUPS_FOLDER,
  isManagedPreMigrationBackupFile,
  parsePreMigrationBackupKeep,
  parsePreMigrationStagingPid,
  planPreMigrationBackup,
  runPreMigrationBackup,
  selectBackupsToPrune,
  selectStaleStagingFiles,
} from "../src/domain/db-migration-backup.js";
import {
  SqliteMigrationBackupAdapter,
  verifyPreMigrationBackupFile,
} from "../src/adapters/sqlite-migration-backup.js";
import { instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";
import { FilePathSafetyError, PathSafety } from "../src/domain/files/path-safety.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspaces-vas2: pure domain pre-migration backup policy", () => {
  it("parses and validates retention counts fail-closed", () => {
    expect(parsePreMigrationBackupKeep(undefined)).toBe(DEFAULT_PRE_MIGRATION_BACKUP_KEEP);
    expect(parsePreMigrationBackupKeep(null)).toBe(DEFAULT_PRE_MIGRATION_BACKUP_KEEP);
    expect(parsePreMigrationBackupKeep("")).toBe(DEFAULT_PRE_MIGRATION_BACKUP_KEEP);
    expect(parsePreMigrationBackupKeep("   ")).toBe(DEFAULT_PRE_MIGRATION_BACKUP_KEEP);
    expect(parsePreMigrationBackupKeep(3)).toBe(3);
    expect(parsePreMigrationBackupKeep("7")).toBe(7);

    for (const bad of [0, -1, 1.5, Number.NaN, "0", "-2", "2.5", "abc"]) {
      expect(() => parsePreMigrationBackupKeep(bad), String(bad)).toThrow(/positive integer/i);
    }
  });

  it("plans skip vs backup accurately and matches only managed backup filenames", () => {
    const now = new Date("2026-12-08T15:45:00.123Z");
    expect(planPreMigrationBackup({ dbPath: ":memory:", appliedCount: 10, pendingNames: ["149_x.sql"], now, keep: 5 }))
      .toEqual({ action: "skip", reason: "in_memory" });
    expect(planPreMigrationBackup({ dbPath: "/tmp/openrig.sqlite", appliedCount: 0, pendingNames: ["001_init.sql"], now, keep: 5 }))
      .toEqual({ action: "skip", reason: "fresh_db" });
    expect(planPreMigrationBackup({ dbPath: "/tmp/openrig.sqlite", appliedCount: 145, pendingNames: [], now, keep: 5 }))
      .toEqual({ action: "skip", reason: "no_pending_migrations" });

    const plan = planPreMigrationBackup({
      dbPath: "/tmp/private/openrig.sqlite",
      appliedCount: 145,
      pendingNames: ["149_queue_items_destination_node.sql", "150_next.sql"],
      now,
      keep: 5,
    });
    expect(plan.action).toBe("backup");
    if (plan.action !== "backup") throw new Error("expected backup plan");
    expect(plan.fileName).toBe("openrig-pre-migration-20261208T154500.123Z-before-149_queue_items_destination_node.sqlite");
    expect(plan.backupPath).toBe(path.join("/tmp/private", PRE_MIGRATION_BACKUPS_FOLDER, plan.fileName));
    expect(isManagedPreMigrationBackupFile(plan.fileName)).toBe(true);
    expect(isManagedPreMigrationBackupFile("operator-note.txt")).toBe(false);
    expect(isManagedPreMigrationBackupFile("openrig.sqlite.backup")).toBe(false);
  });

  it("selects oldest managed backups to prune, preserves non-managed files, and never evicts the newly created backup under clock skew", () => {
    const entries = [
      "operator-note.txt",
      "openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite",
      "openrig-pre-migration-20261208T110000.000Z-before-146_b.sqlite",
      "openrig-pre-migration-20261208T120000.000Z-before-147_c.sqlite",
      "openrig-pre-migration-20261208T130000.000Z-before-148_d.sqlite",
    ];
    const normal = selectBackupsToPrune(entries, 2);
    expect(normal.kept).toEqual([
      "openrig-pre-migration-20261208T130000.000Z-before-148_d.sqlite",
      "openrig-pre-migration-20261208T120000.000Z-before-147_c.sqlite",
    ]);
    expect(normal.prune).toEqual([
      "openrig-pre-migration-20261208T110000.000Z-before-146_b.sqlite",
      "openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite",
    ]);

    // Clock-skew protection: if the newly created backup has an older timestamp, keep it anyway.
    const skewed = selectBackupsToPrune(
      entries,
      2,
      "openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite",
    );
    expect(skewed.kept).toContain("openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite");
    expect(skewed.kept).toHaveLength(2);
    expect(skewed.prune).not.toContain("openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite");

    // Empty (0-byte) or invalid managed entries never occupy retention slots or displace real backups.
    const withEmpties = selectBackupsToPrune(
      [
        { name: "openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite", bytes: 4096, valid: true },
        { name: "openrig-pre-migration-20261208T110000.000Z-before-146_b.sqlite", bytes: 4096, valid: true },
        { name: "openrig-pre-migration-20261208T120000.000Z-before-147_c.sqlite", bytes: 0, valid: false },
        { name: "openrig-pre-migration-20261208T130000.000Z-before-148_d.sqlite", bytes: 128, valid: false },
      ],
      2,
    );
    expect(withEmpties.kept).toEqual([
      "openrig-pre-migration-20261208T110000.000Z-before-146_b.sqlite",
      "openrig-pre-migration-20261208T100000.000Z-before-145_a.sqlite",
    ]);
    expect(withEmpties.prune).toEqual([]);
  });

  it("parses exact staging backup PIDs and selects only stale dead-PID staging files", () => {
    expect(
      parsePreMigrationStagingPid(".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-4242-0123456789ab"),
    ).toBe(4242);
    for (const invalid of [
      "openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite",
      "openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-4242-0123456789ab",
      ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-0-0123456789ab",
      ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-999999999999-0123456789ab",
      ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-4242-0123456789AB",
      ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-4242-short",
      ".unrelated.sqlite.tmp-4242-0123456789ab",
      "operator-note.txt",
    ]) {
      expect(parsePreMigrationStagingPid(invalid), invalid).toBeNull();
    }

    const stale = selectStaleStagingFiles(
      [
        ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-100-0123456789ab",
        ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-200-fedcba987654",
        "openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite",
      ],
      (pid) => pid === 200,
    );
    expect(stale).toEqual([
      ".openrig-pre-migration-20261208T154500.123Z-before-149_x.sqlite.tmp-100-0123456789ab",
    ]);
  });
});

describe("workspaces-vas2: automatic pre-migration DB backup on daemon start (private instance)", () => {
  it("takes a verified 0600 backup before applying pending migrations, names it in startup output before migration applied, and skips when no migration is pending", async () => {
    const dir = makeTempDir("vas2-private-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const priorMigrations = ALL_MIGRATIONS.slice(0, -1);
    const pendingMigration = must(ALL_MIGRATIONS[ALL_MIGRATIONS.length - 1]);

    // Seed an existing private DB at schema N-1 with a real WAL write.
    const seedDb = createDb(dbPath);
    migrate(seedDb, priorMigrations);
    seedDb.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-vas2", "vas2-rig");
    seedDb.close();

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });

    const first = await createDaemon({
      dbPath,
      preMigrationBackupClock: { now: () => parseInstant("2026-12-08T15:50:00.000Z") },
    });
    try {
      expect(first.preMigrationBackup.status).toBe("created");
      const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
      expect(fs.existsSync(backupDir)).toBe(true);
      expect(fs.statSync(backupDir).mode & 0o777).toBe(0o700);

      const files = fs.readdirSync(backupDir);
      expect(files).toHaveLength(1);
      const backupPath = path.join(backupDir, must(files[0]));
      expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
      if (first.preMigrationBackup.status === "created") {
        expect(first.preMigrationBackup.backupPath).toBe(backupPath);
        expect(first.preMigrationBackup.bytes).toBe(fs.statSync(backupPath).size);
        expect(first.preMigrationBackup.firstPending).toBe(pendingMigration.name);
        expect(first.preMigrationBackup.pendingCount).toBe(1);
      }

      // Output names the backup BEFORE the migration applied line.
      const backupLogIdx = logs.findIndex(
        (line) => line.includes("pre-migration backup created:") && line.includes(backupPath) && line.includes("integrity=ok"),
      );
      const appliedLogIdx = logs.findIndex((line) => line.includes(`migration applied: ${pendingMigration.name}`));
      expect(backupLogIdx, `startup logs:\n${logs.join("\n")}`).toBeGreaterThanOrEqual(0);
      expect(appliedLogIdx).toBeGreaterThan(backupLogIdx);

      // Backup is intact, contains pre-migration data, and does NOT contain the pending migration.
      const backupDb = new Database(backupPath, { readonly: true, fileMustExist: true });
      try {
        expect(backupDb.pragma("integrity_check", { simple: true })).toBe("ok");
        const appliedInBackup = (backupDb.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name);
        expect(appliedInBackup).toHaveLength(priorMigrations.length);
        expect(appliedInBackup).not.toContain(pendingMigration.name);
        const rigRow = backupDb.prepare("SELECT id, name FROM rigs WHERE id = ?").get("rig-vas2") as { id: string; name: string } | undefined;
        expect(rigRow).toEqual({ id: "rig-vas2", name: "vas2-rig" });
      } finally {
        backupDb.close();
      }

      // Live DB now has all migrations applied.
      const appliedLive = (first.db.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name);
      expect(appliedLive).toHaveLength(ALL_MIGRATIONS.length);
      expect(appliedLive).toContain(pendingMigration.name);
    } finally {
      first.db.close();
    }

    // Second start with 0 pending migrations skips taking another backup.
    logs.length = 0;
    const second = await createDaemon({
      dbPath,
      preMigrationBackupClock: { now: () => parseInstant("2026-12-08T15:51:00.000Z") },
    });
    try {
      expect(second.preMigrationBackup).toEqual({ status: "skipped", reason: "no_pending_migrations" });
      const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
      expect(fs.readdirSync(backupDir)).toHaveLength(1);
      expect(logs.some((line) => line.includes("pre-migration backup created:"))).toBe(false);
    } finally {
      second.db.close();
    }
  });

  it("skips backup on a brand-new empty DB file and on :memory:", async () => {
    const dir = makeTempDir("vas2-fresh-");
    const freshDbPath = path.join(dir, "fresh.sqlite");

    const freshDaemon = await createDaemon({ dbPath: freshDbPath });
    try {
      expect(freshDaemon.preMigrationBackup).toEqual({ status: "skipped", reason: "fresh_db" });
      expect(fs.existsSync(path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER))).toBe(false);
    } finally {
      freshDaemon.db.close();
    }

    const memDaemon = await createDaemon({ dbPath: ":memory:" });
    try {
      expect(memDaemon.preMigrationBackup).toEqual({ status: "skipped", reason: "in_memory" });
    } finally {
      memDaemon.db.close();
    }
  });

  it("keeps the last N backups, prunes older managed backups, and spares unrelated files in the backup folder", () => {
    const dir = makeTempDir("vas2-retention-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
    const keep = 3;

    const db = createDb(dbPath);
    try {
      migrate(db, ALL_MIGRATIONS.slice(0, 1));
      fs.mkdirSync(backupDir, { mode: 0o700 });
      const unrelatedFile = path.join(backupDir, "operator-note.txt");
      fs.writeFileSync(unrelatedFile, "do not delete\n", { mode: 0o600 });

      const port = new SqliteMigrationBackupAdapter(db);
      const logs: string[] = [];
      const timestamps = [
        "2026-12-08T10:00:00.000Z",
        "2026-12-08T11:00:00.000Z",
        "2026-12-08T12:00:00.000Z",
        "2026-12-08T13:00:00.000Z",
        "2026-12-08T14:00:00.000Z",
      ];
      for (let i = 0; i < timestamps.length; i += 1) {
        const outcome = runPreMigrationBackup(
          {
            dbPath,
            appliedCount: i + 1,
            pendingNames: [`10${String(i)}_step.sql`],
            now: new Date(must(timestamps[i])),
            keep,
          },
          port,
          (line) => logs.push(line),
        );
        expect(outcome.status).toBe("created");
      }

      const remaining = fs.readdirSync(backupDir).sort();
      expect(remaining).toContain("operator-note.txt");
      const managedRemaining = remaining.filter(isManagedPreMigrationBackupFile);
      expect(managedRemaining).toEqual([
        "openrig-pre-migration-20261208T120000.000Z-before-102_step.sqlite",
        "openrig-pre-migration-20261208T130000.000Z-before-103_step.sqlite",
        "openrig-pre-migration-20261208T140000.000Z-before-104_step.sqlite",
      ]);
      expect(logs.some((line) => line.includes("pre-migration backup pruned: removed=1 kept=3 (limit=3)"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("fails closed BEFORE applying any pending migration if the backup directory is a symlink or retention config is invalid", async () => {
    const dir = makeTempDir("vas2-failclosed-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const priorMigrations = ALL_MIGRATIONS.slice(0, -1);
    const pendingMigration = must(ALL_MIGRATIONS[ALL_MIGRATIONS.length - 1]);

    const seedDb = createDb(dbPath);
    migrate(seedDb, priorMigrations);
    seedDb.close();

    // Case 1: pre-migration-backups is a symlink -> refuse before migrate().
    const decoyDir = path.join(dir, "decoy");
    fs.mkdirSync(decoyDir, { mode: 0o700 });
    fs.symlinkSync(decoyDir, path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER));

    await expect(createDaemon({ dbPath })).rejects.toThrow(/symlink/i);

    // Pending migration must NOT have been applied.
    const checkDb1 = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const state = inspectPendingMigrations(checkDb1, ALL_MIGRATIONS);
      expect(state.appliedCount).toBe(priorMigrations.length);
      expect(state.pending.map((m) => m.name)).toEqual([pendingMigration.name]);
    } finally {
      checkDb1.close();
    }

    // Remove the symlink; Case 2: invalid retention count -> refuse before migrate().
    fs.unlinkSync(path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER));
    await expect(createDaemon({ dbPath, preMigrationBackupKeep: 0 })).rejects.toThrow(/positive integer/i);

    const checkDb2 = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const state = inspectPendingMigrations(checkDb2, ALL_MIGRATIONS);
      expect(state.appliedCount).toBe(priorMigrations.length);
      expect(state.pending.map((m) => m.name)).toEqual([pendingMigration.name]);
    } finally {
      checkDb2.close();
    }
  });

  it("adapter refuses pre-existing destination files and refuses unlinking symlinks", () => {
    const dir = makeTempDir("vas2-adapter-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const db = createDb(dbPath);
    try {
      const port = new SqliteMigrationBackupAdapter(db);
      const existingFile = path.join(dir, "existing.sqlite");
      fs.writeFileSync(existingFile, "keep-me", { mode: 0o600 });
      expect(() => port.vacuumIntoAndVerify(existingFile)).toThrow(/already exists/i);
      expect(fs.readFileSync(existingFile, "utf8")).toBe("keep-me");

      const linkPath = path.join(dir, "link.sqlite");
      fs.symlinkSync(existingFile, linkPath);
      expect(() => { port.unlinkBackupFile(linkPath); }).toThrow(/non-regular/i);
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    } finally {
      db.close();
    }
  });

  it("protects pre-migration-backups under instanceCredentialPaths so PathSafety refuses reads via file routes", () => {
    const dir = makeTempDir("vas2-cred-");
    const home = path.join(dir, "openrig-home");
    const customDir = path.join(dir, "custom-data");
    const customDb = path.join(customDir, "custom.sqlite");
    fs.mkdirSync(path.join(home, PRE_MIGRATION_BACKUPS_FOLDER), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(customDir, PRE_MIGRATION_BACKUPS_FOLDER), { recursive: true, mode: 0o700 });
    const homeBackup = path.join(home, PRE_MIGRATION_BACKUPS_FOLDER, "openrig-pre-migration-20261208T154500.000Z-before-149_x.sqlite");
    const customBackup = path.join(customDir, PRE_MIGRATION_BACKUPS_FOLDER, "openrig-pre-migration-20261208T154500.000Z-before-149_x.sqlite");
    fs.writeFileSync(homeBackup, "sqlite-bytes", { mode: 0o600 });
    fs.writeFileSync(customBackup, "sqlite-bytes", { mode: 0o600 });

    const protectedPaths = instanceCredentialPaths(home, {
      dbPath: customDb,
      transcriptsRoots: [],
      legacyRiggedHome: path.join(dir, "legacy"),
    });
    expect(protectedPaths.folders).toContain(path.join(home, PRE_MIGRATION_BACKUPS_FOLDER));
    expect(protectedPaths.folders).toContain(path.join(customDir, PRE_MIGRATION_BACKUPS_FOLDER));

    const safety = PathSafety.fromRaw(`all:${dir}`, createNodeFileIo().reader, protectedPaths);
    for (const rel of [
      `openrig-home/${PRE_MIGRATION_BACKUPS_FOLDER}/openrig-pre-migration-20261208T154500.000Z-before-149_x.sqlite`,
      `custom-data/${PRE_MIGRATION_BACKUPS_FOLDER}/openrig-pre-migration-20261208T154500.000Z-before-149_x.sqlite`,
    ]) {
      let err: unknown;
      try {
        safety.resolveFile("all", rel);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(FilePathSafetyError);
      expect((err as FilePathSafetyError).code).toBe("path_protected");
    }
  });

  it("F1 (W6): disk full / EFBIG during VACUUM INTO fails closed, applies no migration, and leaves no partial backup file", () => {
    const dir = makeTempDir("vas2-f1-w6-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const priorMigrations = ALL_MIGRATIONS.slice(0, -1);

    const seedDb = createDb(dbPath);
    migrate(seedDb, priorMigrations);
    seedDb.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-w6", "w6-rig");
    seedDb.exec("CREATE TABLE IF NOT EXISTS vas2_pad (b BLOB)");
    const ins = seedDb.prepare("INSERT INTO vas2_pad (b) VALUES (?)");
    for (let i = 0; i < 64; i += 1) ins.run(Buffer.alloc(16384, i));
    seedDb.close();

    const readApplied = (p: string): string[] => {
      const d = new Database(p, { readonly: true });
      try {
        return (d.prepare("SELECT name FROM schema_migrations ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      } finally {
        d.close();
      }
    };
    const before = readApplied(dbPath);

    const script = path.join(dir, "child.mts");
    const daemonDir = path.resolve(import.meta.dirname, "..");
    fs.writeFileSync(script, `
      import { createDb } from ${JSON.stringify(path.join(daemonDir, "src/db/connection.js"))};
      import { inspectPendingMigrations, migrate } from ${JSON.stringify(path.join(daemonDir, "src/db/migrate.js"))};
      import { ALL_MIGRATIONS } from ${JSON.stringify(path.join(daemonDir, "src/db/all-migrations.js"))};
      import { runPreMigrationBackup } from ${JSON.stringify(path.join(daemonDir, "src/domain/db-migration-backup.js"))};
      import { SqliteMigrationBackupAdapter } from ${JSON.stringify(path.join(daemonDir, "src/adapters/sqlite-migration-backup.js"))};
      const db = createDb(${JSON.stringify(dbPath)});
      const s = inspectPendingMigrations(db, ALL_MIGRATIONS);
      try {
        runPreMigrationBackup(
          { dbPath: ${JSON.stringify(dbPath)}, appliedCount: s.appliedCount, pendingNames: s.pending.map((m) => m.name), now: new Date() },
          new SqliteMigrationBackupAdapter(db),
          (l) => console.log(l),
        );
      } catch (e) {
        console.log("BACKUP_FAILED " + String(e));
        db.close();
        process.exit(3);
      }
      migrate(db, ALL_MIGRATIONS);
      console.log("MIGRATED");
      db.close();
    `);

    // File-size limit (512 * 512 B = 256 KiB) with SIGXFSZ ignored: write fails with EFBIG like ENOSPC.
    const res = spawnSync(
      "/bin/bash",
      ["-c", `trap '' XFSZ; ulimit -f 512; exec "${process.execPath}" --import tsx "${script}"`],
      { cwd: daemonDir, encoding: "utf8", env: { ...process.env } },
    );
    const out = `${res.stdout}${res.stderr}`;
    expect(out, out).not.toContain("MIGRATED");
    expect(res.status === 0, out).toBe(false);
    expect(readApplied(dbPath)).toEqual(before);

    const bdir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
    const leftovers = fs.existsSync(bdir) ? fs.readdirSync(bdir) : [];
    expect(leftovers, out).toEqual([]);
  });

  it("F1 retention: empty (0-byte) managed-named files never count toward keep and never displace real backups", () => {
    const dir = makeTempDir("vas2-f1-empty-retention-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
    const db = createDb(dbPath);
    try {
      migrate(db, ALL_MIGRATIONS.slice(0, 1));
      const port = new SqliteMigrationBackupAdapter(db);

      // Create 5 real backups (keep=5)
      const realTimestamps = [
        "2026-12-08T10:00:00.000Z",
        "2026-12-08T11:00:00.000Z",
        "2026-12-08T12:00:00.000Z",
        "2026-12-08T13:00:00.000Z",
        "2026-12-08T14:00:00.000Z",
      ];
      const realNames: string[] = [];
      for (let i = 0; i < realTimestamps.length; i += 1) {
        const outcome = runPreMigrationBackup(
          {
            dbPath,
            appliedCount: i + 1,
            pendingNames: [`10${String(i)}_step.sql`],
            now: new Date(must(realTimestamps[i])),
            keep: 5,
          },
          port,
        );
        expect(outcome.status).toBe("created");
        if (outcome.status === "created") realNames.push(path.basename(outcome.backupPath));
      }

      // Seed 4 newer 0-byte managed-named files (as an older crash/EFBIG run could leave behind)
      const emptyNames = [
        "openrig-pre-migration-20261208T150000.000Z-before-105_step.sqlite",
        "openrig-pre-migration-20261208T160000.000Z-before-106_step.sqlite",
        "openrig-pre-migration-20261208T170000.000Z-before-107_step.sqlite",
        "openrig-pre-migration-20261208T180000.000Z-before-108_step.sqlite",
      ];
      for (const name of emptyNames) {
        fs.writeFileSync(path.join(backupDir, name), "", { mode: 0o600 });
      }

      // Take a 6th real backup with keep=5: must keep the 5 newest REAL backups (only realNames[0] pruned),
      // NEVER pruning realNames[1..4] to make room for the 4 empty files.
      const sixth = runPreMigrationBackup(
        {
          dbPath,
          appliedCount: 6,
          pendingNames: ["109_step.sql"],
          now: new Date("2026-12-08T19:00:00.000Z"),
          keep: 5,
        },
        port,
      );
      expect(sixth.status).toBe("created");
      if (sixth.status === "created") {
        expect(sixth.pruned).toEqual([realNames[0]]);
        expect(sixth.kept).toBe(5);
      }

      const realRemaining = fs
        .readdirSync(backupDir)
        .filter((n) => isManagedPreMigrationBackupFile(n) && fs.statSync(path.join(backupDir, n)).size > 0)
        .sort();
      expect(realRemaining).toHaveLength(5);
      for (const expectedReal of realNames.slice(1)) {
        expect(realRemaining).toContain(expectedReal);
      }
    } finally {
      db.close();
    }
  });

  it("F1 verification & creation mode: refuses schema-less/empty DB snapshot and creates backup 0600 from creation (without relying on post-hoc chmod)", () => {
    const dir = makeTempDir("vas2-f1-verify-mode-");
    // 1. Direct verification refuses 0-byte file, non-SQLite file, schema-less DB, and DB missing schema_migrations
    const zeroByteFile = path.join(dir, "zero.sqlite");
    fs.writeFileSync(zeroByteFile, "", { mode: 0o600 });
    expect(() => verifyPreMigrationBackupFile(zeroByteFile)).toThrow(/empty \(0 bytes\)/i);

    const garbageFile = path.join(dir, "garbage.sqlite");
    fs.writeFileSync(garbageFile, "not a sqlite database at all", { mode: 0o600 });
    expect(() => verifyPreMigrationBackupFile(garbageFile)).toThrow(/valid SQLite header/i);

    const noMigDbPath = path.join(dir, "no-mig.sqlite");
    const noMigDb = new Database(noMigDbPath);
    noMigDb.exec("CREATE TABLE dummy (id INTEGER PRIMARY KEY)");
    noMigDb.close();
    expect(() => verifyPreMigrationBackupFile(noMigDbPath)).toThrow(/missing schema_migrations table/i);

    const zeroRowsMigDbPath = path.join(dir, "zero-rows-mig.sqlite");
    const zeroRowsMigDb = new Database(zeroRowsMigDbPath);
    zeroRowsMigDb.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    zeroRowsMigDb.close();
    expect(() => verifyPreMigrationBackupFile(zeroRowsMigDbPath)).toThrow(/0 recorded rows in schema_migrations/i);

    // 2. Schema-less DB (zero tables) -> vacuumIntoAndVerify refuses and leaves no file behind
    const emptyDbPath = path.join(dir, "empty.sqlite");
    const emptyDb = new Database(emptyDbPath);
    try {
      const port = new SqliteMigrationBackupAdapter(emptyDb);
      const dest = path.join(dir, "should-not-exist.sqlite");
      expect(() => port.vacuumIntoAndVerify(dest)).toThrow(/empty schema/i);
      expect(fs.existsSync(dest)).toBe(false);
    } finally {
      emptyDb.close();
    }

    // 2. Real migrated DB: chmodSync spy proves file is already 0600 at creation before chmodSync runs
    const dbPath = path.join(dir, "openrig.sqlite");
    const db = createDb(dbPath);
    try {
      migrate(db, ALL_MIGRATIONS.slice(0, 1));
      const port = new SqliteMigrationBackupAdapter(db);
      const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
      port.ensurePrivateBackupDir(backupDir);
      const dest = path.join(backupDir, "openrig-pre-migration-20261208T200000.000Z-before-002_next.sqlite");

      const observedModesBeforeChmod: number[] = [];
      const origChmod = fs.chmodSync.bind(fs);
      vi.spyOn(fs, "chmodSync").mockImplementation((p, mode) => {
        if (String(p).includes("openrig-pre-migration-")) {
          observedModesBeforeChmod.push(fs.lstatSync(p).mode & 0o777);
        }
        origChmod(p, mode);
      });

      const res = port.vacuumIntoAndVerify(dest);
      expect(res.bytes).toBeGreaterThan(0);
      expect(fs.lstatSync(dest).mode & 0o777).toBe(0o600);
      expect(observedModesBeforeChmod.length).toBeGreaterThan(0);
      for (const m of observedModesBeforeChmod) {
        expect(m).toBe(0o600);
      }
    } finally {
      db.close();
    }
  });

  it("N1 (S2): foreign file planted concurrently at destPath survives both pre-link check and EEXIST linkSync race, while staging is cleaned up", () => {
    const dir = makeTempDir("vas2-n1-concurrent-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const db = createDb(dbPath);
    try {
      migrate(db, ALL_MIGRATIONS.slice(0, 1));
      const port = new SqliteMigrationBackupAdapter(db);
      const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);
      port.ensurePrivateBackupDir(backupDir);

      // Case 1: another writer creates destPath after VACUUM INTO completes, before pre-link lstat check.
      const dest1 = path.join(backupDir, "openrig-pre-migration-20261208T210000.000Z-before-002_n1a.sqlite");
      const origChmod = fs.chmodSync.bind(fs);
      let planted1 = false;
      const chmodSpy = vi.spyOn(fs, "chmodSync").mockImplementation((p, mode) => {
        origChmod(p, mode);
        if (!planted1 && String(p).includes(".tmp-")) {
          planted1 = true;
          fs.writeFileSync(dest1, "foreign-writer-payload-1", { mode: 0o600 });
        }
      });

      expect(() => port.vacuumIntoAndVerify(dest1)).toThrow(/appeared concurrently/i);
      chmodSpy.mockRestore();

      expect(fs.existsSync(dest1)).toBe(true);
      expect(fs.readFileSync(dest1, "utf8")).toBe("foreign-writer-payload-1");
      expect(fs.readdirSync(backupDir).filter((n) => n.includes(".tmp-"))).toEqual([]);

      // Case 2: atomic kernel race — another writer creates destPath between lstatOrNull and linkSync (EEXIST).
      const dest2 = path.join(backupDir, "openrig-pre-migration-20261208T210100.000Z-before-002_n1b.sqlite");
      const origLink = fs.linkSync.bind(fs);
      const linkSpy = vi.spyOn(fs, "linkSync").mockImplementation((existingPath, newPath) => {
        if (String(newPath) === dest2) {
          fs.writeFileSync(dest2, "foreign-writer-payload-2", { mode: 0o600 });
          origLink(existingPath, newPath); // triggers real kernel EEXIST
        }
        origLink(existingPath, newPath);
      });

      expect(() => port.vacuumIntoAndVerify(dest2)).toThrow(/EEXIST/i);
      linkSpy.mockRestore();

      expect(fs.existsSync(dest2)).toBe(true);
      expect(fs.readFileSync(dest2, "utf8")).toBe("foreign-writer-payload-2");
      expect(fs.readdirSync(backupDir).filter((n) => n.includes(".tmp-"))).toEqual([]);

      // Case 3: if unlinkSync(staging) throws AFTER our linkSync created dest3, our own dest3 IS rolled back.
      const dest3 = path.join(backupDir, "openrig-pre-migration-20261208T210200.000Z-before-002_n1c.sqlite");
      const origUnlink = fs.unlinkSync.bind(fs);
      let failFirstStagingUnlink = true;
      const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
        if (failFirstStagingUnlink && String(p).includes(".tmp-")) {
          failFirstStagingUnlink = false;
          throw new Error("simulated unlinkSync failure after linkSync");
        }
        origUnlink(p);
      });
      expect(() => port.vacuumIntoAndVerify(dest3)).toThrow(/simulated unlinkSync failure/i);
      unlinkSpy.mockRestore();
      expect(fs.existsSync(dest3)).toBe(false);
      expect(fs.readdirSync(backupDir).filter((n) => n.includes(".tmp-"))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("N2: startup sweeps stale staging files from dead PIDs while preserving live-PID staging, symlinks, non-matching files, and directories", async () => {
    const dir = makeTempDir("vas2-n2-staging-sweep-");
    const dbPath = path.join(dir, "openrig.sqlite");
    const backupDir = path.join(dir, PRE_MIGRATION_BACKUPS_FOLDER);

    // Seed a fully migrated DB (0 pending migrations) so sweep must run even on no_pending_migrations startup.
    const seedDb = createDb(dbPath);
    migrate(seedDb, ALL_MIGRATIONS);
    seedDb.close();

    // Obtain a guaranteed-dead PID by spawning and reaping a trivial child process.
    const exited = spawnSync(process.execPath, ["-e", ""]);
    const deadPid = exited.pid;
    expect(typeof deadPid === "number" && deadPid > 0).toBe(true);
    let deadIsAlive = true;
    try {
      process.kill(deadPid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") deadIsAlive = false;
    }
    expect(deadIsAlive).toBe(false);

    fs.mkdirSync(backupDir, { mode: 0o700 });
    const outsideTarget = path.join(dir, "outside-secret.txt");
    fs.writeFileSync(outsideTarget, "outside-must-survive", { mode: 0o600 });

    // 1. Stale regular staging file with dead PID -> MUST be swept.
    const staleStagingName = `.openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite.tmp-${String(deadPid)}-a1b2c3d4e5f6`;
    fs.writeFileSync(path.join(backupDir, staleStagingName), "stale-db-copy", { mode: 0o600 });

    // 2. Live regular staging file with alive PID (current process) -> MUST be kept.
    const liveStagingName = `.openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite.tmp-${String(process.pid)}-0123456789ab`;
    fs.writeFileSync(path.join(backupDir, liveStagingName), "live-db-copy", { mode: 0o600 });

    // 3. Symlink bearing exact stale staging filename with dead PID -> MUST be kept (and target untouched).
    const symlinkStagingName = `.openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite.tmp-${String(deadPid)}-fedcba987654`;
    fs.symlinkSync(outsideTarget, path.join(backupDir, symlinkStagingName));

    // 4. Non-matching filenames & directory matching pattern -> ALL MUST be kept.
    const keptNames = [
      "operator-note.txt",
      "openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite",
      `.other-file.sqlite.tmp-${String(deadPid)}-a1b2c3d4e5f6`,
      `.openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite.tmp-${String(deadPid)}-short`,
      `openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite.tmp-${String(deadPid)}-a1b2c3d4e5f6`,
    ];
    for (const name of keptNames) {
      fs.writeFileSync(path.join(backupDir, name), "keep-me", { mode: 0o600 });
    }
    const dirStagingName = `.openrig-pre-migration-20261208T154500.000Z-before-148_step.sqlite.tmp-${String(deadPid)}-112233445566`;
    fs.mkdirSync(path.join(backupDir, dirStagingName), { mode: 0o700 });

    const daemon = await createDaemon({ dbPath });
    try {
      expect(daemon.preMigrationBackup).toEqual({ status: "skipped", reason: "no_pending_migrations" });
      expect(fs.existsSync(path.join(backupDir, staleStagingName))).toBe(false);
      expect(fs.existsSync(path.join(backupDir, liveStagingName))).toBe(true);
      expect(fs.readFileSync(path.join(backupDir, liveStagingName), "utf8")).toBe("live-db-copy");
      expect(fs.lstatSync(path.join(backupDir, symlinkStagingName)).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("outside-must-survive");
      for (const name of keptNames) {
        expect(fs.existsSync(path.join(backupDir, name)), name).toBe(true);
      }
      expect(fs.lstatSync(path.join(backupDir, dirStagingName)).isDirectory()).toBe(true);

      // EPERM from process.kill(pid, 0) must be treated as alive (fail-closed), ESRCH as dead.
      const adapter = new SqliteMigrationBackupAdapter(daemon.db);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      });
      expect(adapter.isPidAlive(12345)).toBe(true);
      killSpy.mockImplementation(() => {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      });
      expect(adapter.isPidAlive(12345)).toBe(false);
      killSpy.mockRestore();
    } finally {
      daemon.db.close();
    }
  });
});

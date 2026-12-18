// @gate-subprocess-targets: packages/daemon/src/index.ts
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readlinkSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim } from "../src/adapters/sqlite-database-ownership.js";
import { spawnDaemonEntrypoint, type EntrypointDaemon } from "./helpers/daemon-entrypoint.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

it.skipIf(process.platform !== "linux")("logs the database claim boundary while a private daemon is waiting on the held lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "j4ax-owner-"));
  const instance = join(root, "instance");
  mkdirSync(instance, { mode: 0o700 });
  const dbPath = join(instance, "openrig.sqlite");
  // workspaces-ipzz: the in-process holder claims under a private identity root (the database is absent, so it takes the legacy lock the
  // child waits on); only the spawned real daemon uses the production root.
  const ownershipRoot = join(root, "owner-root");
  mkdirSync(ownershipRoot, { mode: 0o700 });
  const ownership = createDatabaseOwnershipClaim(() => Database, () => ownershipRoot)(dbPath, { waitMs: 0 });
  if (ownership.kind !== "owned") throw new Error(`private lock not held: ${ownership.kind}`);
  let spawned: EntrypointDaemon | undefined;
  const pending = spawnDaemonEntrypoint({ home: instance, readyTimeoutMs: 80_000, onSpawn: (daemon) => { spawned = daemon; } });
  // Attach a rejection handler immediately, including when a failed assertion terminates the child.
  const settled = pending.then((daemon) => ({ daemon, error: null }), (error: unknown) => ({ daemon: null, error }));
  const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
    const bound = waitBound(80_000);
    while (!predicate()) {
      if (spawned && (spawned.child.exitCode !== null || spawned.child.signalCode !== null)) {
        const result = await settled;
        throw new Error(`child exited while waiting for ${what}: ${String(result.error)} stdout=${spawned.stdout()} stderr=${spawned.stderr()}`);
      }
      if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound, spawned?.stderr() ?? "not spawned");
      await new Promise((done) => setTimeout(done, 25));
    }
  };
  try {
    await waitFor(() => {
      const pid = spawned?.child.pid;
      if (!pid) return false;
      const dir = `/proc/${String(pid)}/fd`;
      try { return readdirSync(dir).some((fd) => { try { return readlinkSync(join(dir, fd)) === `${dbPath}.owner`; } catch { return false; } }); } catch { return false; }
    }, "child to open its private ownership lock");
    await new Promise((done) => setTimeout(done, 100));
    expect(spawned?.child.exitCode).toBeNull();
    expect(spawned?.child.signalCode).toBeNull();
    const phasePositions = (text: string): string[] => [...text.matchAll(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[startup\] (.+)$/gm)].map((match) => {
      expect(Number.isFinite(Date.parse(match[1] ?? ""))).toBe(true);
      return match[2] ?? "";
    });
    const before = phasePositions(spawned?.stdout() ?? "");
    expect(before.indexOf("start begin")).toBeGreaterThanOrEqual(0);
    expect(before.indexOf("database ownership claim begin")).toBeGreaterThan(before.indexOf("start begin"));
    expect(spawned?.stdout()).not.toContain("database ownership claim complete");
    ownership.release();
    const result = await settled;
    if (result.error) {
      if (result.error instanceof Error) throw result.error;
      throw new Error("Daemon startup rejected with a non-Error value", { cause: result.error });
    }
    const after = phasePositions(result.daemon?.stdout() ?? "");
    expect(after.indexOf("database ownership claim begin")).toBeGreaterThanOrEqual(0);
    expect(after.indexOf("database ownership claim complete")).toBeGreaterThan(after.indexOf("database ownership claim begin"));
  } finally {
    ownership.release();
    const child = spawned?.child;
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await settled;
    rmSync(root, { recursive: true, force: true });
  }
}, 360_000);

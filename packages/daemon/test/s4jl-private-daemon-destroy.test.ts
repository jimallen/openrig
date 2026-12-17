import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemon } from "../src/startup.js";
import { buildDestroyPlan, createClaimDatabaseWithoutWaiting, executeDestroy, findOpenFileHoldersWithLsof, type DestroyDeps } from "../../cli/src/destroy-helpers.js";

describe("workspaces-s4jl: external database held by a private daemon", () => {
  it.each([true, false])("does not move or remove the running daemon database (backup=%s)", async (backup) => {
    // The repo setup creates this marker before importing product modules; fail before starting anything if isolation is absent.
    const fixtureHome = process.env["OPENRIG_HOME"];
    expect(fixtureHome && existsSync(join(fixtureHome, ".openrig-fixture"))).toBe(true);
    const root = mkdtempSync(join(tmpdir(), "s4jl-private-"));
    const otherHome = join(root, "other-home");
    const dbDir = join(root, "live");
    const dbPath = join(dbDir, "openrig.sqlite");
    mkdirSync(otherHome); mkdirSync(dbDir);
    const daemon = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null });
    try {
      expect(daemon.db.open).toBe(true);
      expect(daemon.db.prepare("SELECT count(*) AS n FROM queue_transition_wakes").get()).toEqual({ n: 0 });
      expect(existsSync(dbPath)).toBe(true);
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(() => Promise.resolve()), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => { return; }, exists: existsSync,
        renamePath: renameSync, removePath: (p) => { rmSync(p, { recursive: true, force: true }); },
        mkdirp: (p) => { mkdirSync(p, { recursive: true }); }, listManagedTmuxSessions: () => [],
        listManagedHcSeats: () => [], killHcSeat: () => Promise.resolve("killed" as const), sleep: () => Promise.resolve(), now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks")), findOpenFileHolders: findOpenFileHoldersWithLsof,
      };
      const plan = buildDestroyPlan("state", backup, { stateRoot: otherHome, dbPath, transcriptsPath: join(otherHome, "transcripts"), daemonHost: "", daemonPort: 0, noDaemon: "other home has no daemon" }, deps);
      expect(plan.targets.some((target) => target.kind === "db_file" && target.path === dbPath)).toBe(true);
      await executeDestroy(plan, deps);
      expect(daemon.db.open).toBe(true);
      expect(daemon.db.prepare("SELECT count(*) AS n FROM queue_transition_wakes").get()).toEqual({ n: 0 });
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      daemon.hcCoreWatch?.stop(); daemon.eventLoopMonitor.stop(); daemon.db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

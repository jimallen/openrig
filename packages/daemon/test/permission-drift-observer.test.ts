import { SqlitePermissionDriftFacts } from "../src/adapters/sqlite-permission-drift-facts.js";
import { chmodSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { observeClaudePermission, observeCodexSandbox } from "../src/domain/permission-drift.js";
import { ClaudePermissionModeCache, PermissionDriftObserver } from "../src/domain/permission-drift-observer.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { createNodePermissionDriftFs } from "../src/adapters/node-permission-drift-fs.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

describe("PermissionDriftObserver", () => {
  it("reads current-generation arguments without claiming native enforcement", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigs.createRig("observer-rig");
      const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/work/project" });
      sessions.registerClaimedSession(node.id, "dev-impl@observer-rig");
      const generation = must(sessions.currentOccupantTenure(node.id)).generationUuid;
      new SqliteAppliedLaunchObservations(db).recordGeneration(generation, observeClaudePermission("--permission-mode acceptEdits"));
      const readFile = vi.fn(() => ({ kind: "read" as const, value: JSON.stringify({ permissions: { defaultMode: "manual", allow: [], ask: [], deny: [] } }) }));
      const observer = new PermissionDriftObserver({
        facts: new SqlitePermissionDriftFacts(db),
        fs: {
          readFile,
          cwdReadable: () => true,
          commandAvailable: () => true,
          claudePermissionModes: () => ["acceptEdits", "manual"],
        },
        clock: { now: () => parseInstant("2026-08-08T00:00:00.000Z") },
      });

      expect(observer.diagnose(node.id)).toMatchObject({
        transport: { state: "healthy" },
        cwdRead: { state: "visible" },
        commandPath: { state: "available" },
        enforcement: { axis: "permission", state: "unknown", expected: "acceptEdits", effective: null },
        configuration: {
          comparison: "drift",
          expected: "acceptEdits",
          observed: { defaultMode: "manual" },
          sourcePath: "/work/project/.claude/settings.local.json",
        },
      });
      expect(readFile).toHaveBeenCalledWith("/work/project/.claude/settings.local.json");
    } finally {
      db.close();
    }
  });

  it("never blocks a request on a cold or slow Claude help process", async () => {
    let resolve!: (modes: string[] | null) => void;
    const cache = new ClaudePermissionModeCache(() => new Promise((done) => { resolve = done; }), nodeMonotonicClock);
    cache.warm();
    expect(cache.read()).toBeNull();
    resolve(["acceptEdits", "manual"]);
    await vi.waitFor(() => { expect(cache.read()).toEqual(["acceptEdits", "manual"]); });
  });

  it("refreshes harness vocabulary asynchronously after its cache expires", async () => {
    let now = 1;
    let modes = ["acceptEdits", "manual"];
    const load = vi.fn(() => Promise.resolve(modes));
    const cache = new ClaudePermissionModeCache(load, { nowMs: () => now }, 10);
    cache.warm();
    await vi.waitFor(() => { expect(cache.read()).toEqual(["acceptEdits", "manual"]); });

    modes = ["acceptEdits", "manual", "futureMode"];
    now = 12;
    expect(cache.read()).toEqual(["acceptEdits", "manual"]);
    await vi.waitFor(() => { expect(cache.read()).toEqual(["acceptEdits", "manual", "futureMode"]); });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("classifies a production accessSync EACCES as cwd denied", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigs.createRig("observer-eacces");
      const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/work/denied" });
      sessions.registerClaimedSession(node.id, "dev-impl@observer-eacces");
      const generation = must(sessions.currentOccupantTenure(node.id)).generationUuid;
      new SqliteAppliedLaunchObservations(db).recordGeneration(generation, observeCodexSandbox("-s workspace-write"));
      const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
      const observer = new PermissionDriftObserver({
        facts: new SqlitePermissionDriftFacts(db),
        fs: createNodePermissionDriftFs({
          env: {},
          accessSync: (path: string) => {
            if (path === "/work/denied") throw denied;
          },
        }),
        clock: systemClock,
      });

      expect(observer.diagnose(node.id)).toMatchObject({
        transport: { state: "healthy" },
        cwdRead: { state: "denied" },
        enforcement: { axis: "sandbox", state: "unknown", expected: "workspace-write", effective: null },
      });
    } finally {
      db.close();
    }
  });

  it("keeps a non-permission production access error at cwd unknown", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigs.createRig("observer-eio");
      const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/work/uncapturable" });
      sessions.registerClaimedSession(node.id, "dev-impl@observer-eio");
      const generation = must(sessions.currentOccupantTenure(node.id)).generationUuid;
      new SqliteAppliedLaunchObservations(db).recordGeneration(generation, observeCodexSandbox("-s workspace-write"));
      const observer = new PermissionDriftObserver({
        facts: new SqlitePermissionDriftFacts(db),
        fs: createNodePermissionDriftFs({
          env: {},
          accessSync: () => { throw Object.assign(new Error("I/O failure"), { code: "EIO" }); },
        }),
        clock: systemClock,
      });

      expect(observer.diagnose(node.id)).toMatchObject({
        transport: { state: "healthy" },
        cwdRead: { state: "unknown" },
        enforcement: { axis: "sandbox", state: "unknown", expected: "workspace-write", effective: null },
      });
    } finally {
      db.close();
    }
  });
});

describe("PermissionDriftObserver: the injected PATH is the one the command lookup reads", () => {
  /** A seat on `runtime`, observed with the given env and the real command lookup (no injected fs). */
  function commandPathFor(runtime: "claude-code" | "codex", command: string, makeEnv: (dir: string) => Record<string, string>, installed: boolean): string | undefined {
    const dir = mkdtempSync(join(tmpdir(), "drift-path-"));
    const db = createFullTestDb();
    try {
      if (installed) { writeFileSync(join(dir, command), "#!/bin/sh\n"); chmodSync(join(dir, command), 0o755); }
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const rig = rigs.createRig("observer-path");
      const node = rigs.addNode(rig.id, mintLogicalId("dev.impl"), { runtime, cwd: "/work/path" });
      sessions.registerClaimedSession(node.id, "dev-impl@observer-path");
      const generation = must(sessions.currentOccupantTenure(node.id)).generationUuid;
      new SqliteAppliedLaunchObservations(db).recordGeneration(generation, runtime === "codex" ? observeCodexSandbox("-s workspace-write") : observeClaudePermission("--permission-mode acceptEdits"));
      const observer = new PermissionDriftObserver({ facts: new SqlitePermissionDriftFacts(db), fs: createNodePermissionDriftFs({ env: makeEnv(dir), accessSync: () => undefined }), clock: systemClock });
      return observer.diagnose(node.id)?.commandPath.state;
    } finally {
      db.close();
      if (installed) unlinkSync(join(dir, command));
      rmdirSync(dir);
    }
  }
  it("a command found in a directory of the injected PATH is available", () => {
    expect(commandPathFor("codex", "codex", (dir) => ({ PATH: `/nonexistent-drift:${dir}` }), true)).toBe("available");
  });
  it("the same command with an empty injected PATH is missing, whatever the process PATH holds", () => {
    expect(commandPathFor("codex", "codex", () => ({ PATH: "" }), true)).toBe("missing");
  });
});

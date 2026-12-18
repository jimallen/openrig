import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { HcClient, HcUnavailableError } from "../src/adapters/hc-client.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";

/** The real client to the private core, except that the core cannot be reached for a kill while `failKill` is set. */
class KillFailingClient extends HcClient {
  failKill = false;
  override async call<T>(method: string, params: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<T> {
    if (this.failKill && method === "terminal.kill") throw new HcUnavailableError("fixture transport unavailable");
    return super.call<T>(method, params, options);
  }
}

describe.skipIf(!findHc())("hc failed-kill transcript continuity", () => {
  let scratch: HcScratch;
  let activeScratch: HcScratch | undefined;
  beforeAll(() => { activeScratch = startHcScratch(); scratch = activeScratch; vi.stubEnv("SHELL", "/bin/sh"); }, 60_000);
  afterAll(() => { vi.unstubAllEnvs(); activeScratch?.cleanup(); });

  it.each([true, false])("preserves capture only while the seat survives (kill fails=%s)", async (failure) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kill-capture-"));
    const sessionName = `worker@kill-fixture-${String(failure)}`;
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const client = new KillFailingClient(scratch.socketPath);
    const hc = new HcAdapter(client, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const rotator = new TranscriptRotator({ timers: nodeTimerPort });
    try {
      expect(await hc.createSession(sessionName, temp)).toEqual({ ok: true });
      const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const rig = rigRepo.createRig("kill-fixture");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"));
      const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
      forceSessionStatus(sessionRegistry, session.id, "running");
      const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
        snapshotRepo: new SqliteSnapshotRepository(db), checkpointStore: new SqliteCheckpointStore(db), continuityStates: new SqliteContinuityStates(db) });
      const orchestrator = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: hc, stopTranscriptRotation: (s) => { rotator.stop(s); } });
      const outputPath = path.join(temp, "transcript.log");
      rotator.startTranscriptRotation(nodeTranscriptFiles(), hc, sessionName, outputPath, { lines: 20, pollIntervalMs: 30 }, nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() }, c5MonotonicClock);
      const firstCapture = waitBound(5_000);
      while (rotator.getLastCaptureAt(sessionName) === undefined) {
        if (firstCapture.expired()) throw waitTimedOut("timed out waiting for the first transcript capture", firstCapture);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(fs.existsSync(outputPath)).toBe(true);
      const before = must(rotator.getLastCaptureAt(sessionName));
      client.failKill = failure;
      const result = await orchestrator.teardown(rig.id);
      expect(await hc.hasSession(sessionName)).toBe(failure);
      expect(sessionRegistry.getSessionsForRig(rig.id).find((entry) => entry.id === session.id)?.status).toBe(failure ? "running" : "exited");
      expect(result.sessionsKilled).toBe(failure ? 0 : 1);
      expect(rotator.getActiveCount()).toBe(failure ? 1 : 0);
      if (failure) {
        expect(result.errors.join("\n")).toContain("hc core unavailable");
        const laterCapture = waitBound(5_000);
        while ((rotator.getLastCaptureAt(sessionName) ?? 0) <= before) {
          if (laterCapture.expired()) {
            const lastCapture = rotator.getLastCaptureAt(sessionName);
            throw waitTimedOut("the surviving seat was not captured again after the failed kill", laterCapture, `last capture at ${fixtureNumberText(lastCapture)}, before ${String(before)}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } else {
        expect(result.errors).toEqual([]);
        expect(rotator.getLastCaptureAt(sessionName)).toBeUndefined();
      }
    } finally {
      rotator.stop(sessionName);
      client.failKill = false;
      await hc.killSession(sessionName).catch(() => undefined);
      db.close(); fs.rmSync(temp, { recursive: true, force: true });
    }
  }, 20_000 * MAX_LOAD_SCALE);
});

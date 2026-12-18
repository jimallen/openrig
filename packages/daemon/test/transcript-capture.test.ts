import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { sessionStopIntentSchema } from "../src/db/migrations/103_session_stop_intent.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { resumeRunningTranscriptCaptures } from "../src/domain/transcript-capture.js";
import { tmuxStub } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
describe("transcript capture boot recovery", () => {
  let db: Database.Database;
  let tmpDir: string;
  let rotator: TranscriptRotator;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      bindingsSessionsSchema,
      eventsSchema,
      snapshotsSchema,
      checkpointsSchema,
      resumeMetadataSchema,
      nodeSpecFieldsSchema,
      agentspecRebootSchema,
      externalCliAttachmentSchema,
      sessionStopIntentSchema,
    ]);
    tmpDir = mkdtempSync(join(tmpdir(), "transcript-capture-boot-"));
    rotator = new TranscriptRotator({ timers: nodeTimerPort });
  });

  afterEach(() => {
    rotator.stopAll();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("asks the injected target port and captures each returned target", async () => {
    const targets = { runningTranscriptCaptures: vi.fn(() => [{ rigName: "chosen", sessionName: mintSessionName("seat@chosen") }]) };
    const capture = vi.fn(() => Promise.resolve("captured\n"));
    const files = nodeTranscriptFiles();
    const write = vi.spyOn(files, "write");
    const store = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: { pid: 4321, now: () => 1000 }, loopYield: nodeLoopYield, files, transcriptsRoot: tmpDir, enabled: true, rotator });
    const count = await resumeRunningTranscriptCaptures(targets, tmuxStub({ capturePaneContent: capture }), store);
    await new Promise((resolve) => setImmediate(resolve));
    expect(targets.runningTranscriptCaptures).toHaveBeenCalledOnce();
    expect(count).toBe(1);
    expect(capture).toHaveBeenCalledWith("seat@chosen", 1000, { joinWrappedLines: true });
    expect(write).toHaveBeenCalledWith(`${store.getTranscriptPath("chosen", "seat@chosen")}.tmp.4321`, "captured\n", 0o600);
    expect(rotator.getLastCaptureAt("seat@chosen")).toBe(1000);
  });

  it("does not ask for targets without a terminal or with capture disabled", async () => {
    const targets = { runningTranscriptCaptures: vi.fn(() => []) };
    const enabled = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });
    const disabled = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: false, rotator });
    expect(await resumeRunningTranscriptCaptures(targets, null, enabled)).toBe(0);
    expect(await resumeRunningTranscriptCaptures(targets, tmuxStub({}), disabled)).toBe(0);
    expect(targets.runningTranscriptCaptures).not.toHaveBeenCalled();
  });

  it("reattaches capture for running tmux sessions after a daemon restart", async () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("restart-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const session = sessions.registerSession(node.id, mintSessionName("dev-impl@restart-rig"));
    forceSessionStatus(sessions, session.id, "running");
    seedSeatBinding(sessions, node.id, { tmuxSession: "dev-impl@restart-rig" });

    const capturePaneContent = vi.fn(() => Promise.resolve("recent claude work\n"));
    const module = await import("../src/domain/transcript-capture.js") as Record<string, unknown>;
    expect(typeof module["resumeRunningTranscriptCaptures"]).toBe("function");
    const resume = module["resumeRunningTranscriptCaptures"] as (
      records: SqliteSessionRecords,
      tmux: TmuxAdapter,
      store: TranscriptStore,
    ) => Promise<number>;

    const resumed = await resume(
      new SqliteSessionRecords(db),
      stubOf<TmuxAdapter>({ capturePaneContent }),
      new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, rotator }),
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(resumed).toBe(1);
    expect(capturePaneContent).toHaveBeenCalledWith("dev-impl@restart-rig", 1000, { joinWrappedLines: true });
  });
});

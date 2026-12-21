import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
// workspaces-pocg.10.5.6: rebindAndVerifyPaneIdentity records what it observed through the seat context's SeatWriter, by SeatId and with no node id,
// instead of writing the identity store itself. The other rebind tests run it over the real SQLite writer; these rows pin the PORT contract against
// a recording writer, so a rebind that wrote around the port (or leaked the persistence key through it) fails here and not only in a database read.
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import type { SeatWriteOutcome, SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { TerminalPane } from "../src/domain/seat-terminal.js";
import { nativeProcessListerOf } from "../src/domain/native-process-lineage.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const NOW = () => new Date("2026-11-25T09:00:00.000Z");
const DONE: SeatWriteOutcome = { kind: "done" };

function recordingWriter() {
  const verdicts: { id: unknown; verdict: SeatIdentity }[] = [];
  const bindings: { id: unknown; binding: Parameters<SeatWriter["bindTo"]>[1] }[] = [];
  const unused = () => { throw new Error("the pane check uses only bindTo and recordIdentityVerdict"); };
  const writer: SeatWriter = {
    launchFreshSession: unused, supersedeForFreshLaunch: unused, reconcileClaimedSeat: unused, recordStop: unused, recordDetached: unused, supersedeCurrent: unused, markStartup: unused,
    registerOccupant: unused, detachSessionRow: unused, stopSessionRow: unused, restoreSessionRow: unused, restoreDuplicateAfterFailedKill: unused,
    bindTo: (id, binding) => { bindings.push({ id, binding }); return DONE; },
    clearBinding: unused, replaceBinding: unused, rollbackLaunchAttempt: unused,
    // workspaces-pocg.9.25b2: the lifecycle commands, unused here.
    changeModel: unused, changeClaudeHome: unused, changeCodeMode: unused, changeEnvPassthrough: unused, changeEffort: unused, changeMcpServer: unused, applyDeclaredFields: unused, selectPermissions: unused, recordOlderSessionEnds: unused, cleanStaleOccupants: unused, recordFreshLaunch: unused, recordManagedStop: unused, recordFailedFreshLaunch: unused, recordSpecLaunchConfig: unused,
    recordIdentityVerdict: (id, verdict) => { verdicts.push({ id, verdict }); return DONE; },
    recordIdentityMismatch: unused, keepIdentityVerdictsOnly: unused,
  };
  return { writer, verdicts, bindings };
}

describe("rebindAndVerifyPaneIdentity writes through the SeatWriter port", () => {
  const databases: Database.Database[] = [];
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });

  function fixture(paneIds: string[]) {
    const panes: TerminalPane[] = paneIds.map((id, index) => ({ id, index, cwd: "/tmp", width: 80, height: 24, active: index === 0 }));
    const db = createFullTestDb(); databases.push(db);
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = repo.createRig("port-rig"), name = "worker@port-rig";
    const node = repo.addNode(rig.id, mintLogicalId("dev.worker"), { role: "worker", runtime: "claude-code" });
    registry.registerSession(node.id, mintSessionName(name));
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%7" });
    const tmux = {
      listPanes: vi.fn(() => Promise.resolve(panes)),
      getPanePid: vi.fn(() => Promise.resolve(4242)), getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    };
    const w = recordingWriter();
    const run = () => rebindAndVerifyPaneIdentity({
      seatWriter: w.writer, seat: seatId(rig.id, mintLogicalId("dev.worker")), rotationStore: new SqliteSeatRotationStore(db), sessionRecords: registry.sessionRecords, tmux, nodeId: node.id,
      sessionName: name, runtime: "claude-code", clock: { now: () => c1InstantOf((NOW)()) }, listProcesses: nativeProcessListerOf(createNodeProcessTable()),
    });
    return { db, node, rigId: rig.id, run, ...w };
  }

  it("records a pane that is not exactly one under the SeatId, once, and writes no identity row itself", async () => {
    const f = fixture([]);
    const result = await f.run();
    expect(result.ok).toBe(false);
    expect(f.verdicts).toHaveLength(1);
    expect(must(f.verdicts[0]).id).toEqual(seatId(f.rigId, mintLogicalId("dev.worker")));
    expect(must(f.verdicts[0]).verdict).toMatchObject({ evidenceSource: "tmux_session", sessionName: "worker@port-rig", observedAt: "2026-11-25T09:00:00.000Z" });
    expect(f.bindings).toEqual([]);
    expect(new SqliteSeatReader(f.db).identityForNode(f.node.id)).toBeNull();
  });

  it("records the final verdict of a resolved pane through the port too, and hands it no node id", async () => {
    const f = fixture(["%7"]);
    await f.run();
    expect(f.bindings).toHaveLength(1);
    expect(must(f.bindings[0]).id).toEqual(seatId(f.rigId, mintLogicalId("dev.worker")));
    expect(Object.keys(must(f.bindings[0]).binding)).not.toContain("nodeId");
    expect(JSON.stringify(f.bindings)).not.toContain(f.node.id);
    expect(f.verdicts.length).toBeGreaterThanOrEqual(1);
    const last = must(f.verdicts[f.verdicts.length - 1]);
    expect(last.id).toEqual(seatId(f.rigId, mintLogicalId("dev.worker")));
    for (const v of f.verdicts) expect(Object.keys(v.verdict)).not.toContain("nodeId");
    expect(JSON.stringify(f.verdicts)).not.toContain(f.node.id);
    expect(new SqliteSeatReader(f.db).identityForNode(f.node.id)).toBeNull();
  });
});

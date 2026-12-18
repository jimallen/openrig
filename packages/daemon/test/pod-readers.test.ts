import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
// workspaces-4p5j: the domain's pod readers (SnapshotCapture, WhoamiService) read pods through the PodRepository port, and a Pod's
// createdAt is the stored text, minted as TimeText by the adapter. A snapshot keeps the pods in the order the store recorded them
// (SQLite rowid), which is the order the domain's own SQL read them in before this unit; it is neither createdAt order nor id order.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import type { PodRepository } from "../src/domain/pod-repository.js";
import type { Pod } from "../src/domain/types.js";
import type { RigId } from "../src/domain/rig-id.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { usableSnapshotData } from "./helpers/usable-snapshot.js";

/** A fake of the port that answers only what a row names; any other call is a defect of the reader under test. */
function portOf(db: Database.Database, over: Partial<PodRepository>): PodRepository {
  const unexpected = (name: string) => (): never => { throw new Error(`unexpected PodRepository.${name}`); };
  const port: PodRepository = {
    createPod: unexpected("createPod"),
    getPod: unexpected("getPod"),
    getPodByNamespace: unexpected("getPodByNamespace"),
    getPodsForRig: unexpected("getPodsForRig"),
    getPodsForRigInRecordOrder: unexpected("getPodsForRigInRecordOrder"),
    deletePod: unexpected("deletePod"),
    ...over,
  };
  bindSqliteConnection(port, db);
  return port;
}

/** Three pods recorded in the order c, a, b. Their ids sort a, b, c and their stored times sort b, c, a, so each of the three
 *  orders is distinct and only the record order gives c, a, b. */
function recordThreePods(db: Database.Database, rigId: RigId): void {
  const insert = db.prepare("INSERT INTO pods (id, rig_id, namespace, label, created_at) VALUES (?, ?, ?, ?, ?)");
  insert.run("pod-c", rigId, "c", "C", "2031-03-04 05:06:08");
  insert.run("pod-a", rigId, "a", "A", "2031-03-04 05:06:09");
  insert.run("pod-b", rigId, "b", "B", "2031-03-04 05:06:07");
}

describe("SqlitePodRepository.getPodsForRigInRecordOrder (workspaces-4p5j)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("returns a rig's pods in the order the store recorded them, not by id or createdAt, with the stored text verbatim", () => {
    const rig = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("record-order");
    const other = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("other-rig");
    recordThreePods(db, rig.id);
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-other", other.id, "o", "O");
    const pods = new SqlitePodRepository(db).getPodsForRigInRecordOrder(rig.id);
    expect(pods.map((pod) => [pod.id, pod.createdAt])).toEqual([
      ["pod-c", "2031-03-04 05:06:08"],
      ["pod-a", "2031-03-04 05:06:09"],
      ["pod-b", "2031-03-04 05:06:07"],
    ]);
  });
});

describe("SnapshotCapture reads pods through the port (workspaces-4p5j)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); });
  afterEach(() => { db.close(); });

  function captureWith(podRepo: PodRepository): SnapshotCapture {
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    return new SnapshotCapture({
      db, composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)),
      snapshotRepo: new SqliteSnapshotRepository(db), checkpointStore: new SqliteCheckpointStore(db),
      continuityStates: new SqliteContinuityStates(db), podRepo,
    });
  }

  it("a snapshot keeps the pods in record order, each field as stored, and the stored snapshot reads back the same", () => {
    const rig = rigRepo.createRig("snap-order");
    recordThreePods(db, rig.id);
    db.prepare("UPDATE pods SET summary = ?, continuity_policy_json = ? WHERE id = ?").run("the summary", "{\"k\":1}", "pod-a");
    const snapshot = captureWith(new SqlitePodRepository(db)).captureSnapshot(rig.id, "manual");
    const expected = [
      { id: "pod-c", rigId: rig.id, namespace: "c", label: "C", summary: null, continuityPolicyJson: null, createdAt: "2031-03-04 05:06:08" },
      { id: "pod-a", rigId: rig.id, namespace: "a", label: "A", summary: "the summary", continuityPolicyJson: "{\"k\":1}", createdAt: "2031-03-04 05:06:09" },
      { id: "pod-b", rigId: rig.id, namespace: "b", label: "B", summary: null, continuityPolicyJson: null, createdAt: "2031-03-04 05:06:07" },
    ];
    expect(JSON.stringify(snapshot.data.pods)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(usableSnapshotData(new SqliteSnapshotRepository(db).getSnapshot(snapshot.id)).pods)).toBe(JSON.stringify(expected));
  });

  it("the pods a snapshot captures are the ones the port answers for the rig", () => {
    const rig = rigRepo.createRig("snap-port");
    const fromPort: Pod = { id: "pod-port", rigId: rig.id, namespace: "p", label: "From the port", summary: null, continuityPolicyJson: null, createdAt: timeTextOf("2031-01-02 03:04:05") };
    const asked: RigId[] = [];
    const podRepo = portOf(db, { getPodsForRigInRecordOrder: (rigId) => { asked.push(rigId); return [fromPort]; } });
    expect(captureWith(podRepo).captureSnapshot(rig.id, "manual").data.pods).toEqual([fromPort]);
    expect(asked).toEqual([rig.id]);
  });
});

describe("WhoamiService reads pods through the port (workspaces-4p5j)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("the identity's pod label and namespace and each peer's pod namespace come from the port", () => {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("who-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-dev", rig.id, "dev", "Development");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-qa", rig.id, "qa", "Quality");
    const me = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-dev" });
    rigRepo.addNode(rig.id, mintLogicalId("qa.check"), { runtime: "codex", podId: "pod-qa" });
    const session = sessionRegistry.registerSession(me.id, mintSessionName("dev-impl@who-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");

    const asked: string[] = [];
    const answers: Record<string, Pod> = {
      "pod-dev": { id: "pod-dev", rigId: rig.id, namespace: "port-dev", label: "Dev from the port", summary: null, continuityPolicyJson: null, createdAt: timeTextOf("2031-01-02 03:04:05") },
      "pod-qa": { id: "pod-qa", rigId: rig.id, namespace: "port-qa", label: "QA from the port", summary: null, continuityPolicyJson: null, createdAt: timeTextOf("2031-01-02 03:04:05") },
    };
    const podRepo = portOf(db, { getPod: (podId) => { asked.push(podId); return answers[podId] ?? null; } });
    const svc = new WhoamiService({
      sessionNames: new SqliteSessionNameLookup(db), env: {}, records: new SqliteWhoamiRecords(db), rigRepo, sessionRegistry,
      transcriptStore: new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/transcripts", enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) }),
      seatReader: new SqliteSeatReader(db), podRepo,
    });
    const result = svc.resolve({ nodeId: me.id });
    expect(result?.identity.podLabel).toBe("Dev from the port");
    expect(result?.identity.podNamespace).toBe("port-dev");
    expect(result?.peers.map((peer) => peer.podNamespace)).toEqual(["port-qa"]);
    expect([...asked].sort()).toEqual(["pod-dev", "pod-qa"]);
  });
});

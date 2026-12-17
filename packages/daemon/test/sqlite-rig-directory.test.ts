// workspaces-pocg.9 U12d-2: the RigDirectory port and its SQLite adapter, the four topology reads the rig lifecycle service used to answer with SQL
// over its own handle. One table of rows over the real adapter, each answering one question: what it matches, in which order, and what it never
// reaches (another rig's seat or pod). The lifecycle service's own tests (remove, shrink, release) drive the same reads through the service.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { RigId } from "../src/domain/rig-id.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
function fresh() {
  const db = createFullTestDb();
  opened.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  return { db, rigRepo, registry: new SessionRegistry(new SqliteSessionRecords(db)), pods: new SqlitePodRepository(db), directory: new SqliteRigDirectory(db) };
}
afterEach(() => { while (opened.length) must(opened.pop()).close(); });

const seat = (rigRepo: RigRepository, rigId: RigId, logicalId: string, podId?: string) =>
  rigRepo.addNode(rigId, mintLogicalId(logicalId), { role: "worker", runtime: "codex", cwd: "/tmp", ...(podId ? { podId } : {}) });

describe("RigDirectory over SQLite: resolveSeat", () => {
  it("names a seat by its node id, then by its logical id, and answers null for a reference that names neither", () => {
    const { rigRepo, directory } = fresh();
    const rig = rigRepo.createRig("d1-rig");
    const a = seat(rigRepo, rig.id, "dev.alpha");
    expect(directory.resolveSeat(rig.id, a.id)).toMatchObject({ nodeId: a.id, rigId: rig.id, logicalId: "dev.alpha", podId: null, latestSessionId: null, tmuxSession: null });
    expect(directory.resolveSeat(rig.id, "dev.alpha")?.nodeId).toBe(a.id);
    expect(directory.resolveSeat(rig.id, "dev.nobody")).toBeNull();
  });

  it("a node id wins over a logical id: where one seat's logical id is another seat's node id, the reference names the seat that HAS that node id (G1)", () => {
    const { rigRepo, directory } = fresh();
    const rig = rigRepo.createRig("d1b-rig");
    const holder = seat(rigRepo, rig.id, "dev.alpha");
    // A second seat whose LOGICAL id is the first seat's NODE id: the reference below matches both columns.
    const lookalike = seat(rigRepo, rig.id, holder.id);
    expect(lookalike.id).not.toBe(holder.id);
    expect(directory.resolveSeat(rig.id, holder.id)?.nodeId).toBe(holder.id);
    expect(directory.resolveSeat(rig.id, holder.id)?.logicalId).toBe("dev.alpha");
    expect(directory.resolveSeat(rig.id, lookalike.id)?.nodeId).toBe(lookalike.id);
  });

  it("never reaches another rig's seat, by id or by logical id", () => {
    const { rigRepo, directory } = fresh();
    const one = rigRepo.createRig("d2-one");
    const two = rigRepo.createRig("d2-two");
    const inTwo = seat(rigRepo, two.id, "dev.alpha");
    expect(directory.resolveSeat(one.id, inTwo.id)).toBeNull();
    expect(directory.resolveSeat(one.id, "dev.alpha")).toBeNull();
    expect(directory.resolveSeat(two.id, "dev.alpha")?.nodeId).toBe(inTwo.id);
  });

  it("carries the seat's NEWEST session (name, id, status, origin), not an older row", () => {
    const { rigRepo, registry, directory } = fresh();
    const rig = rigRepo.createRig("d3-rig");
    const a = seat(rigRepo, rig.id, "dev.alpha");
    registry.registerSession(a.id, mintSessionName("old@d3-rig"));
    const newer = registry.registerSession(a.id, mintSessionName("new@d3-rig"));
    const row = must(directory.resolveSeat(rig.id, "dev.alpha"));
    expect(row).toMatchObject({ latestSessionId: newer.id, latestSessionName: "new@d3-rig", latestSessionStatus: newer.status, latestSessionOrigin: newer.origin });
  });

  it("carries the pod the seat belongs to", () => {
    const { rigRepo, pods, directory } = fresh();
    const rig = rigRepo.createRig("d4-rig");
    const pod = pods.createPod(rig.id, "dev", "Dev");
    const a = seat(rigRepo, rig.id, "dev.alpha", pod.id);
    expect(directory.resolveSeat(rig.id, a.id)?.podId).toBe(pod.id);
  });
});

describe("RigDirectory over SQLite: resolvePod", () => {
  it("names a pod by its id, then by its namespace; null for neither; never another rig's pod", () => {
    const { rigRepo, pods, directory } = fresh();
    const one = rigRepo.createRig("p1-one");
    const two = rigRepo.createRig("p1-two");
    const pod = pods.createPod(one.id, "dev", "Dev");
    const other = pods.createPod(two.id, "ops", "Ops");
    expect(directory.resolvePod(one.id, pod.id)).toEqual({ id: pod.id, namespace: "dev" });
    expect(directory.resolvePod(one.id, "dev")).toEqual({ id: pod.id, namespace: "dev" });
    expect(directory.resolvePod(one.id, "nope")).toBeNull();
    expect(directory.resolvePod(one.id, other.id)).toBeNull();
    expect(directory.resolvePod(one.id, "ops")).toBeNull();
  });
});

describe("RigDirectory over SQLite: podMembers", () => {
  it("lists one pod's seats by logical id with each seat's newest session, and none from another pod or rig", () => {
    const { rigRepo, registry, pods, directory } = fresh();
    const rig = rigRepo.createRig("m1-rig");
    const dev = pods.createPod(rig.id, "dev", "Dev");
    const ops = pods.createPod(rig.id, "ops", "Ops");
    const b = seat(rigRepo, rig.id, "dev.beta", dev.id);
    const a = seat(rigRepo, rig.id, "dev.alpha", dev.id);
    seat(rigRepo, rig.id, "ops.gamma", ops.id);
    seat(rigRepo, rig.id, "loose.delta");
    registry.registerSession(a.id, mintSessionName("alpha-old@m1-rig"));
    const alphaNew = registry.registerSession(a.id, mintSessionName("alpha-new@m1-rig"));
    const members = directory.podMembers(rig.id, dev.id);
    expect(members.map((m) => m.logicalId)).toEqual(["dev.alpha", "dev.beta"]);
    expect(members[0]).toEqual({ id: a.id, logicalId: "dev.alpha", latestSessionName: "alpha-new@m1-rig", latestSessionId: alphaNew.id });
    expect(members[1]).toEqual({ id: b.id, logicalId: "dev.beta", latestSessionName: null, latestSessionId: null });
    const elsewhere = rigRepo.createRig("m1-other");
    expect(directory.podMembers(elsewhere.id, dev.id)).toEqual([]);
  });
});

describe("RigDirectory over SQLite: releaseRows", () => {
  it("lists every seat of the rig by logical id with its newest session's origin; a seat with no session carries nulls; another rig's seats are absent", () => {
    const { rigRepo, registry, directory } = fresh();
    const rig = rigRepo.createRig("r1-rig");
    const other = rigRepo.createRig("r1-other");
    const b = seat(rigRepo, rig.id, "dev.beta");
    const a = seat(rigRepo, rig.id, "dev.alpha");
    seat(rigRepo, other.id, "dev.zeta");
    registry.registerSession(a.id, mintSessionName("alpha-old@r1-rig"));
    const claimed = registry.registerClaimedSession(a.id, mintSessionName("alpha-claimed@r1-rig"));
    const rows = directory.releaseRows(rig.id);
    expect(rows.map((r) => r.logicalId)).toEqual(["dev.alpha", "dev.beta"]);
    expect(rows[0]).toEqual({ nodeId: a.id, logicalId: "dev.alpha", sessionId: claimed.id, sessionName: "alpha-claimed@r1-rig", sessionOrigin: "claimed" });
    expect(rows[1]).toEqual({ nodeId: b.id, logicalId: "dev.beta", sessionId: null, sessionName: null, sessionOrigin: null });
  });
});

describe("RigDirectory: wiring (U12d-2)", () => {
  it("the composition root builds ONE directory over the same db as the lifecycle service and hands it in (pinned as text: nothing boots the whole daemon here)", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toMatch(/composeRigLifecycleService\(composedRigRepo, \{\s*db, [^}]*rigDirectory: new SqliteRigDirectory\(db\)/);
    const composer = readFileSync(new URL("../src/adapters/sqlite-lifecycle-b-composition.ts", import.meta.url), "utf8");
    expect(composer).toMatch(/new RigLifecycleService\(\{[^}]*rigDirectory: deps\.rigDirectory/);
  });

  it("the lifecycle service holds no SQL for the four questions it hands the directory", () => {
    const source = readFileSync(new URL("../src/domain/rig-lifecycle-service.ts", import.meta.url), "utf8");
    for (const fragment of ["FROM pods", "n.pod_id = ?", "n.logical_id = ?", "ORDER BY n.logical_id"]) expect(source, fragment).not.toContain(fragment);
  });
});

// workspaces-yn3o.2: RigRepository is a domain class holding its policy; its SQL sits behind the RigRepositoryRecords port
// (SqliteRigRepositoryRecords at the edge). These rows drive the domain core through an in-memory fake of that port, with no
// database: the same-rig pod guard, the fail-loud reads of stored seat declarations, the active-occupant rule that makes a snapshot
// usable, the services-record write, and identity minting. The SQL itself keeps its rows in rig-repository.test.ts and the suites
// that build the repository over a real connection.
import { describe, expect, it } from "vitest";
import { RigRepository, usableSnapshotOrNull } from "../src/domain/rig-repository.js";
import type { RigRepositoryRecords, ServicesRecordWrite } from "../src/domain/rig-repository-records.js";
import type { Snapshot, SnapshotData } from "../src/domain/snapshot-repository.js";
import type { RigServicesRecord } from "../src/domain/rig-services-types.js";
import type { Rig, Session } from "../src/domain/types.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

function partial<T>(members: Partial<T>): T {
  return members as T;
}

const RIG = mintRigId("rig-a");
const OTHER = mintRigId("rig-b");
const NODE = mintNodeId("node-1");

interface Calls { insertNode: number; upserts: { rigId: RigId; record: ServicesRecordWrite }[]; insertRig: { id: RigId; name: string; installRoot?: string | undefined }[] }

function fake(over: Partial<RigRepositoryRecords> = {}): { records: RigRepositoryRecords; calls: Calls } {
  const calls: Calls = { insertNode: 0, upserts: [], insertRig: [] };
  const records = partial<RigRepositoryRecords>({
    insertRig: (id, name, installRoot) => { calls.insertRig.push({ id, name, installRoot }); return partial<Rig>({ id, name }); },
    insertNode: () => { calls.insertNode++; },
    canStore: () => true,
    rigExists: () => true,
    getServicesRecord: () => null,
    upsertServicesRecord: (rigId, record) => { calls.upserts.push({ rigId, record }); return partial<RigServicesRecord>({ rigId, projectName: record.projectName }); },
    ...over,
  });
  return { records, calls };
}

function snapshotWith(sessions: { nodeId: string; resumeToken: string | null }[]): Snapshot {
  return partial<Snapshot>({
    id: "snap-1",
    rigId: RIG,
    data: partial<SnapshotData>({
      sessions: sessions.map((s, i) => partial<Session>({ id: `sess-${String(i)}`, nodeId: mintNodeId(s.nodeId), resumeToken: s.resumeToken, status: "detached", origin: "launched" })),
    }),
  });
}

describe("RigRepository's policy over an in-memory RigRepositoryRecords (workspaces-yn3o.2)", () => {
  it("createRig mints the rig id in the domain, hands it to the port, and tells the creation hook", () => {
    const { records, calls } = fake();
    const repo = new RigRepository(records);
    const seen: Rig[] = [];
    repo.onRigCreated = (rig) => { seen.push(rig); };
    const rig = repo.createRig("alpha", "/install/root");
    expect(calls.insertRig).toHaveLength(1);
    expect(must(calls.insertRig[0]).name).toBe("alpha");
    expect(must(calls.insertRig[0]).installRoot).toBe("/install/root");
    expect(String(must(calls.insertRig[0]).id)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(rig.id).toBe(must(calls.insertRig[0]).id);
    expect(seen).toEqual([rig]);
  });

  it("addNode refuses a pod the port does not know, and writes nothing", () => {
    const { records, calls } = fake({ podRigOf: () => null });
    expect(() => new RigRepository(records).addNode(RIG, mintLogicalId("seat"), { podId: "pod-x" })).toThrow("Pod not found: pod-x");
    expect(calls.insertNode).toBe(0);
  });

  it("addNode refuses a pod that belongs to another rig, and writes nothing", () => {
    const { records, calls } = fake({ podRigOf: () => OTHER });
    expect(() => new RigRepository(records).addNode(RIG, mintLogicalId("seat"), { podId: "pod-x" })).toThrow("Pod belongs to a different rig");
    expect(calls.insertNode).toBe(0);
  });

  it("addNode fails loud when the store cannot hold a declared ask_in_modal", () => {
    const { records } = fake({ podRigOf: () => RIG, canStore: (declaration) => declaration !== "askInModal", storeAskInModal: () => undefined });
    expect(() => new RigRepository(records).addNode(RIG, mintLogicalId("seat"), { podId: "pod-a", askInModal: true }))
      .toThrow("nodes.ask_in_modal is missing (migration 131 has not run)");
  });

  it("getNodeModelOverrides reads nothing the store cannot hold, and fails loud on a stored value that does not decode", () => {
    expect(new RigRepository(fake({ canStore: () => false, storedModelOverrides: () => ({ kind: "decoded", value: {} }) }).records).getNodeModelOverrides(NODE)).toBeUndefined();
    expect(new RigRepository(fake({ storedModelOverrides: () => ({ kind: "absent" }) }).records).getNodeModelOverrides(NODE)).toBeUndefined();
    expect(() => new RigRepository(fake({ storedModelOverrides: () => ({ kind: "undecodable" }) }).records).getNodeModelOverrides(NODE))
      .toThrow(`nodes.model_overrides for node ${NODE} is not JSON`);
    expect(() => new RigRepository(fake({ storedModelOverrides: () => ({ kind: "decoded", value: { nope: 1 } }) }).records).getNodeModelOverrides(NODE))
      .toThrow(`nodes.model_overrides for node ${NODE} is not valid`);
  });

  it("getNodeLinkOperatorModels reads absent as not declared and fails loud on a damaged flag", () => {
    expect(new RigRepository(fake({ storedLinkOperatorModels: () => "absent" }).records).getNodeLinkOperatorModels(NODE)).toBe(false);
    expect(new RigRepository(fake({ storedLinkOperatorModels: () => "declared" }).records).getNodeLinkOperatorModels(NODE)).toBe(true);
    expect(() => new RigRepository(fake({ storedLinkOperatorModels: () => "damaged" }).records).getNodeLinkOperatorModels(NODE))
      .toThrow(`nodes.pi_link_operator_models for node ${NODE} is not 1`);
  });

  it("getNodeEnvPassthrough fails closed on a value that does not decode or is not a list, and keeps only names the runner takes", () => {
    expect(new RigRepository(fake({ storedEnvPassthrough: () => ({ kind: "undecodable" }) }).records).getNodeEnvPassthrough(NODE)).toEqual([]);
    expect(new RigRepository(fake({ storedEnvPassthrough: () => ({ kind: "decoded", value: "A" }) }).records).getNodeEnvPassthrough(NODE)).toEqual([]);
    expect(new RigRepository(fake({ storedEnvPassthrough: () => ({ kind: "decoded", value: ["MY_VAR", 7] }) }).records).getNodeEnvPassthrough(NODE)).toEqual(["MY_VAR"]);
  });

  it("findLatestUsableSnapshot applies the active-occupant token rule to what the port returns", () => {
    const withToken = snapshotWith([{ nodeId: "n1", resumeToken: "tok-1" }]);
    const without = snapshotWith([{ nodeId: "n1", resumeToken: null }]);
    expect(new RigRepository(fake({ latestSnapshotOf: () => withToken }).records).findLatestUsableSnapshot(RIG)).toBe(withToken);
    expect(new RigRepository(fake({ latestSnapshotOf: () => without }).records).findLatestUsableSnapshot(RIG)).toBeNull();
    expect(new RigRepository(fake({ latestSnapshotOf: () => null }).records).findLatestUsableSnapshot(RIG)).toBeNull();
    expect(usableSnapshotOrNull(snapshotWith([{ nodeId: "n1", resumeToken: "" }]))).toBeNull();
  });

  it("setServicesRecord refuses an unknown rig before writing", () => {
    const { records, calls } = fake({ rigExists: () => false });
    expect(() => new RigRepository(records).setServicesRecord(RIG, { kind: "compose", specJson: "{}", rigRoot: "/r", composeFile: "c.yaml" }))
      .toThrow(`Rig not found: ${RIG}`);
    expect(calls.upserts).toHaveLength(0);
  });

  it("setServicesRecord resolves the compose file against the rig root and keeps the stored project name", () => {
    const { records, calls } = fake({ getServicesRecord: () => partial<RigServicesRecord>({ projectName: "kept-name" }) });
    new RigRepository(records).setServicesRecord(RIG, { kind: "compose", specJson: "{}", rigRoot: "/rig/root", composeFile: "svc/c.yaml" });
    expect(calls.upserts).toEqual([{ rigId: RIG, record: { kind: "compose", specJson: "{}", rigRoot: "/rig/root", composeFile: "/rig/root/svc/c.yaml", projectName: "kept-name", latestReceiptJson: null } }]);
  });

  it("setServicesRecord fails loud when the port persists nothing", () => {
    const { records } = fake({ upsertServicesRecord: () => null });
    expect(() => new RigRepository(records).setServicesRecord(RIG, { kind: "compose", specJson: "{}", rigRoot: "/r", composeFile: "c.yaml", projectName: "p" }))
      .toThrow(`Failed to persist services record for rig ${RIG}`);
  });

  it("workspaces-985z: RigRepository exposes no database connection-identity methods", () => {
    const repo = new RigRepository(fake().records);
    expect("sharesConnectionWith" in repo).toBe(false);
    expect("isConnectionSharedBy" in repo).toBe(false);
  });
});

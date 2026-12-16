import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { PodRepository } from "../src/domain/pod-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { must } from "./helpers/must.js";

describe("PodRepository + RigRepository evolution (AS-T08a)", () => {
  let db: Database.Database;
  let composedRigRepo: ComposedRigRepository;
  let rigRepo: RigRepository;
  let podRepo: PodRepository;

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    podRepo = new SqlitePodRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  // T1: pod record persists and loads correctly
  it("pod record persists and loads correctly", () => {
    const rig = rigRepo.createRig("test-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Development", {
      summary: "Dev pod",
      continuityPolicyJson: JSON.stringify({ enabled: true, sync_triggers: ["manual"] }),
    });

    expect(pod.id).toBeDefined();
    expect(pod.rigId).toBe(rig.id);
    expect(pod.namespace).toBe("dev");
    expect(pod.label).toBe("Development");
    expect(pod.summary).toBe("Dev pod");
    expect(pod.continuityPolicyJson).toContain("enabled");
    expect(pod.createdAt).toBeDefined();

    // Round-trip via getPod
    const loaded = podRepo.getPod(pod.id);
    expect(loaded).not.toBeNull();
    expect(must(loaded).namespace).toBe("dev");
    expect(must(loaded).label).toBe("Development");
    expect(must(loaded).summary).toBe("Dev pod");

    // getPodsForRig
    const pods = podRepo.getPodsForRig(rig.id);
    expect(pods).toHaveLength(1);
    expect(must(pods[0]).id).toBe(pod.id);
  });

  // T2: node creation persists agent_ref, profile, and pod_id
  it("node creation persists agent_ref, profile, and pod_id", () => {
    const rig = rigRepo.createRig("test-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Dev");

    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), {
      runtime: "claude-code",
      podId: pod.id,
      agentRef: "local:agents/implementer",
      profile: "tdd",
      label: "Implementer",
    });

    expect(node.podId).toBe(pod.id);
    expect(node.agentRef).toBe("local:agents/implementer");
    expect(node.profile).toBe("tdd");
    expect(node.label).toBe("Implementer");

    // Round-trip via getRig
    const full = rigRepo.getRig(rig.id);
    const loadedNode = must(full).nodes.find((n) => n.logicalId === "impl");
    expect(must(loadedNode).podId).toBe(pod.id);
    expect(must(loadedNode).agentRef).toBe("local:agents/implementer");
    expect(must(loadedNode).profile).toBe("tdd");
  });

  // T3: resolved spec identity persists on node creation
  it("resolved spec identity persists on node creation", () => {
    const rig = rigRepo.createRig("test-rig");

    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), {
      runtime: "claude-code",
      resolvedSpecName: "implementer",
      resolvedSpecVersion: "0.2",
      resolvedSpecHash: "sha256:abc123def456",
    });

    expect(node.resolvedSpecName).toBe("implementer");
    expect(node.resolvedSpecVersion).toBe("0.2");
    expect(node.resolvedSpecHash).toBe("sha256:abc123def456");

    // Round-trip
    const full = rigRepo.getRig(rig.id);
    const loaded = must(must(full).nodes[0]);
    expect(loaded.resolvedSpecName).toBe("implementer");
    expect(loaded.resolvedSpecVersion).toBe("0.2");
    expect(loaded.resolvedSpecHash).toBe("sha256:abc123def456");
  });

  // T4: FK behavior between rig/pod/node matches design
  it("FK behavior: pod with nonexistent rig throws, cross-rig pod_id throws, same-rig succeeds", () => {
    // Pod FK on rig: nonexistent rig_id throws
    expect(() => podRepo.createPod(mintRigId("nonexistent-rig"), "bad", "Bad")).toThrow();

    // Create two rigs and a pod on rig A
    const rigA = rigRepo.createRig("rig-a");
    const rigB = rigRepo.createRig("rig-b");
    const podA = podRepo.createPod(rigA.id, "pod-a", "Pod A");

    // Cross-rig pod_id: node on rig B with pod from rig A -> throws
    expect(() => {
      rigRepo.addNode(rigB.id, mintLogicalId("impl"), { podId: podA.id });
    }).toThrow(/different rig/);

    // Same-rig pod_id succeeds
    const node = rigRepo.addNode(rigA.id, mintLogicalId("impl"), { podId: podA.id });
    expect(node.podId).toBe(podA.id);
  });

  // T5: deleting a pod or rig behaves correctly for member nodes
  it("delete pod -> node.pod_id NULL; delete rig -> cascades pods + nodes", () => {
    const rig = rigRepo.createRig("test-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, mintLogicalId("impl"), { podId: pod.id, runtime: "claude-code" });

    // Delete pod -> node.pod_id becomes NULL
    podRepo.deletePod(pod.id);
    expect(podRepo.getPod(pod.id)).toBeNull();

    const full = rigRepo.getRig(rig.id);
    const loadedNode = must(full).nodes.find((n) => n.logicalId === "impl");
    expect(must(loadedNode).podId).toBeNull();

    // Delete rig -> cascades pods and nodes
    podRepo.createPod(rig.id, "arch", "Arch");
    rigRepo.deleteRig(rig.id);
    expect(podRepo.getPodsForRig(rig.id)).toHaveLength(0);
    expect(rigRepo.getRig(rig.id)).toBeNull();
  });

  // workspaces-yt9v: the behaviour the SQL move must keep, pinned against the base class before it moved.
  it("a pod's createdAt is the text its row holds, read back verbatim by every read", () => {
    const rig = rigRepo.createRig("text-rig");
    const pod = podRepo.createPod(rig.id, "dev", "Dev");
    expect(pod.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    db.prepare("UPDATE pods SET created_at = ? WHERE id = ?").run("2031-03-04 05:06:07", pod.id);
    expect(podRepo.getPod(pod.id)?.createdAt).toBe("2031-03-04 05:06:07");
    expect(podRepo.getPodByNamespace(rig.id, "dev")?.createdAt).toBe("2031-03-04 05:06:07");
    expect(podRepo.getPodsForRig(rig.id).map((p) => p.createdAt)).toEqual(["2031-03-04 05:06:07"]);
  });

  it("lists a rig's pods by createdAt, not by insertion or id, and only that rig's", () => {
    const rig = rigRepo.createRig("order-rig");
    const other = rigRepo.createRig("other-rig");
    const inserted = ["a", "b", "c"].map((ns) => podRepo.createPod(rig.id, ns, ns.toUpperCase()).namespace);
    podRepo.createPod(other.id, "z", "Z");
    const byId = (db.prepare("SELECT namespace FROM pods WHERE rig_id = ? ORDER BY id").all(rig.id) as { namespace: string }[]).map((r) => r.namespace);
    // Ulids minted in one millisecond are not ordered, so the expected order is chosen to differ from both the id and the insertion order.
    const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((ix) => ix.map((i) => must(inserted[i])));
    const expected = must(perms.find((p) => p.join() !== byId.join() && p.join() !== inserted.join()));
    expected.forEach((ns, i) => db.prepare("UPDATE pods SET created_at = ? WHERE rig_id = ? AND namespace = ?").run(`2031-01-0${String(i + 1)} 00:00:00`, rig.id, ns));
    expect(podRepo.getPodsForRig(rig.id).map((p) => p.namespace)).toEqual(expected);
  });

  it("a miss reads null, and a namespace is looked up within its own rig", () => {
    const rig = rigRepo.createRig("miss-rig");
    const other = rigRepo.createRig("miss-other");
    podRepo.createPod(other.id, "dev", "Dev");
    expect(podRepo.getPod("no-such-pod")).toBeNull();
    expect(podRepo.getPodByNamespace(rig.id, "dev")).toBeNull();
    expect(podRepo.getPodByNamespace(other.id, "dev")?.label).toBe("Dev");
  });

  it("deleting a pod removes that pod only, and stores absent options as null", () => {
    const rig = rigRepo.createRig("delete-rig");
    const keep = podRepo.createPod(rig.id, "keep", "Keep");
    const gone = podRepo.createPod(rig.id, "gone", "Gone");
    podRepo.deletePod(gone.id);
    expect(podRepo.getPod(gone.id)).toBeNull();
    expect(podRepo.getPodsForRig(rig.id).map((p) => p.id)).toEqual([keep.id]);
    expect(keep).toMatchObject({ rigId: rig.id, namespace: "keep", label: "Keep", summary: null, continuityPolicyJson: null });
  });

  // T6: repository adapters use the shared DB handle correctly
  it("repository adapters use the shared DB handle", () => {
    expect(composedRigRepo.connection.sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(podRepo).sharesConnectionWith(db)).toBe(true);
    const other = createFullTestDb();
    try {
      expect(composedRigRepo.connection.sharesConnectionWith(other)).toBe(false);
      expect(sqliteConnectionOf(podRepo).sharesConnectionWith(other)).toBe(false);
      // The two SQLite adapters answer alike for every handle: they are on one connection, not merely each on some connection.
      for (const handle of [db, other]) expect(composedRigRepo.connection.sharesConnectionWith(handle)).toBe(sqliteConnectionOf(podRepo).sharesConnectionWith(handle));
    } finally { other.close(); }
  });
});

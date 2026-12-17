// workspaces-pocg.9 (TopologyDb cluster): Boundary pin + pure domain tests + shared fake/SQLite contract
// for RigTopologyFacts (domain/rig-chief-of-staff.ts) and SqliteRigTopologyFacts (adapters/sqlite-rig-topology-facts.ts).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import {
  rigChiefOfStaff,
  type RigChiefOfStaffCandidateNode,
  type RigChiefOfStaffTopology,
  type RigDelegationEdge,
  type RigTopologyFacts,
} from "../src/domain/rig-chief-of-staff.js";
import {
  makeSimulatorErasedNotifier,
  SIMULATOR_NOTICE_SOURCE,
  type NoticeQueue,
  type SimulatorErasedNotice,
} from "../src/domain/simulator-erased-notice.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName, type SessionName } from "../src/domain/session-name.js";
import type { QueueCreateInput } from "../src/domain/queue-repository.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOMAIN_DIR = path.resolve(HERE, "../src/domain");

function collectDomainFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectDomainFiles(full));
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function scanSourceForTopologyDbAndSqlPrepare(
  rel: string,
  src: string,
): { readonly topologyDbRefs: string[]; readonly sqlPrepareCalls: string[] } {
  const topologyDbRefs: string[] = [];
  const sqlPrepareCalls: string[] = [];
  const sqlStart = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|WITH)\b/i;
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "TopologyDb") {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      topologyDbRefs.push(`${rel}:${String(line)}`);
    }
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "prepare"
      && node.arguments.length >= 1
    ) {
      const arg = must(node.arguments[0]);
      const text = ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) ? arg.text : "";
      if (sqlStart.test(text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        sqlPrepareCalls.push(`${rel}:${String(line)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { topologyDbRefs, sqlPrepareCalls };
}

function scanDomainForTopologyDbAndSqlPrepare(files: readonly string[]): {
  readonly topologyDbRefs: string[];
  readonly sqlPrepareCalls: string[];
} {
  const topologyDbRefs: string[] = [];
  const sqlPrepareCalls: string[] = [];
  for (const file of files) {
    const rel = path.relative(DOMAIN_DIR, file);
    const hit = scanSourceForTopologyDbAndSqlPrepare(rel, fs.readFileSync(file, "utf8"));
    topologyDbRefs.push(...hit.topologyDbRefs);
    sqlPrepareCalls.push(...hit.sqlPrepareCalls);
  }
  return { topologyDbRefs, sqlPrepareCalls };
}

interface FakeSessionRecord {
  readonly id: string;
  readonly sessionName: SessionName;
  readonly createdAt: string;
}

class InMemoryRigTopologyFacts implements RigTopologyFacts {
  private readonly rigs: Map<RigId, { name: string; archived: boolean }> = new Map();
  private readonly nodesByRig: Map<RigId, RigChiefOfStaffCandidateNode[]> = new Map();
  private readonly edges: { rigId: RigId; kind: string; sourceId: NodeId; targetId: NodeId }[] = [];
  private readonly sessionsByNode: Map<NodeId, FakeSessionRecord[]> = new Map();
  private fault: "closed" | "missing_table" | null = null;

  addRig(id: RigId, name: string, archived = false): void {
    this.rigs.set(id, { name, archived });
    if (!this.nodesByRig.has(id)) this.nodesByRig.set(id, []);
  }

  addNode(rigId: RigId, node: RigChiefOfStaffCandidateNode): void {
    const list = this.nodesByRig.get(rigId) ?? [];
    list.push(node);
    this.nodesByRig.set(rigId, list);
  }

  addEdge(rigId: RigId, sourceId: NodeId, targetId: NodeId, kind = "delegates_to"): void {
    this.edges.push({ rigId, kind, sourceId, targetId });
  }

  addSession(nodeId: NodeId, id: string, sessionName: SessionName, createdAt: string): void {
    const list = this.sessionsByNode.get(nodeId) ?? [];
    list.push({ id, sessionName, createdAt });
    this.sessionsByNode.set(nodeId, list);
  }

  injectFault(fault: "closed" | "missing_table"): void {
    this.fault = fault;
  }

  readRigTopology(rigId: RigId): RigChiefOfStaffTopology | null {
    if (this.fault === "closed") throw new Error("The database connection is not open");
    if (this.fault === "missing_table") throw new Error("no such table: rigs");
    const rig = this.rigs.get(rigId);
    if (!rig) return null;
    const nodes = [...(this.nodesByRig.get(rigId) ?? [])].sort((a, b) =>
      a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : 0,
    );
    const delegatesToEdges: RigDelegationEdge[] = this.edges
      .filter((e) => e.rigId === rigId && e.kind === "delegates_to")
      .map((e) => ({ sourceId: e.sourceId, targetId: e.targetId }));
    return {
      name: rig.name,
      archived: rig.archived,
      nodes,
      delegatesToEdges,
    };
  }

  latestSessionNameOfNode(nodeId: NodeId): SessionName | null {
    if (this.fault === "closed") throw new Error("The database connection is not open");
    if (this.fault === "missing_table") throw new Error("no such table: sessions");
    const rows = this.sessionsByNode.get(nodeId) ?? [];
    if (rows.length === 0) return null;
    const sorted = [...rows].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
    return must(sorted[0]).sessionName;
  }
}

interface ContractHarness {
  readonly port: RigTopologyFacts;
  addRig(id: RigId, name: string, archived?: boolean): void;
  addNode(rigId: RigId, node: RigChiefOfStaffCandidateNode): void;
  addEdge(rigId: RigId, sourceId: NodeId, targetId: NodeId, kind?: string): void;
  addSession(nodeId: NodeId, id: string, sessionName: SessionName, createdAt: string): void;
  injectFault(fault: "closed" | "missing_table"): void;
  close(): void;
}

const openDbs: Database.Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* already closed by fault test */ }
  }
});

function createFakeHarness(): ContractHarness {
  const fake = new InMemoryRigTopologyFacts();
  return {
    port: fake,
    addRig: (id, name, archived = false) => { fake.addRig(id, name, archived); },
    addNode: (rigId, node) => { fake.addNode(rigId, node); },
    addEdge: (rigId, sourceId, targetId, kind = "delegates_to") => { fake.addEdge(rigId, sourceId, targetId, kind); },
    addSession: (nodeId, id, sessionName, createdAt) => { fake.addSession(nodeId, id, sessionName, createdAt); },
    injectFault: (fault) => { fake.injectFault(fault); },
    close: () => { return; },
  };
}

function createSqliteHarness(): ContractHarness {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  let edgeSeq = 0;
  return {
    port: new SqliteRigTopologyFacts(db),
    addRig: (id, name, archived = false) => {
      db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run(
        id,
        name,
        archived ? "2026-12-01T00:00:00.000Z" : null,
      );
    },
    addNode: (rigId, node) => {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, agent_ref) VALUES (?, ?, ?, ?, ?)").run(
        node.id,
        rigId,
        node.logicalId,
        node.role,
        node.agentRef,
      );
    },
    addEdge: (rigId, sourceId, targetId, kind = "delegates_to") => {
      edgeSeq += 1;
      db.prepare("INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)").run(
        `edge-${String(edgeSeq)}`,
        rigId,
        sourceId,
        targetId,
        kind,
      );
    },
    addSession: (nodeId, id, sessionName, createdAt) => {
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)").run(
        id,
        nodeId,
        sessionName,
        createdAt,
      );
    },
    injectFault: (fault) => {
      if (fault === "closed") {
        db.close();
      } else {
        db.pragma("foreign_keys = OFF");
        db.exec("DROP TABLE sessions; DROP TABLE edges; DROP TABLE nodes; DROP TABLE rigs;");
      }
    },
    close: () => {
      try { db.close(); } catch { /* ignore */ }
    },
  };
}

describe("workspaces-pocg.9 TopologyDb cluster boundary", () => {
  it("boundary pin: zero TopologyDb declarations/references and zero raw SQLite .prepare() calls survive in packages/daemon/src/domain", () => {
    const files = collectDomainFiles(DOMAIN_DIR);
    expect(files.length).toBeGreaterThan(500);
    const scan = scanDomainForTopologyDbAndSqlPrepare(files);
    expect(scan.topologyDbRefs).toEqual([]);
    expect(scan.sqlPrepareCalls).toEqual([]);

    // Positive control: a planted TopologyDb reference and SQL .prepare() call are both caught.
    const planted = scanSourceForTopologyDbAndSqlPrepare(
      "planted.ts",
      'export function bad(db: TopologyDb) { return db.prepare("SELECT name FROM rigs WHERE id = ?").get("r"); }\n',
    );
    expect(planted.topologyDbRefs).toEqual(["planted.ts:1"]);
    expect(planted.sqlPrepareCalls).toEqual(["planted.ts:1"]);
  });
});

describe("pure domain tests over in-memory RigTopologyFacts (zero SQLite)", () => {
  it("resolves declared_role > agent_ref > delegates_to_root deterministically even when fake returns unsorted nodes", () => {
    const rigId = mintRigId("rig-unsorted");
    const zNode = mintNodeId("n-z");
    const aNode = mintNodeId("n-a");
    const unsortedDeclared: RigTopologyFacts = {
      readRigTopology: (id) => (id === rigId ? {
        name: "unsorted",
        archived: false,
        nodes: [
          { id: zNode, logicalId: mintLogicalId("z.chief"), role: "chief-of-staff", agentRef: null },
          { id: aNode, logicalId: mintLogicalId("a.chief"), role: "chief-of-staff", agentRef: null },
        ],
        delegatesToEdges: [],
      } : null),
      latestSessionNameOfNode: () => mintSessionName("a-chief@unsorted"),
    };
    expect(rigChiefOfStaff(unsortedDeclared, rigId)).toEqual({
      ok: false,
      reason: "several_declared: a.chief, z.chief",
    });

    const unsortedAgents: RigTopologyFacts = {
      readRigTopology: (id) => (id === rigId ? {
        name: "unsorted",
        archived: false,
        nodes: [
          { id: zNode, logicalId: mintLogicalId("z.cos"), role: null, agentRef: "local:../../agents/chief-of-staff" },
          { id: aNode, logicalId: mintLogicalId("a.cos"), role: null, agentRef: "local:chief-of-staff/" },
        ],
        delegatesToEdges: [],
      } : null),
      latestSessionNameOfNode: () => null,
    };
    expect(rigChiefOfStaff(unsortedAgents, rigId)).toEqual({
      ok: false,
      reason: "several_by_agent_ref: a.cos, z.cos",
    });

    const unsortedRoots: RigTopologyFacts = {
      readRigTopology: (id) => (id === rigId ? {
        name: "unsorted",
        archived: false,
        nodes: [
          { id: zNode, logicalId: mintLogicalId("z.root"), role: null, agentRef: null },
          { id: aNode, logicalId: mintLogicalId("a.root"), role: null, agentRef: null },
          { id: mintNodeId("n-leaf"), logicalId: mintLogicalId("leaf"), role: null, agentRef: null },
        ],
        delegatesToEdges: [
          { sourceId: zNode, targetId: mintNodeId("n-leaf") },
          { sourceId: aNode, targetId: mintNodeId("n-leaf") },
        ],
      } : null),
      latestSessionNameOfNode: () => null,
    };
    expect(rigChiefOfStaff(unsortedRoots, rigId)).toEqual({
      ok: false,
      reason: "several_roots: a.root, z.root",
    });
  });

  it("makeSimulatorErasedNotifier resolves Chief of Staff and rig name purely through RigTopologyFacts (including rigId fallback)", async () => {
    const rigId = mintRigId("rig-sim");
    const cosId = mintNodeId("n-cos");
    let readCalls = 0;
    const topology: RigTopologyFacts = {
      readRigTopology: (id) => {
        readCalls += 1;
        if (id !== rigId) return null;
        // On second read (for rig name), return null on purpose to test rigName ?? notice.rigId fallback on the 2nd notice.
        if (readCalls === 4) return null;
        return {
          name: "eztrack",
          archived: false,
          nodes: [{ id: cosId, logicalId: mintLogicalId("exec.cos"), role: "chief-of-staff", agentRef: null }],
          delegatesToEdges: [],
        };
      },
      latestSessionNameOfNode: (id) => (id === cosId ? mintSessionName("exec-cos@eztrack") : null),
    };
    const filed: QueueCreateInput[] = [];
    const queue: NoticeQueue = {
      create: (input) => { filed.push(input); return Promise.resolve(); },
    };
    const notify = makeSimulatorErasedNotifier({ topology, queue, log: () => { return; } });
    const notice: SimulatorErasedNotice = {
      rigId,
      reason: "over_size_cap",
      capBytes: 20 * 1024 * 1024 * 1024,
      at: "2026-12-07T01:15:00.000Z",
      devices: [{ seat: "build-impl@eztrack", udid: "UDID-1", name: "iPhone 16", sizeBytes: 22 * 1024 * 1024 * 1024 }],
    };

    await notify(notice);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({
      sourceSession: SIMULATOR_NOTICE_SOURCE,
      destinationSession: "exec-cos@eztrack",
      tags: ["simulator-erased", "rig:eztrack", "reason:over_size_cap"],
      nudge: false,
    });
    expect(must(filed[0]).body).toContain("of rig eztrack");

    // Second call triggers fallback to notice.rigId when rig name disappears between calls.
    await notify({ ...notice, at: "2026-12-07T01:16:00.000Z" });
    expect(filed).toHaveLength(2);
    expect(must(filed[1]).tags).toEqual(["simulator-erased", `rig:${rigId}`, "reason:over_size_cap"]);
  });
});

describe.each<[string, () => ContractHarness]>([
  ["InMemoryRigTopologyFacts", createFakeHarness],
  ["SqliteRigTopologyFacts", createSqliteHarness],
])("RigTopologyFacts shared contract (%s)", (_label, makeHarness) => {
  it("returns null for missing rigs and distinguishes live vs archived rigs with their names", () => {
    const h = makeHarness();
    const missingId = mintRigId("rig-missing");
    const liveId = mintRigId("rig-live");
    const archivedId = mintRigId("rig-archived");
    h.addRig(liveId, "eztrack", false);
    h.addRig(archivedId, "retired", true);

    expect(h.port.readRigTopology(missingId)).toBeNull();
    expect(h.port.readRigTopology(liveId)).toEqual({
      name: "eztrack",
      archived: false,
      nodes: [],
      delegatesToEdges: [],
    });
    expect(h.port.readRigTopology(archivedId)).toEqual({
      name: "retired",
      archived: true,
      nodes: [],
      delegatesToEdges: [],
    });
    expect(rigChiefOfStaff(h.port, missingId)).toEqual({ ok: false, reason: "no_rig" });
    expect(rigChiefOfStaff(h.port, archivedId)).toEqual({ ok: false, reason: "rig_archived" });
  });

  it("reads nodes sorted by logicalId, filters only delegates_to edges for the rig, and isolates other rigs", () => {
    const h = makeHarness();
    const rigA = mintRigId("rig-a");
    const rigB = mintRigId("rig-b");
    h.addRig(rigA, "alpha");
    h.addRig(rigB, "beta");

    const cosA = mintNodeId("n-a-cos");
    const implA = mintNodeId("n-a-impl");
    const peerA = mintNodeId("n-a-peer");
    const extB1 = mintNodeId("n-b-ext1");
    const extB2 = mintNodeId("n-b-ext2");

    // Insert out of alphabetical order to verify deterministic logicalId ordering.
    h.addNode(rigA, { id: peerA, logicalId: mintLogicalId("verify.qa"), role: null, agentRef: null });
    h.addNode(rigA, { id: cosA, logicalId: mintLogicalId("exec.cos"), role: null, agentRef: "local:../../agents/chief-of-staff" });
    h.addNode(rigA, { id: implA, logicalId: mintLogicalId("build.impl"), role: "engineer", agentRef: "local:../../agents/engineer" });
    h.addNode(rigB, { id: extB1, logicalId: mintLogicalId("exec.other"), role: "chief-of-staff", agentRef: null });
    h.addNode(rigB, { id: extB2, logicalId: mintLogicalId("build.other"), role: null, agentRef: null });

    h.addEdge(rigA, cosA, implA, "delegates_to");
    h.addEdge(rigA, implA, peerA, "can_observe");
    h.addEdge(rigB, extB1, extB2, "delegates_to");

    const topoA = h.port.readRigTopology(rigA);
    expect(topoA).not.toBeNull();
    expect(must(topoA).nodes.map((n) => n.logicalId)).toEqual(["build.impl", "exec.cos", "verify.qa"]);
    expect(must(topoA).nodes[1]).toEqual({
      id: cosA,
      logicalId: mintLogicalId("exec.cos"),
      role: null,
      agentRef: "local:../../agents/chief-of-staff",
    });
    // Non-delegates_to edge in rigA and delegates_to edge in rigB are both excluded.
    expect(must(topoA).delegatesToEdges).toEqual([{ sourceId: cosA, targetId: implA }]);

    const topoB = h.port.readRigTopology(rigB);
    expect(topoB).not.toBeNull();
    expect(must(topoB).delegatesToEdges).toEqual([{ sourceId: extB1, targetId: extB2 }]);
  });

  it("latestSessionNameOfNode orders by created_at DESC, breaking identical-timestamp ties by id DESC, and returns null when absent", () => {
    const h = makeHarness();
    const rigId = mintRigId("rig-sess");
    const nodeA = mintNodeId("n-sess-a");
    const nodeEmpty = mintNodeId("n-sess-empty");
    h.addRig(rigId, "sess");
    h.addNode(rigId, { id: nodeA, logicalId: mintLogicalId("exec.cos"), role: "chief-of-staff", agentRef: null });
    h.addNode(rigId, { id: nodeEmpty, logicalId: mintLogicalId("build.empty"), role: null, agentRef: null });

    expect(h.port.latestSessionNameOfNode(nodeEmpty)).toBeNull();

    h.addSession(nodeA, "sess-01", mintSessionName("old@sess"), "2026-12-01T10:00:00.000Z");
    h.addSession(nodeA, "sess-02", mintSessionName("tie-a@sess"), "2026-12-02T10:00:00.000Z");
    h.addSession(nodeA, "sess-03", mintSessionName("tie-b@sess"), "2026-12-02T10:00:00.000Z");
    expect(h.port.latestSessionNameOfNode(nodeA)).toBe("tie-b@sess");
    expect(rigChiefOfStaff(h.port, rigId)).toEqual({
      ok: true,
      nodeId: nodeA,
      logicalId: mintLogicalId("exec.cos"),
      session: "tie-b@sess",
      basis: "declared_role",
    });
  });

  it("throws honestly on closed connection and missing tables rather than fabricating empty topology", () => {
    const hClosed = makeHarness();
    const rigId = mintRigId("rig-fault");
    const nodeId = mintNodeId("n-fault");
    hClosed.addRig(rigId, "fault");
    hClosed.addNode(rigId, { id: nodeId, logicalId: mintLogicalId("exec.cos"), role: "chief-of-staff", agentRef: null });
    hClosed.injectFault("closed");
    expect(() => hClosed.port.readRigTopology(rigId)).toThrow();
    expect(() => hClosed.port.latestSessionNameOfNode(nodeId)).toThrow();

    const hMissing = makeHarness();
    hMissing.injectFault("missing_table");
    expect(() => hMissing.port.readRigTopology(rigId)).toThrow();
    expect(() => hMissing.port.latestSessionNameOfNode(nodeId)).toThrow();
  });
});

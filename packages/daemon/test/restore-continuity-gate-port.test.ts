import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { liveSeatGateInputs } from "../src/domain/restore-seat-gates.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { logicalId } from "../src/domain/logical-id.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";

describe("restore continuity gate port", () => {
  it("the restore parity wiring passes no repository database handle", () => {
    const source = readFileSync(new URL("../src/domain/restore-check-context.ts", import.meta.url), "utf8");
    const start = source.indexOf("export function restoreParityDeps(");
    const end = source.indexOf("export function withOccupantStops(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source.slice(start, end)).not.toMatch(/rigRepo\s*\.\s*db\b/);
  });
  it("production restore and route readers compose continuity on their own rig database", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(startup).toMatch(/new RestoreOrchestrator\(\{[^}]*continuityStates: new SqliteContinuityStates\(db\)/);
    // workspaces-pocg.15.2: snapshot capture reads the continuity rows it copies through the port, on the same rig database.
    expect(startup).toMatch(/new SqliteSeatRehydrateCapture\(\{[^}]*continuityStates: new SqliteContinuityStates\(db\)/);
    expect(server).toContain("const rigDb = deps.rigRepo.db;");
    expect(server).toContain("const continuityStates = new SqliteContinuityStates(rigDb);");
    expect(server).toContain('c.set("continuityStates"');
    for (const route of ["restore-check.ts", "rigs.ts"]) {
      const source = readFileSync(new URL(`../src/routes/${route}`, import.meta.url), "utf8");
      expect(source).toMatch(/continuityStates:\s*c\.get\("continuityStates"/);
    }
  });
  it("reads live and absent continuity through the port and keeps removed seats and rig advice", () => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const pods = new PodRepository(db);
      const rig = rigRepo.createRig("restore-port");
      const live = rigRepo.addNode(rig.id, logicalId("dev.live"));
      const absent = rigRepo.addNode(rig.id, logicalId("dev.absent"));
      const pod = pods.createPod(rig.id, "pod", "Pod");
      db.prepare("UPDATE nodes SET pod_id = ? WHERE id IN (?, ?)").run(pod.id, live.id, absent.id);
      db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run(pod.id, live.id, "restoring");
      const states = new SqliteContinuityStates(db);
      expect(states.statusOf(pod.id, live.id)).toBe("restoring");
      expect(states.statusOf(pod.id, absent.id)).toBeUndefined();
      const asked: string[] = [];
      const continuityStates = { statusOf: (p: string, n: typeof live.id) => { asked.push(`${p}:${n}`); return p === pod.id && n === live.id ? "restoring" : undefined; }, ofPods: () => [] };
      const rigNames = { refs: { findRigById: () => null, findUnarchivedRigsByName: () => [rig] } };
      const gate = liveSeatGateInputs({ continuityStates, rigNames, rigRepo }, { rigId: rig.id, fallbackRigName: "fallback" });
      expect(gate(live)).toEqual({ live: { runtime: live.runtime ?? null, cwd: live.cwd ?? null }, continuityStatus: "restoring", rigName: "restore-port" });
      expect(gate(absent).continuityStatus).toBeNull();
      expect(gate({ id: live.id, logicalId: logicalId("dev.removed") })).toEqual({ live: null, continuityStatus: null, rigName: "restore-port" });
      expect(asked).toEqual([`${pod.id}:${live.id}`, `${pod.id}:${absent.id}`]);
    } finally { db.close(); }
  });
});

import { NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { expect, it, vi } from "vitest";
import { PassiveCeremonySource } from "../src/domain/health/health-passive-ceremony.js";
import type { HealthEvidenceFiles } from "../src/domain/health/health-files.js";
import { parseInstant } from "../src/domain/time-values.js";

const unavailable: HealthEvidenceFiles = {
  protectedPaths: NO_PROTECTED_PATHS,
  resolution: { realPath: () => undefined, facts: () => ({ kind: "unreadable", message: "fixture", absent: true }) },
  exists: () => false,
  isSymbolicLink: () => false,
  realPath: () => { throw new Error("fixture unavailable"); },
  size: () => { throw new Error("fixture unavailable"); },
  read: () => { throw new Error("fixture unavailable"); },
  proofEntries: () => [],
};

it("reads an empty passive ceremony window using in-memory facts without a database", () => {
  const queue = { transitionLog: { touchedQitemsInWindow: () => [] } };
  const policy = { read: () => ({ policy: { observationWindowSeconds: 60 } }) };
  const facts = { lineageMember: () => null, workflowReceipts: () => [] };
  const source = Reflect.construct(PassiveCeremonySource, [unavailable, "/unused", queue, policy, facts, { now: () => parseInstant("2026-09-05T12:00:00.000Z") }]) as PassiveCeremonySource;
  expect(source.read()).toEqual([]);
  expect(source.coverage()).toEqual([{ source: "passive-ceremony", evaluatedAt: "2026-09-05T12:00:00.000Z", unit: "handoff families", limit: 200, total: 0, evaluated: 0, omitted: 0, partial: false, order: "most queue transitions in the observation window, then lineage ID" }]);
});

it("uses in-memory lineage and receipt facts to produce an observed ceremony", () => {
  const at = "2026-09-05T11:59:30.000Z";
  const transition = { transitionId: 7, qitemId: "root", ts: at, state: "in-progress", actorSession: "a@rig", identityProvenance: null };
  const queue = { transitionLog: { touchedQitemsInWindow: () => [{ qitemId: "root", count: 1 }], listForQitemWindow: () => [transition], firstTransitionOf: () => transition }, list: () => [], getById: () => undefined };
  const policy = { read: () => ({ policy: { observationWindowSeconds: 60, freshnessSeconds: 600, thresholds: { ceremonyTransitions: 1 } } }) };
  const receipt = { trailId: "trail", instanceId: "run", stepId: "step", qitemId: "root", closureReason: "done", actor: "actor", at, evidence: { approved: true } };
  const facts = { lineageMember: vi.fn(() => ({ qitemId: "root", handedOffFrom: null, tags: [] })), workflowReceipts: vi.fn(() => [receipt]) };
  const posture = { reader: { resolve: () => ({ posture: "unknown", reason: "fixture" }) }, instanceId: "local" };
  const source = Reflect.construct(PassiveCeremonySource, [unavailable, "/unused", queue, policy, facts, { now: () => parseInstant("2026-09-05T12:00:00.000Z") }, undefined, posture]) as PassiveCeremonySource;
  const observations = source.read();
  expect(facts.lineageMember).toHaveBeenCalledWith("root");
  expect(facts.workflowReceipts).toHaveBeenCalledWith(["root"], at, "2026-09-05T12:00:00.000Z");
  expect(observations).toHaveLength(1);
  expect(observations[0]?.ceremony?.workflowReceipts).toEqual([receipt]);
});

it("ratchets the passive domain reader to zero raw database accesses", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("typescript");
  const source = readFileSync(new URL("../src/domain/health/health-passive-ceremony.ts", import.meta.url), "utf8");
  const count = (text: string) => {
    const file = ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true);
    let hits = 0;
    const visit = (node: import("typescript").Node): void => {
      if (ts.isPropertyAccessExpression(node) && (node.name.text === "db" || node.name.text === "prepare")) hits++;
      ts.forEachChild(node, visit);
    };
    visit(file); return hits;
  };
  expect(count("const x = queue.db.prepare('select 1')")).toBe(2);
  expect(count(source)).toBe(0);
});

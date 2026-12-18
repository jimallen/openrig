import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ulid } from "ulid";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { HealthProjectionService, type HealthDetectorObservation, type HealthObservationSource } from "../src/domain/health/health-detectors.js";
import { HealthDiagnosisService } from "../src/domain/health/health-diagnosis.js";
import type { HealthPolicyFiles } from "../src/domain/health/health-files.js";
import { DEFAULT_HEALTH_POLICY, HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { adaptQueueTransitionEvidence, boundHealthEvidence, deriveHealthSourceFreshness } from "../src/domain/health/health-projection.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { paneObservationVerdict } from "../src/domain/terminal/pane-binding-observation.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { delegatedPostureFixture } from "./helpers/delegated-posture.js";
import { must } from "./helpers/must.js";

const FAKE_NOW = parseInstant("2035-06-15T12:34:56.789Z");
const fakeClock: Clock = { now: () => FAKE_NOW };

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const C9_DOMAIN_FILES = [
  "packages/daemon/src/domain/health/health-checkpoints.ts",
  "packages/daemon/src/domain/health/health-detectors.ts",
  "packages/daemon/src/domain/health/health-diagnosis.ts",
  "packages/daemon/src/domain/health/health-passive-ceremony.ts",
  "packages/daemon/src/domain/health/health-policy.ts",
  "packages/daemon/src/domain/health/human-inbox-waiting-health.ts",
  "packages/daemon/src/domain/terminal/hc-core-refusal-health.ts",
  "packages/daemon/src/domain/terminal/hc-launch-blocked-health.ts",
  "packages/daemon/src/domain/terminal/hc-unsettled-health.ts",
  "packages/daemon/src/domain/terminal/hc-untested-version-health.ts",
  "packages/daemon/src/domain/terminal/pane-binding-observation.ts",
] as const;

function scanAmbientHostCalls(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && node.expression.getText(sf) === "Date" && (!node.arguments || node.arguments.length === 0)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`${filePath}:${String(line + 1)}:new Date()`);
    } else if (ts.isCallExpression(node) && node.expression.getText(sf) === "Date.now") {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`${filePath}:${String(line + 1)}:Date.now()`);
    } else if (ts.isPropertyAccessExpression(node)) {
      const text = node.getText(sf);
      if (text === "process.pid" || text === "process.stderr" || text === "process.stdout" || text === "process.env") {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(`${filePath}:${String(line + 1)}:${text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function scanRawClockCallbackParams(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const checkNode = (nameNode: ts.PropertyName | ts.BindingName, typeNode: ts.TypeNode | undefined, startPos: number): void => {
    if (!typeNode || !ts.isFunctionTypeNode(typeNode)) return;
    const name = nameNode.getText(sf);
    if (name === "now" || name === "clock") {
      const { line } = sf.getLineAndCharacterOfPosition(startPos);
      hits.push(`${filePath}:${String(line + 1)}:${name}: ${typeNode.getText(sf)}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node)) {
      checkNode(node.name, node.type, node.getStart(sf));
    } else if (ts.isPropertySignature(node)) {
      checkNode(node.name, node.type, node.getStart(sf));
    } else if (ts.isPropertyDeclaration(node)) {
      checkNode(node.name, node.type, node.getStart(sf));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function makeMemoryPolicyFiles(): { files: HealthPolicyFiles; audits: string[]; current: () => string | undefined } {
  let live: string | undefined;
  const audits: string[] = [];
  const files: HealthPolicyFiles = {
    read: () => live,
    publish: (_id, auditContent, liveContent) => {
      audits.push(auditContent);
      live = liveContent;
    },
  };
  return { files, audits, current: () => live };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach((fn) => { fn(); });
});

describe("workspaces-43k2.76.10 (C9): fake-clock tests for the 4 F108 no-seam sites", () => {
  it("Site 1 — HealthProjectionService.records stamps unavailable-source coverage with the injected Clock", () => {
    const broken: HealthObservationSource = {
      name: "broken-source",
      read: () => { throw new Error("source exploded"); },
    };
    const service = new HealthProjectionService([broken], undefined, undefined, fakeClock);
    expect(service.records()).toEqual([]);
    const [coverage] = service.coverage();
    expect(coverage).toMatchObject({
      source: "broken-source",
      status: "unavailable",
      partial: true,
      reason: "source exploded",
      evaluatedAt: FAKE_NOW,
    });
  });

  it("Site 2 — HealthDiagnosisService stamps presentation and authorityReadAt with the injected Clock", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    cleanup.push(() => { db.close(); });
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const mem = makeMemoryPolicyFiles();
    const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), mem.files, fakeClock);
    const basePolicy = policy.read().policy;
    policy.apply({ ...basePolicy, diagnosis: { ...basePolicy.diagnosis, enabled: true, owner: "owner@rig" } }, "actor@rig");

    const observedAt = parseInstant("2035-06-15T12:34:00.000Z");
    const observation: HealthDetectorObservation = {
      kind: "coordination-lineage",
      scope: { type: "rig", rigId: mintRigId("rig") },
      episodeStartedAt: observedAt,
      lastObservedAt: observedAt,
      lineageId: mintQitemId("lineage-c9"),
      coordinationTransitions: 257,
      productStateChanges: 0,
      boundedAuthority: false,
      reviewReturns: 0,
      candidateChanges: 0,
      newRiskClasses: 0,
      source: boundHealthEvidence(
        [adaptQueueTransitionEvidence({ transitionId: 1, qitemId: mintQitemId("lineage-c9"), ts: observedAt, state: "in-progress", actorSession: "owner@rig", identityProvenance: "transport:v1" }, 0)],
        { source: "mixed", startedAt: observedAt, endedAt: observedAt, limit: 200, retentionSeconds: 86400 },
        deriveHealthSourceFreshness({ evaluatedAt: observedAt, newestSourceAt: observedAt, maxAgeSeconds: 600, available: true }),
      ),
    };
    const projection = new HealthProjectionService({ read: () => [observation] }, () => policy.read(), delegatedPostureFixture, fakeClock);
    const service = new HealthDiagnosisService({
      queue,
      projection,
      policy,
      clock: fakeClock,
      authority: () => [{ path: "project/SPEC.md", state: "unavailable" }],
    });

    const result = await service.evaluate("actor@rig", true);
    const action = must(result.actions[0]);
    expect(action.action).toBe("create");
    const shown = service.show(action.qitemId);
    expect(shown.packet.presentedAt).toBe(FAKE_NOW);
    expect(shown.authorityReadAt).toBe(FAKE_NOW);
  });

  it("Site 3 — HealthPolicyStore.apply stamps the published audit record with the injected Clock", () => {
    const mem = makeMemoryPolicyFiles();
    const store = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), mem.files, fakeClock);
    store.apply({
      ...DEFAULT_HEALTH_POLICY,
      thresholds: { ...DEFAULT_HEALTH_POLICY.thresholds, ceremonyRatio: 25 },
    }, "editor@rig");
    expect(mem.audits).toHaveLength(1);
    const parsed: unknown = JSON.parse(must(mem.audits[0]));
    expect(parsed).toMatchObject({ actor: "editor@rig", at: FAKE_NOW });
  });

  it("Site 4 — paneObservationVerdict computes observedAt from the injected Clock without Date.now()", () => {
    const olderSessionId = ulid(Date.parse("2026-01-01T00:00:00.000Z"));
    const fromFakeClock = paneObservationVerdict({
      nodeId: mintNodeId("node-c9"),
      sessionId: olderSessionId,
      sessionName: "worker@rig",
      observation: { ok: false, code: "pane_missing", detail: "no pane" },
      clock: fakeClock,
    });
    expect(fromFakeClock.observedAt).toBe(FAKE_NOW);

    // When the fake clock is behind the ULID timestamp, observedAt still clamps to decodeTime(sessionId) + 1.
    const newerSessionId = ulid(Date.parse("2040-01-01T00:00:00.000Z"));
    const clamped = paneObservationVerdict({
      nodeId: mintNodeId("node-c9"),
      sessionId: newerSessionId,
      sessionName: "worker@rig",
      observation: { ok: false, code: "pane_ambiguous", detail: "2 panes" },
      clock: fakeClock,
    });
    expect(clamped.observedAt).toBe(parseInstant("2040-01-01T00:00:00.001Z"));
  });
});

describe("workspaces-43k2.76.10 (C9): AST census & composition-root wiring across all 11 files", () => {
  it("all 11 C9 domain files have zero ambient new Date(), Date.now(), process.pid, or process.stderr calls", () => {
    const hits = C9_DOMAIN_FILES.flatMap((rel) =>
      scanAmbientHostCalls(rel, readFileSync(resolve(ROOT, rel), "utf8")),
    );
    expect(hits).toEqual([]);
  });

  it("all 11 C9 domain files use the shared Clock port with zero raw now/clock function callbacks", () => {
    const hits = C9_DOMAIN_FILES.flatMap((rel) =>
      scanRawClockCallbackParams(rel, readFileSync(resolve(ROOT, rel), "utf8")),
    );
    expect(hits).toEqual([]);
  });

  it("positive control: AST scanner catches re-added default = () => new Date(), Date.now(), and raw clock callbacks", () => {
    const synthetic = "class X { constructor(clock: () => Date = () => new Date()) {} f() { return Date.now(); } }";
    expect(scanAmbientHostCalls("synthetic.ts", synthetic)).toEqual([
      "synthetic.ts:1:new Date()",
      "synthetic.ts:1:Date.now()",
    ]);
    expect(scanRawClockCallbackParams("synthetic.ts", synthetic)).toEqual([
      "synthetic.ts:1:clock: () => Date",
    ]);
  });

  it("startup.ts wires systemClock directly into every C9 health source, service, and terminal caller", () => {
    const startupPath = resolve(ROOT, "packages/daemon/src/startup.ts");
    const startup = readFileSync(startupPath, "utf8");
    const sf = ts.createSourceFile("startup.ts", startup, ts.ScriptTarget.Latest, true);
    const argsOf = (name: string): ts.Expression[][] => {
      const found: ts.Expression[][] = [];
      const visit = (node: ts.Node): void => {
        if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(sf).endsWith(name)) {
          found.push([...(node.arguments ?? [])]);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return found;
    };

    for (const [name, expectedIndex] of [
      ["HealthPolicyStore", 2],
      ["HealthCheckpointSource", 5],
      ["PassiveCeremonySource", 5],
      ["HumanInboxWaitingHealthSource", 1],
      ["HcUnsettledHealthSource", 1],
      ["HcCoreRefusalHealthSource", 1],
      ["HcLaunchBlockedHealthSource", 1],
      ["HcUntestedVersionHealthSource", 1],
      ["HealthProjectionService", 3],
    ] as const) {
      const calls = argsOf(name);
      expect(calls, `${name} constructed once in startup.ts`).toHaveLength(1);
      const arg = must(calls[0])[expectedIndex];
      expect(arg?.getText(sf), `${name} passes systemClock directly`).toBe("systemClock");
    }

    for (const [name, objArgIndex] of [
      ["LiveContextHealthSource", 0],
      ["HealthDiagnosisService", 0],
      ["composeNodeLauncher", 1],
      ["composeSessionReconciler", 1],
    ] as const) {
      const calls = argsOf(name);
      expect(calls, `${name} called once in startup.ts`).toHaveLength(1);
      const arg = must(calls[0])[objArgIndex];
      expect(arg && ts.isObjectLiteralExpression(arg), `${name} receives options object`).toBe(true);
      const clockProp = arg && ts.isObjectLiteralExpression(arg)
        ? arg.properties.find((prop) => ts.isPropertyAssignment(prop) && prop.name.getText(sf) === "clock")
        : undefined;
      expect(clockProp && ts.isPropertyAssignment(clockProp) ? clockProp.initializer.getText(sf) : undefined, `${name} wires clock: systemClock directly`).toBe("systemClock");
    }
  });
});

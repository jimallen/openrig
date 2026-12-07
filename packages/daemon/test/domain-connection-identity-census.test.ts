// workspaces-pocg.30: Mechanical AST census + shrinking ratchet pinning that no domain type/port/service
// declares or forwards a database connection/store-identity predicate (HEX-002 class).
// Landed in Slice 1 (P1) at 47 remaining files; each subsequent slice shrinks DOMAIN_CONNECTION_IDENTITY_RATCHET
// until it reaches [] (zero) in the final slice (P5).

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { bindSqliteConnection, sqliteConnectionOf, sqliteDbFor } from "../src/adapters/sqlite-connection-identity.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { SqliteQueueTransitionTelemetry } from "../src/adapters/sqlite-queue-telemetry.js";
import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { assertSqliteQueuePortsShare, composeQueueRepository, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { composeWorkflowKeepalivePolicy } from "../src/adapters/sqlite-policy-composition.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { EventBus } from "../src/domain/event-bus.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import type { QueueTransitionTelemetry } from "../src/domain/finite-telemetry.js";
import type { WorkflowInstances } from "../src/domain/workflow-instances.js";
import type { WorkflowSpecs } from "../src/domain/workflow-specs.js";
import type { WorkflowStepTrails } from "../src/domain/workflow-step-trails.js";
import { WorkflowInstanceStore } from "../src/domain/workflow-instance-store.js";
import { WorkflowStepTrailLog } from "../src/domain/workflow-step-trail-log.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { refusingSeatInventory } from "./helpers/seat-inventory.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";

const DAEMON_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOMAIN_DIR = join(DAEMON_ROOT, "src", "domain");

const FORBIDDEN_PREDICATE_NAME =
  /^(sharesConnection|isConnectionShared|serves(?:Outbox|Store|Repository|Db|Database)|readsSame|sameConnection)/;

/**
 * Remaining domain/ files still carrying transitional connection/store-identity predicates (workspaces-pocg.30).
 * This list may ONLY shrink as slices P2a..P5 land; it reaches [] in P5.
 */
const DOMAIN_CONNECTION_IDENTITY_RATCHET: readonly string[] = [
  "agent-images/resume-token-facts.ts",
  "applied-launch-observation-reads.ts",
  "applied-launch-observation-store.ts",
  "bootstrap-repository.ts",
  "checkpoint-store.ts",
  "continuity-states.ts",
  "discovery-repository.ts",
  "external-install-executor.ts",
  "install-repository.ts",
  "launch-ledger.ts",
  "mission-control/mission-control-action-log.ts",
  "native-permission-records.ts",
  "native-permission-store.ts",
  "node-inventory.ts",
  "occupant-invalidator.ts",
  "outbox-handler.ts",
  "package-repository.ts",
  "persona-release-drift.ts",
  "pod-repository.ts",
  "projection-manifest-store.ts",
  "ps-projection.ts",
  "queue-items.ts",
  "queue-repository.ts",
  "queue-transition-log.ts",
  "queue-waiting.ts",
  "queue-wake-repository.ts",
  "rig-teardown.ts",
  "runtime-verifications.ts",
  "runtime-verifier.ts",
  "seat-attention-reconciler.ts",
  "seat-delivery-guard.ts",
  "seat-identity-store.ts",
  "seat-messaging/message-store.ts",
  "seat-pending-renewal.ts",
  "seat/seat-inventory-facts.ts",
  "seat/seat-reader.ts",
  "seat/seat-writer.ts",
  "session-name-lookup.ts",
  "session-reconciler.ts",
  "session-records.ts",
  "session-registry.ts",
  "session-transport.ts",
  "snapshot-capture-store.ts",
  "snapshot-capture.ts",
  "snapshot-repository.ts",
  "startup-orchestrator.ts",
  "watchdog-jobs.ts",
];

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function findConnectionIdentityDeclarations(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isMethodSignature(node) ||
      ts.isPropertySignature(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isPropertyAssignment(node)
    ) {
      const name = propertyNameText(node.name);
      if (name && FORBIDDEN_PREDICATE_NAME.test(name)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.name.getStart(sf));
        hits.push(`${fileName}:${line + 1}:${name}`);
      }
    } else if (ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.text;
      if (FORBIDDEN_PREDICATE_NAME.test(name)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.name.getStart(sf));
        hits.push(`${fileName}:${line + 1}:${name}`);
      }
    } else if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      const name = node.literal.text;
      if (FORBIDDEN_PREDICATE_NAME.test(name)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.literal.getStart(sf));
        hits.push(`${fileName}:${line + 1}:${name}`);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return hits;
}

describe("workspaces-pocg.30 domain connection/store-identity predicate census (AST ratchet)", () => {
  it("positive controls: catches every declaration form and ignores comments and domain callbacks", () => {
    const planted = [
      "export interface Foo { sharesConnectionWith(h: unknown): boolean; }",
      "export class Bar { isConnectionSharedBy(p: unknown): boolean { return false; } }",
      "export type Baz = { servesOutbox(o: unknown): boolean };",
      "export const obj = { readsSameEventsAs: () => true, sharesConnectionWith: () => true };",
      "export class Getter { get sameConnection(): boolean { return false; } }",
      'export type Picked = Pick<Foo, "sharesConnectionWith">;',
    ].join("\n");
    const hits = findConnectionIdentityDeclarations(planted, "planted.ts");
    expect(hits).toEqual([
      "planted.ts:1:sharesConnectionWith",
      "planted.ts:2:isConnectionSharedBy",
      "planted.ts:3:servesOutbox",
      "planted.ts:4:readsSameEventsAs",
      "planted.ts:4:sharesConnectionWith",
      "planted.ts:5:sameConnection",
      "planted.ts:6:sharesConnectionWith",
    ]);

    const clean = [
      "// sharesConnectionWith is only in a comment",
      "export function auth(sharesRig: () => boolean) { return sharesRig(); }",
      "export interface CleanPort { append(x: string): void; }",
    ].join("\n");
    expect(findConnectionIdentityDeclarations(clean, "clean.ts")).toEqual([]);
  });

  it("scans the full domain/ population (>= 700 files) and matches the shrinking ratchet exactly (47 remaining after P1)", () => {
    const domainFiles = walkTs(DOMAIN_DIR).sort();
    expect(domainFiles.length).toBeGreaterThanOrEqual(700);

    const filesWithPredicates: string[] = [];
    for (const full of domainFiles) {
      const rel = relative(DOMAIN_DIR, full).replace(/\\/g, "/");
      const hits = findConnectionIdentityDeclarations(readFileSync(full, "utf8"), rel);
      if (hits.length > 0) filesWithPredicates.push(rel);
    }

    const unexpected = filesWithPredicates.filter((f) => !DOMAIN_CONNECTION_IDENTITY_RATCHET.includes(f));
    const stale = DOMAIN_CONNECTION_IDENTITY_RATCHET.filter((f) => !filesWithPredicates.includes(f));
    expect(unexpected, "unexpected domain/ files declaring connection/store-identity predicates").toEqual([]);
    expect(stale, "stale ratchet entries (shrink DOMAIN_CONNECTION_IDENTITY_RATCHET when a slice retires them)").toEqual([]);
    expect(filesWithPredicates).toEqual([...DOMAIN_CONNECTION_IDENTITY_RATCHET]);
  });

  it("P1 workflow and telemetry domain classes carry no connection-identity methods on their prototypes", () => {
    expect("sharesConnectionWith" in WorkflowInstanceStore.prototype).toBe(false);
    expect("isConnectionSharedBy" in WorkflowInstanceStore.prototype).toBe(false);
    expect("sharesConnectionWith" in WorkflowStepTrailLog.prototype).toBe(false);
    expect("isConnectionSharedBy" in WorkflowStepTrailLog.prototype).toBe(false);
  });

  it("sqlite-connection-identity fails closed on unknown instances and unifies S32 + P1 SQLite adapters", () => {
    const dbA = createDb();
    const dbB = createDb();
    try {
      const unknown = {};
      const unknownConn = sqliteConnectionOf(unknown);
      expect(sqliteDbFor(unknown)).toBeUndefined();
      expect(unknownConn.sharesConnectionWith(dbA)).toBe(false);
      expect(unknownConn.sharesConnectionWith(undefined)).toBe(false);
      expect(unknownConn.sharesConnectionWith(null)).toBe(false);
      expect(unknownConn.isConnectionSharedBy(sqliteConnectionOf({}))).toBe(false);
      expect(unknownConn.isConnectionSharedBy(UNAVAILABLE_SESSION_RECORDS)).toBe(false);
      expect(unknownConn.isConnectionSharedBy({ sharesConnectionWith: () => true })).toBe(false);

      const bound = {};
      bindSqliteConnection(bound, dbA);
      expect(sqliteDbFor(bound)).toBe(dbA);
      expect(sqliteConnectionOf(bound).sharesConnectionWith(dbA)).toBe(true);
      expect(sqliteConnectionOf(bound).sharesConnectionWith(dbB)).toBe(false);
      expect(unknownConn.isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(false);
      expect(sqliteConnectionOf(bound).isConnectionSharedBy(unknownConn)).toBe(false);

      // One identity mechanism covers both S32 adapters and all P1 adapters.
      const onA = [
        new SqliteRigEventLog(dbA),
        new SqliteSeatStartupFacts(dbA),
        new SqliteWorkflowSpecs(dbA),
        new SqliteWorkflowInstances(dbA),
        new SqliteWorkflowStepTrails(dbA),
        new SqliteQueueTransitionTelemetry(dbA),
      ];
      const onB = [
        new SqliteRigEventLog(dbB),
        new SqliteSeatStartupFacts(dbB),
        new SqliteWorkflowSpecs(dbB),
        new SqliteWorkflowInstances(dbB),
        new SqliteWorkflowStepTrails(dbB),
        new SqliteQueueTransitionTelemetry(dbB),
      ];
      for (const adapter of onA) {
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbA)).toBe(true);
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbB)).toBe(false);
        expect(sqliteConnectionOf(adapter).isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(true);
        expect(sqliteConnectionOf(adapter).isConnectionSharedBy(unknownConn)).toBe(false);
      }
      for (const adapter of onB) {
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbA)).toBe(false);
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbB)).toBe(true);
        expect(sqliteConnectionOf(adapter).isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(false);
      }
    } finally {
      dbA.close();
      dbB.close();
    }
  });

  it("threat-line fail-closed pin: every P1 guard refuses an unregistered/unknown instance with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownTelemetry = stubOf<QueueTransitionTelemetry>({});
      const unknownSpecs = stubOf<WorkflowSpecs>({});
      const unknownInstances = stubOf<WorkflowInstances>({});
      const unknownTrails = stubOf<WorkflowStepTrails>({});
      const sessionNames = new SqliteSessionNameLookup(db);
      const queueItems = new SqliteQueueItems(db);
      const watchdogJobs = new SqliteWatchdogJobs(db);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const queueRepo = composeQueueRepository(db, eventBus);
      const validSpecs = new SqliteWorkflowSpecs(db);
      const validInstances = new SqliteWorkflowInstances(db);
      const validTrails = new SqliteWorkflowStepTrails(db);

      expect(() => new SqliteTelemetryHistoryFacts(db, unknownTelemetry)).toThrow("telemetry_queue_source_unavailable");
      expect(() => assertSqliteQueuePortsShare(db, { ...sqliteQueuePorts(db), telemetry: unknownTelemetry })).toThrow(
        "QueueRepository: queuePorts.telemetry must share the repository's database connection",
      );
      expect(() => composeWorkflowKeepalivePolicy({ db, queueItems, watchdogJobs, workflowInstances: unknownInstances })).toThrow(
        "makeWorkflowKeepalivePolicy: workflowInstances must read the same database connection as db",
      );
      expect(() => new SqliteOperatingPostureRecords(db, { sessionNames, items: queueItems, workflowInstances: unknownInstances })).toThrow(
        "OperatingPostureService: workflowInstances must read the same database connection as db",
      );
      expect(() => new SqliteSliceDetailRigs(db, { items: queueItems, workflowInstances: unknownInstances })).toThrow(
        "SliceDetailProjector: workflowInstances must read the same database connection as db",
      );
      expect(() => new SqliteSliceDetailRigs(db, { items: queueItems, workflowInstances: validInstances, workflowStepTrails: unknownTrails })).toThrow(
        "SliceDetailProjector: workflowStepTrails must read the same database connection as db",
      );

      const baseRuntime = {
        db,
        sessionNames,
        inventory: refusingSeatInventory(),
        eventBus,
        queueRepo,
        workflowSpecs: validSpecs,
        workflowInstances: validInstances,
        workflowStepTrails: validTrails,
        credentialFiles: NO_CREDENTIAL_FILES,
        hostRegistryPath: testHostRegistryPath,
      };
      expect(() => composeWorkflowRuntime({ ...baseRuntime, workflowSpecs: unknownSpecs })).toThrow(
        "WorkflowRuntime: workflowSpecs must read the same database connection as db (the spec cache reads workflow_instances to see which versions unfinished work pins)",
      );
      expect(() => composeWorkflowRuntime({ ...baseRuntime, workflowInstances: unknownInstances })).toThrow(
        "WorkflowRuntime: workflowInstances must be the store of the runtime's own connection (it runs the instance writes inside its transaction on that connection)",
      );
      expect(() => composeWorkflowRuntime({ ...baseRuntime, workflowStepTrails: unknownTrails })).toThrow(
        "WorkflowRuntime: workflowStepTrails must be the store of the runtime's own connection (it runs the trail appends inside its transaction on that connection)",
      );
    } finally {
      db.close();
    }
  });
});

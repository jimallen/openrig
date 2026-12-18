import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteClassificationAttempts } from "../src/adapters/sqlite-classification-attempts.js";
import { SqliteClassifierLeases } from "../src/adapters/sqlite-classifier-leases.js";
import { SqliteProjectClassifications } from "../src/adapters/sqlite-project-classifications.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { ClassificationAttemptError, ClassificationAttemptLedger, classificationAttemptView } from "../src/domain/classification-attempts.js";
import { ClassifierLeaseManager } from "../src/domain/classifier-lease-manager.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ProjectClassifier } from "../src/domain/project-classifier.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { InvalidTimeValueError, MAX_EVIDENCE_EPOCH_BYTES, mintEvidenceEpoch, parseInstant } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readInterfaceProp(relPath: string, interfaceName: string, propName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === propName && member.type) {
          found = member.type.getText(sf);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${propName} not found in ${relPath}`);
  return found;
}

function readUnionVariantProp(relPath: string, typeName: string, kindValue: string, propName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === typeName && ts.isUnionTypeNode(node.type)) {
      for (const branch of node.type.types) {
        if (!ts.isTypeLiteralNode(branch)) continue;
        let matchesKind = false;
        let propType: string | undefined;
        for (const member of branch.members) {
          if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.type) {
            if (member.name.text === "kind" && member.type.getText(sf) === `"${kindValue}"`) matchesKind = true;
            if (member.name.text === propName) propType = member.type.getText(sf);
          }
        }
        if (matchesKind && propType !== undefined) found = propType;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${typeName}[kind=${kindValue}].${propName} not found in ${relPath}`);
  return found;
}

function makeWorld(nowFn: () => Date, leaseNowFn: () => Date = nowFn) {
  const db = createDb();
  opened.push(db);
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const leases = new SqliteClassifierLeases(db, bus);
  const attempts = new SqliteClassificationAttempts(db, leases);
  const classifications = new SqliteProjectClassifications(db, bus, leases, attempts);
  const stream = new StreamStore(new SqliteStreamItems(db, bus, nodeMonotonicClock), bus);
  const leaseManager = new ClassifierLeaseManager(leases, bus, { clock: c5ClockFromDate(leaseNowFn) });
  const ledger = new ClassificationAttemptLedger(attempts, leaseManager, { clock: c5ClockFromDate(nowFn) });
  const classifier = new ProjectClassifier(classifications, bus, leaseManager, { clock: c5ClockFromDate(nowFn) });
  return { db, leases, attempts, classifications, stream, leaseManager, ledger, classifier };
}

describe("workspaces-pocg.27 Slice 4a: Classification Attempts, Decisions & EvidenceEpoch VO", () => {
  it("pins all 8 Slice 4a port types to EvidenceEpoch / Instant", () => {
    const attemptsFile = "../src/domain/classification-attempts.ts";
    const portsFile = "../src/domain/classification-ports.ts";

    expect(readInterfaceProp(attemptsFile, "AttemptIdentity", "evidenceEpoch")).toBe("EvidenceEpoch");
    expect(readInterfaceProp(portsFile, "NewClassificationAttempt", "at")).toBe("Instant");
    expect(readUnionVariantProp(portsFile, "BeginDecision", "reissue", "at")).toBe("Instant");
    expect(readUnionVariantProp(portsFile, "BeginDecision", "exhaust", "at")).toBe("Instant");
    expect(readUnionVariantProp(portsFile, "FinishDecision", "set", "at")).toBe("Instant");
    expect(readInterfaceProp(portsFile, "EligibleQuery", "evidenceEpoch")).toBe("EvidenceEpoch");
    expect(readInterfaceProp(portsFile, "EligibleQuery", "nowIso")).toBe("Instant");
    expect(readInterfaceProp(portsFile, "EligibleQuery", "inFlightCutoffIso")).toBe("Instant");
    expect(readUnionVariantProp(portsFile, "RecordDecision", "insert", "settleAttempt")).toBe("{ attemptId: string; at: Instant } | null");
  });

  it("mintEvidenceEpoch accepts canonical values byte-identically and rejects blank, padded, or oversized strings", () => {
    expect(MAX_EVIDENCE_EPOCH_BYTES).toBe(128);
    expect(mintEvidenceEpoch("0")).toBe("0");
    expect(mintEvidenceEpoch("evidence:sha256:abc")).toBe("evidence:sha256:abc");
    const exact128 = "e".repeat(128);
    expect(mintEvidenceEpoch(exact128)).toBe(exact128);

    for (const bad of ["", "   ", " 0", "0 ", "\t0\n", "e".repeat(129), "é".repeat(65)]) {
      let caught: unknown;
      try {
        mintEvidenceEpoch(bad, "test");
      } catch (err) {
        caught = err;
      }
      expect(caught, JSON.stringify(bad)).toBeInstanceOf(InvalidTimeValueError);
      if (caught instanceof InvalidTimeValueError) {
        expect(caught.code).toBe("invalid_time_value");
        expect(caught.kind).toBe("evidence-epoch");
      }
    }
  });

  it("ClassificationAttemptLedger rejects blank, whitespace-padded, and oversized evidenceEpoch with invalid_attempt_identity and keeps valid epochs byte-identical", () => {
    const t0 = new Date("2026-11-23T10:00:00.250Z");
    const w = makeWorld(() => t0);
    w.stream.emit({ streamItemId: "item-1", sourceSession: "src@rig", body: "hello" });
    const lease = w.leaseManager.acquire("c@rig");

    for (const bad of ["", "   ", " 0 ", "e".repeat(129)]) {
      let caughtBegin: unknown;
      try {
        w.ledger.begin({ streamItemId: "item-1", classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: bad, leaseId: lease.leaseId, classifierSession: "c@rig" });
      } catch (err) {
        caughtBegin = err;
      }
      expect(caughtBegin, `begin(${JSON.stringify(bad)})`).toBeInstanceOf(ClassificationAttemptError);
      if (caughtBegin instanceof ClassificationAttemptError) {
        expect(caughtBegin.code).toBe("invalid_attempt_identity");
      }

      let caughtEligible: unknown;
      try {
        w.ledger.eligible({ classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: bad });
      } catch (err) {
        caughtEligible = err;
      }
      expect(caughtEligible, `eligible(${JSON.stringify(bad)})`).toBeInstanceOf(ClassificationAttemptError);
      if (caughtEligible instanceof ClassificationAttemptError) {
        expect(caughtEligible.code).toBe("invalid_attempt_identity");
      }
    }

    const begun = w.ledger.begin({
      streamItemId: "item-1",
      classifierVersion: "c1",
      taxonomyVersion: "t1",
      evidenceEpoch: "evidence:sha256:abc",
      leaseId: lease.leaseId,
      classifierSession: "c@rig",
    });
    expect(begun.evidenceEpoch).toBe("evidence:sha256:abc");
    expect(classificationAttemptView(begun).evidenceEpoch).toBe("evidence:sha256:abc");
    expect(begun.createdAt.text).toBe("2026-11-23T10:00:00.250Z");
  });

  it("SqliteClassificationAttempts.getById refuses damaged stored evidence_epoch with InvalidTimeValueError", () => {
    const t0 = new Date("2026-11-23T10:00:00.250Z");
    const w = makeWorld(() => t0);
    w.stream.emit({ streamItemId: "item-1", sourceSession: "src@rig", body: "hello" });
    const lease = w.leaseManager.acquire("c@rig");
    const begun = w.ledger.begin({
      streamItemId: "item-1",
      classifierVersion: "c1",
      taxonomyVersion: "t1",
      evidenceEpoch: "0",
      leaseId: lease.leaseId,
      classifierSession: "c@rig",
    });

    for (const bad of ["", " 0 ", "x".repeat(129)]) {
      w.db.prepare("UPDATE classification_attempts SET evidence_epoch = ? WHERE attempt_id = ?").run(bad, begun.attemptId);
      let caught: unknown;
      try {
        w.attempts.getById(begun.attemptId);
      } catch (err) {
        caught = err;
      }
      expect(caught, JSON.stringify(bad)).toBeInstanceOf(InvalidTimeValueError);
      if (caught instanceof InvalidTimeValueError) {
        expect(caught.kind).toBe("evidence-epoch");
      }
    }
  });

  it("ClassificationAttemptLedger and ProjectClassifier throw InvalidTimeValueError on invalid clock Date and persist canonical Instant when valid", () => {
    const leaseClock = new Date("2026-11-23T10:00:00.250Z");
    let clock = new Date("2026-11-23T10:00:00.250Z");
    const w = makeWorld(() => clock, () => leaseClock);
    w.stream.emit({ streamItemId: "item-1", sourceSession: "src@rig", body: "hello" });
    w.stream.emit({ streamItemId: "item-2", sourceSession: "src@rig", body: "world" });
    w.stream.emit({ streamItemId: "item-3", sourceSession: "src@rig", body: "again" });
    const lease = w.leaseManager.acquire("c@rig");

    const attempt = w.ledger.begin({
      streamItemId: "item-1",
      classifierVersion: "c1",
      taxonomyVersion: "t1",
      evidenceEpoch: "0",
      leaseId: lease.leaseId,
      classifierSession: "c@rig",
    });
    const recorded = w.classifier.classify({
      streamItemId: "item-1",
      classificationType: "idea",
      classificationDestination: "planning@rig",
      leaseId: lease.leaseId,
      classifierVersion: "c1",
      taxonomyVersion: "t1",
      classifierSession: "c@rig",
      attemptId: attempt.attemptId,
      executionId: attempt.executionId,
    });
    expect(recorded.streamItemId).toBe("item-1");
    expect(w.attempts.getById(attempt.attemptId)?.updatedAt.text).toBe(parseInstant("2026-11-23T10:00:00.250Z"));

    const attempt2 = w.ledger.begin({
      streamItemId: "item-2",
      classifierVersion: "c1",
      taxonomyVersion: "t1",
      evidenceEpoch: "0",
      leaseId: lease.leaseId,
      classifierSession: "c@rig",
    });

    clock = new Date(Number.NaN);
    expect(() => w.ledger.begin({
      streamItemId: "item-3",
      classifierVersion: "c1",
      taxonomyVersion: "t1",
      evidenceEpoch: "0",
      leaseId: lease.leaseId,
      classifierSession: "c@rig",
    })).toThrow(InvalidTimeValueError);
    expect(() => w.ledger.eligible({ classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: "0" })).toThrow(InvalidTimeValueError);
    expect(() => w.ledger.abstain({ attemptId: attempt2.attemptId, executionId: attempt2.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: "r" })).toThrow(InvalidTimeValueError);
    expect(() => w.ledger.fail({ attemptId: attempt2.attemptId, executionId: attempt2.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: "r" })).toThrow(InvalidTimeValueError);
  });
});

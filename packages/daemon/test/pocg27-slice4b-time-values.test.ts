import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteClassifierLeases } from "../src/adapters/sqlite-classifier-leases.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { ClassifierLeaseManager, classifierLeaseView } from "../src/domain/classifier-lease-manager.js";
import { EventBus } from "../src/domain/event-bus.js";
import { InvalidTimeValueError, parseInstant, storedTimeOf } from "../src/domain/time-values.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { must } from "./helpers/must.js";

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

function readInterfaceMethodParam(relPath: string, interfaceName: string, methodName: string, paramName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name) && member.name.text === methodName) {
          for (const param of member.parameters) {
            if (ts.isIdentifier(param.name) && param.name.text === paramName && param.type) {
              found = param.type.getText(sf);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${methodName}(${paramName}) not found in ${relPath}`);
  return found;
}

function readRigEventVariantProp(relPath: string, eventType: string, propName: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "RigEvent" && ts.isUnionTypeNode(node.type)) {
      for (const branch of node.type.types) {
        if (!ts.isTypeLiteralNode(branch)) continue;
        let matches = false;
        let propType: string | undefined;
        for (const member of branch.members) {
          if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.type) {
            if (member.name.text === "type" && member.type.getText(sf) === `"${eventType}"`) matches = true;
            if (member.name.text === propName) propType = member.type.getText(sf);
          }
        }
        if (matches && propType !== undefined) found = propType;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`RigEvent[type=${eventType}].${propName} not found in ${relPath}`);
  return found;
}

function makeWorld(opts?: { now?: () => Date; isAlive?: (session: string) => boolean; ttlMs?: number }) {
  const db = createDb();
  opened.push(db);
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const leases = new SqliteClassifierLeases(db, bus);
  const manager = new ClassifierLeaseManager(leases, bus, {
    ttlMs: opts?.ttlMs ?? 60_000,
    clock: c5ClockFromDate(opts?.now ?? (() => new Date())),
    ...(opts?.isAlive ? { isAlive: opts.isAlive } : {}),
  });
  const captured: PersistedEvent[] = [];
  bus.subscribe((e) => captured.push(e));
  return { db, bus, leases, manager, captured };
}

describe("workspaces-pocg.27 Slice 4b: Classifier Leases & RigEvent.lastHeartbeat", () => {
  it("pins all 4 Slice 4b port and domain types to Instant / StoredTime / TimeText", () => {
    expect(readInterfaceMethodParam("../src/domain/classification-ports.ts", "ClassifierLeases", "extend", "lastHeartbeat")).toBe("Instant");
    expect(readInterfaceMethodParam("../src/domain/classification-ports.ts", "ClassifierLeases", "extend", "expiresAt")).toBe("Instant");
    expect(readInterfaceProp("../src/domain/classifier-lease-manager.ts", "ClassifierLease", "lastHeartbeat")).toBe("StoredTime");
    expect(readRigEventVariantProp("../src/domain/rig-event-types.ts", "classifier.dead", "lastHeartbeat")).toBe("TimeText");
  });

  it("SqliteClassifierLeases reads last_heartbeat as StoredTime across canonical, SQLite-UTC, empty, and damaged rows while classifierLeaseView preserves exact text", () => {
    const w = makeWorld({ now: () => new Date("2026-11-23T10:00:00.000Z") });
    const acquired = w.manager.acquire("alice@rig");

    const cases: { raw: string; expectedAt: string | null }[] = [
      { raw: "2026-11-23T10:00:00.250Z", expectedAt: "2026-11-23T10:00:00.250Z" },
      { raw: "2026-11-23 10:00:00", expectedAt: "2026-11-23T10:00:00.000Z" },
      { raw: "not-a-date", expectedAt: null },
      { raw: "", expectedAt: null },
    ];

    for (const c of cases) {
      w.db.prepare("UPDATE classifier_leases SET last_heartbeat = ? WHERE lease_id = ?").run(c.raw, acquired.leaseId);
      const byId = w.leases.findById(acquired.leaseId);
      const active = w.leases.findActive();
      const listed = w.leases.list({ limit: 10 })[0];
      for (const row of [byId, active, listed]) {
        expect(row, c.raw).not.toBeNull();
        expect(must(row).lastHeartbeat).toEqual({ text: c.raw, at: c.expectedAt });
        expect(classifierLeaseView(must(row)).lastHeartbeat).toBe(c.raw);
      }
    }
  });

  it("evaluateDeadness emits classifier.dead with verbatim TimeText lastHeartbeat across canonical, SQLite-UTC, and damaged stored rows", () => {
    for (const raw of ["2026-11-23T10:00:00.250Z", "2026-11-23 10:00:00", "not-a-date"]) {
      const w = makeWorld({
        now: () => new Date("2026-11-23T10:05:00.000Z"),
        isAlive: () => false,
      });
      const lease = w.manager.acquire("alice@rig");
      w.db.prepare("UPDATE classifier_leases SET last_heartbeat = ? WHERE lease_id = ?").run(raw, lease.leaseId);

      const expired = w.manager.evaluateDeadness();
      expect(expired?.state).toBe("expired");
      const deadEvent = w.captured.find((e) => e.type === "classifier.dead");
      expect(deadEvent, raw).toBeDefined();
      if (deadEvent) {
        expect(typeof deadEvent.lastHeartbeat).toBe("string");
        expect(deadEvent.lastHeartbeat).toBe(raw);
      }

      const persistedRow = w.db
        .prepare("SELECT payload FROM events WHERE type = 'classifier.dead' ORDER BY seq DESC LIMIT 1")
        .get();
      expect(persistedRow, raw).toBeDefined();
      const payload =
        typeof persistedRow === "object" && persistedRow !== null && "payload" in persistedRow && typeof persistedRow.payload === "string"
          ? persistedRow.payload
          : "";
      const parsed: unknown = JSON.parse(payload);
      expect(typeof parsed === "object" && parsed !== null && "lastHeartbeat" in parsed ? parsed.lastHeartbeat : null).toBe(raw);
    }
  });

  it("ClassifierLeaseManager.heartbeat passes canonical Instant to leases.extend and throws InvalidTimeValueError on invalid clock Date", () => {
    let clock = new Date("2026-11-23T10:00:00.250Z");
    const w = makeWorld({ now: () => clock, ttlMs: 60_000 });
    const extendSpy = vi.spyOn(w.leases, "extend");

    const lease = w.manager.acquire("alice@rig");
    clock = new Date("2026-11-23T10:00:30.250Z");
    const beat = w.manager.heartbeat(lease.leaseId, "alice@rig");

    expect(extendSpy).toHaveBeenCalledWith(
      lease.leaseId,
      parseInstant("2026-11-23T10:00:30.250Z"),
      parseInstant("2026-11-23T10:01:30.250Z"),
    );
    expect(beat.lastHeartbeat).toEqual(storedTimeOf("2026-11-23T10:00:30.250Z"));
    expect(beat.expiresAt).toEqual(storedTimeOf("2026-11-23T10:01:30.250Z"));

    clock = new Date(Number.NaN);
    expect(() => w.manager.heartbeat(lease.leaseId, "alice@rig")).toThrow(InvalidTimeValueError);
  });
});

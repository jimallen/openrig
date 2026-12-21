import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { createFullTestDb } from "./helpers/test-app.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { CLAUDE_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { attachTerminalActivityAndWork } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { InvalidTimeValueError, parseInstant } from "../src/domain/time-values.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { occupantGeneration } from "../src/domain/occupant-generation.js";
const opened: Database.Database[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.open) db.close();
});

function readPropertyType(relPath: string, interfaceName: string, propPath: readonly string[]): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);

  function findInMembers(members: ts.NodeArray<ts.TypeElement>, rest: readonly string[]): string | undefined {
    const [head, ...tail] = rest;
    for (const member of members) {
      if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === head && member.type) {
        if (tail.length === 0) return member.type.getText(sf);
        const typeLit = unwrapTypeLiteral(member.type);
        if (typeLit) return findInMembers(typeLit.members, tail);
      }
    }
    return undefined;
  }

  function unwrapTypeLiteral(node: ts.TypeNode): ts.TypeLiteralNode | undefined {
    if (ts.isTypeLiteralNode(node)) return node;
    if (ts.isParenthesizedTypeNode(node)) return unwrapTypeLiteral(node.type);
    if (ts.isUnionTypeNode(node)) {
      for (const branch of node.types) {
        const lit = unwrapTypeLiteral(branch);
        if (lit) return lit;
      }
    }
    return undefined;
  }

  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      found = findInMembers(node.members, propPath);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`${interfaceName}.${propPath.join(".")} not found in ${relPath}`);
  return found;
}

describe("workspaces-pocg.27 Slice 8: Projections, Seat Startup Facts & NodeInventoryEntry.lastSwap", () => {
  it("pins all 5 Slice 8 port/projection fields (plus ArbitratedSeatState.lastSwap.at) to StoredTime / TimeText / Instant", () => {
    expect(readPropertyType("../src/domain/ps-projection.ts", "PsRigSummary", ["archivedAt"])).toBe("StoredTime | null");
    expect(readPropertyType("../src/domain/ps-projection.ts", "PsRigSummary", ["latestSnapshotAt"])).toBe("StoredTime | null");
    expect(readPropertyType("../src/domain/seat-startup-facts.ts", "EligibleSession", ["bindingUpdatedAt"])).toBe("TimeText | null");
    expect(readPropertyType("../src/domain/seat-startup-facts.ts", "EligibleSession", ["startupCompletedAt"])).toBe("TimeText | null");
    expect(readPropertyType("../src/domain/node-inventory-types.ts", "NodeInventoryEntry", ["activityState", "lastSwap", "at"])).toBe("Instant");
    expect(readPropertyType("../src/domain/activity-taxonomy.ts", "ArbitratedSeatState", ["lastSwap", "at"])).toBe("Instant");
  });

  it("SqlitePsProjectionFacts maps archived_at and latest_snapshot_at to StoredTime; PsProjectionService projects valid SQLite UTC / ISO and degrades damaged latest_snapshot_at to null", () => {
    const db = createFullTestDb();
    opened.push(db);

    const facts = new SqlitePsProjectionFacts(db);
    const ps = new PsProjectionService({ clock: systemClock, facts, inventory: inventoryOver(db) });

    // Rig 1: SQLite UTC datetime strings (normal column format)
    db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run("rig-utc", "rig-utc", "2026-10-14 04:20:00");
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, 'manual', 'complete', '{}', ?)").run("snap-utc", "rig-utc", "2026-10-14 04:25:00");

    // Rig 2: Canonical ISO string with Z (previously broken by naive `+ "Z"`)
    db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, NULL)").run("rig-iso", "rig-iso");
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, 'manual', 'complete', '{}', ?)").run("snap-iso", "rig-iso", "2026-10-14T04:25:00.000Z");

    // Rig 3: Damaged/unparseable DB text in both columns (must not throw; archivedAt preserves verbatim text; latestSnapshot degrades to null instead of "NaNd NaNh ago")
    db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run("rig-dmg", "rig-dmg", "not-a-date");
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, 'manual', 'complete', '{}', ?)").run("snap-dmg", "rig-dmg", "corrupted-snapshot-ts");

    const rows = facts.listRigSummaries({ includeArchived: true });
    const rowByName = new Map(rows.map((r) => [r.name, r]));

    expect(rowByName.get("rig-utc")?.archivedAt).toEqual({ at: parseInstant("2026-10-14T04:20:00.000Z"), text: "2026-10-14 04:20:00" });
    expect(rowByName.get("rig-utc")?.latestSnapshotAt).toEqual({ at: parseInstant("2026-10-14T04:25:00.000Z"), text: "2026-10-14 04:25:00" });

    expect(rowByName.get("rig-iso")?.archivedAt).toBeNull();
    expect(rowByName.get("rig-iso")?.latestSnapshotAt).toEqual({ at: parseInstant("2026-10-14T04:25:00.000Z"), text: "2026-10-14T04:25:00.000Z" });

    expect(rowByName.get("rig-dmg")?.archivedAt).toEqual({ at: null, text: "not-a-date" });
    expect(rowByName.get("rig-dmg")?.latestSnapshotAt).toEqual({ at: null, text: "corrupted-snapshot-ts" });

    const entries = ps.getEntries({ includeArchived: true });
    const entryByName = new Map(entries.map((e) => [e.name, e]));

    expect(entryByName.get("rig-utc")?.archivedAt).toBe("2026-10-14 04:20:00");
    expect(entryByName.get("rig-utc")?.isArchived).toBe(true);
    expect(entryByName.get("rig-utc")?.latestSnapshot).toMatch(/ago$/);
    expect(entryByName.get("rig-utc")?.latestSnapshot).not.toContain("NaN");

    expect(entryByName.get("rig-iso")?.archivedAt).toBeNull();
    expect(entryByName.get("rig-iso")?.isArchived).toBe(false);
    expect(entryByName.get("rig-iso")?.latestSnapshot).toMatch(/ago$/);
    expect(entryByName.get("rig-iso")?.latestSnapshot).not.toContain("NaN");

    expect(entryByName.get("rig-dmg")?.archivedAt).toBe("not-a-date");
    expect(entryByName.get("rig-dmg")?.isArchived).toBe(true);
    expect(entryByName.get("rig-dmg")?.latestSnapshot).toBeNull();
  });

  it("SqliteSeatStartupFacts wraps binding_updated_at and startup_completed_at as verbatim TimeText (including damaged rows) without throwing", () => {
    const db = createFullTestDb();
    opened.push(db);

    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("s8-facts");
    const node = rigs.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    const sess = registry.registerSession(node.id, mintSessionName("dev-impl@s8-facts"));
    db.prepare("UPDATE sessions SET status = 'running', startup_status = 'ready', startup_completed_at = ? WHERE id = ?")
      .run("damaged-startup-ts", sess.id);
    seedSeatBinding(registry, node.id, { tmuxSession: "dev-impl@s8-facts", tmuxPane: "%9" });
    db.prepare("UPDATE bindings SET updated_at = ? WHERE node_id = ?").run("2026-10-14 04:30:00", node.id);

    const facts = new SqliteSeatStartupFacts(db);
    const candidates = facts.latestSeatSessions(node.id);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.startupCompletedAt).toBe("damaged-startup-ts");
    expect(candidates[0]?.bindingUpdatedAt).toBe("2026-10-14 04:30:00");
  });

  it("SeatActivityService.declareOccupantSwap mints lastSwap.at as canonical Instant, projects onto NodeInventoryEntry.activityState.lastSwap, and rejects Invalid Date", () => {
    const db = createFullTestDb();
    opened.push(db);

    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const registry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("s8-swap");
    const node = rigs.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
    const name = mintSessionName("dev-impl@s8-swap");
    const sess = registry.registerSession(node.id, name);
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sess.id);

    const fixedMs = Date.UTC(2026, 9, 14, 4, 45, 12, 345);
    let clockMs = fixedMs;
    const seatActivity = new SeatActivityService({
      tmux: { readPaneLastActivity: () => Promise.resolve(null) },
      defaultWindowSeconds: 3,
      clock: { now: () => c1InstantOf((() => new Date(clockMs))()) },
    });
    seatActivity.declareRungInventory({ seatNodeId: node.id, sessionName: name }, CLAUDE_ACTIVITY_RUNG_INVENTORY);
    seatActivity.declareOccupantSwap(node.id, occupantGeneration("gen-2"));

    const arb = seatActivity.getSeatState(node.id);
    expect(arb?.lastSwap).toEqual({ generation: "gen-2", at: parseInstant("2026-10-14T04:45:12.345Z") });

    const inventory = inventoryOver(db);
    const entries = attachTerminalActivityAndWork(inventory.ofRig(rig.id), {
      assignedWork: () => inventory.assignedWorkBySession(),
      seatActivity,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.activityState?.lastSwap).toEqual({
      generation: "gen-2",
      at: parseInstant("2026-10-14T04:45:12.345Z"),
    });

    // Invalid clock refuses loudly via InvalidTimeValueError
    clockMs = Number.NaN;
    expect(() => { seatActivity.declareOccupantSwap(node.id, occupantGeneration("gen-3")); }).toThrow(InvalidTimeValueError);
  });
});

import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { runQueueRetentionSweepWithBatches } from "../src/domain/queue/queue-retention.js";

/** Count persistence imports and direct SQLite operations, ignoring comments and strings. */
function persistenceSites(source: string): string[] {
  const file = ts.createSourceFile("queue-retention.ts", source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === "better-sqlite3") hits.push("sqlite import");
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ["prepare", "transaction"].includes(node.expression.name.text)) hits.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return hits;
}

describe("queue retention persistence boundary", () => {
  it("detects both imports and direct SQL operations", () => {
    expect(persistenceSites('import type DB from "better-sqlite3"; db.prepare("x"); db.transaction(fn);'))
      .toEqual(["sqlite import", "prepare", "transaction"]);
  });
  it("keeps SQLite imports and operations out of the domain module", () => {
    const source = readFileSync(new URL("../src/domain/queue/queue-retention.ts", import.meta.url), "utf8");
    expect(persistenceSites(source)).toEqual([]);
  });
});

it("drains each retention batch through its outbound port", async () => {
  let archives = 0;
  let watchdog = 0;
  let usage = 0;
  let yields = 0;
  const summary = await runQueueRetentionSweepWithBatches({
    archive: () => ++archives === 1 ? { archivedQitems: 1, archivedRows: 2 } : { archivedQitems: 0, archivedRows: 0 },
    pruneWatchdog: () => ({ deletedRows: ++watchdog === 1 ? 3 : 0 }),
    pruneUsage: () => ({ deletedRows: ++usage === 1 ? 4 : 0 }),
    yieldToLoop: () => { yields++; return Promise.resolve(); },
  }, { nowIso: "2026-07-08T00:00:00.000Z" });
  expect(summary).toEqual({ archivedQitems: 1, archivedRows: 2, watchdogDeleted: 3,
    usageSamplesDeleted: 4, transitionBatches: 1, watchdogBatches: 1, usageSamplesBatches: 1 });
  expect([archives, watchdog, usage, yields]).toEqual([2, 2, 2, 3]);
});

import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { readdirSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { appendEventInTransaction, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { QueueTransitions } from "../src/domain/queue-transition-log.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { wireViewEventBridge } from "../src/domain/view-event-bridge.js";
import { ViewProjector, type ViewChangeEventSink, type ViewProjectorQueueItems } from "../src/domain/view-projector.js";
import { parseInstant } from "../src/domain/time-values.js";
import { FakeCustomViews } from "./helpers/fake-custom-views.js";
import { systemClock } from "../src/adapters/system-clock.js";

const SRC_ROOT = resolve(import.meta.dirname, "../src");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function parseIdentifiersAndImports(filePath: string): { imports: string[]; identifiers: Set<string>; newViewProjectorCount: number } {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports: string[] = [];
  const identifiers: Set<string> = new Set();
  let newViewProjectorCount = 0;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
    }
    if (ts.isIdentifier(node)) {
      identifiers.add(node.text);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "ViewProjector") {
      newViewProjectorCount += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, identifiers, newViewProjectorCount };
}

function makeFakeItems(): ViewProjectorQueueItems {
  return {
    pickupQueueItemsForView: vi.fn(),
    podLoadForView: vi.fn(),
    recentQueueItemsForView: vi.fn(),
    founderQueueItemsForView: vi.fn(),
    escalationQueueItemsForView: vi.fn(),
    heldQueueItemsForView: vi.fn(),
  };
}

function makeMemorySink(): { sink: ViewChangeEventSink; calls: { viewName: string; cause: string }[] } {
  const calls: { viewName: string; cause: string }[] = [];
  return {
    calls,
    sink: {
      persistViewChanged(viewName, cause) {
        calls.push({ viewName, cause });
      },
    },
  };
}

describe("custom views without a database in the projector", () => {
  it("registers, updates, lists and evaluates a custom view through its port", () => {
    const views = new FakeCustomViews();
    const clock = { now: () => parseInstant("2001-02-03T04:05:06.000Z") };
    const { sink } = makeMemorySink();
    const projector = new ViewProjector(views, {} as QueueTransitions, makeFakeItems(), sink, { clock });
    const first = projector.registerCustomView({ viewName: "mine", definition: "SELECT 42 AS answer", registeredBySession: "operator@rig" });
    const updated = projector.registerCustomView({ viewName: "mine", definition: "SELECT 42 AS answer", registeredBySession: "next@rig" });
    expect(updated).toMatchObject({ viewId: first.viewId, registeredBySession: "next@rig" });
    expect(projector.list().custom).toEqual([updated]);
    expect(projector.show("mine", { limit: 7 })).toMatchObject({ rows: [{ answer: 42 }], rowCount: 1 });
    expect(views.executed).toEqual([{ definition: "SELECT 42 AS answer", limit: 7 }]);
    expect(projector.getCustomView("mine")?.lastEvaluatedAt).toBe("2001-02-03T04:05:06.000Z");
  });

  it("names query errors through the projector without recording an evaluation", () => {
    const views = new FakeCustomViews();
    const { sink } = makeMemorySink();
    const projector = new ViewProjector(views, {} as QueueTransitions, makeFakeItems(), sink, { clock: systemClock });
    const view = projector.registerCustomView({ viewName: "broken", definition: "invalid SQL", registeredBySession: "operator@rig" });
    expect(() => projector.show("broken")).toThrow("custom view 'broken' query failed");
    expect(views.getById(view.viewId)?.lastEvaluatedAt).toBeNull();
  });

  it("delegates notifyViewChanged to the injected ViewChangeEventSink without SQLite or EventBus", () => {
    const views = new FakeCustomViews();
    const { sink, calls } = makeMemorySink();
    const projector = new ViewProjector(views, {} as QueueTransitions, makeFakeItems(), sink, { clock: systemClock });
    projector.notifyViewChanged("recently-active", "queue.created");
    projector.notifyViewChanged("activity", "inbox.denied");
    expect(calls).toEqual([
      { viewName: "recently-active", cause: "queue.created" },
      { viewName: "activity", cause: "inbox.denied" },
    ]);

    const failing = new ViewProjector(views, {} as QueueTransitions, makeFakeItems(), {
      persistViewChanged() {
        throw new Error("sink unavailable");
      },
    }, { clock: systemClock });
    expect(() => { failing.notifyViewChanged("held", "queue.updated"); }).toThrow("sink unavailable");
  });
});

describe("ViewProjector U11 hexagonal seam and SQLite composition contract", () => {
  it("keeps EventBus, persistWithinTransaction, sharesQueueSnapshot, and sharesConnectionWith out of domain view ports", () => {
    const vp = parseIdentifiersAndImports(join(SRC_ROOT, "domain/view-projector.ts"));
    expect(vp.imports).not.toContain("./event-bus.js");
    expect(vp.identifiers.has("EventBus")).toBe(false);
    expect(vp.identifiers.has("persistWithinTransaction")).toBe(false);
    expect(vp.identifiers.has("sharesQueueSnapshot")).toBe(false);
    expect(vp.identifiers.has("sharesConnectionWith")).toBe(false);

    const cv = parseIdentifiersAndImports(join(SRC_ROOT, "domain/custom-views.ts"));
    expect(cv.imports).not.toContain("./queue-items.js");
    expect(cv.identifiers.has("QueueItems")).toBe(false);
    expect(cv.identifiers.has("sharesQueueSnapshot")).toBe(false);
  });

  it("constructs ViewProjector in src/ exclusively inside adapters/sqlite-custom-views.ts", () => {
    const callers = walkTsFiles(SRC_ROOT)
      .filter((file) => parseIdentifiersAndImports(file).newViewProjectorCount > 0)
      .map((file) => relative(SRC_ROOT, file).split("\\").join("/"));
    expect(callers).toEqual(["adapters/sqlite-custom-views.ts"]);
  });

  it("composeViewProjector refuses foreign-connection QueueItems with the verbatim guard text", () => {
    const db = createDb();
    const other = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema]);
      migrate(other, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema]);
      const ports = sqliteQueuePorts(db);
      const foreignPorts = sqliteQueuePorts(other);
      expect(() => composeViewProjector(db, ports.transitions, foreignPorts.items, { clock: systemClock }))
        .toThrow("ViewProjector: Queue items must use the same database connection as db");
    } finally {
      other.close();
      db.close();
    }
  });

  it("composeViewProjector persists view.changed via SQLite without direct EventBus echo, and drains via wireViewEventBridge", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema]);
      const bus = new EventBus(new SqliteRigEventLog(db));
      const ports = sqliteQueuePorts(db);
      const projector = composeViewProjector(db, ports.transitions, ports.items, { clock: systemClock });
      const heard: PersistedEvent[] = [];
      bus.subscribe((event) => {
        heard.push(event);
      });

      // Direct call persists to events without fan-out echo.
      projector.notifyViewChanged("recently-active", "manual-check");
      expect(heard).toEqual([]);
      expect(bus.replayAll(0)).toMatchObject([
        { type: "view.changed", viewName: "recently-active", cause: "manual-check" },
      ]);

      // Wired through view-event-bridge, committed events drain then deliver bridge view.changed rows once each.
      const stop = wireViewEventBridge(bus, projector);
      try {
        const committed = db.transaction(() =>
          appendEventInTransaction(db, {
            type: "inbox.denied",
            inboxId: "inbox-u11-check",
            destinationSession: "bob@rig",
            senderSession: "alice@rig",
            reason: "check",
          }),
        )();
        bus.notifySubscribers(committed);
      } finally {
        stop();
      }
      expect(heard.map((e) => e.type)).toEqual(["view.changed", "inbox.denied", "view.changed"]);
      expect(heard[2]).toMatchObject({ type: "view.changed", viewName: "activity", cause: "inbox.denied" });
    } finally {
      db.close();
    }
  });
});

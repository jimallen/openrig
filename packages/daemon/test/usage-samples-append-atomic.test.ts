// workspaces-pocg.9 U6a (verify-sec finding): a UsageSamples append is ONE atomic question. Two connections to the same database file append the
// same sample, the second connection landing between the first one's look at the latest row and its write: exactly one of them is added, and
// the series holds one row. The adapter used to read the latest row and insert in two statements; this schedule put identical rows in twice.
// The interleaving is forced by running the second connection's append right after the first connection's read of the series, whatever
// statement that is. When the adapter asks the question in one statement there is no such read, and the rows then pin the outcome alone.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { ContextSampleInput, ProviderWindowSampleInput } from "../src/domain/usage-samples.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";

const NOW = parseInstant("2026-11-23T10:00:00.000Z");
const CONTEXT: ContextSampleInput = { nodeId: mintNodeId("n1"), seatSession: "a@r", source: "fixture", sampledAt: timeTextOf(NOW), totalInputTokens: 10, totalOutputTokens: 5, usedPercentage: 12 };
const WINDOW: ProviderWindowSampleInput = { seatSession: "a@r", window: "five_hour", usedPercent: 40, resetsAt: timeTextOf("2026-11-23T15:00:00.000Z"), asOf: NOW };

const open: Database.Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of open.splice(0)) d.close();
  for (const dir of dirs.splice(0)) {
    for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
    fs.rmdirSync(dir);
  }
});

function twoConnections() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-append-"));
  dirs.push(dir);
  const file = path.join(dir, "db.sqlite");
  const a = createDb(file); open.push(a);
  migrate(a, ALL_MIGRATIONS);
  const b = createDb(file); open.push(b);
  return { a, b };
}

type Fn = (...args: unknown[]) => unknown;
const bound = (fn: Fn, self: object): Fn => fn.bind(self);

/** A view of `db` whose first INSERT into usage_samples first runs `between`: the other connection's append lands after this connection has looked
 *  at the series (if it looks at all) and before its write. Whatever the statements are, the interleaving holds for the adapter's one statement too. */
function interleaved(db: Database.Database, between: () => void): Database.Database {
  let fired = false;
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== "prepare" || typeof value !== "function") return typeof value === "function" ? bound(value as Fn, target) : value;
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!/^\s*INSERT\s+INTO\s+usage_samples/i.test(sql)) return stmt;
        return new Proxy(stmt, {
          get(s, p) {
            const member = Reflect.get(s, p, s) as unknown;
            if (p !== "run" || typeof member !== "function") return typeof member === "function" ? bound(member as Fn, s) : member;
            return (...args: unknown[]) => {
              if (!fired) { fired = true; between(); }
              return (member as Fn).apply(s, args);
            };
          },
        });
      };
    },
  });
}

const count = (db: Database.Database) => (db.prepare("SELECT COUNT(*) AS n FROM usage_samples").get() as { n: number }).n;

describe("a usage sample append is atomic across connections (workspaces-pocg.9 U6a)", () => {
  it("context lane: the same sample appended by two connections, the second landing mid-append, is stored once: the connection that wrote first added it, the other did not", () => {
    const { a, b } = twoConnections();
    const second = new SqliteUsageSamples(b);
    let seconds: boolean | null = null;
    const first = new SqliteUsageSamples(interleaved(a, () => { seconds = second.appendContextSample(CONTEXT, NOW); }));
    const firsts = first.appendContextSample(CONTEXT, NOW);
    expect(count(a)).toBe(1);
    expect({ firsts, seconds }).toEqual({ firsts: false, seconds: true }); // the second connection wrote first, so the first one's append is the repeat
  });

  it("provider-window lane: the same sample appended by two connections, the second landing mid-append, is stored once: the connection that wrote first added it, the other did not", () => {
    const { a, b } = twoConnections();
    const second = new SqliteUsageSamples(b);
    let seconds: boolean | null = null;
    const first = new SqliteUsageSamples(interleaved(a, () => { seconds = second.appendProviderWindowSample(WINDOW, NOW); }));
    const firsts = first.appendProviderWindowSample(WINDOW, NOW);
    expect(count(a)).toBe(1);
    expect({ firsts, seconds }).toEqual({ firsts: false, seconds: true }); // the second connection wrote first, so the first one's append is the repeat
  });

  it("control, one connection each in turn: the repeat is refused, a changed sample is added, and the old sample appended after it is added again (advance only against the latest row)", () => {
    const { a, b } = twoConnections();
    const one = new SqliteUsageSamples(a); const two = new SqliteUsageSamples(b);
    expect(one.appendContextSample(CONTEXT, NOW)).toBe(true);
    expect(two.appendContextSample(CONTEXT, NOW)).toBe(false);
    expect(two.appendContextSample({ ...CONTEXT, totalInputTokens: 11 }, NOW)).toBe(true);
    expect(one.appendContextSample(CONTEXT, NOW)).toBe(true);
    expect(one.appendProviderWindowSample(WINDOW, NOW)).toBe(true);
    expect(two.appendProviderWindowSample(WINDOW, NOW)).toBe(false);
    expect(two.appendProviderWindowSample({ ...WINDOW, usedPercent: 41 }, NOW)).toBe(true);
    expect(one.appendProviderWindowSample(WINDOW, NOW)).toBe(true);
    expect(count(a)).toBe(6);
  });

  it("control, a sample with no sampling time: its repeat is refused (an absent value equals an absent value), as before the append became one statement", () => {
    const { a } = twoConnections();
    const one = new SqliteUsageSamples(a);
    const undated = { ...CONTEXT, sampledAt: null, usedPercentage: null };
    expect(one.appendContextSample(undated, NOW)).toBe(true);
    expect(one.appendContextSample(undated, NOW)).toBe(false);
    expect(count(a)).toBe(1);
  });
});

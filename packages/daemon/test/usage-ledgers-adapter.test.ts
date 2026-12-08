// workspaces-pocg.9 U6b: the SQLite adapters of the Pi and pda usage ledger ports answer the read questions in the order and over the
// rows the port promises. Real SQLite, migrated with ALL_MIGRATIONS; these rows speak to the adapters directly because the cost view
// does not observe the order of a session's entries nor which entries an OpenRouter request listing includes.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import type { PiLedgerFact } from "../src/domain/provider/pi/pi-usage-ledger.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";

const dbs: Database.Database[] = [];
afterEach(() => { for (const d of dbs.splice(0)) d.close(); });
function migrated(): Database.Database { const d = createDb(); dbs.push(d); migrate(d, ALL_MIGRATIONS); return d; }

const at = (s: number) => instantOf(new Date(Date.UTC(2026, 10, 23, 9, 0, s)));
const piFact = (entryId: string, s: number, over: Partial<PiLedgerFact> = {}): PiLedgerFact => ({
  entryId, parentEntryId: null, entryTimestamp: timeTextOf(at(s)), kind: "assistant", usageCategory: null, provider: "openrouter", model: "m",
  input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costTotal: 0.01, stopReason: "stop", api: "openai-completions", responseId: `gen-${entryId}`,
  origin: "own", ...over,
});
const piInput = (facts: PiLedgerFact[]) => ({ seatSession: "p@r", nodeId: null, generation: null, piSessionId: "s1", facts });

// workspaces-pocg.15: the ledger writes a fact's time as its text, and a replay of that fact matches the row by that text.
describe("SqlitePiUsage writes and matches an entry's time as its text (workspaces-pocg.15)", () => {
  it("stores the time as written, and a replay of the same fact fills the request correlation the row lacked", () => {
    const d = migrated();
    const pi = new SqlitePiUsage(d);
    const fact = piFact("bare", 1, { entryTimestamp: timeTextOf("2026-11-23T09:00:01Z"), api: null, responseId: null });
    pi.record(piInput([fact]), at(20));
    expect(d.prepare("SELECT entry_timestamp, response_id FROM pi_usage_entries").get())
      .toEqual({ entry_timestamp: "2026-11-23T09:00:01Z", response_id: null });
    pi.record(piInput([{ ...fact, api: "openai-completions", responseId: "gen-bare" }]), at(30));
    expect(d.prepare("SELECT entry_timestamp, response_id FROM pi_usage_entries").get())
      .toEqual({ entry_timestamp: "2026-11-23T09:00:01Z", response_id: "gen-bare" });
  });
});

describe("SqlitePiUsage answers the ledger's read questions (workspaces-pocg.9 U6b)", () => {
  it("openRouterRequests lists the seat's own OpenRouter assistant turns only: an inherited or non-OpenRouter turn is not a request", () => {
    const pi = new SqlitePiUsage(migrated());
    pi.record(piInput([piFact("own1", 1), piFact("inh1", 2, { origin: "inherited" }), piFact("unk1", 3, { origin: "unknown" }),
      piFact("zai1", 4, { provider: "zai" }), piFact("use1", 5, { kind: "usage" })]), at(10));
    expect(pi.openRouterRequests("p@r", "s1").map((r) => r.responseId)).toEqual(["gen-own1"]);
  });
  it("a database without the charge table holds entries but not charges, and answers no charge outcome rather than failing", () => {
    const d = migrated();
    d.exec("DROP TABLE pi_usage_charges");
    const pi = new SqlitePiUsage(d);
    expect([pi.holdsEntries(), pi.holdsCharges()]).toEqual([true, false]);
    expect(pi.hasChargeOutcome("s1")).toBe(false);
  });
  it("sessionEntries lists a session's entries by entry time, then arrival, whatever order they were recorded in", () => {
    const pi = new SqlitePiUsage(migrated());
    pi.record(piInput([piFact("late", 9), piFact("early", 1), piFact("mid", 5)]), at(20));
    expect(pi.sessionEntries("p@r", "s1").map((e) => e.entryTimestamp.text)).toEqual([at(1), at(5), at(9)]);
  });
  it("sessionEntries hands back each entry's time as the text Pi wrote, not its parsed instant (workspaces-pocg.15)", () => {
    const pi = new SqlitePiUsage(migrated());
    pi.record(piInput([piFact("e1", 1, { entryTimestamp: timeTextOf("2026-11-23T09:00:01Z") })]), at(20));
    expect(pi.sessionEntries("p@r", "s1").map((e) => e.entryTimestamp)).toEqual([{ at: "2026-11-23T09:00:01.000Z", text: "2026-11-23T09:00:01Z" }]);
  });
});

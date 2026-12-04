// workspaces-pocg.20 (U11c of pocg.9): the readers of outbox_entries ask question-family methods on the outbox port. Three domain readers held the
// table's SQL: the queue repository's wake-group reads, the RSI outbox-unsettled source and the watchdog wake obligation. They now ask OutboxCustody,
// and this census fails if any domain file outside the outbox's own two files holds the table name in code again.
// The three files that still hold it (outbox-handler.ts, seat-messaging/message-store.ts, seat-messaging/message-ledger.ts) are the outbox custody's and
// the message store's own bodies: workspaces-pocg.17 (U11a-3) moves those classes to adapters/, and this list then shrinks to nothing. The list is an
// EXACT match, so a new holder fails it and the removal of an old one fails it too (the list is edited with that unit).
// Comments are not code, so the scan reads each file with its comments removed; strings, SQL text and identifiers all count.
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = nodePath.resolve(fileURLToPath(new URL("../src/", import.meta.url)));
const TABLE = "outbox_entries";
/** What still holds the table in the domain after pocg.17 moved OutboxHandler (and MessageStore's class) to adapters/: the ledger (U13b) and the store's two raw-db readers. */
const CUSTODY_BODIES = ["domain/seat-messaging/message-ledger.ts", "domain/seat-messaging/message-store.ts"];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = nodePath.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : entry.name.endsWith(".ts") ? [full] : [];
  });
}
const rel = (file: string) => nodePath.relative(SRC, file).split(nodePath.sep).join("/");
/** A file's code: block comments and whole-line comments removed (a trailing `// ...` after code stays, which only makes the scan stricter). */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("pocg.20: the domain holds no outbox_entries query outside the custody's own bodies", () => {
  const domainFiles = walk(nodePath.join(SRC, "domain"));

  it("scans every domain file (the population is printed, so a clean zero is not a wrong filter)", () => {
    expect(domainFiles.length).toBeGreaterThan(300);
    for (const reader of ["domain/queue-repository.ts", "domain/watchdog-delivery-status.ts"]) expect(domainFiles.map(rel)).toContain(reader);
  });

  it("the holders are exactly the custody bodies still in the domain after pocg.17", () => {
    const holders = domainFiles.filter((file) => code(fs.readFileSync(file, "utf8")).includes(TABLE)).map(rel).sort();
    expect(holders).toEqual(CUSTODY_BODIES);
  });

  it("positive control: the scan sees the name in code and ignores it in comments", () => {
    expect(code(`const q = "SELECT 1 FROM ${TABLE}";`)).toContain(TABLE);
    expect(code(`// ${TABLE} in a comment\n/* ${TABLE} */\nconst x = 1;`)).not.toContain(TABLE);
  });

  it("the composition root hands the queue repository its pump-row reader with the pump (the base answer with no custody attached)", () => {
    const startup = fs.readFileSync(nodePath.join(SRC, "startup.ts"), "utf8");
    expect(startup).toMatch(/queueRepoInstance\.attachMessagePump\(tmuxAdapter\.messageHandOff, messageObligations, \((\w+)\) => new OutboxHandler\(\1, new DeliveryAttributionLedger\(\)\)\)/);
  });

  it("the composition root hands the watchdog obligation the outbox port", () => {
    const startup = fs.readFileSync(nodePath.join(SRC, "startup.ts"), "utf8");
    expect(startup).toMatch(/watchdogWakeObligation\(\{[\s\S]{0,200}outbox:/);
  });
});

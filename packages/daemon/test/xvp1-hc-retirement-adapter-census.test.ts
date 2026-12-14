// workspaces-xvp1 (nzmp F005): the outbox adapter no longer owns the retirement policy or either hc label set. What it keeps is the
// compare-and-set: a row the domain judged retirable but that settled before the UPDATE ran is left as it was.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { labelForTmuxSend, OutboxHandlerError } from "../src/domain/outbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import type { HcPendingSend } from "../src/adapters/hc-delivery.js";

const DAEMON_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const DOMAIN_MODULE = "domain/terminal/hc-unsettled-retirement.ts";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

describe("census: the hc label sets are written once, in the domain (workspaces-xvp1)", () => {
  const files = sourceFiles(DAEMON_SRC);
  const hits = (pattern: RegExp) => files.flatMap((full) => {
    const rel = path.relative(DAEMON_SRC, full).split(path.sep).join("/");
    return readFileSync(full, "utf8").split("\n").flatMap((text, i) => (pattern.test(text) ? [`${rel}:${String(i + 1)}`] : []));
  });

  it("the population is the daemon source tree", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files.some((f) => f.endsWith(DOMAIN_MODULE))).toBe(true);
  });

  it("no SQL in daemon source lists hc labels by hand", () => {
    expect(hits(/IN \('(?:waiting_on_person|outcome_unknown|crash_reconciled|send_gone)'/)).toEqual([]);
  });

  it("no daemon source outside the domain module defines an hc label list", () => {
    expect(hits(/=\s*\[\s*"waiting_on_person",\s*"outcome_unknown"/).filter((h) => !h.startsWith(`${DOMAIN_MODULE}:`))).toEqual([]);
  });
});

// Far from the wall clock, so nothing here passes by reading Date.now().
const T0 = Date.parse("2031-03-04T05:00:00.000Z");
const sqliteStamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const PENDING: HcPendingSend = {
  version: 1, seat: "reviewer@rig", address: "t4", token: null, sendStartedAtMs: T0, preTurn: 0, preStatus: null, preReported: false,
  commandLed: false, preScreen: null, pasteEchoes: false,
};

describe("the adapter's compare-and-set (workspaces-xvp1)", () => {
  let db: Database.Database;
  let outbox: OutboxHandler;
  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS); outbox = new OutboxHandler(db);
    outbox.record({ messageClass: "content", outboxId: "o-1", senderSession: "planner@rig", destinationSession: "reviewer@rig", body: "x", auditPointer: "o-1", identityProvenance: "transport:v1" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(sqliteStamp(T0 - 16 * 60_000), "o-1");
    outbox.markIndeterminate("o-1", labelForTmuxSend({ ok: false, path: "hc", reason: "waiting_on_person", hcPending: PENDING }));
  });
  afterEach(() => db.close());

  const state = () => db.prepare("SELECT delivery_state AS s, retired_by AS by FROM outbox_entries WHERE outbox_id = 'o-1'").get() as { s: string; by: string | null };

  it("control: a retirable row is retired, with who and why", () => {
    const entry = outbox.retireHcUnsettled("o-1", "reviewer@rig", "operator@rig", "looked", T0);
    expect(entry.deliveryState).toBe("retired");
    expect(state()).toEqual({ s: "retired", by: "operator@rig" });
  });

  // Each shape breaks exactly one of the UPDATE's three conditions (state, path, label), so dropping any one of them is seen.
  it.each([
    ["settled delivered", "delivered", "hc", "verified_after_wait"],
    ["settled failed, label still unsettled", "failed", "hc", "send_gone"],
    ["relabelled by another writer, still indeterminate", "indeterminate", "hc", "superseded"],
    ["moved to another path, still indeterminate and unsettled", "indeterminate", "tmux", "waiting_on_person"],
  ])("a row %s after the decision read it is not retired: the UPDATE's own condition refuses it", (_shape, deliveryState, deliveryPath, ackEvidence) => {
    // Change the row between the read the decision uses and the UPDATE: after `prepare` of the retiring UPDATE, before it runs.
    const prepare = db.prepare.bind(db);
    Object.defineProperty(db, "prepare", {
      configurable: true,
      value: (sql: string) => {
        if (sql.includes("SET delivery_state = 'retired'")) {
          prepare("UPDATE outbox_entries SET delivery_state = ?, delivery_path = ?, ack_evidence = ? WHERE outbox_id = 'o-1'").run(deliveryState, deliveryPath, ackEvidence);
        }
        return prepare(sql);
      },
    });
    let caught: unknown;
    try { outbox.retireHcUnsettled("o-1", "reviewer@rig", "operator@rig", "looked", T0); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(OutboxHandlerError);
    expect(caught instanceof OutboxHandlerError && caught.code).toBe("not_unsettled");
    expect(caught instanceof OutboxHandlerError && caught.message).toBe("outbox o-1 was settled while this ran; nothing was changed.");
    expect(state()).toEqual({ s: deliveryState, by: null });
  });

  it("a refusal from the domain reaches the caller as the same OutboxHandlerError code, with the row untouched", () => {
    expect(() => outbox.retireHcUnsettled("o-1", "other@rig", "operator@rig", "looked", T0)).toThrow(expect.objectContaining({ code: "wrong_seat" }));
    expect(() => outbox.retireHcUnsettled("o-1", "reviewer@rig", "operator@rig", "looked", T0 - 2 * 60_000)).toThrow(expect.objectContaining({ code: "not_escalated" }));
    expect(state()).toEqual({ s: "indeterminate", by: null });
  });
});

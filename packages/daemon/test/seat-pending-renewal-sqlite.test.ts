import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { instantOf } from "../src/domain/time-values.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { createTestApp } from "./helpers/test-app.js";
import { PendingRenewalRunner } from "../src/adapters/pending-renewal-runner.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";

const row = { id: "renew-1", seat: "dev@rig", requestedAt: "2026-12-02T10:00:00.000Z", expiresAt: "2026-12-03T10:00:00.000Z", source: "rebuild", reason: "refresh", requestedBy: "lead@rig", state: "pending" };

describe("pending renewal persistence", () => {
  it("refuses an application wired to a different renewal database", () => {
    const db = createDb(); const other = createDb();
    try {
      migrate(db, ALL_MIGRATIONS); migrate(other, ALL_MIGRATIONS);
      expect(() => createTestApp(db, { pendingRenewals: new SqlitePendingRenewal(other) })).toThrow("pendingRenewals must share the same db handle");
    } finally { db.close(); other.close(); }
  });

  it("refuses an executor bound to a different store", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePendingRenewal(db);
      const runner = new PendingRenewalRunner(new SqlitePendingRenewal(db), () => Promise.resolve(null));
      expect(() => createTestApp(db, { pendingRenewals: store, pendingRenewalRunner: runner })).toThrow("pendingRenewalRunner must use the pendingRenewals store");
    } finally { db.close(); }
  });

  it("an absent lifecycle guard leaves the request pending and reports why", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const now = new Date(); const store = new SqlitePendingRenewal(db);
      store.create({ ...row, requestedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString() });
      const eventAt = instantOf(now);
      const runner = new PendingRenewalRunner(store, () => Promise.resolve({ backgroundEvidence: "observed" as const, facts: {
        seat: { sessionName: sessionName(row.seat), logicalId: logicalId("dev"), runtime: "claude-code", running: true },
        history: [{ state: "idle" as const, reason: "Stop", evidenceSource: "runtime_hook" as const, sampledAt: eventAt, eventAt, evidence: "Stop", rawEvent: "Stop", rawSubtype: null, runtime: "claude-code", fallback: false, stale: false, generation: null }],
        ownedWork: 0, liveState: "idle" as const, backgroundJobs: 0, orchestrator: "lead@rig", now: new Date(), thresholdMinutes: 0,
      } }));
      createTestApp(db, { pendingRenewals: store, pendingRenewalRunner: runner });
      await runner.tick();
      expect(store.list()[0]).toMatchObject({ state: "pending", detail: "The lifecycle guard is unavailable." });
    } finally { db.close(); }
  });

  it("a claim survives a database reopen and cannot be claimed or cancelled again", () => {
    const dir = mkdtempSync(join(tmpdir(), "renewal-"));
    const path = join(dir, "state.db");
    let db = createDb(path);
    try {
      migrate(db, ALL_MIGRATIONS);
      let store = new SqlitePendingRenewal(db);
      store.create(row);
      expect(store.claim(row.id, "2026-12-02T12:00:00.000Z")).toBe(true);
      db.close(); db = createDb(path); store = new SqlitePendingRenewal(db);
      expect(store.list(row.seat)[0]).toMatchObject({ state: "claimed" });
      expect(store.claim(row.id, "2026-12-02T12:00:00.000Z")).toBe(false);
      expect(store.cancel(row.id)).toBe(false);
      expect(store.pending()).toEqual([]);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("two database connections cannot claim the same request", () => {
    const dir = mkdtempSync(join(tmpdir(), "renewal-cas-"));
    const path = join(dir, "state.db"); const first = createDb(path); let second: ReturnType<typeof createDb> | undefined;
    try {
      migrate(first, ALL_MIGRATIONS); second = createDb(path);
      const a = new SqlitePendingRenewal(first), b = new SqlitePendingRenewal(second);
      a.create(row);
      const results = [a.claim(row.id, "2026-12-02T12:00:00.000Z"), b.claim(row.id, "2026-12-02T12:00:00.000Z")];
      expect(results.filter(Boolean)).toHaveLength(1);
    } finally { second?.close(); first.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("a claimed row is exposed as outcome unknown to API readers", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePendingRenewal(db); store.create(row);
      expect(store.claim(row.id, "2026-12-02T12:00:00.000Z")).toBe(true);
      const { app } = createTestApp(db, { pendingRenewals: store });
      const result = await app.request(`/api/seat/renewals/${encodeURIComponent(row.seat)}`);
      expect(await result.json()).toMatchObject({ renewals: [{ id: row.id, state: "claimed", status: "unknown" }] });
    } finally { db.close(); }
  });

  it("an expired row cannot be claimed even if the sweep has not marked it yet", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePendingRenewal(db);
      store.create(row);
      expect(store.claim(row.id, row.expiresAt)).toBe(false);
      store.expireDue(row.expiresAt);
      expect(store.list()[0]).toMatchObject({ state: "expired" });
    } finally { db.close(); }
  });
  it("cancellation wins the compare-and-set claim", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePendingRenewal(db);
      store.create(row);
      expect(store.cancel(row.id)).toBe(true);
      expect(store.claim(row.id, "2026-12-02T12:00:00.000Z")).toBe(false);
      expect(store.list()[0]).toMatchObject({ state: "cancelled" });
    } finally { db.close(); }
  });

  it("runner tick expires overdue pending rows through store.expireDue (workspaces-39r49 L729(3) M3)", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new SqlitePendingRenewal(db);
      store.create({ ...row, requestedAt: "2020-01-01T00:00:00.000Z", expiresAt: "2020-01-01T00:05:00.000Z" });
      const runner = new PendingRenewalRunner(store, () => Promise.resolve(null));
      runner.bind({
        hold: () => Promise.resolve(null),
        handover: () => Promise.resolve({ ok: false, deferred: false, message: "should not run for expired row" }),
      });
      await runner.tick();
      expect(store.list()[0]).toMatchObject({ id: row.id, state: "expired" });
    } finally { db.close(); }
  });
});

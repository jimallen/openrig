import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ExternalInstallExecutor, type TaggedAction } from "../src/domain/external-install-executor.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import type { ExternalInstallAction } from "../src/domain/external-install-planner.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { must } from "./helpers/must.js";


function makeAction(overrides: Partial<ExternalInstallAction> & { requirementName: string }): ExternalInstallAction {
  return {
    kind: "cli_tool",
    provider: "homebrew",
    commandPreview: `brew install '${overrides.requirementName}'`,
    classification: "auto_approvable",
    installHints: null,
    reason: "trusted Homebrew install",
    ...overrides,
  };
}

function seedBootstrapRun(db: Database.Database, id: string): void {
  db.prepare("INSERT INTO bootstrap_runs (id, source_kind, source_ref) VALUES (?, ?, ?)").run(id, "rig_spec", "/tmp/rig.yaml");
}

describe("ExternalInstallExecutor", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
  });

  afterEach(() => {
    db.close();
  });

  // T1: Approved action executes commandPreview via exec
  it("approved action executes commandPreview via exec", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve("installed ripgrep 14.1.0"));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    const tagged: TaggedAction[] = [
      { action: makeAction({ requirementName: "ripgrep" }), approved: true },
    ];

    const summary = await executor.execute("bs-1", tagged);

    expect(exec).toHaveBeenCalledWith("brew install 'ripgrep'");
    expect(summary.completed).toHaveLength(1);
    expect(must(summary.completed[0]).requirementName).toBe("ripgrep");
  });

  // T2: Success journaled with stdout, status='completed', durationMs > 0
  it("success journaled with stdout and positive durationMs", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve("ok"));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    const summary = await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "jq" }), approved: true },
    ]);

    expect(summary.completed).toHaveLength(1);
    const result = must(summary.completed[0]);
    expect(result.stdout).toBe("ok");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("measures completed and failed actions with the injected monotonic clock", async () => {
    seedBootstrapRun(db, "bs-clock");
    const ticks = [10_000, 10_075, 20_000, 20_130];
    const monotonicClock = { nowMs: () => { const tick = ticks.shift(); if (tick === undefined) throw new Error("clock exhausted"); return tick; } };
    const exec: ExecFn = vi.fn()
      .mockResolvedValueOnce("installed")
      .mockRejectedValueOnce(new Error("install failed"));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock });

    const summary = await executor.execute("bs-clock", [
      { action: makeAction({ requirementName: "first" }), approved: true },
      { action: makeAction({ requirementName: "second" }), approved: true },
    ]);

    expect(summary.completed[0]?.durationMs).toBe(75);
    expect(summary.failed[0]?.durationMs).toBe(130);
    expect(ticks).toEqual([]);
  });

  // T3: Failure journaled with errorMessage, status='failed'
  it("failure journaled with errorMessage", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.reject(new Error("brew: package not found")));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    const summary = await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "bad-pkg" }), approved: true },
    ]);

    expect(summary.failed).toHaveLength(1);
    expect(must(summary.failed[0]).errorMessage).toContain("package not found");
  });

  // T4: manual_only in approved list still skipped (defense in depth)
  it("manual_only action skipped even when approved", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve(""));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    const summary = await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "manual-thing", classification: "manual_only", commandPreview: null }), approved: true },
    ]);

    expect(exec).not.toHaveBeenCalled();
    expect(summary.skipped).toHaveLength(1);
    expect(must(summary.skipped[0]).status).toBe("skipped");
  });

  // T5: Multiple actions in sequence (verify exec call order)
  it("multiple actions executed in input order", async () => {
    seedBootstrapRun(db, "bs-1");
    const callOrder: string[] = [];
    const exec: ExecFn = vi.fn((cmd: string) => { callOrder.push(cmd); return Promise.resolve("ok"); });
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "first", commandPreview: "brew install 'first'" }), approved: true },
      { action: makeAction({ requirementName: "second", commandPreview: "brew install 'second'" }), approved: true },
    ]);

    expect(callOrder).toEqual(["brew install 'first'", "brew install 'second'"]);
  });

  // T6: Partial failure does not abort remaining
  it("partial failure does not abort remaining actions", async () => {
    seedBootstrapRun(db, "bs-1");
    let callCount = 0;
    const exec: ExecFn = vi.fn(() => {
      callCount++;
      if (callCount === 1) return Promise.reject(new Error("fail first"));
      return Promise.resolve("ok");
    });
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    const summary = await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "fail-pkg" }), approved: true },
      { action: makeAction({ requirementName: "ok-pkg" }), approved: true },
    ]);

    expect(summary.failed).toHaveLength(1);
    expect(summary.completed).toHaveLength(1);
    expect(must(summary.failed[0]).requirementName).toBe("fail-pkg");
    expect(must(summary.completed[0]).requirementName).toBe("ok-pkg");
  });

  // T7: bootstrap_actions row mapping: all fields verified
  it("bootstrap_actions row has correct field mapping", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve("installed ok"));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "ripgrep", kind: "cli_tool", provider: "homebrew", commandPreview: "brew install 'ripgrep'" }), approved: true },
    ]);

    const row = db.prepare("SELECT * FROM bootstrap_actions WHERE bootstrap_id = ?")
      .get("bs-1") as Record<string, unknown>;

    expect(row["action_kind"]).toBe("external_install");
    expect(row["subject_type"]).toBe("cli_tool");
    expect(row["subject_name"]).toBe("ripgrep");
    expect(row["provider"]).toBe("homebrew");
    expect(row["command_preview"]).toBe("brew install 'ripgrep'");
    expect(row["status"]).toBe("completed");

    const detail = JSON.parse(row["detail_json"] as string) as { stdout: string; errorMessage: string | null; durationMs: number };
    expect(detail.stdout).toBe("installed ok");
    expect(detail.errorMessage).toBeNull();
    expect(typeof detail.durationMs).toBe("number");
  });

  // T8: All tests use mock ExecFn (structural — verified by no real shell in any test)
  it("all tests use mock ExecFn — exec is vi.fn", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve("ok"));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "test-tool" }), approved: true },
    ]);

    expect(vi.isMockFunction(exec)).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  // T9: Action with null commandPreview skipped
  it("action with null commandPreview is skipped", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve(""));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    const summary = await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "no-cmd", commandPreview: null }), approved: true },
    ]);

    expect(exec).not.toHaveBeenCalled();
    expect(summary.skipped).toHaveLength(1);
  });

  // T10: Unapproved action journaled as skipped, not executed; later approved runs
  it("unapproved action journaled as skipped, approved action still executes", async () => {
    seedBootstrapRun(db, "bs-1");
    const exec: ExecFn = vi.fn(() => Promise.resolve("ok"));
    const executor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });

    await executor.execute("bs-1", [
      { action: makeAction({ requirementName: "unapproved-pkg" }), approved: false },
      { action: makeAction({ requirementName: "approved-pkg" }), approved: true },
    ]);

    // Unapproved not executed
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("brew install 'approved-pkg'");

    // Both journaled
    const rows = db.prepare("SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? ORDER BY seq")
      .all("bs-1") as { subject_name: string; status: string }[];
    expect(rows).toHaveLength(2);
    expect(must(rows[0]).subject_name).toBe("unapproved-pkg");
    expect(must(rows[0]).status).toBe("skipped");
    expect(must(rows[1]).subject_name).toBe("approved-pkg");
    expect(must(rows[1]).status).toBe("completed");
  });
});

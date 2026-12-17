import { systemClock } from "../src/adapters/system-clock.js";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("runtime verifier contains no SQLite or runtime verification table", () => {
  const source = readFileSync(new URL("../src/domain/runtime-verifier.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/from\s+["']better-sqlite3["']/);
  expect(source).not.toContain("runtime_verifications");
});

it("the domain verifier can record through an in-memory port", async () => {
  const { RuntimeVerifier } = await import("../src/domain/runtime-verifier.js");
  const recorded: string[] = [];
  const verifier = new RuntimeVerifier({ clock: systemClock,
    exec: () => Promise.resolve("codex 0.5.1"),
    verifications: {
      record: (v) => { recorded.push(v.runtime); return "stored-id"; },
      latestVersion: () => null,
    },
  });
  const result = await verifier.verifyCodex();
  expect(result).toMatchObject({ id: "stored-id", runtime: "codex", version: "0.5.1", status: "verified" });
  expect(recorded).toEqual(["codex"]);
});

it("the latest version read keeps ordering, null and missing cases", async () => {
  const { createDb } = await import("../src/db/connection.js");
  const { migrate } = await import("../src/db/migrate.js");
  const { ALL_MIGRATIONS } = await import("../src/db/all-migrations.js");
  const { SqliteRuntimeVerifications } = await import("../src/adapters/sqlite-runtime-verifications.js");
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const insert = db.prepare("INSERT INTO runtime_verifications (id, runtime, version, verified_at, status) VALUES (?, ?, ?, ?, ?)");
    insert.run("a", "codex", "old", "2025-01-01T00:00:00.000Z", "verified");
    insert.run("b", "codex", "new", "2025-02-01T00:00:00.000Z", "verified");
    insert.run("c", "claude-code", "other", "2025-03-01T00:00:00.000Z", "verified");
    const records = new SqliteRuntimeVerifications(db);
    expect(records.latestVersion("codex")).toBe("new");
    expect(records.latestVersion("missing")).toBeNull();
    insert.run("d", "codex", null, "2025-04-01T00:00:00.000Z", "not_found");
    expect(records.latestVersion("codex")).toBeNull();
  } finally { db.close(); }
});

it("the runtime port reports only its own database connection", async () => {
  const { createDb } = await import("../src/db/connection.js");
  const { SqliteRuntimeVerifications } = await import("../src/adapters/sqlite-runtime-verifications.js");
  const { sqliteConnectionOf } = await import("../src/adapters/sqlite-connection-identity.js");
  const db = createDb();
  const other = createDb();
  try {
    const records = new SqliteRuntimeVerifications(db);
    expect(sqliteConnectionOf(records).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(records).sharesConnectionWith(other)).toBe(false);
  } finally { other.close(); db.close(); }
});

it("startup reads the recorded Codex version through the same runtime port", () => {
  const source = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
  expect(source).toContain("const runtimeVerifications = new SqliteRuntimeVerifications(db)");
  expect(source).toContain('runtimeVerifications.latestVersion("codex")');
  expect(source).not.toContain("FROM runtime_verifications");
});

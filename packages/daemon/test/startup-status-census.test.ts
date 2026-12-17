// workspaces-pocg.11 census: the StartupStatus rule has ONE owner (src/domain/startup-status.ts) and ONE enforcer (SessionRegistry.transitionStartup).
// Every zero below prints the population it was counted over.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const packagesDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const OWNER = "daemon/src/domain/startup-status.ts";
const REGISTRY = "daemon/src/domain/session-registry.ts";
/** TRANSITIONAL (U12c-6a): the port's adapter carries the same startup writes beside the registry until U12c-6b deletes the registry's copy. */
const ADAPTER = "daemon/src/adapters/sqlite-session-records.ts";

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|cjs|mjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
    }
  };
  for (const pkg of readdirSync(packagesDir)) {
    const src = join(packagesDir, pkg, "src");
    try { if (statSync(src).isDirectory()) walk(src); } catch { /* a package without src */ }
  }
  return out;
}
const files = sourceFiles().map((path) => ({ rel: relative(packagesDir, path), text: readFileSync(path, "utf8") }));
// Migrations are frozen history (014 added the column and backfilled it), not live writers: the census is over live source.
const live = files.filter((f) => !f.rel.startsWith("daemon/src/db/migrations/"));

// An UPDATE of sessions whose SET list assigns startup_status (any column order, across lines), and the INSERT that names the column.
const UPDATE_WRITE = /UPDATE\s+sessions\s+SET\s+(?:(?!\bWHERE\b)[^;`])*?\bstartup_status\s*=/i;
const INSERT_WRITE = /INSERT\s+INTO\s+sessions\s*\([^)]*\bstartup_status\b/i;

describe("the StartupStatus rule has one owner and one enforcer", () => {
  it("the census covers the daemon's, the cli's and the tui's source (the population is printed, not assumed)", () => {
    const perPackage: Map<string, number> = new Map();
    for (const f of files) perPackage.set(must(f.rel.split("/")[0]), (perPackage.get(must(f.rel.split("/")[0])) ?? 0) + 1);
    expect(files.length, `files scanned: ${JSON.stringify([...perPackage])}`).toBeGreaterThan(300);
    expect(files.some((f) => f.rel === OWNER), "the owner is in the population").toBe(true);
    expect(files.some((f) => f.rel === REGISTRY), "the registry is in the population").toBe(true);
  });

  it("the write detector finds a multi-line UPDATE, a column after another, and an INSERT (its positive controls), and ignores a read", () => {
    expect(UPDATE_WRITE.test("UPDATE sessions\n  SET startup_status = 'ready',\n      startup_completed_at = ?\n WHERE id = ?")).toBe(true);
    expect(UPDATE_WRITE.test("UPDATE sessions SET status = 'running', startup_status = ? WHERE id = ?")).toBe(true);
    expect(INSERT_WRITE.test("INSERT INTO sessions (id, node_id, startup_status) VALUES (?, ?, 'ready')")).toBe(true);
    expect(UPDATE_WRITE.test("SELECT startup_status FROM sessions WHERE id = ?")).toBe(false);
    expect(UPDATE_WRITE.test("UPDATE sessions SET status = ? WHERE id = ?")).toBe(false);
    expect(UPDATE_WRITE.test("UPDATE sessions SET status = 'x' WHERE id = 'a' AND startup_status = 'ready'")).toBe(false); // a read in the WHERE is not a write
  });

  it("only the SessionRecords adapter writes sessions.startup_status (U12c-6c: the registry's copy is gone)", () => {
    const writers = live.filter((f) => UPDATE_WRITE.test(f.text) || INSERT_WRITE.test(f.text)).map((f) => f.rel).sort();
    expect(writers, `files scanned: ${String(live.length)} of ${String(files.length)} (migrations excluded)`).toEqual([ADAPTER]);
    expect(files.some((f) => f.rel === "daemon/src/db/migrations/014_agentspec_reboot.ts" && UPDATE_WRITE.test(f.text)), "the excluded migration really does write it (positive control for the exclusion)").toBe(true);
  });

  it("no source file mentions the old bare setter: the name is gone", () => {
    const hits = files.filter((f) => /\bupdateStartupStatus\(/.test(f.text)).map((f) => f.rel);
    expect(hits, `files scanned: ${String(files.length)}`).toEqual([]);
  });

  it("no source file imports the test-only fixture setter", () => {
    const hits = files.filter((f) => f.text.includes('force-startup-status')).map((f) => f.rel);
    expect(hits, `files scanned: ${String(files.length)}`).toEqual([]);
  });
});

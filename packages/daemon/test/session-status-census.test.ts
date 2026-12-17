// workspaces-pocg.6 census: the SessionStatus rule has ONE owner (src/domain/session-status.ts). build-arch's condition for closing the
// half-open invariant: the terminal and live status sets are generated from it, never written out again, and the only code that writes
// a session row's status is SessionRegistry (transition, restoreStatus). Every zero below prints the population it was counted over.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const packagesDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const OWNER = "daemon/src/domain/session-status.ts";
const REGISTRY = "daemon/src/domain/session-registry.ts";
/** TRANSITIONAL (U12c-6a): the port's adapter carries the same status writes beside the registry until U12c-6b deletes the registry's copy; the census then has one writer again. */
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

// The three terminal words, or the three live words, in any order, as a quoted list ('a', 'b', 'c' in SQL, "a", "b", "c" in TS).
const WORDS = (set: string[]) => set.map(() => `(?:${set.map((x) => `['"]${x}['"]`).join("|")})`).join("\\s*,\\s*");
const TERMINAL_LIST = new RegExp(WORDS(["superseded", "detached", "exited"]));
const LIVE_LIST = new RegExp(WORDS(["running", "idle", "unknown"]));
const listOf = (re: RegExp, text: string): boolean => {
  // a match counts only when its three words are distinct (so ['exited','exited','exited'] is not mistaken for the set)
  const m = re.exec(text);
  return m !== null && new Set(m[0].match(/superseded|detached|exited|running|idle|unknown/g)).size === 3;
};

describe("the SessionStatus rule has one owner", () => {
  it("the census covers the daemon's, the cli's and the tui's source (the population is printed, not assumed)", () => {
    const perPackage: Map<string, number> = new Map();
    for (const f of files) perPackage.set(must(f.rel.split("/")[0]), (perPackage.get(must(f.rel.split("/")[0])) ?? 0) + 1);
    expect(files.length, `files scanned: ${JSON.stringify([...perPackage])}`).toBeGreaterThan(300);
    expect(perPackage.get("daemon") ?? 0).toBeGreaterThan(200);
    expect(files.some((f) => f.rel === OWNER), "the owner is in the population").toBe(true);
    expect(files.some((f) => f.rel === REGISTRY), "the registry is in the population").toBe(true);
  });

  it("the list detector finds both sets in either quoting and any order (its positive control), and ignores a repeated word", () => {
    expect(listOf(TERMINAL_LIST, "status NOT IN ('superseded', 'detached', 'exited')")).toBe(true);
    expect(listOf(TERMINAL_LIST, 'new Set(["exited", "superseded", "detached"])')).toBe(true);
    expect(listOf(LIVE_LIST, "status IN ('running', 'idle', 'unknown')")).toBe(true);
    expect(listOf(LIVE_LIST, 'const live = ["unknown", "running", "idle"]')).toBe(true);
    expect(listOf(TERMINAL_LIST, "('exited', 'exited', 'exited')")).toBe(false);
    expect(listOf(TERMINAL_LIST, "('exited', 'detached')")).toBe(false);
  });

  it("no source file outside the owner writes the terminal set or the live set out again", () => {
    const hits = files.filter((f) => f.rel !== OWNER && (listOf(TERMINAL_LIST, f.text) || listOf(LIVE_LIST, f.text))).map((f) => f.rel);
    expect(hits, `files scanned: ${String(files.length)}`).toEqual([]);
  });

  it("no source file spells the closed pair out by hand: exited and superseded are the owner's isClosedSessionStatus", () => {
    // `x.status !== "superseded" && x.status !== "exited"` in either order, with any receiver
    const PAIR = /\.status\s*!==\s*["'](?:superseded|exited)["']\s*&&\s*[\w$.]+\.status\s*!==\s*["'](?:superseded|exited)["']/;
    expect(PAIR.test('s.nodeId === id && s.status !== "superseded" && s.status !== "exited"'), "positive control, one order").toBe(true);
    expect(PAIR.test("row.status !== 'exited' && row.status !== 'superseded'"), "positive control, the other order").toBe(true);
    expect(PAIR.test('row.status !== "exited" && other.kind !== "superseded"'), "negative control").toBe(false);
    const hits = files.filter((f) => f.rel !== OWNER && PAIR.test(f.text)).map((f) => f.rel);
    expect(hits, `files scanned: ${String(files.length)}`).toEqual([]);
  });

  it("no source file mentions a bare status setter: the old name is gone", () => {
    const hits = files.filter((f) => /\bupdateStatus\(/.test(f.text)).map((f) => f.rel);
    expect(hits, `files scanned: ${String(files.length)}`).toEqual([]);
  });

  it("only the SessionRecords adapter writes sessions.status, only in transition, restoreStatus and supersedeLiveSessions (the registry delegates, workspaces-pocg.9.7.4)", () => {
    const writers = files.filter((f) => /UPDATE\s+sessions\s+SET\s+status\b/i.test(f.text)).map((f) => f.rel).sort();
    expect(writers, `files scanned: ${String(files.length)}`).toEqual([ADAPTER]);
    // two forward-or-backward writes (transition's allowed branch, restoreStatus) and supersedeLiveSessions' set-based supersede
    for (const rel of [ADAPTER]) {
      const writes = must(files.find((f) => f.rel === rel)).text.match(/UPDATE\s+sessions\s+SET\s+status\b/gi) ?? [];
      expect(writes.length, `${rel}'s writes of status: transition, restoreStatus, supersedeLiveSessions`).toBe(3);
    }
  });

  it("no source file imports the test-only fixture setter", () => {
    const hits = files.filter((f) => f.text.includes('force-session-status')).map((f) => f.rel);
    expect(hits, `files scanned: ${String(files.length)}`).toEqual([]);
  });
});

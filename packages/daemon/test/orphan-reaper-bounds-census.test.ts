// workspaces-oa25: the orphan-reaper tests' waits take the load-scaled bound, and the watchdog launcher's kill is a ceiling at the load cap.
//
// Two fixed wall-clock bounds ended orphan-reaper rows under load in the CoS gates: `waitGone(pid, N)` (a deadline of Date.now() + N that no load
// scaling reaches) and the watchdog launcher's `spawnSync(..., { timeout: 30_000 })` ("node run through spawnSync ends with ETIMEDOUT"). Both are
// pinned here structurally: the callers' bound argument and the helper's code line. waitNotSame and waitNotSameSync stay as they are by design (a
// grace period after TERM, census-classified in wait-timeout-census.test.ts). What these rows do not prove is the behaviour of a starved host.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(full);
    return /\.(ts|mts|cts)$/.test(e.name) ? [full] : [];
  });
}

/** Code lines only: whole-line and trailing `//` comments dropped (a comment that names the old shape cannot satisfy a pin). */
const code = (text: string): string[] => text.split("\n").map((l) => l.replace(/^\s*\/\/.*$/, "").replace(/\s\/\/.*$/, "")).filter((l) => l.trim() !== "");

/** Every `waitGone(` call (not its declaration) in a file's code lines, with its second argument's text. */
function waitGoneCalls(file: string): { line: string; bound: string }[] {
  return code(readFileSync(file, "utf8")).flatMap((line) => {
    if (/export (async )?function waitGone|import .*waitGone/.test(line)) return [];
    return [...line.matchAll(/waitGone\(([^,()]+(?:\.[A-Za-z]+)?),\s*(waitBound\([\d_]+\)\.ms|[\w.]+)\)/g)].map((m) => ({ line: line.trim(), bound: must(m[2]) }));
  });
}

describe("every waitGone caller takes a load-scaled bound", () => {
  const files = sources(TEST_DIR).filter((f) => !f.endsWith("orphan-reaper-bounds-census.test.ts"));
  const calls = files.flatMap((f) => waitGoneCalls(f).map((c) => ({ file: f.slice(TEST_DIR.length), ...c })));

  it("the reader finds a literal bound and a scaled one (positive and negative control), and the census population is printed", () => {
    expect(files.length, `test sources scanned: ${String(files.length)}`).toBeGreaterThan(300);
    expect(calls.length, `waitGone calls found: ${String(calls.length)}`).toBeGreaterThanOrEqual(20);
    const probe = (text: string) => [...text.matchAll(/waitGone\(([^,()]+(?:\.[A-Za-z]+)?),\s*(waitBound\([\d_]+\)\.ms|[\w.]+)\)/g)].map((m) => m[2]);
    expect(probe("await waitGone(pid, 30_000);")).toEqual(["30_000"]);
    expect(probe("await waitGone(pid, waitBound(30_000).ms);")).toEqual(["waitBound(30_000).ms"]);
  });

  it("no caller passes a bare number: each bound is made by waitBound(...).ms", () => {
    const unscaled = calls.filter((c) => !/^waitBound\([\d_]+\)\.ms$/.test(c.bound));
    expect(unscaled.map((c) => `${c.file}: ${c.line}`), `calls scanned: ${String(calls.length)}`).toEqual([]);
  });
});

describe("the watchdog launcher's kill is a ceiling at the load cap", () => {
  it("helpers/orphan-reaper.ts passes the launcher's spawnSync a timeout of 30 s x 4, not a bare 30_000", () => {
    const lines = code(readFileSync(join(TEST_DIR, "helpers/orphan-reaper.ts"), "utf8"));
    const at = lines.findIndex((l) => l.includes('spawnSync(process.execPath, ["-e", WATCHDOG_LAUNCHER'));
    expect(at, "the launcher call is in the helper").toBeGreaterThan(-1);
    const timeout = lines.slice(at, at + 6).find((l) => /^\s*timeout:/.test(l));
    expect(timeout, "the launcher call carries a timeout").toBeDefined();
    expect(must(timeout).trim()).toBe("timeout: 30_000 * 4,");
  });
});

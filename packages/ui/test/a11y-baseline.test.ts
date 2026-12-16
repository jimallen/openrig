// workspaces-e7e: the twin accessibility scan as a regression gate. The pure half (twin/capture/a11y-baseline.ts) decides
// pass, drift or cannot-judge from a finished run and the committed baseline (test/a11y-baseline.json); these rows drive it
// without a browser. The last block runs the real scanner (tsx) for the flag and exit-code contract, with no Chrome that
// ever starts: a merge script must never read a broken browser as a regression.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SURFACES, type ScanRecord, type Surface, type Violation } from "../twin/capture/a11y-report.js";
import {
  baselineFromRecords, compareToBaseline, expectedScans, gateOutcome, parseBaseline, plainScanOutcome, serializeBaseline, type A11yBaseline,
} from "../twin/capture/a11y-baseline.js";

const UI = path.resolve(__dirname, "..");
const BASELINE_FILE = path.join(UI, "test", "a11y-baseline.json");

const S: Surface[] = [{ id: "/", route: "/", pattern: "/" }, { id: "/x", route: "/x", pattern: "/x" }];
const v = (id: string, ...targets: string[]): Violation => ({ id, impact: "serious", help: id, helpUrl: "", targets });
const ok = (surface: string, theme: "light" | "dark", ...violations: Violation[]): ScanRecord => ({ surface, theme, ok: true, violations });
const failed = (surface: string, theme: "light" | "dark", error: string): ScanRecord => ({ surface, theme, ok: false, error });
/** A complete run of S (both surfaces, both themes) with `extra` violations on "/" [light]. */
const run = (...extra: Violation[]): ScanRecord[] => [ok("/", "light", ...extra), ok("/", "dark"), ok("/x", "light"), ok("/x", "dark")];
const BASE: A11yBaseline = { "rule-a": { "/ [light]": ["#a", "#b"] } };

describe("the committed baseline (workspaces-e7e)", () => {
  const text = readFileSync(BASELINE_FILE, "utf8");

  it("is in canonical form, so --update and a hand edit cannot disagree on bytes", () => {
    expect(serializeBaseline(parseBaseline(text))).toBe(text);
  });

  it("names only scans the gate runs: every key is a surface of SURFACES in light or dark", () => {
    const known = new Set(expectedScans(SURFACES));
    const unknown = Object.values(parseBaseline(text)).flatMap((byScan) => Object.keys(byScan)).filter((k) => !known.has(k));
    expect(unknown).toEqual([]);
  });
});

describe("compareToBaseline", () => {
  it("a complete run that matches the baseline has no drift", () => {
    expect(compareToBaseline(run(v("rule-a", "#b", "#a")), BASE, S)).toEqual({ added: [], stale: [], failed: [], unscanned: [] });
  });

  it("a target, a rule, or the same target in another theme not in the baseline is added", () => {
    const records = run(v("rule-a", "#a", "#b", "#c"), v("rule-b", "#a"));
    records[1] = ok("/", "dark", v("rule-a", "#a"));
    expect(compareToBaseline(records, BASE, S).added).toEqual([
      { rule: "rule-a", scan: "/ [dark]", target: "#a" },
      { rule: "rule-a", scan: "/ [light]", target: "#c" },
      { rule: "rule-b", scan: "/ [light]", target: "#a" },
    ]);
  });

  it("a baselined target no longer violated is stale", () => {
    const d = compareToBaseline(run(v("rule-a", "#a")), BASE, S);
    expect(d.stale).toEqual([{ rule: "rule-a", scan: "/ [light]", target: "#b" }]);
    expect(d.added).toEqual([]);
  });

  it("counts a selector reported twice twice", () => {
    expect(compareToBaseline(run(v("rule-a", "#a", "#a", "#b")), BASE, S).added).toEqual([{ rule: "rule-a", scan: "/ [light]", target: "#a" }]);
  });

  it("a failed scan is named, and its baseline entries are not called stale", () => {
    const records = run(); records[0] = failed("/", "light", "timed out");
    const d = compareToBaseline(records, BASE, S);
    expect(d.failed).toEqual([{ scan: "/ [light]", error: "timed out" }]);
    expect(d.stale).toEqual([]);
  });

  it("a scan the run did not produce is unscanned, and its baseline entries are not called stale", () => {
    const d = compareToBaseline(run().slice(1), BASE, S);
    expect(d.unscanned).toEqual(["/ [light]"]);
    expect(d.stale).toEqual([]);
  });

  it("a baseline entry for a scan the gate no longer runs is stale", () => {
    const d = compareToBaseline(run(v("rule-a", "#a", "#b")), { ...BASE, "rule-z": { "/gone [light]": ["#z"] } }, S);
    expect(d.stale).toEqual([{ rule: "rule-z", scan: "/gone [light]", target: "#z" }]);
  });
});

describe("gateOutcome --check", () => {
  it("exit 0 on a complete match", () => {
    expect(gateOutcome("check", run(v("rule-a", "#a", "#b")), BASE, S).exitCode).toBe(0);
  });
  it("exit 1 when a fixed rule comes back", () => {
    const o = gateOutcome("check", run(v("rule-a", "#a", "#b"), v("rule-b", "#x")), BASE, S);
    expect(o.exitCode).toBe(1);
    expect(o.message).toContain("rule-b  / [light]  #x");
  });
  it("exit 1 on a stale entry, naming --update", () => {
    const o = gateOutcome("check", run(v("rule-a", "#a")), BASE, S);
    expect(o.exitCode).toBe(1);
    expect(o.message).toContain("--update");
  });
  it("exit 2 when a scan failed, even with drift: a broken run is never read as a regression", () => {
    const records = run(v("rule-b", "#x")); records[3] = failed("/x", "dark", "chrome went away");
    expect(gateOutcome("check", records, BASE, S).exitCode).toBe(2);
  });
  it("exit 2 when a scan is missing", () => {
    expect(gateOutcome("check", run(v("rule-a", "#a", "#b")).slice(0, 3), BASE, S).exitCode).toBe(2);
  });
  it("never writes the baseline", () => {
    expect(gateOutcome("check", run(v("rule-a", "#a")), BASE, S).write).toBeUndefined();
  });
});

describe("gateOutcome --update: the baseline only shrinks", () => {
  it("drops a fixed entry", () => {
    const o = gateOutcome("update", run(v("rule-a", "#a")), BASE, S);
    expect(o.exitCode).toBe(0);
    expect(o.write).toBeDefined();
    if (o.write === undefined) throw new Error("expected baseline write");
    expect(parseBaseline(o.write)).toEqual({ "rule-a": { "/ [light]": ["#a"] } });
  });
  it("empties to {} when everything is fixed", () => {
    expect(gateOutcome("update", run(), BASE, S).write).toBe("{}\n");
  });
  it("refuses a new violation without --accept-new, and writes nothing", () => {
    const o = gateOutcome("update", run(v("rule-a", "#a", "#b"), v("rule-b", "#x")), BASE, S);
    expect(o.exitCode).toBe(1);
    expect(o.write).toBeUndefined();
    expect(o.message).toContain("--accept-new");
  });
  it("records a new violation with --accept-new", () => {
    const o = gateOutcome("update", run(v("rule-a", "#a", "#b"), v("rule-b", "#x")), BASE, S, true);
    expect(o.exitCode).toBe(0);
    expect(o.write).toBeDefined();
    if (o.write === undefined) throw new Error("expected baseline write");
    expect(parseBaseline(o.write)).toEqual({ "rule-a": { "/ [light]": ["#a", "#b"] }, "rule-b": { "/ [light]": ["#x"] } });
  });
  it("refuses an incomplete run (exit 2), even with --accept-new", () => {
    const records = run(); records[0] = failed("/", "light", "boom");
    const o = gateOutcome("update", records, BASE, S, true);
    expect(o.exitCode).toBe(2);
    expect(o.write).toBeUndefined();
  });
});

// verify-screen N1: a scan without --check or --update must not read a broken run as a clean one.
describe("plainScanOutcome (verify-screen N1)", () => {
  it("a complete run exits 0, whatever it found: a plain scan reports, the gate judges", () => {
    expect(plainScanOutcome(run(v("rule-z", "#q")), S).exitCode).toBe(0);
  });
  it("a failed scan exits 2 and is named", () => {
    const records = run(); records[2] = failed("/x", "light", "timed out");
    const o = plainScanOutcome(records, S);
    expect(o.exitCode).toBe(2);
    expect(o.message).toContain("failed: /x [light]");
  });
  it("a scan that did not run exits 2 and is named", () => {
    const o = plainScanOutcome(run().slice(0, 3), S);
    expect(o.exitCode).toBe(2);
    expect(o.message).toContain("not run: /x [dark]");
  });
});

describe("baseline file form", () => {
  it("baselineFromRecords sorts rules, scans and targets and skips failed scans", () => {
    const b = baselineFromRecords([ok("/x", "light", v("z", "#2", "#1")), ok("/", "dark", v("a", "#9")), failed("/", "light", "e")]);
    expect(serializeBaseline(b)).toBe(JSON.stringify({ a: { "/ [dark]": ["#9"] }, z: { "/x [light]": ["#1", "#2"] } }, null, 2) + "\n");
  });
  it("parseBaseline refuses anything that is not rule -> scan -> selectors", () => {
    expect(() => parseBaseline("[]")).toThrow(/not an object of rules/);
    expect(() => parseBaseline('{"r": ["#a"]}')).toThrow(/not an object of scans/);
    expect(() => parseBaseline('{"r": {"/ [light]": [1]}}')).toThrow(/not a list of selectors/);
  });
});

// The scanner itself, for the flag and exit-code contract. Chrome is /bin/false or never reached, so nothing is scanned.
describe("twin:a11y gate flags and exit codes (real scanner, no browser)", () => {
  const foundTsx = [path.join(UI, "node_modules", ".bin", "tsx"), path.join(UI, "..", "..", "node_modules", ".bin", "tsx")].find((p) => existsSync(p));
  if (!foundTsx) throw new Error("tsx binary not found");
  const TSX = foundTsx;
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "a11y-gate-test-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function scan(...args: string[]): Promise<{ code: number | null; stderr: string }> {
    const tmp = path.join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    return new Promise((resolve) => {
      const child = spawn(TSX, ["twin/capture/a11y-scan.ts", "--out", path.join(dir, "out"), "--chrome", "/bin/false", "--start-timeout-ms", "2000", ...args], {
        cwd: UI, env: { ...process.env, TMPDIR: tmp }, stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
      const cap = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.on("exit", (code) => { clearTimeout(cap); resolve({ code, stderr }); });
    });
  }
  const goodBaseline = () => { const p = path.join(dir, "baseline.json"); writeFileSync(p, "{}\n"); return p; };

  it("--check refuses --only (exit 2): the gate needs the whole scan", async () => {
    const r = await scan("--check", "--only", "/", "--baseline", goodBaseline());
    expect(r.stderr).toContain("does not take --only");
    expect(r.code).toBe(2);
  }, 40_000);

  it("--check with no baseline file cannot judge (exit 2), before any browser starts", async () => {
    const r = await scan("--check", "--baseline", path.join(dir, "missing.json"));
    expect(r.stderr).toContain("no baseline at");
    expect(r.code).toBe(2);
  }, 40_000);

  it("--check whose Chrome does not start cannot judge (exit 2), never drift (1)", async () => {
    const r = await scan("--check", "--baseline", goodBaseline());
    expect(r.stderr).toMatch(/chrome/i);
    expect(r.code).toBe(2);
  }, 40_000);

  it("control: the same Chrome failure without --check keeps the scanner's exit 1", async () => {
    const r = await scan("--only", "/");
    expect(r.stderr).toMatch(/chrome/i);
    expect(r.code).toBe(1);
  }, 40_000);

  // verify-screen N1: a misspelled --check used to run a plain scan that exited 0 whatever it found.
  it("an unknown flag is refused (exit 2), so a misspelled --check never runs a plain scan", async () => {
    const r = await scan("--chek", "--baseline", goodBaseline());
    expect(r.stderr).toContain("unknown flag --chek");
    expect(r.code).toBe(2);
  }, 40_000);

  it("a stray argument, or a value after a flag that takes none, is refused (exit 2)", async () => {
    const r = await scan("--check", "yes", "--baseline", goodBaseline());
    expect(r.stderr).toContain('unexpected argument "yes"');
    expect(r.code).toBe(2);
  }, 40_000);

  it("a flag missing its value is refused (exit 2)", async () => {
    const r = await scan("--check", "--baseline");
    expect(r.stderr).toContain("--baseline needs a value");
    expect(r.code).toBe(2);
  }, 40_000);

  it("--accept-new without --update is refused", async () => {
    const r = await scan("--check", "--accept-new", "--baseline", goodBaseline());
    expect(r.stderr).toContain("--accept-new only goes with --update");
    expect(r.code).toBe(2);
  }, 40_000);

  // workspaces-tfl: --all-rules is the one-off audit; the gate judges axe's default rules only.
  it("--all-rules is a known flag: a plain --all-rules scan gets as far as Chrome (exit 1)", async () => {
    const r = await scan("--all-rules", "--only", "/");
    expect(r.stderr).not.toContain("unknown flag");
    expect(r.stderr).toMatch(/chrome/i);
    expect(r.code).toBe(1);
  }, 40_000);

  it("--check refuses --all-rules (exit 2): the baseline holds axe's default rules", async () => {
    const r = await scan("--check", "--all-rules", "--baseline", goodBaseline());
    expect(r.stderr).toContain("--check judges axe's default rules, so it does not take --all-rules");
    expect(r.code).toBe(2);
  }, 40_000);

  it("--update refuses --all-rules (exit 2), even with --accept-new", async () => {
    const r = await scan("--update", "--accept-new", "--all-rules", "--baseline", goodBaseline());
    expect(r.stderr).toContain("--update judges axe's default rules, so it does not take --all-rules");
    expect(r.code).toBe(2);
  }, 40_000);
});

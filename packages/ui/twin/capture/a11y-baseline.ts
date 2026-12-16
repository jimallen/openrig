// workspaces-e7e — the twin accessibility scan as a regression gate: the pure half. No IO here; a11y-scan.ts reads and
// writes the baseline file and runs the browser.
//
// The baseline (packages/ui/test/a11y-baseline.json) records every axe violation the twin scan accepts today: per rule, per
// scan (a surface in one theme), the offending elements' selectors. `twin:a11y --check` fails on any violation not in it
// (a fixed rule came back, or a new one appeared) and on any entry no longer violated (stale: the baseline must shrink in
// the same change that fixed it), and cannot pass on a run that is incomplete (a scan that failed, or a surface and theme
// that was not scanned). `--update` rewrites the baseline only downwards; a new violation needs `--accept-new` as well,
// which is a reviewed decision, never a way to make a red gate green.
import type { ScanRecord, Surface, Theme } from "./a11y-report.js";

/** rule id -> scan key (`<surface id> [<theme>]`) -> the offending elements' selectors, sorted. */
export type A11yBaseline = Record<string, Record<string, string[]>>;

/** One offending element of one rule in one scan. */
export interface BaselineEntry { rule: string; scan: string; target: string }

export interface BaselineDrift {
  /** Violated now and not in the baseline: a regression (or a violation nobody accepted). */
  added: BaselineEntry[];
  /** In the baseline and not violated now: fixed, so the baseline must shrink. */
  stale: BaselineEntry[];
  /** Scans that ran and failed: the run cannot judge them. */
  failed: { scan: string; error: string }[];
  /** Scans the gate expects (every surface in every theme) that the run did not produce. */
  unscanned: string[];
}

export const THEMES: Theme[] = ["light", "dark"];

export function scanKey(surface: string, theme: Theme): string {
  return `${surface} [${theme}]`;
}

/** Every scan a complete run produces: each surface in each theme, in SURFACES order. */
export function expectedScans(surfaces: Surface[]): string[] {
  return surfaces.flatMap((s) => THEMES.map((t) => scanKey(s.id, t)));
}

/** The baseline a run's successful scans describe. Failed scans contribute nothing (the caller refuses an incomplete run). */
export function baselineFromRecords(records: ScanRecord[]): A11yBaseline {
  const out: A11yBaseline = {};
  for (const r of records) {
    if (!r.ok) continue;
    for (const v of r.violations) {
      if (v.targets.length === 0) continue;
      const byScan = (out[v.id] ??= {});
      (byScan[scanKey(r.surface, r.theme)] ??= []).push(...v.targets);
    }
  }
  return canonical(out);
}

/** Sorted rules, sorted scans, sorted targets; empty scans and rules dropped. */
export function canonical(baseline: A11yBaseline): A11yBaseline {
  const out: A11yBaseline = {};
  for (const [rule, ruleScans] of Object.entries(baseline).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const byScan: Record<string, string[]> = {};
    for (const [scan, scanTargets] of Object.entries(ruleScans).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const targets = [...scanTargets].sort();
      if (targets.length > 0) byScan[scan] = targets;
    }
    if (Object.keys(byScan).length > 0) out[rule] = byScan;
  }
  return out;
}

/** The file form: canonical, two-space indented, one trailing newline. */
export function serializeBaseline(baseline: A11yBaseline): string {
  return JSON.stringify(canonical(baseline), null, 2) + "\n";
}

/** Parse the file form, refusing anything that is not rule -> scan -> string[]. */
export function parseBaseline(text: string): A11yBaseline {
  const data: unknown = JSON.parse(text);
  const bad = (why: string): never => { throw new Error(`a11y baseline: ${why}`); };
  if (typeof data !== "object" || data === null || Array.isArray(data)) bad("not an object of rules");
  for (const [rule, byScan] of Object.entries(data as Record<string, unknown>)) {
    if (typeof byScan !== "object" || byScan === null || Array.isArray(byScan)) bad(`rule ${rule} is not an object of scans`);
    for (const [scan, targets] of Object.entries(byScan as Record<string, unknown>)) {
      if (!Array.isArray(targets) || !targets.every((t) => typeof t === "string")) bad(`${rule} / ${scan} is not a list of selectors`);
    }
  }
  return data as A11yBaseline;
}

/** One entry per element; a selector listed twice counts twice. */
function entries(baseline: A11yBaseline): BaselineEntry[] {
  return Object.entries(baseline).flatMap(([rule, byScan]) =>
    Object.entries(byScan).flatMap(([scan, targets]) => targets.map((target) => ({ rule, scan, target }))));
}

const entryKey = (e: BaselineEntry) => `${e.rule}\u0000${e.scan}\u0000${e.target}`;

/** a minus b, as multisets of entries. */
function minus(a: BaselineEntry[], b: BaselineEntry[]): BaselineEntry[] {
  const left: Map<string, number> = new Map();
  for (const e of b) left.set(entryKey(e), (left.get(entryKey(e)) ?? 0) + 1);
  const out: BaselineEntry[] = [];
  for (const e of a) {
    const n = left.get(entryKey(e)) ?? 0;
    if (n > 0) left.set(entryKey(e), n - 1); else out.push(e);
  }
  return out;
}

/** How a run differs from the baseline. A complete, clean match has all four lists empty. */
export function compareToBaseline(records: ScanRecord[], baseline: A11yBaseline, surfaces: Surface[]): BaselineDrift {
  const now = entries(baselineFromRecords(records));
  const was = entries(canonical(baseline));
  const failed = records.filter((r): r is Extract<ScanRecord, { ok: false }> => !r.ok).map((r) => ({ scan: scanKey(r.surface, r.theme), error: r.error }));
  const ran = new Set(records.map((r) => scanKey(r.surface, r.theme)));
  const unscanned = expectedScans(surfaces).filter((k) => !ran.has(k));
  // A failed or missing scan says nothing about its baseline entries: they are not reported stale (the run is already not
  // a pass, and calling them fixed would invite a wrong --update). An entry for a scan the gate no longer runs at all (a
  // surface removed or renamed) is stale: nothing will ever judge it again.
  const unjudged = new Set([...failed.map((f) => f.scan), ...unscanned]);
  return { added: minus(now, was), stale: minus(was, now).filter((e) => !unjudged.has(e.scan)), failed, unscanned };
}

export type GateMode = "check" | "update";

export interface GateOutcome {
  /** 0 pass; 1 drift (added or stale); 2 the run cannot judge (failed or missing scans). */
  exitCode: 0 | 1 | 2;
  /** What to print. */
  message: string;
  /** For a successful --update: the new file content. Absent when nothing is to be written. */
  write?: string;
}

const list = (es: BaselineEntry[], max = 20) =>
  es.slice(0, max).map((e) => `  ${e.rule}  ${e.scan}  ${e.target}`).join("\n") + (es.length > max ? `\n  ... and ${String(es.length - max)} more` : "");

/**
 * The gate's verdict on a finished run. `check`: compare and say. `update`: rewrite the baseline to the run, only if the
 * run is complete and adds nothing, unless `acceptNew` (a reviewed decision to record new violations).
 */
export function gateOutcome(mode: GateMode, records: ScanRecord[], baseline: A11yBaseline, surfaces: Surface[], acceptNew = false): GateOutcome {
  const d = compareToBaseline(records, baseline, surfaces);
  const incomplete = d.failed.length > 0 || d.unscanned.length > 0;
  const lines: string[] = [];
  if (d.failed.length) lines.push(`${String(d.failed.length)} scan(s) failed, so the run cannot judge them:`, ...d.failed.map((f) => `  ${f.scan}: ${f.error}`));
  if (d.unscanned.length) lines.push(`${String(d.unscanned.length)} scan(s) did not run:`, ...d.unscanned.slice(0, 20).map((s) => `  ${s}`));
  if (d.added.length) lines.push(`${String(d.added.length)} violation(s) not in the baseline (a fixed rule came back, or a new one):`, list(d.added));
  if (d.stale.length) lines.push(`${String(d.stale.length)} baseline entr(y/ies) no longer violated: shrink the baseline with --update:`, list(d.stale));
  if (mode === "check") {
    if (incomplete) return { exitCode: 2, message: ["a11y gate: CANNOT JUDGE", ...lines].join("\n") };
    if (d.added.length || d.stale.length) return { exitCode: 1, message: ["a11y gate: FAIL", ...lines].join("\n") };
    const n = entries(canonical(baseline)).length;
    return { exitCode: 0, message: `a11y gate: PASS (${String(records.length)} scans; ${String(n)} baselined element(s), none new, none stale)` };
  }
  if (incomplete) return { exitCode: 2, message: ["a11y baseline NOT updated: the run is incomplete", ...lines].join("\n") };
  if (d.added.length && !acceptNew) {
    return { exitCode: 1, message: ["a11y baseline NOT updated: it only shrinks; recording new violations needs --accept-new (a reviewed decision)", ...lines].join("\n") };
  }
  const next = baselineFromRecords(records);
  return {
    exitCode: 0,
    message: `a11y baseline updated: ${String(entries(next).length)} element(s) (was ${String(entries(canonical(baseline)).length)}; ${String(d.stale.length)} removed, ${String(d.added.length)} added)`,
    write: serializeBaseline(next),
  };
}

/**
 * A plain scan's outcome (no --check or --update; verify-screen N1): a run in which any scan failed or did not run exits 2,
 * so a script that forgot --check, or misspelled it, never reads a broken run as a clean one. A complete run exits 0
 * whatever it found: a plain scan reports, the gate judges.
 */
export function plainScanOutcome(records: ScanRecord[], surfaces: Surface[]): { exitCode: 0 | 2; message: string } {
  const ran = new Set(records.map((r) => scanKey(r.surface, r.theme)));
  const failed = records.filter((r) => !r.ok).map((r) => scanKey(r.surface, r.theme));
  const unscanned = expectedScans(surfaces).filter((k) => !ran.has(k));
  if (failed.length === 0 && unscanned.length === 0) return { exitCode: 0, message: `twin:a11y: ${String(records.length)} scan(s) ran, none failed` };
  return {
    exitCode: 2,
    message: [`twin:a11y: INCOMPLETE: ${String(failed.length)} scan(s) failed, ${String(unscanned.length)} did not run`, ...failed.map((k) => `  failed: ${k}`), ...unscanned.slice(0, 20).map((k) => `  not run: ${k}`)].join("\n"),
  };
}

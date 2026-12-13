// 0.3.1 slice 06 — storytelling-primitives foundation.
//
// Pure-logic helpers used by the MarkdownViewer kind-dispatcher and the
// fenced-block renderers. Each parser returns a discriminated union
// ({ ok: true, ... } | { ok: false, reason: string }) so the caller can
// fall back to a plain code block when a body fails to parse. Graceful
// degradation is load-bearing — a markdown file with full convention
// must still read cleanly when the renderer doesn't recognize a kind
// or a fenced-block language.

import { parse as parseYaml } from "yaml";

// YAML fields remain unknown until each parser validates or formats them.
type TimelineInput = Partial<Record<"time" | "status" | "title" | "body", unknown>>;
type StatsInput = Partial<Record<"trend" | "label" | "value", unknown>>;
type RiskInput = Partial<Record<"risk" | "probability" | "impact" | "mitigation", unknown>>;
type CompareInput = Partial<Record<"columns" | "rows", unknown>>;
type CompareRowInput = Partial<Record<"label" | "values", unknown>>;

// -----------------------------------------------------------------------------
// Kind dispatch
// -----------------------------------------------------------------------------

export const KNOWN_KINDS = [
  "incident-timeline",
  "progress",
  "feature-shipped",
  "implementation-plan",
  "concept-explainer",
  "pr-writeup",
  "post-mortem",
] as const;

export type KindName = typeof KNOWN_KINDS[number];

const KIND_SET: Set<string> = new Set(KNOWN_KINDS);

/** Pull a known `kind:` value out of the frontmatter. Returns null when
 *  the frontmatter is absent, the field is missing, or the value is
 *  not in the curated set — the viewer then falls back to plain
 *  markdown rendering. */
export function extractKind(frontmatter: Record<string, string> | null): KindName | null {
  if (!frontmatter) return null;
  const raw = frontmatter["kind"];
  if (!raw) return null;
  return KIND_SET.has(raw) ? (raw as KindName) : null;
}

// -----------------------------------------------------------------------------
// Fenced-block grammars
// -----------------------------------------------------------------------------

export const FENCED_BLOCK_LANGUAGES = ["timeline", "stats", "risk-table", "compare", "slate"] as const;
export type FencedBlockLanguage = typeof FENCED_BLOCK_LANGUAGES[number];

const FENCED_BLOCK_SET: Set<string> = new Set(FENCED_BLOCK_LANGUAGES);

export function isFencedBlockLanguage(language: string | null | undefined): language is FencedBlockLanguage {
  return typeof language === "string" && FENCED_BLOCK_SET.has(language);
}

// --- timeline -----

export type TimelineStatus = "success" | "warning" | "danger" | "info" | "muted";
const TIMELINE_STATUSES: Set<TimelineStatus> = new Set(["success", "warning", "danger", "info", "muted"]);

export interface TimelineEntry {
  time: string;
  status: TimelineStatus;
  title: string;
  body: string;
}

export type TimelineParseResult =
  | { ok: true; entries: TimelineEntry[] }
  | { ok: false; reason: string };

export function parseTimelineBlock(body: string): TimelineParseResult {
  let parsed: unknown;
  try { parsed = parseYaml(body); } catch (err) {
    return { ok: false, reason: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: "expected a YAML list of entries" };
  }
  const entries: TimelineEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r: TimelineInput = item as Record<string, unknown>;
    entries.push({
      time: stringField(r.time),
      status: TIMELINE_STATUSES.has(r.status as TimelineStatus) ? (r.status as TimelineStatus) : "info",
      title: stringField(r.title),
      body: stringField(r.body),
    });
  }
  return { ok: true, entries };
}

// --- stats -----

export type StatsTrend = "up" | "flat" | "down";

export interface StatsEntry {
  label: string;
  value: string;
  trend?: StatsTrend | undefined;
}

export type StatsParseResult =
  | { ok: true; entries: StatsEntry[] }
  | { ok: false; reason: string };

export function parseStatsBlock(body: string): StatsParseResult {
  let parsed: unknown;
  try { parsed = parseYaml(body); } catch (err) {
    return { ok: false, reason: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: "expected a YAML list of entries" };
  }
  const entries: StatsEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r: StatsInput = item as Record<string, unknown>;
    const trendRaw = r.trend;
    const trend = trendRaw === "up" || trendRaw === "flat" || trendRaw === "down" ? trendRaw : undefined;
    entries.push({
      label: stringField(r.label),
      value: stringField(r.value),
      ...(trend ? { trend } : {}),
    });
  }
  return { ok: true, entries };
}

// --- risk-table -----

export type RiskLevel = "low" | "med" | "high";
const RISK_LEVELS: Set<RiskLevel> = new Set(["low", "med", "high"]);

export interface RiskTableEntry {
  risk: string;
  probability: RiskLevel;
  impact: RiskLevel;
  mitigation: string;
}

export type RiskTableParseResult =
  | { ok: true; entries: RiskTableEntry[] }
  | { ok: false; reason: string };

export function parseRiskTableBlock(body: string): RiskTableParseResult {
  let parsed: unknown;
  try { parsed = parseYaml(body); } catch (err) {
    return { ok: false, reason: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: "expected a YAML list of entries" };
  }
  const entries: RiskTableEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r: RiskInput = item as Record<string, unknown>;
    entries.push({
      risk: stringField(r.risk),
      probability: RISK_LEVELS.has(r.probability as RiskLevel) ? (r.probability as RiskLevel) : "med",
      impact: RISK_LEVELS.has(r.impact as RiskLevel) ? (r.impact as RiskLevel) : "med",
      mitigation: stringField(r.mitigation),
    });
  }
  return { ok: true, entries };
}

// --- compare -----

export interface CompareRow {
  label: string;
  values: string[];
}

export type CompareParseResult =
  | { ok: true; columns: string[]; rows: CompareRow[] }
  | { ok: false; reason: string };

export function parseCompareBlock(body: string): CompareParseResult {
  let parsed: unknown;
  try { parsed = parseYaml(body); } catch (err) {
    return { ok: false, reason: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "expected a YAML mapping with columns + rows" };
  }
  const r: CompareInput = parsed;
  if (!Array.isArray(r.columns)) {
    return { ok: false, reason: "missing columns array" };
  }
  const columns = (r.columns as unknown[]).map(stringField);
  const rowsRaw = Array.isArray(r.rows) ? (r.rows as unknown[]) : [];
  const rows: CompareRow[] = [];
  for (const row of rowsRaw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const rr: CompareRowInput = row;
    rows.push({
      label: stringField(rr.label),
      values: Array.isArray(rr.values) ? (rr.values as unknown[]).map(stringField) : [],
    });
  }
  return { ok: true, columns, rows };
}

// --- slate -----

export type SlateParseResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

export function parseSlateBlock(body: string): SlateParseResult {
  const trimmed = body.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty slate body" };
  return { ok: true, text: trimmed };
}

// -----------------------------------------------------------------------------
// Internals
// -----------------------------------------------------------------------------

function stringField(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/**
 * workspaces-q0ygw.1.7.3 (U7c): CLI entry helper for `run-evals.mjs --paired`.
 *
 * Keeps all argument parsing, fixture bundle loading, ledger composition, and JSON/Markdown
 * artifact writing in one typed, unit-testable boundary shared by `run-evals.mjs`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadPairedEvalCasesFromDir } from "./eval-cases.js";
import { CompositeTaskTokenLedger, type TaskTokenLedger, type TaskTokenSeatRef } from "./eval-ledger.js";
import { ClaudeTranscriptLedger } from "./eval-ledger-claude.js";
import { CodexRolloutLedger } from "./eval-ledger-codex.js";
import { PiUsageLedger, type PiUsageEntryRow } from "./eval-ledger-pi.js";
import { FakePairedArmDriver, type FakePairedArmFixture } from "./eval-paired-fake-driver.js";
import {
  DynamicPrivatePiLedger,
  PairedArmLedgerRegistry,
  type LiveIsolatedRigArmDeps,
} from "./eval-paired-live-arm.js";
import { renderPairedMarkdownReport, type PairedEvalReport } from "./eval-paired-report.js";
import { RigPairedArmDriver, type RigPairedArmDriverDeps } from "./eval-paired-rig-driver.js";
import {
  PairedBudgetRefusalError,
  runPairedEvals,
  type PairedArmDriver,
  type PairedEvalBudgetConfig,
} from "./eval-paired-runner.js";
import { SUPPORTED_PAIRED_RUNTIMES, type PairedEvalRuntime } from "./eval-paired-schema.js";
import { must } from "./must.js";

/** JSON bundle format accepted by `run-evals.mjs --paired --provider fake --fixtures <json>`. */
export interface FakePairedBundle {
  readonly pinnedModels: Partial<Record<PairedEvalRuntime, string>>;
  readonly arms: Readonly<Record<string, FakePairedArmFixture>>;
  /** Map from `seat.sessionName` -> relative/absolute path to Claude transcript JSONL. */
  readonly claudeTranscripts?: Readonly<Record<string, string>>;
  /** Map from `seat.sessionName` -> relative/absolute path to Codex rollout JSONL. */
  readonly codexRollouts?: Readonly<Record<string, string>>;
  /** Map from `seat.sessionName` -> relative/absolute path to Pi session JSONL or SQLite JSON fixture. */
  readonly piSessionJsonls?: Readonly<Record<string, string>>;
  /** Optional relative/absolute path to a JSON array of `pi_usage_entries` rows (takes precedence for Pi). */
  readonly piUsageEntriesJson?: string;
}

export interface PairedCliResult {
  readonly exitCode: number;
  readonly report: PairedEvalReport | null;
  readonly markdown: string | null;
  readonly message: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads an option value strictly: refuses when a flag appears without a following non-flag value. */
function readOptStrict(argv: readonly string[], name: string, def: string | null = null): string | null {
  const i = argv.indexOf(name);
  if (i < 0) return def;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`${name}: missing required value`);
  }
  return next;
}

/** Reads `--runtimes` in either `--runtimes <list>` or `--runtimes=<list>` form; refuses missing or duplicate flags. */
function readRuntimesRaw(argv: readonly string[]): string | null {
  const matches: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = must(argv[i]);
    if (tok === "--runtimes") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--runtimes: missing required value");
      }
      matches.push(next);
      i++;
    } else if (tok.startsWith("--runtimes=")) {
      matches.push(tok.slice("--runtimes=".length));
    }
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error("--runtimes: specified more than once");
  }
  return must(matches[0]);
}

/**
 * Parses `--runtimes <comma-separated subset of claude-code|codex|pi>`.
 * Returns `undefined` when omitted (default: run all runtimes in cases).
 * Refuses empty values, empty comma segments, and unknown runtime names loudly.
 */
export function parseRuntimesOption(raw: string | null): readonly PairedEvalRuntime[] | undefined {
  if (raw === null) return undefined;
  if (raw.trim().length === 0) {
    throw new Error(
      `--runtimes: empty runtime list (expected comma-separated subset of ${SUPPORTED_PAIRED_RUNTIMES.join(", ")})`,
    );
  }
  const out: PairedEvalRuntime[] = [];
  const seen: Set<PairedEvalRuntime> = new Set();
  for (const segment of raw.split(",")) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      throw new Error(
        `--runtimes: empty entry in runtime list ${JSON.stringify(raw)} (expected comma-separated subset of ${SUPPORTED_PAIRED_RUNTIMES.join(", ")})`,
      );
    }
    if (!(SUPPORTED_PAIRED_RUNTIMES as readonly string[]).includes(trimmed)) {
      throw new Error(
        `--runtimes: unknown runtime ${JSON.stringify(trimmed)} (supported: ${SUPPORTED_PAIRED_RUNTIMES.join(", ")})`,
      );
    }
    const rt = trimmed as PairedEvalRuntime;
    if (!seen.has(rt)) {
      seen.add(rt);
      out.push(rt);
    }
  }
  return out;
}

/** Reads `--code-mode` in either `--code-mode <val>` or `--code-mode=<val>` form; refuses missing or duplicate flags. */
function readCodeModeRaw(argv: readonly string[]): string | null {
  const matches: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = must(argv[i]);
    if (tok === "--code-mode") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--code-mode: missing required value (expected off, on, or both)");
      }
      matches.push(next);
      i++;
    } else if (tok.startsWith("--code-mode=")) {
      matches.push(tok.slice("--code-mode=".length));
    }
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error("--code-mode: specified more than once");
  }
  return must(matches[0]);
}

/**
 * Parses `--code-mode <off|on|both>`.
 * Returns `undefined` when omitted (default: run all `codeModes` declared on each case).
 * Refuses empty or unknown values loudly.
 */
export function parseCodeModeOption(raw: string | null): readonly boolean[] | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "off") return [false];
  if (trimmed === "on") return [true];
  if (trimmed === "both") return [false, true];
  throw new Error(`--code-mode: invalid value ${JSON.stringify(raw)} (expected "off", "on", or "both")`);
}

function parseOptionalInt(raw: string | null, flag: string): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${flag}: expected non-negative integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${flag}: expected safe non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label}: invalid JSON (${err instanceof Error ? err.message : String(err)})`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label}: expected a JSON object`);
  }
  return parsed;
}

function resolveMaybeRelative(baseDir: string, p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseFakePairedBundle(parsed: Record<string, unknown>): FakePairedBundle {
  if (!isPlainObject(parsed["arms"])) {
    throw new Error('--fixtures: missing required object field "arms"');
  }
  const pinnedModels = parseStringRecord(parsed["pinnedModels"]) ?? {};
  const claudeTranscripts = parseStringRecord(parsed["claudeTranscripts"]);
  const codexRollouts = parseStringRecord(parsed["codexRollouts"]);
  const piSessionJsonls = parseStringRecord(parsed["piSessionJsonls"]);
  const piUsageEntriesJson = typeof parsed["piUsageEntriesJson"] === "string" ? parsed["piUsageEntriesJson"] : undefined;
  return {
    pinnedModels,
    arms: parsed["arms"] as Readonly<Record<string, FakePairedArmFixture>>,
    ...(claudeTranscripts ? { claudeTranscripts } : {}),
    ...(codexRollouts ? { codexRollouts } : {}),
    ...(piSessionJsonls ? { piSessionJsonls } : {}),
    ...(piUsageEntriesJson ? { piUsageEntriesJson } : {}),
  };
}

function refused(message: string): PairedCliResult {
  return { exitCode: 2, report: null, markdown: null, message };
}

/**
 * Runs `--paired` mode for `run-evals.mjs`.
 * Returns `{ exitCode, report, markdown, message }` without calling `process.exit` directly so
 * both the CLI entrypoint and unit tests share this exact path.
 */
export async function runPairedEvalCli(
  argv: readonly string[],
  defaults: {
    readonly defaultCasesDir: string;
    readonly defaultFixtureReposRoot: string;
    /** Optional live-arm runner overrides (used by fake-runtime wiring tests; production uses defaults). */
    readonly liveArmDeps?: LiveIsolatedRigArmDeps;
    /** workspaces-o0fxd: eval Claude home overrides for the rig driver (tests); production reads OPENRIG_EVAL_CLAUDE_HOME. */
    readonly claudeHomeDeps?: Pick<RigPairedArmDriverDeps, "evalClaudeHome" | "parentEnv" | "accountHome" | "readClaudeHomeLogin">;
    /** workspaces-8z5r3: the pi model preflight's `pi` runner (tests); production runs the real `pi --offline --list-models`. */
    readonly runPiListModels?: RigPairedArmDriverDeps["runPiListModels"];
  },
): Promise<PairedCliResult> {
  let providerName: string;
  let casesDir: string;
  let fixturesPath: string | null;
  let outPath: string | null;
  let reportPath: string | null;
  let modelsJson: string | null;
  let fixtureReposRoot: string;
  let includedRuntimes: readonly PairedEvalRuntime[] | undefined;
  let includedCodeModes: readonly boolean[] | undefined;
  const ceilingTokensByRuntime: Partial<Record<PairedEvalRuntime, number | null>> = {};
  const projectedTokensPerRunByRuntime: Partial<Record<PairedEvalRuntime, number>> = {};

  try {
    providerName = must(readOptStrict(argv, "--provider", "fake"));
    casesDir = must(readOptStrict(argv, "--cases-dir", defaults.defaultCasesDir));
    fixturesPath = readOptStrict(argv, "--fixtures", null);
    outPath = readOptStrict(argv, "--out", null);
    reportPath = readOptStrict(argv, "--report", null);
    modelsJson = readOptStrict(argv, "--models", null);
    fixtureReposRoot = must(readOptStrict(argv, "--fixture-repos-root", defaults.defaultFixtureReposRoot));
    includedRuntimes = parseRuntimesOption(readRuntimesRaw(argv));
    includedCodeModes = parseCodeModeOption(readCodeModeRaw(argv));

    const cClaude = parseOptionalInt(readOptStrict(argv, "--ceiling-claude"), "--ceiling-claude");
    const cCodex = parseOptionalInt(readOptStrict(argv, "--ceiling-codex"), "--ceiling-codex");
    const cPi = parseOptionalInt(readOptStrict(argv, "--ceiling-pi"), "--ceiling-pi");
    if (cClaude !== undefined) ceilingTokensByRuntime["claude-code"] = cClaude;
    if (cCodex !== undefined) ceilingTokensByRuntime.codex = cCodex;
    if (cPi !== undefined) ceilingTokensByRuntime.pi = cPi;

    const pClaude = parseOptionalInt(readOptStrict(argv, "--projected-claude"), "--projected-claude");
    const pCodex = parseOptionalInt(readOptStrict(argv, "--projected-codex"), "--projected-codex");
    const pPi = parseOptionalInt(readOptStrict(argv, "--projected-pi"), "--projected-pi");
    if (pClaude !== undefined) projectedTokensPerRunByRuntime["claude-code"] = pClaude;
    if (pCodex !== undefined) projectedTokensPerRunByRuntime.codex = pCodex;
    if (pPi !== undefined) projectedTokensPerRunByRuntime.pi = pPi;
  } catch (err) {
    return refused(`[REFUSED] ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!existsSync(casesDir)) {
    return refused(`[REFUSED] paired cases directory does not exist: ${casesDir}`);
  }

  const { cases, errors } = loadPairedEvalCasesFromDir(casesDir);
  if (errors.length > 0) {
    return refused(`[REFUSED] invalid paired eval cases: ${JSON.stringify(errors)}`);
  }
  if (cases.length === 0) {
    return refused(`[REFUSED] no paired eval cases found in ${casesDir}`);
  }

  let cliModels: Partial<Record<PairedEvalRuntime, string>> = {};
  if (modelsJson !== null) {
    try {
      cliModels = parseJsonObject(modelsJson, "--models");
    } catch (err) {
      return refused(`[REFUSED] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const budget: PairedEvalBudgetConfig = {
    ceilingTokensByRuntime,
    projectedTokensPerRunByRuntime,
  };

  let driver: PairedArmDriver;
  let ledger: TaskTokenLedger;
  let pinnedModels: Partial<Record<PairedEvalRuntime, string>>;

  if (providerName === "rig") {
    const ledgerRegistry = defaults.liveArmDeps?.ledgerLocator ?? new PairedArmLedgerRegistry();
    driver = new RigPairedArmDriver({
      fixtureReposRoot,
      ledgerLocator: ledgerRegistry,
      ...(defaults.liveArmDeps ? { liveArmDeps: defaults.liveArmDeps } : {}),
      ...(defaults.claudeHomeDeps ?? {}),
      ...(defaults.runPiListModels ? { runPiListModels: defaults.runPiListModels } : {}),
    });
    pinnedModels = cliModels;
    ledger = new CompositeTaskTokenLedger({
      "claude-code": new ClaudeTranscriptLedger({
        resolveRecordPath: (seat) => ledgerRegistry.get(seat.sessionName)?.claudeTranscriptPath ?? null,
      }),
      codex: new CodexRolloutLedger({
        resolveRecordPath: (seat) => ledgerRegistry.get(seat.sessionName)?.codexRolloutPath ?? null,
      }),
      pi: new DynamicPrivatePiLedger(ledgerRegistry),
    });
  } else if (providerName === "fake") {
    if (!fixturesPath) {
      return refused("[REFUSED] --paired --provider fake requires --fixtures <bundle.json>");
    }
    let bundle: FakePairedBundle;
    const bundleDir = path.dirname(path.resolve(fixturesPath));
    try {
      const rawText = readFileSync(fixturesPath, "utf8");
      const parsed = parseJsonObject(rawText, "--fixtures");
      bundle = parseFakePairedBundle(parsed);
    } catch (err) {
      return refused(`[REFUSED] ${err instanceof Error ? err.message : String(err)}`);
    }

    pinnedModels = {
      ...(isPlainObject(bundle.pinnedModels) ? bundle.pinnedModels : {}),
      ...cliModels,
    };

    const resolveMap = (map: Readonly<Record<string, string>> | undefined) => (seat: TaskTokenSeatRef): string | null => {
      const raw = map?.[seat.sessionName];
      return raw ? resolveMaybeRelative(bundleDir, raw) : null;
    };

    let piAdapter: PiUsageLedger;
    if (bundle.piUsageEntriesJson) {
      try {
        const rows = JSON.parse(
          readFileSync(resolveMaybeRelative(bundleDir, bundle.piUsageEntriesJson), "utf8"),
        ) as unknown;
        if (!Array.isArray(rows)) {
          throw new Error("piUsageEntriesJson must contain a JSON array");
        }
        piAdapter = new PiUsageLedger({
          kind: "sqlite",
          dbPath: bundle.piUsageEntriesJson,
          readRows: () => rows as PiUsageEntryRow[],
        });
      } catch (err) {
        return refused(`[REFUSED] failed to read piUsageEntriesJson: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      piAdapter = new PiUsageLedger({ kind: "jsonl", resolveRecordPath: resolveMap(bundle.piSessionJsonls) });
    }

    ledger = new CompositeTaskTokenLedger({
      "claude-code": new ClaudeTranscriptLedger({ resolveRecordPath: resolveMap(bundle.claudeTranscripts) }),
      codex: new CodexRolloutLedger({ resolveRecordPath: resolveMap(bundle.codexRollouts) }),
      pi: piAdapter,
    });
    driver = new FakePairedArmDriver(bundle.arms);
  } else {
    return refused(`[REFUSED] unsupported --provider "${providerName}" for --paired (expected "fake" or "rig")`);
  }

  let report: PairedEvalReport;
  try {
    report = await runPairedEvals({
      cases,
      driver,
      ledger,
      pinnedModels,
      budget,
      ...(includedRuntimes ? { includedRuntimes } : {}),
      ...(includedCodeModes ? { includedCodeModes } : {}),
    });
  } catch (err) {
    const prefix = err instanceof PairedBudgetRefusalError ? "[BUDGET REFUSED]" : "[REFUSED]";
    return refused(`${prefix} ${err instanceof Error ? err.message : String(err)}`);
  }

  const markdown = renderPairedMarkdownReport(report);
  if (outPath) {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  }
  if (reportPath) {
    mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    writeFileSync(reportPath, markdown, "utf8");
  }

  const hasErroredArm = report.pairs.some((p) => p.edgOff.error !== null || p.edgOn.error !== null);
  const showCodeModeLabel =
    includedCodeModes !== undefined
    || report.cells.some((c) => c.codeMode === true)
    || (report.excludedCodeModes?.length ?? 0) > 0;
  const summaryLines = [
    `paired[${driver.name}] ${String(report.pairs.length)} pairs across ${String(report.cells.length)} cells`,
    ...report.cells.map(
      (c) => {
        const label = showCodeModeLabel
          ? `${c.caseId}[${c.runtime}, code_mode=${c.codeMode ? "on" : "off"}]`
          : `${c.caseId}[${c.runtime}]`;
        if (c.excluded || c.verdict === "not_run") {
          return `  not_run ${label} NOT RUN (excluded)`;
        }
        const errSuffix = c.erroredPairs > 0 ? ` [err:${String(c.erroredPairs)}]` : "";
        return (
          `  ${c.verdict} ${label} pass=${String(c.passOff)}/${String(c.validPairs)}->${String(c.passOn)}/${String(c.validPairs)}${errSuffix} `
          + `R_b=${c.regret === null ? "n/a" : c.regret.toFixed(2)}`
        );
      },
    ),
  ];

  return {
    exitCode: hasErroredArm ? 1 : 0,
    report,
    markdown,
    message: summaryLines.join("\n"),
  };
}

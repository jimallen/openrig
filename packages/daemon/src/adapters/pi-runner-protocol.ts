// OPR.0.4.6.PI1 — the shared, PURE contract between the Pi runtime adapter,
// the Pi resume adapter, and the pane-hosted pi-runner process.
//
// Everything here is side-effect-free (constants + string/argv/env builders +
// the runner-state sidecar shape) so the runner entry can import it without
// dragging daemon dependencies into the pane process, and the adapter/resume
// tests can assert command construction hermetically.
//
// Contract summary (PRD FR-2/FR-3/FR-5/FR-7):
// - The adapter launches `node <runnerEntry> …` inside the seat's tmux pane.
// - The runner spawns `pi --mode rpc` with seat-scoped PI_CODING_AGENT_DIR /
//   PI_CODING_AGENT_SESSION_DIR and a deny-by-default env allowlist (BR-3).
// - Every managed launch carries an EXPLICIT trust flag (BR-5) — ambient
//   `ask` silently skips in RPC mode, it never asks.
// - The runner persists `runner-state.json` (the sidecar) from RPC
//   `get_state`, and prints the READY marker to the pane; the daemon reads
//   ONLY runner-authored surfaces — never Pi TUI heuristics (BR-1).

import { MODEL_ERROR_LOOP_THRESHOLD, MODEL_ERROR_LOOP_WINDOW_MS } from "../domain/model-error-loop-rule.js";
import type { ModelErrorLoopFlag } from "../domain/model-error-loop-state.js";
import nodePath from "node:path";
import { SEAT_GATE_VERSION } from "./seat-gate-marker.js";
import { shellQuote } from "./shell-quote.js";
import {
  PI_SKILLS_MAX,
  PI_SKILL_ENTRY_MAX_BYTES,
  piSkillOverrideRefusal,
  piSkillsErrors,
  normalizePiSkills,
  type PiSkillOverride,
} from "../domain/provider/pi/pi-skills.js";
export {
  PI_SKILLS_MAX,
  PI_SKILL_ENTRY_MAX_BYTES,
  piSkillOverrideRefusal,
  piSkillsErrors,
  normalizePiSkills,
  type PiSkillOverride,
};
export type RunnerRuntime = "pi";

// ── Seat state layout ────────────────────────────────────────────────────────
// <stateRoot>/<sessionName>/agent     → PI_CODING_AGENT_DIR (auth.json, models.json, skills, …)
// <stateRoot>/<sessionName>/sessions  → PI_CODING_AGENT_SESSION_DIR (+ explicit --session-dir; flag wins)
// <stateRoot>/<sessionName>/runner-state.json → the runner's session-identity sidecar

export interface PiSeatPaths {
  seatRoot: string;
  agentDir: string;
  sessionsDir: string;
  runnerStatePath: string;
}

export function piSeatPaths(stateRoot: string, sessionName: string): PiSeatPaths {
  const seatRoot = nodePath.join(stateRoot, sessionName);
  return {
    seatRoot,
    agentDir: nodePath.join(seatRoot, "agent"),
    sessionsDir: nodePath.join(seatRoot, "sessions"),
    runnerStatePath: nodePath.join(seatRoot, "runner-state.json"),
  };
}

// ── Pane markers (runner-authored; the adapter greps for THESE, never Pi UI) ─

export const PI_RUNNER_READY_MARKER = "[pi-runner] READY";
export const PI_RUNNER_EXIT_MARKER = "[pi-runner] EXITED";
export const PI_RUNNER_ERROR_MARKER = "[pi-runner] ERROR";

// ── Runner-state sidecar ─────────────────────────────────────────────────────

export interface PiRunnerState {
  ready: boolean;
  /** Launch-attempt scope (guard fold, code-review qitem-20260707011908):
   *  the adapter mints a launchId per attempt, pre-writes a pending sidecar
   *  carrying it, and passes --launch-id to the runner; the runner stamps it
   *  into every sidecar write. Readiness/resume polls IGNORE any state whose
   *  launchId differs — durable artifacts from prior runner instances can
   *  never false-green a new launch or false-fail it with a stale exit. */
  launchId?: string | undefined;
  /** Absolute session-file path from RPC get_state — the resume token. */
  sessionFile?: string | undefined;
  /** UUIDv7 session id from get_state — display/fallback metadata. */
  sessionId?: string | undefined;
  /** Durable catch-up cursor: last session-entry id projected to the bus. */
  lastEntryId?: string | undefined;
  /** ISO timestamp of the last sidecar write. */
  updatedAt: string;
  /** Set when the pi process exited; the seat is honestly non-running. */
  exited?: { code: number | null; at: string };
  /** OF-88: the runner's own turn state, which `rig send` reads as the seat's readiness (PiRuntimeAdapter.sendReadiness).
   *  true while an agent turn is streaming. Absent in a sidecar written by a runner older than OF-88; the adapter
   *  then gives no answer and send gating stays on today's hook-and-pane logic. */
  busy?: boolean;
  /** OF-119: ISO time the runner last proved it was running (every sidecar write, and a tick every PI_SIDECAR_TICK_MS
   *  while it is ready). `rig send` believes `busy` only while this is within PI_SIDECAR_ALIVE_WINDOW_MS of now, so a
   *  hung runner frozen at `busy: false` cannot read idle forever. Absent in a sidecar from a runner older than OF-119:
   *  that sidecar is believed as before, from `busy` (see piSidecarAlive). */
  aliveAt?: string;
  /** OF-148: true while the pane editor holds a bracketed paste that has stayed open past PASTE_OPEN_HINT_MS (its closing
   *  marker was lost), so Ctrl-C and Enter are pasted text and a `rig send` would be swallowed or torn. Written only when
   *  true, and only trusted alongside a live `aliveAt` (a dead or hung runner cannot clear it). Absent in a sidecar from
   *  an older runner: no answer, today's behaviour. */
  pasteOpen?: boolean;
  /** OF-153: true while the pane editor line holds text from a paste that had been flagged open (`pasteOpen`) and later
   *  closed without the line being cleared, so a `rig send` would be appended to the stale text. Written only when true,
   *  trusted only alongside a live `aliveAt`, absent from an older runner (today's behaviour). */
  pasteLeftover?: boolean;
  /** OF-286: present while the seat is flagged as looping on model errors: PI_MODEL_ERROR_LOOP_THRESHOLD failed model requests
   *  within PI_MODEL_ERROR_LOOP_WINDOW_MS, whatever succeeded in between, or MODEL_ERROR_FAILED_TURNS_THRESHOLD turns in a row that
   *  ended on a model error, however far apart, or one turn that ended on a non-retryable provider 4xx (`reason`); those two are raised with
   *  `gaveUpAt` already set. Kept when Pi gives up (`gaveUpAt`), dropped only when a
   *  turn completes with no model error in it. `rig ps` and `rig health` read it (PiRuntimeAdapter.modelErrorLoop) only alongside a
   *  live `aliveAt`. Absent from an older runner (no flag) and from a sidecar rewritten by a relaunch. Never read for send gating. */
  modelErrorLoop?: PiModelErrorLoop;
  /** S2: the seat gate this runner carries (SEAT_GATE_VERSION). Absent from a runner with none. */
  seatGate?: number;
  /** workspaces-o9o.13: the runner's latest automatic recovery from a failed model connection (pi-transport-recovery.ts), kept for the rest of
   *  the launch. `transport_reset` restarted pi on the same session; `connection_cap_continue` asked the same process to continue. `outcome`:
   *  `restarting` until the new process answers get_state, `resumed` once the continue prompt (or a held message) was sent, `session_mismatch`
   *  when the restarted pi opened another session file (nothing was sent). A record only: nothing reads it for gating. */
  transportRecovery?: { kind: "transport_reset" | "connection_cap_continue" | "incomplete_continue"; at: string; outcome: "restarting" | "resumed" | "session_mismatch" };
}

/** OF-286: a flagged seat. `count` is the failed requests inside the window at `lastAt`; `total` the failed requests since the flag
 *  was raised (`since` = the first failure of that window); `lastError` the latest error text (one line, bounded); `gaveUpAt` is when
 *  the runtime ended a turn on a model error after the flag (its retries ran out), dropped by the next failure. */
export type PiModelErrorLoop = ModelErrorLoopFlag;
// `reason` is "provider-rejected" (PROVIDER_REJECTED_REASON) when the latest turn that gave up ended on a non-retryable 4xx: the provider
// refuses this conversation's history and only a fresh relaunch clears it. Absent otherwise, and from an older runner. The flag's shape and
// the state machine that sets it are the domain's (domain/model-error-loop-state.ts, workspaces-43k2.4.8).

/** OF-286: N failed model requests within the window flag a seat (the numbers and their measurement: domain/model-error-loop-rule.ts). */
export const PI_MODEL_ERROR_LOOP_THRESHOLD: typeof MODEL_ERROR_LOOP_THRESHOLD = MODEL_ERROR_LOOP_THRESHOLD;
export const PI_MODEL_ERROR_LOOP_WINDOW_MS: typeof MODEL_ERROR_LOOP_WINDOW_MS = MODEL_ERROR_LOOP_WINDOW_MS;

/** OF-119: how often a ready runner rewrites its sidecar, and how old `aliveAt` may be before the sidecar is no answer. */
export const PI_SIDECAR_TICK_MS = 60_000;
/** How often the runner checks whether a tick is due (and whether the wall clock jumped, as after a host sleep). */
export const PI_SIDECAR_CHECK_MS = 5_000;
export const PI_SIDECAR_ALIVE_WINDOW_MS = 180_000;

/** The ONE alive rule for the Pi/OMP sidecar. A sidecar WITHOUT `aliveAt` was written by
 *  a runner older than OF-119, which is still running after a daemon release until its seat is relaunched: it is believed
 *  as before, from `busy` (refusing it would bring the OF-88 question-frame refusal back for every live seat). One WITH
 *  `aliveAt` is believed only while that is a time within the window on either side of now: older means the runner died
 *  without an `exited` or hung, and a future one is a clock jump or a forged file. A malformed `aliveAt` is not a time. */
export function piSidecarAlive(state: PiRunnerState, nowMs: number): boolean {
  if (state.aliveAt === undefined) return true;
  const alive = typeof state.aliveAt === "string" ? Date.parse(state.aliveAt) : NaN;
  return Number.isFinite(alive) && Math.abs(nowMs - alive) <= PI_SIDECAR_ALIVE_WINDOW_MS;
}

/** The launch-scoped pending record every writer uses when resetting the
 *  sidecar for a new attempt. It deliberately CARRIES the prior lastEntryId:
 *  the durable catch-up cursor (FR-5) must survive the stale-artifact reset —
 *  erasing it broke get_entries-since on resume (guard re-verdict,
 *  qitem-20260707013815). Everything else from the prior record is exactly
 *  the stale state the reset exists to scope away.
 *
 *  workspaces-d7l: it also declares the seat gate. Every writer launches this
 *  package's runner, whose main always opens the gate, so the seat is the
 *  pump's from before the command is typed: a send in the window before the
 *  runner reads its input is held (PiSeatHop, runner_starting), never typed
 *  into the pane, where it would arrive split from its marker. */
export function buildPendingRunnerState(
  launchId: string,
  updatedAt: string,
  prior: PiRunnerState | null,
): PiRunnerState {
  return {
    ready: false,
    launchId,
    lastEntryId: prior?.lastEntryId,
    updatedAt,
    seatGate: SEAT_GATE_VERSION,
  };
}

/** workspaces-d7l: the record a launch writes (buildPendingRunnerState) and that its runner has not yet replaced: every runner write carries
 *  `aliveAt` (OF-119) or `exited`. The runner is not reading its input yet, so nothing may be typed into the seat. */
export function piLaunchPending(state: PiRunnerState): boolean {
  return state.ready === false && state.exited === undefined && state.aliveAt === undefined;
}

function isPiRunnerState(value: unknown): value is PiRunnerState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const state = value as PiReadinessRecord;
  if (typeof state.ready !== "boolean" || typeof state.updatedAt !== "string") return false;
  // OF-148: a present but non-boolean pasteOpen is not a record this reader understands: no runner answer, as for any
  // malformed field (never read as "closed" and acted on).
  if (state.pasteOpen !== undefined && typeof state.pasteOpen !== "boolean") return false;
  if (state.pasteLeftover !== undefined && typeof state.pasteLeftover !== "boolean") return false;
  return true;
}

export function parsePiRunnerState(raw: string): PiRunnerState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPiRunnerState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ── Provider env passthrough (BR-3 / FR-7) ──────────────────────────────────
// Deny-by-default: only baseline vars, managed identity/instance locators and
// the DECLARED provider's key cross into Pi. Extending this map is a reviewed change,
// never a convenience edit. Custom/local providers configure keys via the
// seat's managed models.json instead (their vars are not ambient-forwarded).

export const PI_PROVIDER_ENV_VARS: Record<string, string> = {
  // Forward only the API key for the model's declared provider.
  "openrouter": "OPENROUTER_API_KEY",
  "zai": "ZAI_API_KEY",
  "kimi-coding": "KIMI_API_KEY",
  "minimax": "MINIMAX_API_KEY",
};

// Baseline process needs. No host credential families or shell customization. XDG_RUNTIME_DIR is the seat pane's own value, never a
// default: without it a `rig` or `hc` run by the seat resolves the host's runtime dir (incident 2026-11-02). It is the one XDG name here:
// the other XDG dirs derive from HOME, and the session bus, ssh agent and display stay out. Note it also lets the seat's tools find the
// user bus (`systemctl --user`), as a Codex or Claude seat's whole pane env already does.
export const PI_ENV_BASELINE_VARS: readonly ["PATH", "HOME", "USER", "LOGNAME", "TERM", "LANG", "LC_ALL", "SHELL", "TMPDIR", "XDG_RUNTIME_DIR", "BEADS_ACTOR", ...typeof SEAT_GIT_EDITOR_KEYS] = ["PATH", "HOME", "USER", "LOGNAME", "TERM", "LANG", "LC_ALL", "SHELL", "TMPDIR", "XDG_RUNTIME_DIR", "BEADS_ACTOR", ...SEAT_GIT_EDITOR_KEYS] as const;

// NodeLauncher supplies identity and instance routing on both fresh and resumed
// seats. Pi's shell tools inherit this child env: dropping these values makes
// ordinary whoami/send/queue resolve as an unmanaged caller or another instance.
// Preserve supplied runtime/generation and legacy context-root provenance too;
// never synthesize identity or forward arbitrary OPENRIG_* settings/tokens.
const PI_ENV_OPENRIG_VARS = [
  // workspaces-8en0: the seat's own launch credential, so Pi's shell tools act as this seat on the routes that ask for it.
  "OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME", "OPENRIG_OCCUPANT_GENERATION", "OPENRIG_SEAT_CREDENTIAL",
  "OPENRIG_HOME", "OPENRIG_URL", "OPENRIG_HOST", "OPENRIG_PORT", "OPENRIG_SHARED_DOCS_ROOT",
] as const;

// The pi env-passthrough and model-override rules: moved to src/domain/runner-vocabulary.ts (workspaces-31l); imported for this file and
// re-exported so every importer of this module is unchanged.
import {
  piEnvPassthroughRefusal,
  type PiModelOverrides,
  normalizePiModelOverrides,
} from "../domain/runner-vocabulary.js";
export {
  PI_ENV_PASSTHROUGH_MAX,
  piEnvPassthroughRefusal,
  type PiModelOverrides,
  PI_MODEL_OVERRIDE_FIELDS,
  PI_MODEL_OVERRIDES_MAX_PROVIDERS,
  PI_MODEL_OVERRIDES_MAX_MODELS,
  PI_MODEL_OVERRIDE_MAX_CONTEXT_WINDOW,
  piModelOverridesErrors,
  normalizePiModelOverrides,
} from "../domain/runner-vocabulary.js";
import { SEAT_GIT_EDITOR_KEYS, seatGitEditorEnv } from "../domain/seat/seat-git-editor.js";
import type { SessionName } from "../domain/session-name.js";

/** Model declaration: Pi accepts `--model provider/id`. The provider segment
 *  (before the first "/") selects the env passthrough var, if any. */
export function providerFromModel(model: string | undefined): string | null {
  const trimmed = model?.trim() ?? "";
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  return trimmed.slice(0, slash);
}

/** Build the deny-by-default env for the pi child process (BR-3). `source` is
 *  the runner's own env; only allowlisted names cross the boundary. */
export function buildPiChildEnv(
  source: Record<string, string | undefined>,
  opts: { agentDir: string; sessionsDir: string; model?: string | undefined; runtime?: RunnerRuntime; sessionName?: string; nodeId?: string | undefined; openrigHome?: string | undefined; openrigUrl?: string | undefined; extraNames?: readonly string[] | undefined },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...PI_ENV_BASELINE_VARS, ...PI_ENV_OPENRIG_VARS]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of opts.extraNames ?? []) {
    if (piEnvPassthroughRefusal(name) !== null) continue;
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  // workspaces-0ik2: Pi seats run tool commands non-interactively (RPC or TUI bash tool).
  // Keep any non-empty GIT_EDITOR / GIT_SEQUENCE_EDITOR set by the user or seat; default unset/empty to `true`.
  const gitEditors = seatGitEditorEnv(opts.runtime ?? "pi", { inheritedEnv: env });
  for (const key of SEAT_GIT_EDITOR_KEYS) {
    const value = gitEditors[key];
    if (value !== undefined) env[key] = value;
  }
  env["PI_CODING_AGENT_DIR"] = opts.agentDir;
  env["PI_CODING_AGENT_SESSION_DIR"] = opts.sessionsDir;
  const provider = providerFromModel(opts.model);
  const providerVar = provider ? PI_PROVIDER_ENV_VARS[provider] : undefined;
  if (providerVar && source[providerVar] !== undefined) {
    env[providerVar] = source[providerVar]!;
  }
  return env;
}

// ── Command construction ─────────────────────────────────────────────────────

export interface PiRunnerLaunchOpts {
  /** Explicit runtime; omitted keeps the original Pi command byte-for-byte. */
  runtime?: RunnerRuntime;
  /** Absolute path to the compiled runner entry (daemon dist). */
  runnerEntryPath: string;
  /** The seat's canonical session name (identity + sidecar key). */
  sessionName: SessionName;
  /** Seat state root (the <stateRoot> piSeatPaths derives from). */
  stateRoot: string;
  /** Managed working directory for the Pi session. */
  cwd: string;
  /** Optional `provider/id` model declaration (FR-7). */
  model?: string | undefined;
  /** Explicit posture; OMP maps it to --approval-mode, Pi to resource trust. */
  trust: "approve" | "no-approve";
  /** Exact session file to resume (FR-6). Mutually exclusive with forkRef. */
  sessionFile?: string | undefined;
  /** OPR.0.7.0.2: Pi only — the runner reports usage facts from persisted entries (usage.pi_cost_facts). */
  usageFacts?: boolean;
  /** OPR.0.7.0.2 K4: Pi only, with usageFacts — the runner looks up OpenRouter's charge (usage.pi_openrouter_charge). */
  openRouterCharge?: boolean;
  /** The seat's extra environment names (spec `env_passthrough`); names only, refused names dropped. */
  envPassthrough?: readonly string[];
  /** OF-270: Pi only. The seat's model overrides (spec `model_overrides`); the runner merges them into the seat's models.json. */
  modelOverrides?: PiModelOverrides | undefined;
  /** OF-279: Pi only. The host's operator Pi login folder (`pi.operator_login_dir`); the runner links the seat's auth.json to <it>/auth.json. Unset or "" = no link. */
  operatorLoginDir?: string | undefined;
  /** OF-279: Pi only. The member's `pi.link_operator_models`: the runner also links models.json to <operatorLoginDir>/models.json. */
  linkOperatorModels?: boolean;
  /** workspaces-sgwi: Pi only. The member's `pi.skills`: the runner reconciles "skills" into agent/settings.json. */
  piSkills?: readonly PiSkillOverride[] | undefined;
  /** workspaces-q0ygw.5: Pi only. When true, the runner loads `openrig-core/pi/code-mode-extension.cjs` after `rig-body-guard.cjs`. */
  codeMode?: boolean | undefined;
  /** Session file path or id to fork from via CLI --fork (FR-6). */
  forkRef?: string | undefined;
  /** Launch-attempt scope stamped into every runner sidecar write. */
  launchId: string;
}

/** The command typed into the seat's tmux pane. The runner owns everything
 *  past this boundary (pi spawn, env allowlist, RPC, mirror, sidecar). */
export function buildPiRunnerCommand(opts: PiRunnerLaunchOpts): string {
  const parts = [
    "node",
    shellQuote(opts.runnerEntryPath),
    "--session-name", shellQuote(opts.sessionName),
    "--state-root", shellQuote(opts.stateRoot),
    "--cwd", shellQuote(opts.cwd),
    "--launch-id", shellQuote(opts.launchId),
    `--${opts.trust}`,
  ];
  if (opts.model?.trim()) {
    parts.push("--model", shellQuote(opts.model.trim()));
  }
  if (opts.sessionFile) {
    parts.push("--session", shellQuote(opts.sessionFile));
  }
  if (opts.forkRef) {
    parts.push("--fork", shellQuote(opts.forkRef));
  }
  if (opts.usageFacts) {
    parts.push("--usage-facts");
    if (opts.openRouterCharge) parts.push("--openrouter-charge");
  }
  const extra = [...new Set(opts.envPassthrough ?? [])].filter((name) => piEnvPassthroughRefusal(name) === null);
  if (extra.length > 0) parts.push("--env-pass", shellQuote(extra.join(",")));
  const overrides = opts.modelOverrides === undefined ? null : normalizePiModelOverrides(opts.modelOverrides);
  if (overrides) parts.push("--model-overrides", shellQuote(JSON.stringify(overrides)));
  const operatorLoginDir = opts.operatorLoginDir?.trim();
  if (operatorLoginDir) parts.push("--operator-login-dir", shellQuote(operatorLoginDir));
  if (opts.linkOperatorModels) parts.push("--link-operator-models");
  const skills = opts.piSkills === undefined ? null : normalizePiSkills(opts.piSkills);
  if ((opts.runtime ?? "pi") === "pi" && skills) parts.push("--skills", shellQuote(JSON.stringify(skills)));
  if ((opts.runtime ?? "pi") === "pi" && opts.codeMode === true) parts.push("--code-mode");
  return parts.join(" ");
}

/** Argv for the `pi` child the RUNNER spawns (argv-style, no shell). The
 *  explicit `--session-dir` wins over env per Pi's documented precedence —
 *  both are set so the isolation holds even if one layer regresses. */
export function buildPiChildArgs(opts: {
  sessionsDir: string;
  sessionName: string;
  model?: string | undefined;
  trust: "approve" | "no-approve";
  sessionFile?: string | undefined;
  forkRef?: string | undefined;
  runtime?: RunnerRuntime;
  /** OF-249: Pi extension files loaded with `--extension` (command-line extensions load regardless of project trust and
   *  of discovery settings). The runner passes the rig-body guard here for every Pi seat. Pi only: not passed to OMP. */
  extensions?: string[] | undefined;
}): string[] {
  const args = [
    "--mode", "rpc",
    "--session-dir", opts.sessionsDir,
    "--name", opts.sessionName,
    `--${opts.trust}`,
  ];
  for (const extension of opts.extensions ?? []) args.push("--extension", extension);
  if (opts.model?.trim()) {
    args.push("--model", opts.model.trim());
  }
  if (opts.sessionFile) {
    // Exact file resume — NEVER --resume (interactive picker; forbidden in
    // managed paths, PRD FR-6).
    args.push("--session", opts.sessionFile);
  } else if (opts.forkRef) {
    // Whole-session fork with parentSession linkage — CLI --fork, NOT RPC
    // fork (which is by-entryId on the active session; a different operation).
    args.push("--fork", opts.forkRef);
  }
  return args;
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type PiReadinessRecord = Record<string, unknown> & Partial<Record<"pasteLeftover" | "pasteOpen" | "ready" | "updatedAt", unknown>>;

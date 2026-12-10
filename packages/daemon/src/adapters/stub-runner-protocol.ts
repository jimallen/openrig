// OPR.0.5.1.1 — the shared, PURE contract between the stub runtime adapter and the
// pane-hosted stub-runner process (A5 / ContextMonitor settlement).
//
// Everything here is side-effect-free (constants + the readiness-sidecar shape +
// string/argv builders) so the pane-hosted runner entry can import it without
// dragging daemon dependencies into the pane process, and the adapter tests can
// assert command construction hermetically. Mirrors the proven pi-runner-protocol
// shape (OPR.0.4.6.PI1): a Pi-shaped node-script runner with a self-invocation guard.
//
// Contract summary:
// - The adapter launches `node <runnerEntry> …` inside the seat's tmux pane.
// - The runner writes the readiness sidecar `<cwd>/.openrig/stub/state.json` and
//   prints the READY marker to the pane; the daemon reads ONLY runner-authored
//   surfaces (the sidecar), never pane heuristics, for the readiness decision.
// - Step-4 scope: the runner becomes ready + persists the readiness sidecar. The
//   four seeded behaviors {compaction, slow_output, mid_turn_death, restore} and
//   the ctx% context sidecar land in later increments (A5 items 5-8).

import nodePath from "node:path";
import { shellQuote } from "./shell-quote.js";
import type { SessionName } from "../domain/session-name.js";

// ── Readiness sidecar layout ────────────────────────────────────────────────
// <cwd>/.openrig/stub/state.json → the runner's readiness sidecar (the daemon's
// authoritative liveness source; distinct from the ctx% context sidecar under
// <OPENRIG_HOME>/context/ consumed by ContextUsageStore in a later increment).

export const STUB_READINESS_SIDECAR_SUBPATH: string = nodePath.join(".openrig", "stub", "state.json");

/** Absolute path to the readiness sidecar for a seat whose managed cwd is `cwd`. */
export function stubSeatSidecarPath(cwd: string): string {
  return nodePath.join(cwd, STUB_READINESS_SIDECAR_SUBPATH);
}

// ── Scenario-resolved behavior script ───────────────────────────────────────
// <cwd>/.openrig/stub/script.json → the per-seat behavior script the runner
// executes (pane outputs + hook/behavior emissions; PRD §4.2). A scenario harness
// (51-02) drops it into the managed cwd; a standalone stub seat has none and the
// runner falls back to the built-in DEFAULT_STUB_SCRIPT. A cwd convention (not a
// launch flag) so the launch command stays byte-stable across fresh/resume.

export const STUB_SCRIPT_SUBPATH: string = nodePath.join(".openrig", "stub", "script.json");

/** Absolute path to the scenario-resolved behavior script for a seat whose managed
 *  cwd is `cwd` (absent = the runner uses DEFAULT_STUB_SCRIPT). */
export function stubSeatScriptPath(cwd: string): string {
  return nodePath.join(cwd, STUB_SCRIPT_SUBPATH);
}

// ── Pane markers (runner-authored; the adapter greps for THESE, never harness UI) ─

/**
 * workspaces-o9o.136 (GAP-7 in the hc era): the stub seat's preseed record, `<HOME>/.openrig-stub/preseed/<session, URI-encoded>`, holding
 * `{"launchId": ...}`. The adapter writes it under the DAEMON's HOME before the runner starts; the runner reads it under its OWN HOME and says
 * on its pane whether this launch's record reached it. A seat's env, HOME included, comes from the daemon's for every runtime
 * (hc-seat.ts seatEnvironment), so a seat started on an hc core with another HOME still finds it; a seat that ran with another HOME would not.
 */
export function stubPreseedPath(home: string, sessionName: string): string {
  return nodePath.join(home, ".openrig-stub", "preseed", encodeURIComponent(sessionName));
}

export const STUB_RUNNER_READY_MARKER = "[stub-runner] READY";
export const STUB_RUNNER_EXIT_MARKER = "[stub-runner] EXITED";
export const STUB_RUNNER_ERROR_MARKER = "[stub-runner] ERROR";

// ── Readiness sidecar shape ─────────────────────────────────────────────────

export interface StubRunnerState {
  /** True once the runner has come up; the daemon's positive readiness signal. */
  ready: boolean;
  /** Launch-attempt scope (Pi precedent): the adapter mints a launchId per attempt
   *  and passes --launch-id; the runner stamps it into every sidecar write so a
   *  durable artifact from a prior runner instance can never false-green a new
   *  launch. Optional so a minimal hand-written fixture still parses. */
  launchId?: string;
  /** Set when the stub process exited; the seat is honestly non-running. */
  exited?: { code: number | null; at?: string };
  /** ISO timestamp of the last sidecar write (optional metadata). */
  updatedAt?: string;
}

// ── Alive record (workspaces-knd) ───────────────────────────────────────────
// <cwd>/.openrig/stub/alive/<session, URI-encoded>.json → the runner's self-dated liveness, ONE FILE PER SEAT. Seats may
// share a folder (a spec's `cwd: .`, or rig up's cwd override), and so share the readiness sidecar above; a tick that
// rewrote that shared file would put one seat's launchId over another's ready record and read one seat's liveness as
// another's. So the tick writes only here, keyed by the seat's session name (the preseed record's keying), and the
// readiness sidecar is written only at ready and at exit.

/** Absolute path to the alive record of the seat `sessionName` whose managed cwd is `cwd`. */
export function stubSeatAlivePath(cwd: string, sessionName: string): string {
  return nodePath.join(cwd, ".openrig", "stub", "alive", `${encodeURIComponent(sessionName)}.json`);
}

export interface StubRunnerAlive {
  /** The launch this runner serves. */
  launchId: string;
  /** The runner's last alive stamp: written at ready (or held) and every STUB_RUNNER_TICK_MS after; the daemon believes it
   *  for STUB_RUNNER_ALIVE_WINDOW_MS. Always the wall clock, never OPENRIG_TEST_CLOCK_NOW: it is read against the daemon's. */
  aliveAt: string;
  /** Set when the runner recorded its exit: the seat's runner is gone, whatever the stamp says. */
  exited?: { code: number | null; at?: string };
}

/** Parse an alive record. Requires `launchId` and `aliveAt` strings; anything else is no record. */
export function parseStubRunnerAlive(raw: string): StubRunnerAlive | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as StubRunnerRecord;
    if (typeof record.launchId !== "string" || typeof record.aliveAt !== "string") return null;
    const alive: StubRunnerAlive = { launchId: record.launchId, aliveAt: record.aliveAt };
    if (record.exited === undefined) return alive;
    if (typeof record.exited !== "object" || record.exited === null || Array.isArray(record.exited)) return null;
    const exited = record.exited as StubRunnerRecord;
    if (exited.code !== null && typeof exited.code !== "number") return null;
    return { ...alive, exited: { code: exited.code, ...(typeof exited.at === "string" ? { at: exited.at } : {}) } };
  } catch {
    return null;
  }
}

/** workspaces-knd: the stub runner's alive tick, and how long the daemon believes one (four ticks). Short, because the
 *  stub is a test runtime: a runner killed without its exit record reads alive for at most this window. */
export const STUB_RUNNER_TICK_MS = 5_000;
export const STUB_RUNNER_ALIVE_WINDOW_MS = 20_000;

function isStubRunnerState(value: unknown): value is StubRunnerState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const state = value as StubRunnerRecord;
  return typeof state.ready === "boolean";
}

/** Parse a readiness sidecar. Requires only `ready: boolean` (a minimal
 *  `{"ready": true}` fixture is valid); everything else is optional metadata. */
export function parseStubRunnerState(raw: string): StubRunnerState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStubRunnerState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ── Command construction ─────────────────────────────────────────────────────

export interface StubRunnerLaunchOpts {
  /** Absolute path to the compiled runner entry (daemon dist). */
  runnerEntryPath: string;
  /** The seat's canonical session name (identity). */
  sessionName: SessionName;
  /** Managed working directory (the readiness sidecar root). */
  cwd: string;
  /** Launch-attempt scope stamped into the runner's sidecar writes. */
  launchId: string;
  /** The seat's RESOLVED launch posture — byte-observable in the command on
   *  BOTH fresh and resume paths (floor is the usability default). */
  posture: "floor" | "full_bypass" | "auto";
  /** Exact resume token (a prior session marker) for the restore path. */
  resumeToken?: string | undefined;
}

/** The command typed into the seat's tmux pane. The runner owns everything past
 *  this boundary (sidecar write, behavior simulation, mirror). */
export function buildStubRunnerCommand(opts: StubRunnerLaunchOpts): string {
  const parts = [
    "node",
    shellQuote(opts.runnerEntryPath),
    "--session-name", shellQuote(opts.sessionName),
    "--cwd", shellQuote(opts.cwd),
    "--launch-id", shellQuote(opts.launchId),
    "--posture", shellQuote(opts.posture),
  ];
  if (opts.resumeToken) {
    parts.push("--session", shellQuote(opts.resumeToken));
  }
  return parts.join(" ");
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type StubRunnerRecord = Record<string, unknown> & Partial<Record<"aliveAt" | "at" | "code" | "exited" | "launchId" | "ready", unknown>>;

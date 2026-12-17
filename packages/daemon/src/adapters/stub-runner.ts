import { safeCredentialFetch } from "./verified-credential-fetch.js";
// OPR.0.5.1.1 — the pane-hosted stub-runner (A5 / ContextMonitor settlement).
//
// A Pi-shaped node-script runner: the stub adapter types `node <thisEntry> …` into
// the seat's tmux pane; this process persists the readiness sidecar the daemon polls
// and prints the READY marker, then idles as the pane's live foreground process (so
// the adapter's hasSession/atShell liveness cross-checks see a running seat). A
// self-invocation guard keeps the module import-safe: nothing runs unless this file
// is the process entry.
//
// Step-4 scope: come up + persist readiness + honest exit. The four seeded behaviors
// {compaction, slow_output, mid_turn_death, restore} and the ctx% context sidecar are
// later increments (A5 items 5-8) — deliberately NOT simulated here yet.

import { readActivityEndpointFallback } from "./activity-endpoint-file.js";
import { installPaneGuard } from "./runner-pane-guard.js";
import nodeFs from "node:fs";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { formatDaemonHostForUrl } from "./daemon-url.js";
import { networkInterfaces } from "node:os";
import { tailnetAddressAmong } from "../domain/network/tailnet-address.js";
import {
  stubPreseedPath,
  stubSeatAlivePath,
  stubSeatSidecarPath,
  stubSeatScriptPath,
  STUB_RUNNER_READY_MARKER,
  STUB_RUNNER_EXIT_MARKER,
  STUB_RUNNER_ERROR_MARKER,
  STUB_RUNNER_TICK_MS,
  type StubRunnerAlive,
  type StubRunnerState,
} from "./stub-runner-protocol.js";
import { parseStubScript, DEFAULT_STUB_SCRIPT, STUB_EXIT_BEFORE_READY_CODE, type StubScript } from "./stub-script.js";
import { fireCompaction, type CompactionResult } from "./stub-compaction.js";
import { fireRestore, type RestoreResult } from "./stub-restore.js";
import { storedInstantOf, type Clock } from "../domain/time-values.js";
import { systemClock } from "./system-clock.js";

export interface StubRunnerArgs {
  sessionName: string;
  cwd: string;
  launchId: string;
  posture: "floor" | "full_bypass" | "auto";
  resumeToken?: string | undefined;
}

/** Parse the runner argv (the flags buildStubRunnerCommand emits). Pure. */
export function parseStubRunnerArgs(argv: string[]): StubRunnerArgs {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const sessionName = get("--session-name");
  const cwd = get("--cwd");
  const launchId = get("--launch-id");
  const postureRaw = get("--posture");
  if (!sessionName) throw new Error("stub-runner: --session-name is required");
  if (!cwd) throw new Error("stub-runner: --cwd is required");
  if (!launchId) throw new Error("stub-runner: --launch-id is required");
  const posture = postureRaw === "full_bypass" ? "full_bypass" : "floor";
  return { sessionName, cwd, launchId, posture, resumeToken: get("--session") };
}

function writeSidecar(cwd: string, state: StubRunnerState): void {
  writeAtomically(stubSeatSidecarPath(cwd), state);
}

/** workspaces-knd: this seat's own alive record (never the readiness sidecar, which seats sharing a folder share). */
function writeAlive(cwd: string, sessionName: string, alive: StubRunnerAlive): void {
  writeAtomically(stubSeatAlivePath(cwd, sessionName), alive);
}

function writeAtomically(path: string, value: StubRunnerState | StubRunnerAlive): void {
  nodeFs.mkdirSync(nodePath.dirname(path), { recursive: true });
  // Atomic replace: write a temp sibling then rename, so a poller never reads a
  // half-written sidecar (a torn read would misreport readiness).
  const tmp = `${path}.${String(process.pid)}.tmp`;
  nodeFs.writeFileSync(tmp, JSON.stringify(value), "utf-8");
  nodeFs.renameSync(tmp, path);
}

// ── Script-execution seam (mirror pi-runner's RunnerIo) ─────────────────────
// The runner drives a script against injected effects so the dispatch loop unit-
// tests hermetically. R1 wires the compaction behavior; postActivity (the event
// POST) is a later increment (R2). now() honors the same injected clock (PRD §5).

export interface StubRunnerIO {
  /** Print one line to the seat's pane. */
  mirrorLine(line: string): void;
  /** Fire the REAL precompact seam (arch R3: TRIGGER, never fabricate) and return
   *  the seat-keyed restore-pending marker it wrote. */
  fireCompaction(): CompactionResult;
  /** Fire the REAL restore reader (compaction-restore-bridge.cjs) — arch R3: TRIGGER,
   *  never fabricate — and return the injected restore directive it delivered (or a
   *  delivered=false no-op when there is no pending marker to deliver). */
  fireRestore(): RestoreResult;
  /** Fire-and-forget POST of a canonical activity event to /api/activity/hooks. */
  postActivity(payload: Record<string, unknown>): void;
  /** Kill the seat MID-TURN (mid_turn_death): record the exited sidecar + EXIT marker,
   *  then terminate the process. The real runner never returns from this. */
  die(code: number): void;
  /** Injectable clock (OPENRIG_TEST_CLOCK_NOW when set, real wall-clock otherwise). */
  readonly clock: Clock;
}

/** mid_turn_death's exit code — 128+SIGKILL(9), the conventional "process killed" code,
 *  evoking a seat struck down mid-turn. Deterministic + distinct from the error paths. */
export const STUB_MID_TURN_DEATH_EXIT_CODE = 137;

/** The seat's activity identity (mirror pi-runner). runtime is always "stub". */
export interface StubActivityIdentity {
  sessionName: string;
  nodeId?: string | undefined;
  /** The occupant generation the launcher gives the seat (OPENRIG_OCCUPANT_GENERATION). The activity store resolves a hook without
   *  it to unknown (generation_unverifiable), so a stub seat sends it as pi-runner does (workspaces-mai). */
  generation?: string | undefined;
}

/** Build a canonical /api/activity/hooks payload — the SAME field shape the real
 *  runtimes POST ({runtime, sessionName, nodeId, generation, hookEvent, subtype?, occurredAt}),
 *  so the stub's events drive agent-activity-store state identically. */
export function stubActivityPayload(
  identity: StubActivityIdentity,
  hookEvent: string,
  subtype: string | null,
  occurredAt: string,
): Record<string, unknown> {
  return {
    sessionName: identity.sessionName,
    nodeId: identity.nodeId ?? null,
    generation: identity.generation ?? null,
    runtime: "stub",
    hookEvent,
    subtype,
    occurredAt,
  };
}

/** slow_output's fixed chunk count — the "scripted rate" as a deterministic multi-part
 *  pane sequence (no wall-clock, no new leak-vector pacer var). */
export const SLOW_OUTPUT_CHUNKS = 3;

/** Execute a stub behavior script step-by-step against the injected IO seam. Pure
 *  dispatch — no filesystem/clock of its own — so a fake IO drives it hermetically.
 *  A script is ONE turn: it opens with a UserPromptSubmit activity (running) and
 *  closes with Stop (idle) — the observable state transition the 51-02 scenario
 *  harness reads. `say` mirrors its text; `emit compaction` fires the real seam; a
 *  not-yet-wired behavior mirrors an HONEST deferral (never a silent no-op). */
export function executeStubScript(script: StubScript, io: StubRunnerIO, identity: StubActivityIdentity): void {
  io.postActivity(stubActivityPayload(identity, "UserPromptSubmit", null, io.clock.now()));
  for (const step of script.steps) {
    if (step.kind === "say") {
      io.mirrorLine(step.text);
      continue;
    }
    // step.kind === "emit"
    if (step.behavior === "compaction") {
      const { markerPath } = io.fireCompaction();
      io.mirrorLine(`[stub] compaction fired — restore-pending marker ${markerPath}`);
      continue;
    }
    if (step.behavior === "slow_output") {
      // "paced output at the scripted rate" (PRD §4.2) realized DETERMINISTICALLY as a
      // fixed multi-part chunk sequence — no wall-clock/real delay (§5), no new leak-vector
      // pacer var. The scenario verb set (match/contains/equals) has no temporal assertion,
      // so chunked multi-part pane output IS the assertable "paced" observable (orch ruling
      // 2026-08-06). Real temporal pacing would return only as a future grammar extension.
      for (let i = 1; i <= SLOW_OUTPUT_CHUNKS; i++) {
        io.mirrorLine(`[stub] slow_output chunk ${String(i)}/${String(SLOW_OUTPUT_CHUNKS)}`);
      }
      continue;
    }
    if (step.behavior === "mid_turn_death") {
      // The seat dies MID-TURN: emit a partial-turn line, then die. `return` halts the
      // loop BEFORE the trailing Stop — so hooks CEASE (UserPromptSubmit fired, no Stop),
      // the production-identical signature of a turn that never completed. The real
      // runner's die() exits the process here, so nothing after this runs either way.
      io.mirrorLine("[stub] mid_turn_death — dying mid-turn; hooks cease");
      io.die(STUB_MID_TURN_DEATH_EXIT_CODE);
      return;
    }
    const remainingBehavior: string = step.behavior;
    if (remainingBehavior === "restore") {
      // Fire the REAL restore reader (compaction-restore-bridge.cjs): it reads THIS seat's
      // keyed restore-pending marker (written by a prior `emit compaction`), injects ONE
      // additionalContext restore directive, and stamps the marker deliveredAt/deliveryCount
      // (one-shot). The runner mirrors the delivered directive verbatim (observable + honest
      // — the real injected context, never a fabricated one). A restore with no pending
      // marker legitimately no-ops; the runner says so out loud rather than silently drop it.
      const { additionalContext, delivered } = io.fireRestore();
      if (delivered && additionalContext) {
        io.mirrorLine("[stub] restore delivered — injected restore directive:");
        io.mirrorLine(additionalContext);
      } else {
        io.mirrorLine("[stub] restore fired — no pending restore marker to deliver");
      }
      continue;
    }
    // All four seeded behaviors are wired above; step.behavior is `never` here. A value
    // outside the closed STUB_BEHAVIORS union can only reach the executor by bypassing
    // parseStubScript — a programming error. Fail LOUDLY, never a silent no-op.
    throw new Error(
      `[stub] unknown behavior '${(step as { behavior: string }).behavior}' — not in the stub repertoire`,
    );
  }
  io.postActivity(stubActivityPayload(identity, "Stop", null, io.clock.now()));
}

/** Resolve the seat's behavior script: the scenario-resolved script at
 *  <cwd>/.openrig/stub/script.json when present, else the built-in default. A
 *  malformed scenario script fails LOUDLY (parseStubScript throws) — never a silent
 *  fallback to the default that would mask a broken scenario. */
export function resolveStubScript(
  cwd: string,
  fsLike: { readFile(p: string): string; exists(p: string): boolean },
): StubScript {
  const scriptPath = stubSeatScriptPath(cwd);
  if (!fsLike.exists(scriptPath)) return DEFAULT_STUB_SCRIPT;
  return parseStubScript(fsLike.readFile(scriptPath));
}

/** Build the stub seat's OWN session transcript (a real JSONL) from its script. The
 *  compaction seam MUST compact this, never a foreign transcript: restore-from-jsonl's
 *  findLatestJsonl falls back to ~/.claude/projects, so without an explicit own
 *  transcript the stub would non-deterministically compact whatever latest transcript
 *  exists on the box. Authoring + passing this is what makes the compaction honest
 *  (the stub compacts its scripted conversation) and deterministic. */
export function buildStubTranscript(
  script: StubScript,
  ctx: { sessionName: string; cwd: string; sessionId: string },
): string {
  const lines: string[] = [];
  const push = (role: "user" | "assistant", content: string) =>
    lines.push(JSON.stringify({
      sessionId: ctx.sessionId, sessionName: ctx.sessionName, cwd: ctx.cwd, message: { role, content },
    }));
  push("user", `[stub] scenario prompt for ${ctx.sessionName}`);
  for (const step of script.steps) {
    if (step.kind === "say") push("assistant", step.text);
  }
  // Guarantee ≥1 assistant turn (analyze needs content) even for an emit-only script.
  if (lines.length <= 1) push("assistant", "[stub] scripted reply");
  return `${lines.join("\n")}\n`;
}

/** Resolve the shipped precompact-hook.mjs the compaction behavior fires. An env
 *  override (OPENRIG_STUB_PRECOMPACT_HOOK) wins for hermetic tests; otherwise the
 *  packaged asset relative to this entry — the SAME relative path from src/adapters
 *  (tsx) and dist/adapters (compiled), matching the daemon's asset-resolution idiom. */
export function resolveStubHookScriptPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["OPENRIG_STUB_PRECOMPACT_HOOK"];
  if (typeof override === "string" && override.trim().length > 0) return override;
  return nodePath.resolve(
    import.meta.dirname,
    "../../assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/precompact-hook.mjs",
  );
}

/** Resolve the shipped compaction-restore-bridge.cjs the restore behavior fires. An env
 *  override (OPENRIG_STUB_RESTORE_BRIDGE) wins for hermetic tests; otherwise the packaged
 *  asset relative to this entry — the SAME relative path from src/adapters (tsx) and
 *  dist/adapters (compiled), matching the daemon's asset-resolution idiom. */
export function resolveStubRestoreBridgePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["OPENRIG_STUB_RESTORE_BRIDGE"];
  if (typeof override === "string" && override.trim().length > 0) return override;
  return nodePath.resolve(
    import.meta.dirname,
    "../../assets/plugins/openrig-core/hooks/scripts/compaction-restore-bridge.cjs",
  );
}

/** Resolve the daemon's activity endpoint (mirror pi-runner): env first
 *  (OPENRIG_URL, or OPENRIG_HOST:OPENRIG_PORT; no token since workspaces-06u5 D3), then
 *  the <OPENRIG_HOME>/activity-endpoint.json fallback. Returns null when neither is
 *  available — activity POSTs then no-op (the sidecar + pane still work). */
function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

export function resolveStubActivityEndpoint(env: NodeJS.ProcessEnv): { baseUrl: string } | null {
  let baseUrl = nonEmptyTrimmed(env["OPENRIG_URL"]) ?? null;
  if (!baseUrl && env["OPENRIG_PORT"]) {
    // workspaces-06u5: with no OPENRIG_HOST, the daemon on this host listens on its tailnet address (none yet: no URL).
    const rawHost = nonEmptyTrimmed(env["OPENRIG_HOST"]) ?? tailnetAddressAmong(Object.values(networkInterfaces()).flatMap((a) => a ?? []));
    if (rawHost) baseUrl = `http://${formatDaemonHostForUrl(rawHost)}:${env["OPENRIG_PORT"].trim()}`;
  }
  if (!baseUrl) {
    // workspaces-o9o.151: the file is read under the credential rule; absent, malformed or refused gives nothing, and activity
    // POSTs no-op (the sidecar + mirror still work).
    const home = nonEmptyTrimmed(env["OPENRIG_HOME"]) ?? nodePath.join(env["HOME"] ?? "", ".openrig");
    const fallback = readActivityEndpointFallback(home);
    if (!baseUrl && fallback.baseUrl !== undefined) baseUrl = fallback.baseUrl;
  }
  return baseUrl ? { baseUrl } : null;
}

/** The loud stderr line both the stub runner AND the shipped precompact hook emit when
 *  OPENRIG_TEST_CLOCK_NOW is active. A leaked test-clock var silently FREEZES production
 *  timestamps; this makes any leak visible in seat logs (safety, per review-r1's
 *  escalation). MUST stay byte-identical to the literal in precompact-hook.mjs. */
export const STUB_CLOCK_ANNOUNCEMENT = "OPENRIG_TEST_CLOCK_NOW active — timestamps are injected";

/** workspaces-o9o.136: the pane line saying whether this launch's preseed record is under `home` (stubPreseedPath). */
export function preseedLine(home: string | undefined, sessionName: string, launchId: string): string {
  if (home) {
    const at = stubPreseedPath(home, sessionName);
    let record: { launchId?: unknown } | null = null;
    try { record = JSON.parse(nodeFs.readFileSync(at, "utf8")) as { launchId?: unknown }; } catch { /* absent or unreadable: not reached */ }
    // verify-qa review (CoS ruling): the record is CONSUMED, whichever launch it names, so nothing accumulates under the daemon's HOME.
    try { nodeFs.rmSync(at, { force: true }); } catch { /* a record that cannot be removed changes nothing about this report */ }
    if (record?.launchId === launchId) return "[stub-runner] preseed: trust reached|";
  }
  return `[stub-runner] preseed NOT reached: no record for this launch under HOME=${home ?? "unset"}|`;
}

export async function runStubRunner(args: StubRunnerArgs): Promise<void> {
  // PRD §5 (no wall-clock in the stub's OWN behavior): the runner's own stamps honor
  // the same A3-R3 injectable clock the compaction assets use — OPENRIG_TEST_CLOCK_NOW
  // (an ISO instant) when set, real wall-clock otherwise (absent = production).
  const injectedClock = process.env["OPENRIG_TEST_CLOCK_NOW"];
  if (typeof injectedClock === "string" && injectedClock.trim().length > 0) {
    console.error(STUB_CLOCK_ANNOUNCEMENT); // loud-on-active; absence stays silent (production)
  }
  const stubClock: Clock = {
    now: () => {
      const injected = process.env["OPENRIG_TEST_CLOCK_NOW"];
      return typeof injected === "string" && injected.trim().length > 0
        ? (storedInstantOf(injected.trim()) ?? systemClock.now())
        : systemClock.now();
    },
  };
  const nowIso = () => stubClock.now();
  // workspaces-o9o.29: the script is read BEFORE readiness, because its readiness can hold the seat short of ready or
  // end it before ready. A script that fails to parse keeps the old order: the seat reports ready, then says why the
  // script failed (below), so a broken scenario script is still loud on a live seat.
  let script: StubScript | undefined;
  let scriptError: Error | undefined;
  try {
    script = resolveStubScript(args.cwd, {
      readFile: (p) => nodeFs.readFileSync(p, "utf-8"),
      exists: (p) => nodeFs.existsSync(p),
    });
  } catch (err) {
    scriptError = err as Error;
  }
  const paneLine = (line: string) => { process.stdout.write(`${line}\n`); };
  const recordExit = (code: number | null) => {
    try {
      writeSidecar(args.cwd, { ready: false, launchId: args.launchId, exited: { code, at: nowIso() }, updatedAt: nowIso() });
    } catch { /* best-effort on the way out */ }
    try {
      writeAlive(args.cwd, args.sessionName, { launchId: args.launchId, aliveAt: aliveIso(), exited: { code, at: aliveIso() } });
    } catch { /* best-effort on the way out: the stamp then ages, which the daemon reads as stale */ }
    paneLine(STUB_RUNNER_EXIT_MARKER);
  };
  // workspaces-knd: this seat's alive stamp, written when it is ready (or held) and on every tick after.
  const alive = () => { writeAlive(args.cwd, args.sessionName, { launchId: args.launchId, aliveAt: aliveIso() }); };
  if (script?.readiness === "exit") {
    // A runner that refuses before ready: its say lines, its own ERROR line (what o9o.3 surfaces in the launch
    // failure), the exit recorded for THIS launch, then exit. It never reports ready and posts no activity.
    for (const step of script.steps) if (step.kind === "say") paneLine(step.text);
    paneLine(`${STUB_RUNNER_ERROR_MARKER} ${script.error ?? ""}`);
    recordExit(STUB_EXIT_BEFORE_READY_CODE);
    process.exitCode = STUB_EXIT_BEFORE_READY_CODE;
    return;
  }
  if (script?.readiness === "hold") {
    // A seat held short of ready: its say lines, a pending (not ready) record for THIS launch, and then it idles as the
    // pane's live foreground process until a signal, which it records like any stop. It posts no activity.
    for (const step of script.steps) if (step.kind === "say") paneLine(step.text);
    try {
      writeSidecar(args.cwd, { ready: false, launchId: args.launchId, updatedAt: nowIso() });
      alive();
    } catch { /* the seat stays held either way */ }
    await idleUntilSignal(recordExit, alive);
    return;
  }

  try {
    writeSidecar(args.cwd, { ready: true, launchId: args.launchId, updatedAt: nowIso() });
    try { alive(); } catch { /* the stamp is then absent: the hook rung keeps its plain window until the first tick */ }
    console.log(`${STUB_RUNNER_READY_MARKER} session=${args.sessionName} posture=${args.posture}`);
    // The stub stands in for a Claude seat in scenarios: it says which Claude config home its launch handed it
    // (a seat's own `claude_config_dir`, else whatever the daemon's terminal gives), so a scenario can read it on the pane.
    // `|` ends the value, so a scenario can tell /tmp from /tmp/ or /tmpX.
    console.log(`[stub-runner] claude-config-dir=${process.env["CLAUDE_CONFIG_DIR"] ?? "unset"}|`);
    // workspaces-o9o.136 (GAP-7): whether the daemon's preseed for THIS launch reached the HOME this seat runs with. A miss is said, never
    // silent, with the HOME it looked in. `|` ends the value, as above.
    console.log(preseedLine(process.env["HOME"], args.sessionName, args.launchId));
  } catch (err) {
    console.error(`${STUB_RUNNER_ERROR_MARKER} ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }

  // R1: LOAD the seat's behavior script (scenario-resolved in cwd, else the built-in
  // default) and EXECUTE its steps against the real IO seam. `emit compaction` fires
  // the exact shipped precompact seam (arch R3: TRIGGER, never fabricate). A broken
  // scenario script fails LOUDLY on the pane rather than silently no-opping.
  const openrigHome = nonEmptyTrimmed(process.env["OPENRIG_HOME"]) ?? nodePath.join(process.env["HOME"] ?? "", ".openrig");
  // The stub compacts its OWN authored transcript (never a foreign one discovered
  // under ~/.claude/projects) — authored below from the resolved script.
  const transcriptPath = nodePath.join(args.cwd, ".openrig", "stub", "transcript.jsonl");
  const identity: StubActivityIdentity = { sessionName: args.sessionName, nodeId: process.env["OPENRIG_NODE_ID"],
    generation: process.env["OPENRIG_OCCUPANT_GENERATION"] };
  const endpoint = resolveStubActivityEndpoint(process.env);
  const io: StubRunnerIO = {
    mirrorLine: (line) => { console.log(line); },
    fireCompaction: () => fireCompaction({
      hookScriptPath: resolveStubHookScriptPath(),
      sessionName: args.sessionName,
      openrigHome,
      cwd: args.cwd,
      transcriptPath,
      injectClockNow: process.env["OPENRIG_TEST_CLOCK_NOW"],
    }),
    fireRestore: () => fireRestore({
      bridgeScriptPath: resolveStubRestoreBridgePath(),
      sessionName: args.sessionName,
      // Same authored transcript the compaction seam recorded on the marker — the identity
      // the bridge's R5 premise gate matches to deliver (drive it through, never weaken it).
      transcriptPath,
      openrigHome,
      cwd: args.cwd,
      injectClockNow: process.env["OPENRIG_TEST_CLOCK_NOW"],
    }),
    postActivity: (payload) => {
      if (!endpoint || typeof fetch !== "function") return;
      const controller = new AbortController();
      const timeout = setTimeout(() => { controller.abort(); }, 1500);
      safeCredentialFetch()(new URL("/api/activity/hooks", endpoint.baseUrl).toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }).catch(() => { /* best-effort — never blocks the loop */ }).finally(() => { clearTimeout(timeout); });
    },
    die: (code) => {
      // Record the honest exit, as every stop does: the exited sidecar (never a stale ready), the exit in this seat's
      // alive record (workspaces-knd: else its last stamp reads alive for up to 20 s), and the EXIT marker. Then
      // terminate: no graceful idle, no Stop.
      recordExit(code);
      process.exit(code);
    },
    clock: stubClock,
  };
  // SessionStart signals the seat came up (running); it precedes the turn's events.
  io.postActivity(stubActivityPayload(identity, "SessionStart", null, nowIso()));
  try {
    if (scriptError || !script) throw scriptError ?? new Error("no stub script");
    // Author the seat's own transcript BEFORE executing, so `emit compaction`
    // fires the real seam over the stub's scripted conversation, not a foreign one.
    nodeFs.mkdirSync(nodePath.dirname(transcriptPath), { recursive: true });
    nodeFs.writeFileSync(
      transcriptPath,
      buildStubTranscript(script, { sessionName: args.sessionName, cwd: args.cwd, sessionId: args.launchId }),
      "utf-8",
    );
    executeStubScript(script, io, identity);
  } catch (err) {
    console.error(`${STUB_RUNNER_ERROR_MARKER} script execution failed: ${(err as Error).message}`);
  }

  await idleUntilSignal(recordExit, alive);
}

/** workspaces-knd: the alive stamp is the wall clock, never the injected test clock: the daemon reads it against its own. */
function aliveIso(): string {
  return systemClock.now();
}

/** Idle as the pane's live foreground process until SIGTERM, SIGINT or SIGHUP, which records the exit and ends the
 *  process. Never resolves on its own. `tick` restamps the runner's alive time every STUB_RUNNER_TICK_MS (workspaces-knd). */
async function idleUntilSignal(recordExit: (code: number | null) => void, tick: () => void): Promise<void> {
  // Keep the Node event loop alive so the process IDLES as the pane's live
  // foreground process. The `await new Promise(()=>{})` below never resolves, but an
  // unresolved promise does NOT ref the loop — nor do signal listeners — so without a
  // ref'd handle the loop drains and the runner exits immediately after READY; the
  // daemon then sees the pane fall back to a shell and readiness fails (F1). This
  // timer refs the loop, and its callback is the alive tick (workspaces-knd); a failed write
  // only lets the stamp age, which the daemon reads as the runner going stale.
  const keepAlive = setInterval(() => {
    try { tick(); } catch { /* the stamp ages; the daemon degrades the seat visibly */ }
  }, STUB_RUNNER_TICK_MS);

  // Record an honest exit on termination so the daemon's readiness never
  // false-greens a stopped seat off a stale ready sidecar.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => { clearInterval(keepAlive); recordExit(0); process.exit(0); });
  }

  // Idle as the pane's live foreground process (held open by `keepAlive` above).
  // Resolves only on termination.
  await new Promise<void>(() => { /* held open until a signal fires */ });
}

// ── Self-invocation guard (Pi precedent) — run ONLY as the process entry. ──
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  installPaneGuard();
  runStubRunner(parseStubRunnerArgs(process.argv.slice(2))).catch((err: unknown) => {
    console.error(`${STUB_RUNNER_ERROR_MARKER} ${(err as Error).message}`);
    process.exit(1);
  });
}

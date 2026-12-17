/**
 * Slice 51-02 (L2 test-system) — the scenario PIPELINE (parse → validate → run).
 *
 * loadScenarioFile is the pure front: read a scenario YAML, resolve its `topology`
 * rig-spec path relative to the scenario file, validate the arch shape. I/O and
 * YAML-syntax failures throw a LOUD ScenarioLoadError; content problems return the
 * validator's error list (never a silent no-op).
 *
 * runScenarioFile is the heavy integration back: it spawns a forced-local
 * scenario-local daemon under a hermetic scaffold, wires the real-deps adapter,
 * runs the validated scenario against the SHIPPED `rig` CLI as real subprocesses,
 * and tears the daemon down. The `up` verb stands up runtime:stub seats in real
 * tmux, so this path is the product-is-truth e2e — reserved for the integration
 * suite, not the pure unit tests.
 */

import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./hermetic-git-env.js";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  validateScenario,
  type ValidatedScenario,
  type ValidationError,
} from "./scenario-schema.js";
import { prepareHermeticEnv, type HermeticScaffold } from "./hermetic-env.js";
import {
  spawnScenarioDaemon,
  runRig as realRunRig,
  type RigResult,
  type ScenarioDaemon,
} from "./scenario-daemon.js";
import { buildRealDeps, type RealDepsOptions } from "./scenario-real-deps.js";
import { notRunResult, runValidatedScenario, type RunScenarioResult } from "./scenario-runner.js";
import { stageTopologyRoot, deliverStubScripts, resolveStubScriptTargets } from "./scenario-stage.js";
import { provisionTui, spawnShippedTui, type ProvisionedTui, type TuiProcessLike } from "./scenario-tui.js";

/** The tui package root, resolved from this helper's own location. */
const TUI_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tui");

/** Thrown when a scenario file cannot be read or parsed (loud I/O/syntax floor). */
export class ScenarioLoadError extends Error {
  readonly path: string;
  constructor(path: string, detail: string) {
    super(`could not load scenario ${JSON.stringify(path)}: ${detail}`);
    this.name = "ScenarioLoadError";
    this.path = path;
  }
}

/** Thrown when an `env` precondition (the fixture-level baton setup) fails. */
export class ScenarioPreconditionError extends Error {
  constructor(detail: string) {
    super(`scenario precondition failed: ${detail}`);
    this.name = "ScenarioPreconditionError";
  }
}

/** Extract + shape-check `env.stub_scripts` (D1). Shape is validator-checked at
 *  load; this is the pipeline's own read of the same field. */
export function extractStubScripts(env: Record<string, unknown> | undefined): Record<string, string> {
  const raw = env?.["stub_scripts"];
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScenarioPreconditionError("env.stub_scripts must be a mapping of <seat> → <script path>");
  }
  const out: Record<string, string> = {};
  for (const [seat, p] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof p !== "string" || p.length === 0) {
      throw new ScenarioPreconditionError(`env.stub_scripts.${seat}: a non-empty script path is required`);
    }
    out[seat] = p;
  }
  return out;
}

/**
 * A queue-baton precondition (fixture level). The scenario asserts observables;
 * `env.queue` establishes a claimed baton via the SHIPPED `rig queue create|claim`
 * writes BEFORE the steps run — there is no queue action verb, so the baton lives
 * outside the scenario grammar (per the locked verb set), visibly documented in
 * the scenario file. Queue state is daemon-side, independent of any seat process.
 */
export interface QueuePrecondition {
  id: string;
  source: string;
  destination: string;
  summary?: string | undefined;
  body?: string | undefined;
  /** Claim the created qitem so it lands in-progress + owned by `destination`. */
  claim?: boolean;
}

/** Extract + shape-check the `env.queue` preconditions (loud on a malformed entry). */
export function extractQueuePreconditions(env: Record<string, unknown> | undefined): QueuePrecondition[] {
  const q = env?.["queue"];
  if (q === undefined) return [];
  if (!Array.isArray(q)) {
    throw new ScenarioPreconditionError("env.queue must be a list of {id, source, destination, claim?} entries");
  }
  return q.map((raw, i) => {
    const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    for (const key of ["id", "source", "destination"] as const) {
      if (typeof e[key] !== "string" || (e[key]).length === 0) {
        throw new ScenarioPreconditionError(`env.queue[${String(i)}].${key} is required (non-empty string)`);
      }
    }
    return {
      id: e["id"] as string,
      source: e["source"] as string,
      destination: e["destination"] as string,
      summary: typeof e["summary"] === "string" ? e["summary"] : undefined,
      body: typeof e["body"] === "string" ? e["body"] : undefined,
      claim: e["claim"] === true,
    };
  });
}

export interface GuardedExecEnvConfig {
  readonly rig: string;
  readonly specs: readonly string[];
  readonly scripts: Readonly<Record<string, string>>;
  readonly allowedCommands: readonly (readonly string[])[];
  readonly expectSentinel?: { readonly file: string; readonly lines: number } | undefined;
}

export function extractGuardedExecEnv(env: Record<string, unknown> | undefined): GuardedExecEnvConfig | null {
  const raw = env?.["guarded_exec"];
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScenarioPreconditionError("env.guarded_exec must be a mapping");
  }
  const obj = raw as Record<string, unknown>;
  const rig = obj["rig"];
  if (typeof rig !== "string" || rig.length === 0) {
    throw new ScenarioPreconditionError("env.guarded_exec.rig must be a non-empty string");
  }
  const specs = Array.isArray(obj["specs"])
    ? obj["specs"].filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];
  const scripts: Record<string, string> = {};
  if (obj["scripts"] && typeof obj["scripts"] === "object" && !Array.isArray(obj["scripts"])) {
    for (const [k, v] of Object.entries(obj["scripts"] as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) scripts[k] = v;
    }
  }
  const allowedRaw = obj["allowed_commands"];
  if (!Array.isArray(allowedRaw) || allowedRaw.length === 0) {
    throw new ScenarioPreconditionError("env.guarded_exec.allowed_commands must be a non-empty list");
  }
  const allowedCommands: string[][] = allowedRaw.map((entry) => {
    if (!Array.isArray(entry) || entry.length === 0 || !entry.every((t) => typeof t === "string" && t.length > 0)) {
      throw new ScenarioPreconditionError("env.guarded_exec.allowed_commands entries must be non-empty string arrays");
    }
    return [...(entry as string[])];
  });
  let expectSentinel: { readonly file: string; readonly lines: number } | undefined;
  const sentinelRaw = obj["expect_sentinel"];
  if (sentinelRaw && typeof sentinelRaw === "object" && !Array.isArray(sentinelRaw)) {
    const sObj = sentinelRaw as Record<string, unknown>;
    if (typeof sObj["file"] === "string" && typeof sObj["lines"] === "number" && Number.isInteger(sObj["lines"])) {
      expectSentinel = { file: sObj["file"], lines: sObj["lines"] };
    }
  }
  return { rig, specs, scripts, allowedCommands, expectSentinel };
}

interface ProvisionedGuardedExec {
  readonly repoDir: string;
  readonly stagedWorkflowSpecs: Map<string, string>;
}

function provisionGuardedExecWorkspace(
  cfg: GuardedExecEnvConfig,
  scenarioPath: string,
  scaffold: HermeticScaffold,
): ProvisionedGuardedExec {
  const scenarioDir = dirname(scenarioPath);
  const rawRepoDir = join(scaffold.root, "guarded-exec-repo");
  const binDir = join(rawRepoDir, "bin");
  const workflowsDir = join(rawRepoDir, "specs", "workflows");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  const repoDir = realpathSync(rawRepoDir);

  const scriptPaths: Map<string, string> = new Map();
  for (const [name, relScript] of Object.entries(cfg.scripts)) {
    const src = resolve(scenarioDir, relScript);
    const dst = join(repoDir, "bin", name);
    copyFileSync(src, dst);
    chmodSync(dst, 0o755);
    scriptPaths.set(name, realpathSync(dst));
  }
  const expandPlaceholders = (text: string): string =>
    text.replace(/\$SCRIPT:([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g, (_m, name: string) => {
      const hit = scriptPaths.get(name);
      if (!hit) {
        throw new ScenarioPreconditionError(`env.guarded_exec: unknown script placeholder "$SCRIPT:${name}"`);
      }
      return hit;
    });

  const stagedWorkflowSpecs: Map<string, string> = new Map();
  for (const relSpec of cfg.specs) {
    const src = resolve(scenarioDir, relSpec);
    const dst = join(repoDir, "specs", "workflows", basename(relSpec));
    const rendered = expandPlaceholders(readFileSync(src, "utf8"));
    writeFileSync(dst, rendered, "utf8");
    stagedWorkflowSpecs.set(relSpec, realpathSync(dst));
  }

  const gitEnv = hermeticGitEnv();
  execFileSync("git", ["init", "-q"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["config", "user.email", "scenario@openrig.local"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["config", "user.name", "OpenRig Scenario"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  if (cfg.specs.length > 0) {
    execFileSync("git", ["add", "specs/workflows"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "scenario guarded_exec workflow specs"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  }

  const expandedAllowed = cfg.allowedCommands.map((prefix) => prefix.map(expandPlaceholders));
  scaffold.env["OPENRIG_POLICIES_EDG_GUARDED_EXEC_ENABLED"] = "true";
  scaffold.env["OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS"] = JSON.stringify({ [cfg.rig]: expandedAllowed });
  scaffold.env["OPENRIG_WORKSPACE_SPECS_ROOT"] = join(repoDir, "specs");

  return { repoDir, stagedWorkflowSpecs };
}

export interface PreconditionContext {
  rigBin: string;
  readEnv: Record<string, string | undefined>;
  /** Injected `rig` runner (defaults to the real subprocess runner; tests inject a spy). */
  runRig?: (
    args: string[],
    env: Record<string, string | undefined>,
    rigBin: string,
    timeoutMs?: number,
  ) => Promise<RigResult>;
}

/**
 * Apply the queue-baton preconditions via shipped `rig queue` writes. Fail-closed.
 *
 * Identity (post-P21): `--source` was RETIRED by P21 I3 (c4fad7b39, 2026-08-07 —
 * deprecated + IGNORED; queue-spine verbs stop sending body identity). The sender
 * now rides the transport header, which the CLI derives from OPENRIG_SESSION_NAME.
 * The fixture's declared provenance therefore travels as the per-call ENV identity
 * — creator = `source`, claimant = `destination` — the same transport-not-body
 * doctrine the product enforces, converging with it rather than working around it.
 */
export async function applyQueuePreconditions(
  preconditions: QueuePrecondition[],
  ctx: PreconditionContext,
): Promise<void> {
  const runRig = ctx.runRig ?? realRunRig;
  for (const p of preconditions) {
    const create = await runRig(
      ["queue", "create", "--id", p.id, "--destination", p.destination,
        "--summary", p.summary ?? p.id, "--body", p.body ?? `51-02 precondition baton ${p.id}`, "--json"],
      { ...ctx.readEnv, OPENRIG_SESSION_NAME: p.source }, ctx.rigBin,
    );
    if (create.code !== 0) {
      throw new ScenarioPreconditionError(`queue create ${p.id} (exit ${String(create.code)}): ${create.stderr || create.stdout}`);
    }
    if (p.claim) {
      const claim = await runRig(
        ["queue", "claim", p.id, "--destination", p.destination, "--json"],
        { ...ctx.readEnv, OPENRIG_SESSION_NAME: p.destination }, ctx.rigBin,
      );
      if (claim.code !== 0) {
        throw new ScenarioPreconditionError(`queue claim ${p.id} (exit ${String(claim.code)}): ${claim.stderr || claim.stdout}`);
      }
    }
  }
}

export interface LoadedScenario {
  scenario: ValidatedScenario;
  /** Absolute rig-spec path, resolved relative to the scenario file's directory. */
  topologyPath: string;
}

export type LoadScenarioResult =
  | { ok: true; loaded: LoadedScenario }
  | { ok: false; errors: ValidationError[] };

export interface LoadScenarioOptions {
  topologyKind?: "stub" | "real" | undefined;
}

/** Read + parse + validate a scenario file. Throws ScenarioLoadError on I/O/YAML failure. */
export function loadScenarioFile(path: string, opts: LoadScenarioOptions = {}): LoadScenarioResult {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    throw new ScenarioLoadError(path, `read failed: ${(err as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (err) {
    throw new ScenarioLoadError(path, `YAML parse failed: ${(err as Error).message}`);
  }

  const result = validateScenario(doc, { topologyKind: opts.topologyKind });
  if (!result.ok) return { ok: false, errors: result.errors };

  const topologyPath = resolve(dirname(path), result.scenario.topology);
  return { ok: true, loaded: { scenario: result.scenario, topologyPath } };
}

export interface RunScenarioFileOptions {
  /** Path to the shipped `rig` bin (the single injectable invocation seam). */
  rigBin: string;
  topologyKind?: "stub" | "real";
  /** Base environment for the hermetic scaffold (HOME/PATH/TERM). */
  baseEnv?: Record<string, string | undefined>;
  /** Overrides forwarded to buildRealDeps, including an explicit test fault controller. */
  deps?: Partial<Pick<RealDepsOptions, "now" | "sleep" | "appendRecord" | "defaults" | "normalizer" | "seedRegression">>;
  /**
   * Opt-in override for standing up or wrapping the scenario-local daemon
   * (e.g. CI durability fault wrappers, integration leftover checks, and unit-test
   * fake daemons). ABSENT => `defaultHostDaemon` (`spawnScenarioDaemon` with `rigBin`).
   */
  daemon?: ScenarioDaemonSpawner;
  /**
   * D7: how the shipped TUI is spawned when a scenario declares `env.tui: true`
   * (the tui_socket surface reads a control socket that exists only inside a
   * running TUI). ABSENT => the real binary. Injected by tests so the readiness
   * and early-exit paths are exercisable without a terminal.
   */
  spawnTui?: (env: Record<string, string | undefined>) => TuiProcessLike;
  /** D7: path to the shipped TUI entry (defaults to the built tui package main). */
  tuiBin?: string;
  /**
   * D8: the A3-R3 injected clock (an ISO instant) for this run. Threaded into the
   * hermetic scaffold, which sets OPENRIG_TEST_CLOCK_NOW for every child — the
   * daemon, the `rig` CLI, and the stub runner — so compaction-asset stamps and
   * the stub's own stamps are deterministic. ABSENT => unset => real wall clock
   * (production behavior). A determinism claim that does not pass this is
   * asserting stability it never asked for.
   */
  injectClockNow?: string;
  /**
   * D7: readiness bounds for TUI provisioning. Exposed so the failure matrix can
   * be exercised THROUGH this function (guard finding 3) rather than only against
   * the helper — a helper-only pin cannot show that the pipeline propagates the
   * named failure and still tears down.
   */
  tuiReadiness?: { readinessTimeoutMs?: number; probeIntervalMs?: number };
}

/**
 * Stand a scenario-local daemon up and return the ScenarioDaemon contract. The default
 * is `defaultHostDaemon`; CI fault wrappers, integration hooks, and unit tests inject
 * their own spawner via `RunScenarioFileOptions.daemon`.
 */
export type ScenarioDaemonSpawner = (
  scaffold: HermeticScaffold,
  opts: RunScenarioFileOptions,
) => Promise<ScenarioDaemon>;

/** Default host-mode daemon standup (`spawnScenarioDaemon` with `rigBin`). */
export const defaultHostDaemon: ScenarioDaemonSpawner = (scaffold, opts) =>
  spawnScenarioDaemon(scaffold, { rigBin: opts.rigBin });

/**
 * Pick the daemon spawner: the caller's opt-in override, else `defaultHostDaemon`.
 */
export function resolveScenarioDaemonSpawner(opts: RunScenarioFileOptions): ScenarioDaemonSpawner {
  return opts.daemon ?? defaultHostDaemon;
}

/** A run that returned a result whose scenario daemon then could not be verified stopped: the result rides along. */
export class ScenarioTeardownError extends Error {
  readonly result: RunScenarioResult;
  constructor(message: string, result: RunScenarioResult, cause: unknown) {
    super(message, { cause });
    this.result = result;
    this.name = "ScenarioTeardownError";
  }
}

/**
 * Full e2e: load a scenario, spawn a forced-local scenario-local daemon, run the
 * validated scenario against the shipped `rig` CLI, and tear down. Throws
 * ScenarioLoadError (I/O/YAML) or an aggregated validation error before any spawn.
 */
export async function runScenarioFile(
  path: string,
  opts: RunScenarioFileOptions,
): Promise<RunScenarioResult> {
  const loaded = loadScenarioFile(path, { topologyKind: opts.topologyKind });
  if (!loaded.ok) {
    throw new ScenarioLoadError(path, `validation failed:\n  ${loaded.errors.map((e) => `${e.path}: ${e.message}`).join("\n  ")}`);
  }

  // workspaces-o9o.132 (ROUTING R-14): no runner code provides the pre-existing tmux server fixture, so a scenario that declares it is NOT
  // RUN, named, before any daemon or scaffold exists, rather than run without the fixture it depends on.
  if (loaded.loaded.scenario.env?.["pre_existing_tmux"] === true) {
    return notRunResult(loaded.loaded.scenario.scenario, {
      step: null,
      verb: "env.pre_existing_tmux",
      reason: "the pre-existing tmux server fixture is not built (ROUTING R-14), so this scenario cannot run as written",
    }, { appendRecord: opts.deps?.appendRecord });
  }

  const preconditions = extractQueuePreconditions(loaded.loaded.scenario.env);
  const stubScripts = extractStubScripts(loaded.loaded.scenario.env);
  const guardedExecEnv = extractGuardedExecEnv(loaded.loaded.scenario.env);

  // D1 key contract, checked against the SOURCE topology BEFORE any filesystem
  // or process effect: a misspelled/ambiguous/duplicate/non-stub target must
  // fail here, not after a daemon and a rig full of seats are already up.
  if (Object.keys(stubScripts).length > 0) {
    resolveStubScriptTargets(
      parseYaml(readFileSync(loaded.loaded.topologyPath, "utf-8")),
      stubScripts,
    );
  }

  const scaffold = prepareHermeticEnv({
    ...(opts.baseEnv ? { baseEnv: opts.baseEnv } : {}),
    ...(opts.injectClockNow !== undefined ? { injectClockNow: opts.injectClockNow } : {}),
  });
  // Seats launch with cwd under the scaffold so their managed writes (AGENTS.md,
  // the stub sidecar) stay in scratch and never pollute the launch cwd.
  const seatCwd = join(scaffold.root, "seat-cwd");
  let provisionedGe: ProvisionedGuardedExec | undefined;
  let daemon: ScenarioDaemon;
  try {
    mkdirSync(seatCwd, { recursive: true });
    if (guardedExecEnv !== null) {
      provisionedGe = provisionGuardedExecWorkspace(guardedExecEnv, path, scaffold);
    }
    daemon = await resolveScenarioDaemonSpawner(opts)(scaffold, opts);
  } catch (error) {
    // Setup failed half-way: there is no daemon handle whose stop() would tear the scaffold down, so it goes here (its tmux
    // server verified stopped first). A scaffold that cannot be removed is reported with the failure, never swallowed.
    try { scaffold.cleanup(); } catch (cleanupError) {
      throw new Error(`${(error as Error).message}; and the scaffold could not be removed: ${(cleanupError as Error).message}`, { cause: cleanupError });
    }
    throw error;
  }
  let tui: ProvisionedTui | undefined;
  let returned: RunScenarioResult | undefined;
  try {
    // D1 per-seat scripts + P3f guarded_exec workspace registration: stage a
    // SELF-CONTAINED topology root so per-seat cwds or explicit rig workspace_root
    // can be authored into the staged copy without mutating committed fixtures.
    const wantsStubScripts = Object.keys(stubScripts).length > 0;
    const needsStaging = wantsStubScripts || provisionedGe !== undefined;
    let staged: ReturnType<typeof stageTopologyRoot> | undefined;
    if (needsStaging) {
      staged = stageTopologyRoot(loaded.loaded.topologyPath, join(scaffold.root, "topology"));
      if (wantsStubScripts) {
        deliverStubScripts(staged, stubScripts, dirname(path));
      }
      if (provisionedGe !== undefined) {
        const parsedTopo = parseYaml(readFileSync(staged.topologyPath, "utf8")) as Record<string, unknown>;
        parsedTopo["workspace"] = {
          workspace_root: provisionedGe.repoDir,
          repos: [{ name: "scenario", path: ".", kind: "project" }],
        };
        writeFileSync(staged.topologyPath, stringifyYaml(parsedTopo), "utf8");
      }
    }

    const upTopologyPath = staged ? staged.topologyPath : loaded.loaded.topologyPath;
    const baseDeps = buildRealDeps({
      daemon,
      rigBin: opts.rigBin,
      topologyPath: upTopologyPath,
      // Staged runs author per-seat cwds IN the spec; a --cwd override would
      // collapse them back to one directory.
      seatCwd: staged ? undefined : seatCwd,
      // workspaces-o9o.132 (R-12): a per-step `up: {topology}` resolves against the scenario's folder in plain host mode; a staged
      // topology has no such folder to offer, so there the step fails loud.
      scenarioDir: staged ? undefined : dirname(path),
      assetDir: dirname(path),
      ...(provisionedGe !== undefined
        ? { stagedWorkflowSpecs: provisionedGe.stagedWorkflowSpecs, guardedExecRepoDir: provisionedGe.repoDir }
        : {}),
      scopeMission: typeof loaded.loaded.scenario.env?.["scope_mission"] === "string"
        ? (loaded.loaded.scenario.env["scope_mission"])
        : undefined,
      ...opts.deps,
    });

    // Fixture-level preconditions (the baton) are applied RIGHT AFTER the topology
    // is up: `rig queue create` rejects a destination whose rig is not yet up
    // (unknown_destination_rig), so the baton cannot precede `up`. It is still setup,
    // not an asserted observable — visibly declared in the scenario `env` block.
    let batonApplied = preconditions.length === 0;
    // D7: the control socket lives INSIDE a running TUI, so an opted-in scenario
    // provisions one after `up` — bounded readiness on a real `state` round-trip,
    // named failure on early exit/timeout, and the socket path threaded into the
    // read env so the tui_socket surface can find it. Never the operator's TUI:
    // it runs in the scaffold's own tmux server (D5) on a scaffold socket path.
    const wantsTui = loaded.loaded.scenario.env?.["tui"] === true;
    const tuiSocketPath = join(scaffold.root, "tui.sock");
    const runAction: typeof baseDeps.runAction = async (verb, payload, seat) => {
      const res = await baseDeps.runAction(verb, payload, seat);
      if (!batonApplied && verb === "up" && res.code === 0) {
        batonApplied = true;
        await applyQueuePreconditions(preconditions, { rigBin: opts.rigBin, readEnv: daemon.readEnv });
      }
      if (wantsTui && !tui && verb === "up" && res.code === 0) {
        const tuiEnv = { ...daemon.readEnv, OPENRIG_TUI_SOCKET: tuiSocketPath };
        tui = await provisionTui({
          socketPath: tuiSocketPath,
          spawnTui: () => (opts.spawnTui ? opts.spawnTui(tuiEnv) : spawnShippedTui(resolveTuiBin(opts), tuiEnv)),
          ...(opts.tuiReadiness ?? {}),
        });
        // the surface reader finds the socket through the SAME env the CLI reads
        daemon.readEnv["OPENRIG_TUI_SOCKET"] = tuiSocketPath;
      }
      return res;
    };

    returned = await runValidatedScenario(loaded.loaded.scenario, { ...baseDeps, runAction });
    if (returned.verdict === "PASS" && guardedExecEnv?.expectSentinel && provisionedGe !== undefined) {
      const sentinelPath = join(provisionedGe.repoDir, guardedExecEnv.expectSentinel.file);
      let actualLines = 0;
      try {
        actualLines = readFileSync(sentinelPath, "utf8").split("\n").filter((l) => l.trim().length > 0).length;
      } catch {
        actualLines = 0;
      }
      if (actualLines !== guardedExecEnv.expectSentinel.lines) {
        const diff = `guarded_exec sentinel ${JSON.stringify(guardedExecEnv.expectSentinel.file)} line count mismatch: expected ${String(guardedExecEnv.expectSentinel.lines)}, observed ${String(actualLines)}`;
        returned = {
          scenario: loaded.loaded.scenario.scenario,
          verdict: "FAIL",
          failedStep: loaded.loaded.scenario.steps.length,
          diff,
        };
        opts.deps?.appendRecord?.({
          scenario: loaded.loaded.scenario.scenario,
          verdict: "FAIL",
          failedStep: loaded.loaded.scenario.steps.length,
          diff,
        });
      }
    }
    return returned;
  } finally {
    // Teardown on EVERY path — success, assertion failure, or provisioning error.
    await tui?.stop().catch(() => { return; });
    // A daemon that cannot be verified stopped keeps its scaffold and watchdog (stop()'s contract) and is SURFACED, never
    // swallowed: a run that returned (PASS or FAIL) is thrown as a ScenarioTeardownError that still carries its result
    // (a FAIL's step and diff reach the caller); when the run itself threw, that error is the one kept and this failure is
    // printed beside it.
    await daemon.stop().catch((stopError: unknown) => {
      const message = `the scenario daemon could not be stopped (its watchdog stays armed): ${(stopError as Error).message}`;
      if (returned === undefined) console.error(`scenario teardown: ${message}`);
      else throw new ScenarioTeardownError(message, returned, stopError);
    });
  }
}

/** The shipped TUI entry (built package main); overridable for test runs. */
function resolveTuiBin(opts: RunScenarioFileOptions): string {
  return opts.tuiBin ?? resolve(TUI_PACKAGE_ROOT, "dist", "main.js");
}

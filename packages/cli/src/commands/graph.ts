// workspaces-q0ygw.1.4 (EDG U4): `rig graph run | resume | inspect | validate`.
// Thin CLI command wiring the pure EDG core (@openrig/daemon/edg: EdgRunner, validateGraph)
// to U3's local outbound adapters (EdgProcessExecutor, EdgFileStore, EdgWorkingDirectory).
// Runs locally in the invoking seat's process; run/resume report the saved snapshot to /api/graphs/record best-effort (local-first stays authoritative).
// Exit codes: 0 complete/valid/inspected, 2 halted, 3 invalid graph/input/syntax, 4 refused/locked/unknown; 129, 130 or 143 when SIGHUP,
// SIGINT or SIGTERM interrupted the run (workspaces-wp0fx: its running steps are stopped and the run is saved first).
import { join } from "node:path";
import { Command } from "commander";
import { ulid } from "ulid";
import { parse as parseYaml } from "yaml";
import {
  EdgRunner,
  EdgWallPolicy,
  GRAPH_ID_PATTERN,
  STEP_ID_PATTERN,
  validateGraph,
  type EdgRefusal,
  type EdgReporter,
  type GraphId,
  type RunnerResult,
  type StepId,
  type StepSelector,
  type SubstitutionCertificate,
} from "@openrig/daemon/edg";
import { EDG_PRE_TOOL_USE_GUARD_KEY, edgSeatGuard } from "@openrig/daemon/seat-guard";
import { instantOf } from "@openrig/daemon/stored-time";
import { EdgFileStore } from "../adapters/edg-file-store.js";
import { EdgHttpReporter } from "../adapters/edg-http-reporter.js";
import { EdgJevSelector } from "../adapters/edg-jev-selector.js";
import { EdgProcessExecutor } from "../adapters/edg-process-executor.js";
import { EdgProcessInterruption, exitCodeOfSignal } from "../adapters/edg-process-interruption.js";
import { EdgWorkingDirectory } from "../adapters/edg-working-directory.js";
import { GRAPH_INPUT_MAX_BYTES, readBoundedFile, readBoundedStdin } from "../edg-input.js";
import { ConfigStore } from "../config-store.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { resolveSenderSession } from "../sender-identity.js";
import type { readBounded } from "./project-jev.js";

export { GRAPH_INPUT_MAX_BYTES, readBoundedFile };
export const GRAPH_EXIT_COMPLETE: number = 0;
export const GRAPH_EXIT_HALTED: number = 2;
export const GRAPH_EXIT_INVALID: number = 3;
export const GRAPH_EXIT_REFUSED: number = 4;

export interface GraphDeps {
  openRigHome?: () => string;
  cwd?: () => string;
  readFile?: (filePath: string, maxBytes: number) => string;
  readStdin?: (maxBytes: number) => Promise<string>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  setExitCode?: (code: number) => void;
  createRunner?: (openRigHome: string, cwd: string, selector?: StepSelector, interruption?: EdgProcessInterruption) => EdgRunner;
  /** Override reporting for an isolated caller; null disables it. */
  reporter?: EdgReporter | null;
  jevEnv?: NodeJS.ProcessEnv;
  jevFetch?: typeof fetch;
  jevReadFile?: typeof readBounded;
}

interface ResolvedGraphDeps {
  openRigHome: () => string;
  cwd: () => string;
  readFile: (filePath: string, maxBytes: number) => string;
  readStdin: (maxBytes: number) => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
  createRunner: (openRigHome: string, cwd: string, selector?: StepSelector, interruption?: EdgProcessInterruption) => EdgRunner;
  jevEnv?: NodeJS.ProcessEnv;
  jevFetch?: typeof fetch;
  jevReadFile?: typeof readBounded;
}

interface JevOptions {
  allowJev?: boolean;
  jevConfig?: string;
}

interface InputOptions extends JevOptions {
  file?: string;
  stdin?: boolean;
  json?: boolean;
}

interface ResumeOptions extends JevOptions {
  from?: string;
  json?: boolean;
}

interface InspectOptions {
  json?: boolean;
}

type ReadWireResult =
  | { readonly ok: true; readonly wire: unknown }
  | { readonly ok: false; readonly code: "invalid_input" | "parse_error"; readonly message: string };

/** workspaces-egtav: the host's wall ceiling (policies.edg.max_wall_ceiling_ms, env then OPENRIG_HOME/config.json), read as set on every
 *  call through the same resolution rig config get shows (an invalid env value falls back to the file, an invalid file value to the
 *  default), so the ceiling a graph is held to is the one the operator sees. An invalid setting never widens the ceiling. */
export const EDG_MAX_WALL_CEILING_KEY = "policies.edg.max_wall_ceiling_ms";
function edgWallPolicyOf(openRigHome: string): EdgWallPolicy {
  const reading = EdgWallPolicy.read(new ConfigStore(join(openRigHome, "config.json")).resolveWithSource(EDG_MAX_WALL_CEILING_KEY).value);
  return reading.ok ? reading.policy : EdgWallPolicy.default;
}

function defaultCreateRunner(openRigHome: string, cwd: string, selector: StepSelector | undefined, interruption: EdgProcessInterruption | undefined, reporter: EdgReporter | null, stderr: (text: string) => void): EdgRunner {
  return new EdgRunner({
    executor: new EdgProcessExecutor(interruption),
    ...(interruption ? { interruption } : {}),
    store: new EdgFileStore(openRigHome),
    workingDirectory: new EdgWorkingDirectory(cwd),
    // workspaces-vqugr: the rig-body guard, then the operator's policies.edg.pre_tool_use_guard (read as set, so an invalid value
    // refuses every step instead of falling back to off).
    seatGuard: edgSeatGuard({ readSetting: () => new ConfigStore(join(openRigHome, "config.json")).resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY).raw }),
    wallPolicy: () => edgWallPolicyOf(openRigHome),
    clock: { now: () => instantOf(new Date()) },
    ids: { mint: () => ulid() as GraphId },
    ...(reporter ? { reporter, reportOwner: (() => { const owner = resolveSenderSession()?.trim(); return owner !== undefined && owner.length > 0 ? owner : null; })(),
      reportFailure: () => { stderr("graph: daemon report unavailable; local run was saved\n"); } } : {}),
    ...(selector ? { selector } : {}),
  });
}

function resolveDeps(override?: GraphDeps): ResolvedGraphDeps {
  const stderr = override?.stderr ?? ((text: string) => { process.stderr.write(text); });
  const reporter = override?.reporter === undefined ? new EdgHttpReporter() : override.reporter;
  return {
    openRigHome: override?.openRigHome ?? getOpenRigHome,
    cwd: override?.cwd ?? (() => process.cwd()),
    readFile: override?.readFile ?? readBoundedFile,
    readStdin: override?.readStdin ?? readBoundedStdin,
    stdout: override?.stdout ?? ((text: string) => { process.stdout.write(text); }),
    stderr,
    setExitCode: override?.setExitCode ?? ((code: number) => { process.exitCode = code; }),
    createRunner: override?.createRunner ?? ((home, cwd, selector, interruption) => defaultCreateRunner(home, cwd, selector, interruption, reporter, stderr)),
    ...(override?.jevEnv !== undefined ? { jevEnv: override.jevEnv } : {}),
    ...(override?.jevFetch !== undefined ? { jevFetch: override.jevFetch } : {}),
    ...(override?.jevReadFile !== undefined ? { jevReadFile: override.jevReadFile } : {}),
  };
}

type ResolveSelectorResult =
  | { readonly ok: true; readonly selector: EdgJevSelector | undefined }
  | { readonly ok: false; readonly code: "invalid_input"; readonly message: string };

function resolveJevSelector(opts: JevOptions, deps: ResolvedGraphDeps): ResolveSelectorResult {
  const allowJev = opts.allowJev === true;
  const configFile = typeof opts.jevConfig === "string" ? opts.jevConfig.trim() : "";
  const hasConfig = configFile.length > 0;
  if (!allowJev && !hasConfig) {
    return { ok: true, selector: undefined };
  }
  if (allowJev && !hasConfig) {
    return { ok: false, code: "invalid_input", message: "--allow-jev requires --jev-config <file>" };
  }
  if (!allowJev && hasConfig) {
    return { ok: false, code: "invalid_input", message: "--jev-config requires --allow-jev" };
  }
  return {
    ok: true,
    selector: new EdgJevSelector({
      configFile,
      ...(deps.jevEnv !== undefined ? { env: deps.jevEnv } : {}),
      ...(deps.jevFetch !== undefined ? { fetch: deps.jevFetch } : {}),
      ...(deps.jevReadFile !== undefined ? { readFile: deps.jevReadFile } : {}),
    }),
  };
}

/** Runs `fn` with the interrupt signals taken over: they stop the running steps and any Jev request, and the run is saved as interrupted. */
async function withInterruption<T>(selector: EdgJevSelector | undefined, fn: (interruption: EdgProcessInterruption) => Promise<T>): Promise<T> {
  const interruption = new EdgProcessInterruption();
  if (selector) interruption.onInterrupt(() => { selector.stop(); });
  try { return await interruption.during(() => fn(interruption)); } finally { selector?.stop(); }
}

function parseGraphId(raw: string): GraphId | null {
  return GRAPH_ID_PATTERN.exec(raw)?.[0] === raw ? (raw as GraphId) : null;
}

function parseStepId(raw: string): StepId | null {
  return STEP_ID_PATTERN.exec(raw)?.[0] === raw ? (raw as StepId) : null;
}

async function readSpecWire(opts: InputOptions, deps: ResolvedGraphDeps): Promise<ReadWireResult> {
  const filePath = typeof opts.file === "string" && opts.file.length > 0 ? opts.file : undefined;
  const hasFile = filePath !== undefined;
  const hasStdin = opts.stdin === true;
  if (hasFile === hasStdin) {
    return { ok: false, code: "invalid_input", message: "specify exactly one of --file <path> or --stdin" };
  }
  let text: string;
  try {
    text = filePath !== undefined ? deps.readFile(filePath, GRAPH_INPUT_MAX_BYTES) : await deps.readStdin(GRAPH_INPUT_MAX_BYTES);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "invalid_input", message };
  }
  if (Buffer.byteLength(text, "utf8") > GRAPH_INPUT_MAX_BYTES) {
    return { ok: false, code: "invalid_input", message: `graph input exceeds ${String(GRAPH_INPUT_MAX_BYTES)} byte limit` };
  }
  try {
    const wire: unknown = parseYaml(text, { schema: "core" });
    return { ok: true, wire };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "parse_error", message: `failed to parse graph YAML/JSON: ${message}` };
  }
}

function formatRefusalsHuman(refusals: readonly EdgRefusal[]): string {
  const lines = refusals.map((r) => `invalid_graph: ${r.code}${r.at ? ` at ${r.at}` : ""}: ${r.message}`);
  return `${lines.join("\n")}\n`;
}

function formatCertificatesHuman(certificates: readonly SubstitutionCertificate[]): string {
  if (certificates.length === 0) return "certificates (0)\n";
  const lines = [`certificates (${String(certificates.length)}):`];
  for (const cert of certificates) {
    lines.push(
      `  ${cert.stepId}: attempt ${String(cert.attempt)} selector=${cert.selectorKind} cert=${cert.certId.slice(0, 12)} receipt=${cert.receiptHash.slice(0, 12)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function emitSimpleError(
  deps: ResolvedGraphDeps,
  json: boolean,
  exitCode: number,
  code: string,
  message: string,
): void {
  deps.setExitCode(exitCode);
  if (json) {
    deps.stdout(`${JSON.stringify({ ok: false, code, message })}\n`);
  } else {
    deps.stderr(`${code}: ${message}\n`);
  }
}

function emitRunnerResult(
  deps: ResolvedGraphDeps,
  result: RunnerResult,
  json: boolean,
  mode: "execute" | "inspect",
): void {
  if (result.kind === "refused") {
    if (result.code === "invalid_graph") {
      deps.setExitCode(GRAPH_EXIT_INVALID);
      if (json) {
        deps.stdout(`${JSON.stringify({ ok: false, code: result.code, refusals: result.refusals })}\n`);
      } else {
        deps.stderr(formatRefusalsHuman(result.refusals));
      }
      return;
    }
    if (result.code === "guard_refused") {
      // workspaces-q0ygw.6: the seat guard refused an exec step; nothing ran. The guard's own reason, per step.
      deps.setExitCode(GRAPH_EXIT_REFUSED);
      if (json) {
        deps.stdout(`${JSON.stringify({ ok: false, code: result.code, refusals: result.refusals })}\n`);
      } else {
        deps.stderr(result.refusals.map((r) => `guard_refused: step ${JSON.stringify(r.step)}: ${r.reason}\n`).join(""));
      }
      return;
    }
    emitSimpleError(deps, json, GRAPH_EXIT_REFUSED, result.code, result.message);
    return;
  }

  const exitCode = mode === "inspect"
    ? GRAPH_EXIT_COMPLETE
    : result.run.status === "complete"
      ? GRAPH_EXIT_COMPLETE
      : (result.run.halt?.kind === "interrupted" ? exitCodeOfSignal(result.run.halt.signal) : null) ?? GRAPH_EXIT_HALTED;
  deps.setExitCode(exitCode);

  if (json) {
    deps.stdout(
      `${JSON.stringify({
        ok: mode === "inspect" ? true : result.run.status === "complete",
        graphId: result.graphId,
        graphHash: result.run.graphHash,
        status: result.run.status,
        attempt: result.run.attempt,
        halt: result.run.halt ?? null,
        steps: result.run.steps,
        certificates: result.run.certificates,
        packet: result.packet,
      })}\n`,
    );
    return;
  }

  if (mode === "inspect") {
    const suffix = result.packet.endsWith("\n") ? "" : "\n";
    deps.stdout(`${result.packet}${suffix}${formatCertificatesHuman(result.run.certificates)}`);
    return;
  }

  // CoS Q1 ruling: run and resume print the capped receipt packet verbatim within max_output_bytes.
  deps.stdout(result.packet);
}

export function graphCommand(depsOverride?: GraphDeps): Command {
  const cmd = new Command("graph").description(
    "Run, resume, inspect, or validate a local Executable Decision Graph",
  );

  cmd
    .command("run")
    .description("Validate and run an Executable Decision Graph from YAML or JSON")
    .option("-f, --file <path>", "Path to a YAML or JSON graph spec file")
    .option("--stdin", "Read the graph spec from stdin")
    .option("--allow-jev", "Opt in to bounded Jev step selection when conflict_policy is jev")
    .option("--jev-config <file>", "Path to the Jev experiment config JSON file (required with --allow-jev)")
    .option("--json", "Emit machine-readable JSON")
    .action(async (opts: InputOptions) => {
      const deps = resolveDeps(depsOverride);
      const json = opts.json === true;
      const selectorRes = resolveJevSelector(opts, deps);
      if (!selectorRes.ok) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, selectorRes.code, selectorRes.message);
        return;
      }
      const input = await readSpecWire(opts, deps);
      if (!input.ok) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, input.code, input.message);
        return;
      }
      // Validate before creating the runner/adapters so invalid graphs never touch OPENRIG_HOME/graphs.
      const checked = validateGraph(input.wire, edgWallPolicyOf(deps.openRigHome()));
      if (!checked.ok) {
        emitRunnerResult(deps, { kind: "refused", code: "invalid_graph", refusals: checked.refusals }, json, "execute");
        return;
      }
      try {
        const result = await withInterruption(selectorRes.selector, (interruption) => {
          const runner = deps.createRunner(deps.openRigHome(), deps.cwd(), selectorRes.selector, interruption);
          return runner.run(input.wire);
        });
        emitRunnerResult(deps, result, json, "execute");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emitSimpleError(deps, json, GRAPH_EXIT_REFUSED, "store_error", message);
      }
    });

  cmd
    .command("resume <graph-id>")
    .description("Resume a stored graph run from a named step and its descendants")
    .requiredOption("--from <step-id>", "Step id to rerun along with its descendants")
    .option("--allow-jev", "Opt in to bounded Jev step selection when conflict_policy is jev")
    .option("--jev-config <file>", "Path to the Jev experiment config JSON file (required with --allow-jev)")
    .option("--json", "Emit machine-readable JSON")
    .action(async (rawGraphId: string, opts: ResumeOptions) => {
      const deps = resolveDeps(depsOverride);
      const json = opts.json === true;
      const selectorRes = resolveJevSelector(opts, deps);
      if (!selectorRes.ok) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, selectorRes.code, selectorRes.message);
        return;
      }
      const graphId = parseGraphId(rawGraphId);
      if (graphId === null) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, "invalid_graph_id", `invalid graph id "${rawGraphId}"`);
        return;
      }
      const rawFrom = opts.from ?? "";
      const fromStep = parseStepId(rawFrom);
      if (fromStep === null) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, "invalid_step_id", `invalid step id "${rawFrom}"`);
        return;
      }
      try {
        const result = await withInterruption(selectorRes.selector, (interruption) => {
          const runner = deps.createRunner(deps.openRigHome(), deps.cwd(), selectorRes.selector, interruption);
          return runner.resume(graphId, fromStep);
        });
        emitRunnerResult(deps, result, json, "execute");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emitSimpleError(deps, json, GRAPH_EXIT_REFUSED, "store_error", message);
      }
    });

  cmd
    .command("inspect <graph-id>")
    .description("Inspect a stored graph run, its step argvs, and its substitution certificates")
    .option("--json", "Emit machine-readable JSON")
    .action((rawGraphId: string, opts: InspectOptions) => {
      const deps = resolveDeps(depsOverride);
      const json = opts.json === true;
      const graphId = parseGraphId(rawGraphId);
      if (graphId === null) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, "invalid_graph_id", `invalid graph id "${rawGraphId}"`);
        return;
      }
      try {
        const runner = deps.createRunner(deps.openRigHome(), deps.cwd());
        const result = runner.inspect(graphId);
        emitRunnerResult(deps, result, json, "inspect");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emitSimpleError(deps, json, GRAPH_EXIT_REFUSED, "store_error", message);
      }
    });

  cmd
    .command("validate")
    .description("Validate a YAML or JSON graph spec without executing or creating a run folder")
    .option("-f, --file <path>", "Path to a YAML or JSON graph spec file")
    .option("--stdin", "Read the graph spec from stdin")
    .option("--json", "Emit machine-readable JSON")
    .action(async (opts: InputOptions) => {
      const deps = resolveDeps(depsOverride);
      const json = opts.json === true;
      const input = await readSpecWire(opts, deps);
      if (!input.ok) {
        emitSimpleError(deps, json, GRAPH_EXIT_INVALID, input.code, input.message);
        return;
      }
      const checked = validateGraph(input.wire, edgWallPolicyOf(deps.openRigHome()));
      if (!checked.ok) {
        emitRunnerResult(deps, { kind: "refused", code: "invalid_graph", refusals: checked.refusals }, json, "execute");
        return;
      }
      deps.setExitCode(GRAPH_EXIT_COMPLETE);
      if (json) {
        deps.stdout(
          `${JSON.stringify({
            ok: true,
            graphHash: checked.spec.graphHash,
            graphId: checked.spec.graphId ?? null,
            stepCount: checked.spec.steps.length,
            steps: checked.spec.steps.map((s) => (s.kind === "exec" ? { id: s.id, argv: s.argv } : { id: s.id, action: s.action })),
          })}\n`,
        );
      } else {
        deps.stdout(`valid graph: ${String(checked.spec.steps.length)} steps, hash ${checked.spec.graphHash}\n`);
      }
    });

  return cmd;
}

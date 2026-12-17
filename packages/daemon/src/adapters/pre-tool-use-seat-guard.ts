// workspaces-vqugr: the EDG SeatGuard over the operator's configured PreToolUse guard (`policies.edg.pre_tool_use_guard`, a guard
// argv such as bash-guard). A seat's harness runs that guard on every direct Bash command, but a graph exec step or a guarded_exec
// step never passes through the harness: the guard sees only `rig graph run …`. This adapter puts each step to the same guard.
//
// It reuses the x0hp3 path for an operator-set guard argv, unchanged (CoS ruling (A), 2026-12-16):
//   - the setting is read with `parseAgyPreToolUseGuardCommand`, the parser `rig config set` validates with;
//   - the guard is resolved with `resolveAgyPreToolUseGuardForLaunch`: the bridge must be readable, the guard binary executable,
//     not group- or world-writable, and not inside the step's working directory;
//     it names the guard as the EDG PreToolUse guard and takes this adapter's own inner timeout, so EDG refusals carry no agy
//     wording and agy's hook timing can change without moving EDG's;
//   - the guard is run by the bridge asset `agy-pre-tool-use-guard.mjs`: `shell: false`, a bounded inner timeout, and every
//     failure of the guard (spawn error, timeout, non-zero exit, malformed output) answered as a deny. The adapter passes
//     `--refuse-input-rewrite`, because the bridge's agy translation drops `updatedInput`: without it an allow that rewrites
//     the command would come back as a plain allow and the original command would run.
// The bridge's stdin is its own `run_command` shape, carrying the step's argv as one POSIX command line and the step's cwd.
//
// Unset: this guard asks nothing and allows. It is therefore only ever installed through `edgSeatGuard`, beside the rig-body guard,
// which always asks (the SeatGuard port contract holds for the composed guard; today's behaviour).
// Set but not runnable (invalid value, missing bridge, unusable binary, unreadable setting): every step is refused.
// Anything the adapter cannot read from the bridge, or a bridge that does not answer in time, refuses the step.
import { spawn } from "node:child_process";
import nodePath from "node:path";
import { allSeatGuards, type SeatGuard, type SeatGuardContext, type SeatGuardVerdict } from "../domain/edg/ports.js";
import {
  parseAgyPreToolUseGuardCommand,
  resolveAgyPreToolUseGuardForLaunch,
  type AgyPreToolUseGuardBinaryProbe,
  type AgyPreToolUseGuardSetting,
} from "../domain/provider/agy/agy-pre-tool-use-guard.js";
import { nodeAgyPreToolUseGuardBinaryProbe } from "./node-agy-pre-tool-use-guard-probe.js";
import { posixCommandLine, RigBodySeatGuard } from "./rig-body-seat-guard.js";

/** The settings key this guard reads. */
export const EDG_PRE_TOOL_USE_GUARD_KEY = "policies.edg.pre_tool_use_guard";

/** How refusals name this guard. */
const EDG_PRE_TOOL_USE_GUARD_LABEL = "EDG PreToolUse guard";
/** The bridge's own limit on one guard run. Set here, not borrowed from agy's hook timing, so tuning one leaves the other alone. */
export const EDG_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS = 5_000;
/** Extra time the outer wait allows past the bridge's own inner timeout, so a slow guard is answered by the bridge first. */
const OUTER_MARGIN_MS = 5_000;
/** The bridge answers with one small JSON line; anything longer is not an answer this adapter reads. */
const MAX_BRIDGE_OUTPUT_BYTES = 64 * 1024;

/** One run of the bridge process. */
export type BridgeRun =
  | { readonly kind: "exited"; readonly code: number | null; readonly signal: string | null; readonly stdout: string }
  | { readonly kind: "failed"; readonly reason: string };

/** Runs the bridge: the argv (node, bridge script, its args), the stdin text, and a hard wall-clock limit. */
export interface BridgeRunner {
  run(argv: readonly [string, ...string[]], stdin: string, timeoutMs: number): Promise<BridgeRun>;
}

export interface PreToolUseSeatGuardOptions {
  /** The raw value of `policies.edg.pre_tool_use_guard` exactly as set (env, then file; undefined when unset), never a value
   *  replaced by its default because it failed validation; throws when it cannot be read. */
  readonly readSetting: () => unknown;
  /** Absolute path of `agy-pre-tool-use-guard.mjs`. */
  readonly bridgeScriptPath: string;
  readonly probe: AgyPreToolUseGuardBinaryProbe;
  readonly runner?: BridgeRunner;
  /** The node that runs the bridge (default: the running node). */
  readonly nodeExecutable?: string;
}

const refused = (reason: string): SeatGuardVerdict => ({ kind: "refused", reason });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The bridge's answer as a verdict. Only an empty object, or a bare `allow`, allows; every other answer refuses. */
export function verdictFromBridge(run: BridgeRun): SeatGuardVerdict {
  if (run.kind === "failed") return refused(`the PreToolUse guard bridge could not run (${run.reason}); refused`);
  if (run.signal !== null) return refused(`the PreToolUse guard bridge was ended by ${run.signal}; refused`);
  if (run.code !== 0) return refused(`the PreToolUse guard bridge exited with status ${String(run.code)}; refused`);
  let answer: unknown;
  try {
    answer = JSON.parse(run.stdout.trim());
  } catch {
    return refused("the PreToolUse guard bridge answered with text that is not JSON; refused");
  }
  if (!isPlainObject(answer)) return refused("the PreToolUse guard bridge answered with JSON that is not an object; refused");
  const keys = Object.keys(answer);
  if (keys.length === 0) return { kind: "allowed" };
  const decision = answer["decision"];
  const reason = typeof answer["reason"] === "string" && answer["reason"].length > 0 ? answer["reason"] : null;
  if (decision === "allow" && keys.every((k) => k === "decision" || k === "reason")) return { kind: "allowed" };
  if (decision === "deny") return refused(reason ?? "the PreToolUse guard refused it");
  // `ask` and `force_ask` need a person, and a graph step has none; any other field (an input rewrite, overrides) is not an allowance.
  return refused(`the PreToolUse guard answered ${JSON.stringify(answer)}, which is not an allowance; refused`);
}

/** Runs the bridge with node's spawn: no shell, stdin written once, output capped, killed at the wall-clock limit. */
export class NodeBridgeRunner implements BridgeRunner {
  private readonly env: () => NodeJS.ProcessEnv;

  constructor(env: () => NodeJS.ProcessEnv = () => process.env) {
    this.env = env;
  }

  run(argv: readonly [string, ...string[]], stdin: string, timeoutMs: number): Promise<BridgeRun> {
    return new Promise((resolve) => {
      let settled = false;
      let child: ReturnType<typeof spawn> | undefined;
      const timer = setTimeout(() => {
        child?.kill("SIGKILL");
        finish({ kind: "failed", reason: `no answer within ${String(timeoutMs)} ms` });
      }, timeoutMs);
      const finish = (result: BridgeRun): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const [program, ...args] = argv;
      try {
        child = spawn(program, args, { shell: false, stdio: ["pipe", "pipe", "ignore"], env: this.env() });
      } catch (error) {
        finish({ kind: "failed", reason: error instanceof Error ? error.message : String(error) });
        return;
      }
      const running = child;
      const chunks: Buffer[] = [];
      let bytes = 0;
      running.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BRIDGE_OUTPUT_BYTES) {
          running.kill("SIGKILL");
          finish({ kind: "failed", reason: `answer longer than ${String(MAX_BRIDGE_OUTPUT_BYTES)} bytes` });
          return;
        }
        chunks.push(chunk);
      });
      running.on("error", (error) => { finish({ kind: "failed", reason: error.message }); });
      running.on("close", (code, signal) => { finish({ kind: "exited", code, signal, stdout: Buffer.concat(chunks).toString("utf8") }); });
      running.stdin?.on("error", () => { /* the bridge closed its stdin early; its exit status or answer decides */ });
      running.stdin?.end(stdin);
    });
  }
}

export class PreToolUseSeatGuard implements SeatGuard {
  private readonly opts: PreToolUseSeatGuardOptions;
  private readonly runner: BridgeRunner;
  private readonly nodeExecutable: string;

  constructor(opts: PreToolUseSeatGuardOptions) {
    this.opts = opts;
    this.runner = opts.runner ?? new NodeBridgeRunner();
    this.nodeExecutable = opts.nodeExecutable ?? process.execPath;
  }

  async verdictOn(argv: readonly string[], context: SeatGuardContext): Promise<SeatGuardVerdict> {
    let setting: AgyPreToolUseGuardSetting;
    try {
      setting = parseAgyPreToolUseGuardCommand(this.opts.readSetting(), EDG_PRE_TOOL_USE_GUARD_KEY);
    } catch (error) {
      return refused(`${EDG_PRE_TOOL_USE_GUARD_KEY} could not be read (${error instanceof Error ? error.message : String(error)}); graph exec steps are refused`);
    }
    if (setting.kind === "off") return { kind: "allowed" };
    const resolution = resolveAgyPreToolUseGuardForLaunch({
      setting,
      bridgeScriptPath: this.opts.bridgeScriptPath,
      probe: this.opts.probe,
      forbiddenRoots: context.cwd !== null ? [{ label: "step working directory", path: context.cwd }] : [],
      label: EDG_PRE_TOOL_USE_GUARD_LABEL,
      innerTimeoutMs: EDG_PRE_TOOL_USE_GUARD_INNER_TIMEOUT_MS,
    });
    if (!resolution.ok) return refused(`${EDG_PRE_TOOL_USE_GUARD_KEY}: ${resolution.error}; graph exec steps are refused while the guard cannot run`);
    if (resolution.guard === null) return refused(`${EDG_PRE_TOOL_USE_GUARD_KEY} resolved to no guard although it is set; refused`);
    if (argv.length === 0) return refused("an exec step with no argv is not a command the PreToolUse guard can judge");
    const guard = resolution.guard;
    const stdin = JSON.stringify({
      toolCall: { name: "run_command", args: { CommandLine: posixCommandLine(argv) } },
      ...(context.cwd !== null ? { cwd: context.cwd } : {}),
    });
    const run = await this.runner.run(
      [this.nodeExecutable, guard.bridgeScriptPath, "--timeout-ms", String(guard.innerTimeoutMs), "--refuse-input-rewrite", "--", ...guard.guardArgv],
      stdin,
      guard.innerTimeoutMs + OUTER_MARGIN_MS,
    );
    return verdictFromBridge(run);
  }
}

/** The bridge asset shipped with this daemon. src/adapters and dist/adapters are the same depth, and the CLI package copies
 *  daemon/dist and daemon/assets side by side, so the same relative path holds in a checkout and in an install. */
export function edgPreToolUseGuardBridgePath(adaptersDir: string = import.meta.dirname): string {
  return nodePath.resolve(adaptersDir, "../../assets/agy-pre-tool-use-guard.mjs");
}

/** The SeatGuard both EDG composition roots install (`rig graph` in the CLI, guarded_exec in the daemon): the rig-body guard, then
 *  the operator's configured PreToolUse guard. Both must allow a step. */
export function edgSeatGuard(opts: {
  readonly readSetting: () => unknown;
  readonly bridgeScriptPath?: string;
  readonly probe?: AgyPreToolUseGuardBinaryProbe;
  readonly rigBody?: SeatGuard;
}): SeatGuard {
  return allSeatGuards([
    opts.rigBody ?? new RigBodySeatGuard(),
    new PreToolUseSeatGuard({
      readSetting: opts.readSetting,
      bridgeScriptPath: opts.bridgeScriptPath ?? edgPreToolUseGuardBridgePath(),
      probe: opts.probe ?? nodeAgyPreToolUseGuardBinaryProbe,
    }),
  ]);
}

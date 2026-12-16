// workspaces-q0ygw.6: the EDG SeatGuard port over the seat's own rig-body guard (OF-249, rig-body-guard.cjs, the plugin asset shipped
// with this daemon and the script every Claude seat's Bash PreToolUse hook runs). A graph exec step is put to the guard exactly as the
// hook puts a direct Bash command to it: the step's argv is quoted into one POSIX command line and handed to the guard's own
// `hookDecision` as the hook event a Bash call carries. So a step is refused by the same rules, with the same reason, as the seat
// typing that command, and there is one rule set, not a copy that can drift. The q0ygw.4 probe measured the gap this closes: the hook
// sees only `rig graph run …`, never a step's argv.
//
// Fail closed, unlike the hook: the harness runs a command unguarded when its hook fails, but this adapter is the only check a graph
// step gets, so a guard that cannot be loaded, has no `hookDecision`, throws, or answers in a shape this adapter does not read refuses
// the step.
import { createRequire } from "node:module";
import type { SeatGuard, SeatGuardVerdict } from "../domain/edg/ports.js";
import { claudeRigBodyGuardScriptPath } from "./claude-rig-body-guard.js";

type HookDecision = (rawInput: string) => unknown;

/** One argument as a POSIX shell word the guard's lexer reads back unchanged: single-quoted, an embedded ' written as '"'"'. */
export function posixWord(arg: string): string {
  return `'${arg.split("'").join(`'"'"'`)}'`;
}

/** An exec step's argv as the one command line a seat would type for it. */
export function posixCommandLine(argv: readonly string[]): string {
  return argv.map(posixWord).join(" ");
}

function loadHookDecision(scriptPath: string, load: (path: string) => unknown): HookDecision | string {
  let module: unknown;
  try {
    module = load(scriptPath);
  } catch (error) {
    return `the seat guard could not be loaded from ${scriptPath}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const decide = (module as { hookDecision?: unknown } | null)?.hookDecision;
  if (typeof decide !== "function") return `the seat guard at ${scriptPath} exports no hookDecision`;
  return decide as HookDecision;
}

/** The reason in a refusal, or null for an allowance; undefined when the answer is not a shape the hook protocol defines. */
function refusalReason(decision: unknown): string | null | undefined {
  if (typeof decision !== "object" || decision === null) return undefined;
  const output = (decision as { output?: unknown }).output;
  if (output === null) return null;
  const specific = (output as { hookSpecificOutput?: unknown } | undefined)?.hookSpecificOutput;
  if (typeof specific !== "object" || specific === null) return undefined;
  const { permissionDecision, permissionDecisionReason } = specific as { permissionDecision?: unknown; permissionDecisionReason?: unknown };
  if (permissionDecision !== "deny") return undefined;
  return typeof permissionDecisionReason === "string" && permissionDecisionReason.length > 0 ? permissionDecisionReason : "the seat guard refused it";
}

export class RigBodySeatGuard implements SeatGuard {
  private readonly decide: HookDecision | string;

  constructor(scriptPath: string = claudeRigBodyGuardScriptPath(), load: (path: string) => unknown = createRequire(import.meta.url)) {
    this.decide = loadHookDecision(scriptPath, load);
  }

  // The rig-body guard reads only the command line, so the step's cwd is not passed to it. It runs in-process and answers at once.
  verdictOn(argv: readonly string[]): Promise<SeatGuardVerdict> {
    return Promise.resolve(this.verdictNow(argv));
  }

  private verdictNow(argv: readonly string[]): SeatGuardVerdict {
    if (typeof this.decide === "string") return { kind: "refused", reason: `${this.decide}; graph exec steps are refused while the guard is unavailable` };
    if (argv.length === 0) return { kind: "refused", reason: "an exec step with no argv is not a command the seat guard can judge" };
    let decision: unknown;
    try {
      decision = this.decide(JSON.stringify({ tool_name: "Bash", tool_input: { command: posixCommandLine(argv) } }));
    } catch (error) {
      return { kind: "refused", reason: `the seat guard failed on this step (${error instanceof Error ? error.message : String(error)}); refused` };
    }
    const reason = refusalReason(decision);
    if (reason === null) return { kind: "allowed" };
    if (reason === undefined) return { kind: "refused", reason: "the seat guard answered in a form this check does not read; refused" };
    return { kind: "refused", reason };
  }
}

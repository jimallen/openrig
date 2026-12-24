// POSIX sh adapter for the domain's Codex socket supervision plan.
import {
  CODEX_SEAT_WRAPPER_NAME,
  codexSocketSupervisorPlan, type CodexSocketRestartCause, type CodexSocketSupervisorPlan,
  type CodexSocketSupervisorRenderer,
} from "../domain/provider/codex/codex-seat-socket-launch.js";

export interface CodexSocketShellWords {
  serverArgs: string; tuiArgs: string; fallbackArgs: string;
  /** Run once the wrapper stands in the working directory of the seat, before it starts Codex (codex-launch-records.ts). Absent: no line. */
  launchRecord?: string;
}
interface WrapperInput {
  seatHome: string; sock: string; log: string; cwd: string;
  serverArgs: string; tuiArgs: string; fallbackArgs: string | null; launchRecord?: string;
}

function renderSupervisorSh(input: WrapperInput, plan: CodexSocketSupervisorPlan): string {
  const q = shQuote;
  const stopSignal: Record<CodexSocketSupervisorPlan["shutdown"]["signal"], string> = { TERM: 'kill "$srv"' };
  const terminalEnd: Record<CodexSocketSupervisorPlan["terminalEnd"], string> = { stop_server: "stop_server" };
  const serverDeath: Record<CodexSocketSupervisorPlan["serverDeath"], string> = { terminate_group: "kill -TERM 0" };
  const noPaste = (status: number, cause: CodexSocketRestartCause, why: string, tail = "") =>
    `{ current=; { IFS= read -r current < "$attempt_file"; } 2>/dev/null || current=; if [ -n "$attempt" ] && [ "$current" = "$attempt" ]; then printf '%s %s\\n' "$attempt" ${cause} >"$cause" 2>/dev/null; fi; echo ${q(`openrig: ${why}; this restart does not fall back to paste${tail}`)} >&2; exit ${String(status)}; }`;
  return [
    `CODEX_HOME=${q(input.seatHome)}; export CODEX_HOME`,
    ...(input.fallbackArgs === null ? [
      `cause=${q(plan.restart.causeFile)}; attempt_file=${q(plan.restart.attemptFile)}`,
      // The old wrapper that has not read its ID before the new file is written can still capture the new ID until respawn kills it.
      // That interval is the accepted lb6v residual; after the read, compare again immediately before writing any cause.
      'attempt=; { IFS= read -r attempt < "$attempt_file"; } 2>/dev/null || attempt=',
    ] : []),
    input.fallbackArgs === null
      ? `cd -- ${q(input.cwd)} || ${noPaste(plan.restart.cwdFailureStatus, "cwd_failed", `the seat's working directory ${input.cwd} could not be entered`)}`
      : `cd -- ${q(input.cwd)} || exec "$@"${input.fallbackArgs}`,
    ...(input.launchRecord ? [input.launchRecord] : []),
    "umask 077",
    `sock=${q(input.sock)}; log=${q(input.log)}`,
    'rm -f -- "$sock"',
    `"$@"${input.serverArgs} </dev/null >>"$log" 2>&1 &`,
    "srv=$!",
    // The terminal closing (HUP), an interrupt or a stop ends the seat the way a TUI exit does: server stopped, socket removed.
    // sh runs a trap once its foreground job has ended, so the TUI goes first, as it does on a TUI exit.
    "watch=",
    "stop_server() {",
    `  ${stopSignal[plan.shutdown.signal]} 2>/dev/null; i=0`,
    `  while kill -0 "$srv" 2>/dev/null && [ "$i" -lt ${String(plan.shutdown.graceChecks)} ]; do sleep ${String(plan.shutdown.intervalMs / 1000)}; i=$((i + 1)); done`,
    `  kill -${plan.shutdown.finalSignal} "$srv" 2>/dev/null; wait "$srv" 2>/dev/null; rm -f -- "$sock"`,
    "}",
    `stop_seat() { [ -n "$watch" ] && kill "$watch" 2>/dev/null; ${terminalEnd[plan.terminalEnd]}; exit "$1"; }`,
    "trap 'stop_seat 129' HUP; trap 'stop_seat 130' INT; trap 'stop_seat 143' TERM",
    "n=0",
    'while [ ! -S "$sock" ]; do',
    `  if ! kill -0 "$srv" 2>/dev/null || [ "$n" -ge ${String(plan.startup.maxChecks)} ]; then`,
    "    stop_server",
    ...(input.fallbackArgs === null
      ? [`    ${noPaste(plan.restart.serverFailureStatus, "app_server_failed", "this seat's Codex app-server did not start", ` (see ${input.log})`)}`]
      : [`    echo "openrig: this seat's Codex app-server did not start; launching without it (see $log)" >&2`,
        `    exec "$@"${input.fallbackArgs}`]),
    "  fi",
    `  n=$((n + 1)); sleep ${String(plan.startup.intervalMs / 1000)}`,
    "done",
    `( while kill -0 "$srv" 2>/dev/null; do sleep 1; done; ${serverDeath[plan.serverDeath]} ) </dev/null >/dev/null 2>&1 &`,
    "watch=$!",
    `"$@"${input.tuiArgs}`,
    "rc=$?",
    'kill "$watch" 2>/dev/null',
    terminalEnd[plan.terminalEnd],
    'exit "$rc"',
  ].join("\n");
}

/** The shell adapter consumes the domain plan and the already-quoted command words. */
export const codexSocketSupervisorSh: CodexSocketSupervisorRenderer<CodexSocketShellWords> = {
  render(plan, words) {
    return renderSupervisorSh({
      seatHome: plan.seatHome, sock: plan.socket, log: plan.log, cwd: plan.cwd,
      serverArgs: words.serverArgs, tuiArgs: words.tuiArgs,
      fallbackArgs: plan.failure === "paste" ? words.fallbackArgs : null,
      ...(words.launchRecord === undefined ? {} : { launchRecord: words.launchRecord }),
    }, plan);
  },
};

/** Convenience for direct adapter tests: the live launcher supplies the plan separately. */
export function codexSocketWrapperScript(input: WrapperInput): string {
  const plan = codexSocketSupervisorPlan({
    seatHome: input.seatHome, socket: input.sock, log: input.log, cwd: input.cwd,
    purpose: input.fallbackArgs === null ? "restart" : "launch",
  });
  return codexSocketSupervisorSh.render(plan, {
    serverArgs: input.serverArgs, tuiArgs: input.tuiArgs, fallbackArgs: input.fallbackArgs ?? "",
  });
}

/** The seat's launch command: the wrapper program run by /bin/sh, with the Codex entry words (already shell-quoted, as
 *  SeatLaunchEnvironment resolves them: the executable, or node and the script) as its positional parameters. */
export function codexSocketSeatCommand(entry: string, script: string): string {
  return `/bin/sh -c ${shQuote(script)} ${CODEX_SEAT_WRAPPER_NAME} ${entry}`;
}

/** POSIX single-quoting; the same rule as the fork's shellQuote, kept local so this module imports no adapter. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

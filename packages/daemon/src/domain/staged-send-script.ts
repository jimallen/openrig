/**
 * The name of the launch script a terminal host stages when a command line is too long to type (workspaces-sgoa): one source for the generator
 * (the terminal adapter names the file) and the matcher (the restart check recognises the script by its name). The script removes itself first,
 * so a name check is all there is.
 */
export const SEND_SCRIPT_PREFIX = "openrig-tmux-send-";
export const SEND_SCRIPT_SUFFIX = ".txt";
const SEND_SCRIPT_NAME = new RegExp(
  `^${SEND_SCRIPT_PREFIX}\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}${SEND_SCRIPT_SUFFIX.replace(".", "\\.")}$`,
);

/** Whether `path` names a launch script that was staged (an absolute path with the generated name). */
export function isStagedSendScriptPath(path: string): boolean {
  return path.startsWith("/") && SEND_SCRIPT_NAME.test(path.split("/").pop() ?? "");
}

/** Whether these arguments are `/bin/sh <path>` running a launch script that was staged, and nothing else. */
export function runsStagedLaunchScript(argv: readonly string[]): boolean {
  const [shell, script] = argv;
  return argv.length === 2 && shell !== undefined && script !== undefined && /^(?:\/bin\/)?sh$/.test(shell) && isStagedSendScriptPath(script);
}

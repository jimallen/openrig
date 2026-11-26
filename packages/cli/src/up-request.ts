// workspaces-ej8u: THE body of every request that asks the daemon to bring a spec or bundle up, or to plan it (rig up, rig up --host, the MCP rig_up
// tool, rig requirements). A bundle's min_daemon_version / min_cli_version is judged by the daemon against the version the request sends; a body
// without it is never judged (the egy6.10 F1 gap, found again on rig_up and requirements). So the version fields are added here, once, and cannot
// be overridden by the caller's own fields.
import { getCliVersion } from "./commands/bundle.js";

export interface UpVersionCheck {
  /** The operator's `--skip-version-check`: the daemon then does not judge the bundle's minimum versions. */
  skipVersionCheck?: boolean | undefined;
}

export type UpBody<T extends Record<string, unknown>> = Omit<T, "cliVersion" | "skipVersionCheck"> & { cliVersion: string; skipVersionCheck: boolean };

export function buildUpBody<T extends Record<string, unknown>>(fields: T, check: UpVersionCheck = {}): UpBody<T> {
  return { ...fields, cliVersion: getCliVersion(), skipVersionCheck: check.skipVersionCheck ?? false };
}

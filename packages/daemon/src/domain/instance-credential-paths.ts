// instance-credential-paths.ts — the credential files an OpenRig instance keeps under its home, as one list (workspaces-lxf5 R5). The
// file routes refuse them under every allowlist root (domain/files/path-safety.ts ProtectedPaths), because each one is, or carries, a
// token that authorises writes or hook ingestion on this daemon. Census at workspaces-lxf5 (every 0600 secret the daemon writes under
// its home): the terminal token (adapters/terminal-token-file.ts), the activity hook token and the endpoint file that carries it
// (adapters/activity-endpoint-file.ts), and the folder of paired host tokens (routes/hosts.ts). Configured paths outside the home (a
// host's bearer_file, the Slack secrets file) are not in it.
import * as path from "node:path";
import { ACTIVITY_ENDPOINT_FILE, ACTIVITY_HOOK_TOKEN_FILE } from "./activity-endpoint.js";
import type { ProtectedPaths } from "./files/path-safety.js";
import { TERMINAL_TOKEN_FILE } from "./terminal-token-policy.js";

/** The folder under the home that holds each paired host's token (host-<id>.token). */
export const HOST_TOKENS_FOLDER = "secrets";

/** The instance's credential files and folders under `openrigHome`, for the file routes to refuse. */
export function instanceCredentialPaths(openrigHome: string): ProtectedPaths {
  return {
    files: [TERMINAL_TOKEN_FILE, ACTIVITY_HOOK_TOKEN_FILE, ACTIVITY_ENDPOINT_FILE].map((name) => path.join(openrigHome, name)),
    folders: [path.join(openrigHome, HOST_TOKENS_FOLDER)],
  };
}

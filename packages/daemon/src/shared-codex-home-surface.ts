// The NARROW `@openrig/daemon/shared-codex-home` public surface (workspaces-bjn57): the daemon's one rule for where the shared Codex
// login home is, for the CLI's `rig auth` and provider checks, so the CLI refuses a relative CODEX_HOME or home directory exactly as the
// daemon does instead of resolving it against the current directory. The module reached from here imports only node:path.
export { InvalidSharedCodexHomeError, resolveSharedCodexHome } from "./domain/shared-codex-home.js";

import { join } from "node:path";
import { DAEMON_STATE_POLICY, readOwnFile } from "@openrig/daemon/credential-file";
import { ConfigStore } from "./config-store.js";
import { getOpenRigHome } from "./openrig-compat.js";

/**
 * The database the local daemon runs on, resolved the one way every CLI read of it resolves it (workspaces-egy6.15; the rule was inline in
 * local-origin.ts): an explicit configured path (OPENRIG_DB or `rig config set db.path`) wins; otherwise the database the last launch chose
 * (its `--db`, kept in daemon.json); otherwise the configured default. This is the same configuration `rig start` hands the daemon, so a status
 * read and a launch cannot point at two files.
 *
 * `refused` means daemon.json exists but the credential rule will not read it (a link, another user's file). Callers then name no database at
 * all rather than fall back to another one; a missing record is not a refusal.
 */
export type LocalDbPath = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: "launch-record-refused" };

export function resolveLocalDaemonDbPath(config: ConfigStore = new ConfigStore()): LocalDbPath {
  const configured = config.resolveWithSource("db.path");
  let path = configured.value as string;
  if (configured.source !== "default") return { ok: true, path };
  // workspaces-o9o.160: the launch record chooses the database, so daemon.json is read under the credential rule.
  const read = readOwnFile(join(getOpenRigHome(), "daemon.json"), DAEMON_STATE_POLICY);
  if (!read.ok && read.problem !== "missing") return { ok: false, reason: "launch-record-refused" };
  if (read.ok) {
    try {
      const state = JSON.parse(read.content) as { db?: unknown };
      if (typeof state.db === "string" && state.db.length > 0) path = state.db;
    } catch { /* An unparseable launch record: use the configured default, never search other homes. */ }
  }
  return { ok: true, path };
}

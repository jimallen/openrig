import fs from "node:fs";
import nodePath from "node:path";
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import { CodexThreadIdResolver, resolveCodexDbPaths, type ResolveHomeDirByPid } from "../domain/codex-thread-id.js";
import { readCredentialFileWith, seatCredentialLinkPolicy } from "../domain/credential-file.js";
import { credentialFileOpsFrom } from "./node-credential-file-ops.js";
import { getSeatCwdFault } from "../domain/cwd-resolution.js";
import { nodeCwdFs } from "./node-cwd-fs.js";
import type { HostEnvironment } from "../domain/host-environment.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import { CODEX_APP_SERVER_THREAD_SOURCES } from "../domain/provider/codex/codex-seat-socket-launch.js";
import { SqliteSeatRotationStore, rebindAndVerifyPaneIdentityOverSqlite } from "./sqlite-seat-attention-reconciler.js";
import type { CodexPeer, InPlaceRestartIo, InPlaceRestartStore, ProcessFacts } from "../domain/seat-restart-in-place.js";
import type { SessionName } from "../domain/session-name.js";
import { resolveSharedCodexHome } from "../domain/shared-codex-home.js";
import type { PersistedEvent, RigEvent } from "../domain/rig-event-types.js";
import { nodeCodexDbFiles, sqliteCodexThreadLogStore } from "./sqlite-codex-thread-log-store.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { nodeDarwinProcessFactsIo, readDarwinProcessFacts, type DarwinProcessFactsIo } from "./darwin-process-facts.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { systemClock } from "./system-clock.js";

const API_KEY_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const codexConfigOps = credentialFileOpsFrom(fs, () => (typeof process.getuid === "function" ? process.getuid() : -1));

export function createSqliteInPlaceRestartStore(
  db: BetterSqlite3.Database,
): InPlaceRestartStore {
  return {
    readResumeToken(sessionId) {
      const row = db
        .prepare<[string], { resume_token: string | null; resume_type: string | null }>("SELECT resume_token, resume_type FROM sessions WHERE id = ?")
        .get(sessionId);
      const token = row?.resume_token?.trim();
      return token && (row?.resume_type == null || row.resume_type === "codex_id") ? token : null;
    },
    listCodexPeers(excludeNodeId: NodeId): CodexPeer[] {
      const rows = db
        .prepare<[NodeId], { id: NodeId; logical_id: LogicalId; tmux_session: SessionName | null; tmux_pane: string | null }>(`
          SELECT n.id, n.logical_id, b.tmux_session, ${registeredPaneSql(db)} AS tmux_pane FROM nodes n
          LEFT JOIN bindings b ON b.node_id = n.id
          WHERE n.runtime = 'codex' AND n.id != ? ORDER BY n.logical_id`)
        .all(excludeNodeId);
      return rows.map((row) => ({
        id: row.id,
        logicalId: row.logical_id,
        tmuxSession: row.tmux_session,
        tmuxPane: row.tmux_pane,
      }));
    },
    persistEvent(event: RigEvent): PersistedEvent | null {
      return db.transaction(() => appendEventInTransaction(db, event))();
    },
    rebindAndVerifyPaneIdentity(input) {
      return rebindAndVerifyPaneIdentityOverSqlite({ ...input, rotationStore: new SqliteSeatRotationStore(db) });
    },
  };
}

/** workspaces-dsco / workspaces-6a84: which reader answers readProcess. Linux (and any platform but macOS) keeps the /proc reader; macOS reads KERN_PROCARGS2, proc_pidinfo, lsof, and proc_pidpath. */
export interface ProcessFactsPlatform {
  platform?: NodeJS.Platform;
  darwin?: DarwinProcessFactsIo;
}

export function defaultInPlaceRestartIo(
  host: Pick<HostEnvironment, "homeDir" | "accountHomeDir" | "environment">,
  resolveHomeDirByPid: ResolveHomeDirByPid,
  facts: ProcessFactsPlatform = {},
): InPlaceRestartIo {
  const platform = facts.platform ?? process.platform;
  return {
    readProcess(pid) {
      if (platform === "darwin") return readDarwinProcessFacts(pid, facts.darwin ?? nodeDarwinProcessFactsIo());
      try {
        const environ = fs.readFileSync(`/proc/${String(pid)}/environ`);
        const env: ProcessFacts["env"] = {};
        const apiKeyEnvNames: string[] = [];
        for (const entry of environ.toString("utf8").split("\0")) {
          const eq = entry.indexOf("=");
          if (eq <= 0) continue;
          const key = entry.slice(0, eq);
          if (key === "CODEX_HOME" || key === "HOME") env[key] = entry.slice(eq + 1);
          else if (API_KEY_NAMES.includes(key) && eq < entry.length - 1) apiKeyEnvNames.push(key);
        }
        const read = (link: string) => { try { return fs.readlinkSync(`/proc/${String(pid)}/${link}`); } catch { return null; } };
        return Promise.resolve({ cwd: read("cwd"), exe: read("exe"), env, apiKeyEnvNames: apiKeyEnvNames.sort() });
      } catch {
        return Promise.resolve(null);
      }
    },
    async readThreadId(pid, startedAt, codexHome, of = "tui") {
      return new CodexThreadIdResolver({
        host,
        codexHome,
        resolveHomeDirByPid,
        logStore: sqliteCodexThreadLogStore,
        clock: systemClock,
        monotonicClock: nodeMonotonicClock,
        ...(of === "app_server" ? { threadSources: CODEX_APP_SERVER_THREAD_SOURCES } : {}),
      }).resolve(pid, startedAt);
    },
    readCredentialStore(codexHome) {
      // workspaces-o9o.160: under the credential rule. A seat's config.toml may be OpenRig's link to the shared CODEX_HOME config
      // (SEAT_CREDENTIAL_LINKS codex-config, OF-183); any other link, another user's file, or one others can change is unreadable.
      const sharedHome = resolveSharedCodexHome(host.environment()["CODEX_HOME"], host.homeDir());
      const read = readCredentialFileWith(codexConfigOps, nodePath.join(codexHome, "config.toml"),
        seatCredentialLinkPolicy("codex-config", nodePath.join(sharedHome, "config.toml")));
      if (!read.ok) return read.problem === "missing" ? null : undefined;
      const text = read.content;
      for (const line of text.split("\n")) {
        if (/^\s*\[/.test(line)) break; // top-level keys only
        const match = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']*)["']/.exec(line);
        if (match) {
          const store = match[1];
          if (store === undefined) throw new Error("cli_auth_credentials_store match missing capture group");
          return store;
        }
      }
      return null;
    },
    statAuthFile(codexHome) {
      try { return { mtimeMs: fs.statSync(nodePath.join(codexHome, "auth.json")).mtimeMs }; } catch { return null; }
    },
    findRollout(codexHome, conversationId) {
      for (const dbPath of resolveCodexDbPaths("", "state", nodeCodexDbFiles, codexHome)) {
        try {
          const db = new Database(dbPath, { readonly: true });
          try {
            const row = db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(conversationId) as { rollout_path: string | null } | undefined;
            if (row?.rollout_path) return row.rollout_path;
          } finally { db.close(); }
        } catch { /* no native state in this file */ }
      }
      return null;
    },
    seatCwdFault: (cwd) => getSeatCwdFault(cwd, nodeCwdFs),
    // kox5 F1 re-review: the cause record is a socket seat's file, read and cleared by the socket-files adapter
    // (codexSocketRestartCauseIo), which the seat route wires in. Here, without it, there is no record.
    clearRestartCause: () => ({ cleared: true }),
    prepareRestartCause: () => ({ ok: false, reason: "adapter unavailable" }),
    readRestartCause: () => null,
    readRolloutTail(path) {
      const maxBytes = 4 * 1024 * 1024;
      try {
        const fd = fs.openSync(path, "r");
        try {
          const size = fs.fstatSync(fd).size;
          const start = Math.max(0, size - maxBytes);
          const buffer = Buffer.alloc(size - start);
          fs.readSync(fd, buffer, 0, buffer.length, start);
          const text = buffer.toString("utf8");
          return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
        } finally { fs.closeSync(fd); }
      } catch {
        return null;
      }
    },
  };
}

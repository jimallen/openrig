// Local-reading subprocess used by the TUI. Registry reads apply the same permission narrowing as other CLI commands.
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { ConfigStore } from "./config-store.js";
import { PathSafety, createNodeFileIo, readAllowedFile, FilePathSafetyError, instanceCredentialPaths, userLoginPaths, mergeProtectedPaths, TRANSCRIPTS_FOLDER } from "@openrig/daemon/local-reading";
import { setOff } from "@openrig/daemon/command-text";
import { DAEMON_STATE_POLICY, readOwnFile } from "@openrig/daemon/credential-file";
import { resolveLocalDaemonDbPath } from "./local-db-path.js";
import { getCompatibleOpenRigPath, getLegacyRiggedHome, getOpenRigHome } from "./openrig-compat.js";

export interface LocalRequest { op: "roots" | "list" | "read"; root?: string; path?: string }
/** One readable root or directory entry, or why it cannot be read locally. */
export interface LocalListingEntry { label: string | undefined; kind: string | undefined; source: string | undefined; root: string; path: string; error?: string }
/** The configured roots, or one directory's entries, as read from local configuration and disk. */
export interface LocalListing { source: string; readAt: string; entries: LocalListingEntry[] }
/** A local read: one allowed file's content, or a listing. */
export type LocalReading = ReturnType<typeof readAllowedFile> | LocalListing;

/** workspaces-70be review F001: a relative location means the folder `rig daemon start` was run from (daemon-lifecycle.ts rebases it
 *  there), which this reader cannot know. Resolving it here would protect a folder under the reader's own working directory and leave
 *  the daemon's readable, so every local read is refused instead, naming the key to set. */
function placed(key: string, value: string): string {
  if (path.isAbsolute(value)) return value;
  throw new Error(`Local reading refused: ${key} is the relative path "${value}", which names a folder under wherever the daemon was `
    + `started, so this reader cannot tell which files to protect. Set ${key} to an absolute path: ${setOff(`rig config set ${key} <path>`)}.`);
}

/** Claude homes can be outside any known state root; refuse both the requested name and a symlink's target name. */
function refuseClaudeLoginName(root: string, relative: string, resolved: string): void {
  const protectedNames = [".credentials.json", ".claude.json"];
  if ([relative, resolved].some((p) => protectedNames.includes(path.basename(p).toLowerCase()))) {
    throw new FilePathSafetyError("path_protected", "The path is a protected user login file and is not served.", { rootName: root, relativePath: relative });
  }
}

export function localRead(request: LocalRequest): LocalReading {
  const config = new ConfigStore().resolve();
  const io = createNodeFileIo();
  // workspaces-lxf5 R5: the instance's credential files and its database are refused here as by the daemon's file routes, so a root
  // that holds OPENRIG_HOME never puts a token on the TUI's screen. A launch record the credential rule refuses names no database; the
  // home's default database is refused either way. workspaces-70be: so are the pane transcripts, in the folder the daemon's store
  // writes to (transcripts.path, the value `rig daemon start` hands it) and the compatible state path it falls back to.
  const db = resolveLocalDaemonDbPath();
  const home = placed("OPENRIG_HOME", getOpenRigHome());
  // Only a trusted new launch record can anchor a relative configured path. Match
  // the recorded root against that anchor so a changed config cannot unprotect it.
  const recorded = readOwnFile(path.join(home, "daemon.json"), DAEMON_STATE_POLICY);
  let launch: { launchCwd?: unknown; resolvedDb?: unknown; transcriptsRoot?: unknown } = {};
  if (recorded.ok) {
    try { const parsed: unknown = JSON.parse(recorded.content); if (typeof parsed === "object" && parsed !== null) launch = parsed; } catch { /* malformed records cannot anchor a path */ }
  }
  const anchored = (key: string, value: string, actual: unknown): string => {
    if (path.isAbsolute(value)) return value;
    if (typeof launch.launchCwd === "string" && path.isAbsolute(launch.launchCwd)
      && typeof actual === "string" && path.isAbsolute(actual)
      && path.resolve(launch.launchCwd, value) === path.normalize(actual)) return actual;
    return placed(key, value);
  };
  const userHome = placed("HOME", os.homedir());
  const override = (key: string, fallback: string): string => {
    const value = process.env[key];
    return value === undefined ? fallback : placed(key, value);
  };
  const codexDefault = path.join(userHome, ".codex");
  const claudeDefault = path.join(userHome, ".claude");
  // An explicitly empty Pi override is not the same as an absent setting: do not silently lose it.
  if (process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"] !== undefined) placed("OPENRIG_PI_OPERATOR_LOGIN_DIR", process.env["OPENRIG_PI_OPERATOR_LOGIN_DIR"]);
  const piDir = config.pi.operatorLoginDir ? placed("pi.operator_login_dir", config.pi.operatorLoginDir) : null;
  const userPaths = userLoginPaths({ userHome,
    codexHomes: [override("CODEX_HOME", codexDefault), codexDefault],
    claudeHomes: [override("CLAUDE_CONFIG_DIR", claudeDefault), claudeDefault],
    piOperatorLoginDir: piDir,
    piRuntimeAgentDir: process.env["PI_CODING_AGENT_DIR"],
    xdgConfigHome: process.env["XDG_CONFIG_HOME"],
  });
  const userSafety = PathSafety.fromRaw(config.files.allowlist, io.reader, userPaths, {
    refusalMessage: "The path is a protected user login file and is not served.",
  });
  const safety = PathSafety.fromRaw(config.files.allowlist, io.reader, mergeProtectedPaths(userPaths, instanceCredentialPaths(home, {
    dbPath: !db.ok || db.path === ":memory:" ? null : anchored("db.path", db.path, launch.resolvedDb),
    transcriptsRoots: [
      ...(config.transcripts.path ? [anchored("transcripts.path", config.transcripts.path, launch.transcriptsRoot)] : []),
      placed("OPENRIG_HOME", getCompatibleOpenRigPath(TRANSCRIPTS_FOLDER)),
    ],
    // workspaces-70be N1: the list always refuses the legacy home's transcripts, as the daemon's does.
    legacyRiggedHome: getLegacyRiggedHome(),
  }), instanceCredentialPaths(home, {
    dbPath: typeof launch.resolvedDb === "string" && path.isAbsolute(launch.resolvedDb) ? launch.resolvedDb : null,
    transcriptsRoots: typeof launch.transcriptsRoot === "string" && path.isAbsolute(launch.transcriptsRoot) ? [launch.transcriptsRoot] : [],
    legacyRiggedHome: getLegacyRiggedHome(),
  })));
  const roots = safety.allowlist;
  if (request.op === "roots") {
    const targets: readonly [string, string, string][] = [
      ["Project intent", config.workspace.root ? path.join(config.workspace.root, "SPEC.md") : "", "file"],
      ["Specs", config.workspace.specsRoot, "directory"],
      ["Projects", config.workspace.projectsRoot, "directory"],
      ["Missions and slices", config.workspace.slicesRoot, "directory"],
    ];
    return { source: "local configuration and disk", readAt: new Date().toISOString(),
      entries: targets.map(([label, source, kind]) => {
        let canonical = source;
        try { canonical = fs.realpathSync(source); } catch { /* the selected read reports the actual error */ }
        const root = [...roots].sort((a, b) => b.canonicalPath.length - a.canonicalPath.length)
          .find((r) => canonical === r.canonicalPath || canonical.startsWith(r.canonicalPath + path.sep));
        return { label, kind, source, root: root?.name ?? "", path: root ? path.relative(root.canonicalPath, canonical) : "",
          ...(!source ? { error: "Source is not configured" } : !root ? { error: "Source is outside files.allowlist; no local read permitted" } : {}) };
      }),
    };
  }
  const { root: requestRoot, path: requestPath } = request;
  if (!requestRoot || typeof requestPath !== "string") throw new Error("root and path required");
  switch (request.op) {
    case "read": {
      const resolved = userSafety.resolveFile(requestRoot, requestPath);
      safety.resolveFile(requestRoot, requestPath);
      refuseClaudeLoginName(requestRoot, requestPath, resolved);
      return readAllowedFile(safety, io.reader, requestRoot, requestPath);
    }
    case "list": {
      userSafety.resolveDirectory(requestRoot, requestPath);
      const directory = safety.resolveDirectory(requestRoot, requestPath);
      // Browse one selected directory at a time; never scan the workspace at startup.
      return { source: directory, readAt: new Date().toISOString(),
        entries: fs.readdirSync(directory, { withFileTypes: true }).filter((e) => !e.name.startsWith("."))
          .map((entry) => {
            const relative = path.join(requestPath, entry.name);
            try {
              const resolved = userSafety.resolvePath(requestRoot, relative);
              safety.resolvePath(requestRoot, relative);
              refuseClaudeLoginName(requestRoot, relative, resolved);
              const stat = fs.statSync(resolved);
              return { label: entry.name, root: requestRoot, path: relative, source: resolved, kind: stat.isDirectory() ? "directory" : "file" };
            } catch (error) {
              return { label: entry.name, root: requestRoot, path: relative, source: path.join(directory, entry.name), kind: "file", error: error instanceof Error ? error.message : String(error) };
            }
          }).sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.label.localeCompare(b.label)),
      };
    }
    default:
      throw new Error("Unknown local read operation");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(localRead(JSON.parse(process.argv[2] ?? "{}") as LocalRequest))); }
  catch (error) { process.stdout.write(JSON.stringify({ error: error instanceof FilePathSafetyError ? error.code : "local_read_failed", message: error instanceof Error ? error.message : String(error) })); }
}

// Read-only subprocess used by the TUI. No daemon, cache, credentials or lifecycle effects.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigStore } from "./config-store.js";
import { PathSafety, createNodeFileIo, readAllowedFile, FilePathSafetyError, instanceCredentialPaths, TRANSCRIPTS_FOLDER } from "@openrig/daemon/local-reading";
import { setOff } from "@openrig/daemon/command-text";
import { resolveLocalDaemonDbPath } from "./local-db-path.js";
import { getCompatibleOpenRigPath, getLegacyRiggedHome, getOpenRigHome } from "./openrig-compat.js";

export interface LocalRequest { op: "roots" | "list" | "read"; root?: string; path?: string }

/** workspaces-70be review F001: a relative location means the folder `rig daemon start` was run from (daemon-lifecycle.ts rebases it
 *  there), which this reader cannot know. Resolving it here would protect a folder under the reader's own working directory and leave
 *  the daemon's readable, so every local read is refused instead, naming the key to set. */
function placed(key: string, value: string): string {
  if (path.isAbsolute(value)) return value;
  throw new Error(`Local reading refused: ${key} is the relative path "${value}", which names a folder under wherever the daemon was `
    + `started, so this reader cannot tell which files to protect. Set ${key} to an absolute path: ${setOff(`rig config set ${key} <path>`)}.`);
}

export function localRead(request: LocalRequest) {
  const config = new ConfigStore().resolve();
  const io = createNodeFileIo();
  // workspaces-lxf5 R5: the instance's credential files and its database are refused here as by the daemon's file routes, so a root
  // that holds OPENRIG_HOME never puts a token on the TUI's screen. A launch record the credential rule refuses names no database; the
  // home's default database is refused either way. workspaces-70be: so are the pane transcripts, in the folder the daemon's store
  // writes to (transcripts.path, the value `rig daemon start` hands it) and the compatible state path it falls back to.
  const db = resolveLocalDaemonDbPath();
  const home = placed("OPENRIG_HOME", getOpenRigHome());
  const safety = PathSafety.fromRaw(config.files.allowlist, io.reader, instanceCredentialPaths(home, {
    dbPath: !db.ok || db.path === ":memory:" ? null : placed("db.path", db.path),
    transcriptsRoots: [
      ...(config.transcripts.path ? [placed("transcripts.path", config.transcripts.path)] : []),
      placed("OPENRIG_HOME", getCompatibleOpenRigPath(TRANSCRIPTS_FOLDER)),
      // workspaces-70be N1: the legacy ~/.rigged/transcripts always, as the daemon does, whether or not the home has its own folder.
      path.join(getLegacyRiggedHome(), TRANSCRIPTS_FOLDER),
    ],
  }));
  const roots = safety.allowlist;
  if (request.op === "roots") {
    const targets = [
      ["Project intent", config.workspace.root ? path.join(config.workspace.root, "SPEC.md") : "", "file"],
      ["Specs", config.workspace.specsRoot, "directory"],
      ["Projects", config.workspace.projectsRoot, "directory"],
      ["Missions and slices", config.workspace.slicesRoot, "directory"],
    ];
    return { source: "local configuration and disk", readAt: new Date().toISOString(),
      entries: targets.map(([label, source, kind]) => {
        let canonical = source!;
        try { canonical = fs.realpathSync(source!); } catch { /* the selected read reports the actual error */ }
        const root = [...roots].sort((a, b) => b.canonicalPath.length - a.canonicalPath.length)
          .find((r) => canonical === r.canonicalPath || canonical.startsWith(r.canonicalPath + path.sep));
        return { label, kind, source, root: root?.name ?? "", path: root ? path.relative(root.canonicalPath, canonical) : "",
          ...(!source ? { error: "Source is not configured" } : !root ? { error: "Source is outside files.allowlist; no local read permitted" } : {}) };
      }),
    };
  }
  if (!request.root || typeof request.path !== "string") throw new Error("root and path required");
  if (request.op === "read") return readAllowedFile(safety, io.reader, request.root, request.path);
  if (request.op !== "list") throw new Error("Unknown local read operation");
  const directory = safety.resolveDirectory(request.root, request.path);
  // Browse one selected directory at a time; never scan the workspace at startup.
  return { source: directory, readAt: new Date().toISOString(),
    entries: fs.readdirSync(directory, { withFileTypes: true }).filter((e) => !e.name.startsWith("."))
      .map((entry) => {
        const relative = path.join(request.path!, entry.name);
        try {
          const resolved = safety.resolvePath(request.root!, relative);
          const stat = fs.statSync(resolved);
          return { label: entry.name, root: request.root!, path: relative, source: resolved, kind: stat.isDirectory() ? "directory" : "file" };
        } catch (error) {
          return { label: entry.name, root: request.root!, path: relative, source: path.join(directory, entry.name), kind: "file", error: error instanceof Error ? error.message : String(error) };
        }
      }).sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.label.localeCompare(b.label)),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(localRead(JSON.parse(process.argv[2] ?? "{}")))); }
  catch (error) { process.stdout.write(JSON.stringify({ error: error instanceof FilePathSafetyError ? error.code : "local_read_failed", message: error instanceof Error ? error.message : String(error) })); }
}

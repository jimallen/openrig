// The node:fs adapter of the PathJudgeIo port (workspaces-pocg.10.1, P3a): the file-system reads the Codex MCP trust judgement makes,
// plus the sandbox-writable temp roots it compares against. The domain (codex-mcp-servers.ts) names the port and holds the rules and
// imports no node:fs; the composition root builds one of these and passes it to every consumer. There is no installed global and no default.
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync, type Stats } from "node:fs";
import nodePath from "node:path";
import { nodeGuardedReadOps } from "./node-guarded-file-reader.js";
import { osRealPath } from "./os-real-path.js";
import type { PathJudgeIo } from "../domain/provider/codex/codex-mcp-servers.js";
import type { HostEnvironment } from "../domain/host-environment.js";
import { readResultOf } from "./node-file-io.js";

/** The roots a sandboxed seat may always write, as written (macOS links /tmp and /var into /private). The host's own temp directory is added to these. */
const FIXED_TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/** The fixed roots and the host's temp directory, as written and resolved. Named from the HostEnvironment, never from TMPDIR, TMP or TEMP. */
export function pathJudgeTempRoots(host: Pick<HostEnvironment, "tempDir"> | null): string[] {
  const roots = [...FIXED_TEMP_ROOTS, ...(host ? [host.tempDir()] : [])].filter(Boolean);
  const out: Set<string> = new Set();
  for (const r of roots) {
    out.add(nodePath.resolve(r));
    try { out.add(osRealPath(r)); } catch { /* absent on this host */ }
  }
  return [...out];
}

/** The port, with the node adapter's own status reads typed as fs.Stats (an fs.Stats is a PathStat). */
export type NodePathJudgeIo = Omit<PathJudgeIo, "lstat" | "stat"> & { lstat(p: string): Stats; stat(p: string): Stats };

/** The real file system as the path judge's reads. `host` names the temp directory beside the fixed roots (none: the fixed roots only). */
export function nodePathJudgeIo(host: Pick<HostEnvironment, "tempDir"> | null): NodePathJudgeIo {
  return {
    lstat: (p) => lstatSync(p),
    stat: (p) => statSync(p),
    realpath: (p) => osRealPath(p),
    resolve: (p) => readResultOf(() => osRealPath(p)),
    uid: () => (typeof process.getuid === "function" ? process.getuid() : undefined),
    platform: () => process.platform,
    tempRoots: () => pathJudgeTempRoots(host),
    exists: (p) => existsSync(p),
    isExecutable: (p) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } },
    readBytes: (p) => readFileSync(p),
    guardedRead: nodeGuardedReadOps,
  };
}

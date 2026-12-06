import path from "node:path";
import { parseSessionName } from "../../session-name.js";
import { shellQuote } from "../../shell-quote.js";

/** The existing pod state scope; malformed and legacy names do not invent a pod. */
export function codexQueueStateRoot(sessionName: string, sharedDocsRoot: string): string | undefined {
  const parsed = parseSessionName(sessionName.trim());
  if (parsed.kind !== "canonical") return undefined;
  const separator = parsed.member.indexOf("-");
  if (separator <= 0 || separator === parsed.member.length - 1) return undefined;
  const pod = parsed.member.slice(0, separator), member = parsed.member.slice(separator + 1);
  if (![pod, member, parsed.rig].every(s => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) return undefined;
  return path.join(sharedDocsRoot, "rigs", parsed.rig, "state", pod);
}

/**
 * The real path of an existing folder as the operating system opens it (a link followed before `..`). The composition root
 * supplies the shared resolver's (adapters/os-real-path.ts); it throws when the path cannot be resolved.
 */
export type OsLocator = (path: string) => string;

/** Narrow port creating missing writable workspace root directories. Wired to `nodeMkdirRecursive` at startup. */
export type DirCreator = (dir: string) => void;

/**
 * Only called for the derived team default. No permission/config files are written. Each root is judged at the folder the OS
 * opens for it, and that same resolved folder is what is granted, so the home guard and Codex's --add-dir name one folder
 * (workspaces-dnko: `link/..` was judged as the folder holding the link while the grant reached the folder above its target).
 */
export function prepareCodexTeamWorkspace(
  sessionName: string, workspaceRoot: string, sharedDocsRoot: string, home: string, osLocator: OsLocator, mkdirp: DirCreator,
): string[] {
  const roots = [workspaceRoot, codexQueueStateRoot(sessionName, sharedDocsRoot)].filter((p): p is string => !!p);
  const homePath = osLocator(home);
  return [...new Set(roots)].flatMap(root => {
    try {
      if (!path.isAbsolute(root)) throw new Error("workspace path must be absolute");
      // Codex cannot create missing ancestors outside its writable roots. Prepare exactly
      // the selected roots before it starts, including the previously missing pod state leaf.
      mkdirp(root);
      const resolved = osLocator(root);
      const relativeHome = path.relative(resolved, homePath);
      if (!relativeHome || (!relativeHome.startsWith(`..${path.sep}`) && relativeHome !== ".." && !path.isAbsolute(relativeHome))) {
        throw new Error("team default does not grant the home directory or its ancestors");
      }
      return [resolved];
    } catch (error) {
      console.warn(`[openrig] Codex team workspace not added (${root}): ${(error as Error).message}`);
      return [];
    }
  });
}

export type PrepareCodexTeamWorkspace = (sessionName: string) => string[];

/** The team workspace roots to grant. A failed optional scope preparation leaves the existing launch available, with a warning. */
export function codexTeamWorkspaceRoots(prepare: PrepareCodexTeamWorkspace | undefined, sessionName: string): string[] {
  if (!prepare) return [];
  try { return prepare(sessionName); }
  catch (error) {
    console.warn(`[openrig] Codex team workspace unavailable: ${(error as Error).message}`);
    return [];
  }
}

/** codexTeamWorkspaceRoots as ` --add-dir <root>` words. */
export function codexTeamWorkspaceArg(prepare: PrepareCodexTeamWorkspace | undefined, sessionName: string): string {
  return codexTeamWorkspaceRoots(prepare, sessionName).map(root => ` --add-dir ${shellQuote(root)}`).join("");
}

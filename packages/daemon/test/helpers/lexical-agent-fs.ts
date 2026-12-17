import { nodeGuardedReadOps } from "../../src/adapters/node-guarded-file-reader.js";
import type { AgentResolverFsOps, GuardedRigSpecFsOps } from "../../src/domain/agent-resolver.js";
import { must } from "./must.js";

/**
 * An in-memory (or plain node:fs) test filesystem typed as the guarded production one (OF-134).
 *
 * Production must spread `guardedAgentRefFsOps` (adapters/node-guarded-file-reader.ts); `GuardedRigSpecFsOps` requires its two
 * members so a construction that forgets them fails to compile. Test filesystems leave them out, and the resolver
 * then checks refs lexically and reads agent.yaml with `readFile`. This adds the two members with exactly that
 * behaviour, so nothing a test observes changes:
 *  - `realpath` returns the path unchanged, as the resolver does when `realpath` is absent (agent-resolver.ts
 *    `realpath ? realpath(p) : p`, agent-ref-guard.ts `realOrSame`);
 *  - `readPersonaFile` calls the returned object's own `readFile` at call time, as the resolver does when
 *    `readPersonaFile` is absent, so a test that later replaces `readFile` (or spies on it) sees the same calls;
 *  - `agentsReleaseRoot` (workspaces-o9o.53, required in production) names a folder that cannot exist, so an
 *    `agents-release:` ref in such a test reads as not found; no test that predates the scheme can observe it.
 * Members the filesystem already has are kept.
 */
export function lexicalAgentFs<T extends AgentResolverFsOps>(fs: T): T & GuardedRigSpecFsOps {
  const out = {
    ...fs,
    realpath: fs.realpath ? (path: string): string => must(fs.realpath?.(path)) : ((path: string): string => path),
    readPersonaFile: fs.readPersonaFile ? (path: string): string => must(fs.readPersonaFile?.(path)) : ((path: string): string => out.readFile(path)),
    agentsReleaseRoot: fs.agentsReleaseRoot ?? "/nonexistent-openrig-test-agents-release/current",
    guardedRead: nodeGuardedReadOps,
  };
  return out;
}

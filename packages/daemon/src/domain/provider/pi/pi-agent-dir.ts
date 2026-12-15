// workspaces-pocg.37 (F620): Pure domain confinement check for a Pi seat's agent directory below the Pi state root.
// Zero node:fs, zero fs.Stats, zero errno checks.
import nodePath from "node:path";

export type PiPathEntry =
  | { readonly kind: "directory" }
  | { readonly kind: "symlink" }
  | { readonly kind: "file"; readonly size: number }
  | { readonly kind: "other" }
  | { readonly kind: "absent" }
  | { readonly kind: "error"; readonly reason: string };

export type PiRealPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

export interface PiAgentDirProbe {
  entryAt(path: string): PiPathEntry;
  realPath(path: string): PiRealPathResult;
}

export interface AgentDirRefusalWording {
  noun: string;
  verb: string;
  symlinkTail: string;
}

export const MODEL_OVERRIDES_WORDING: AgentDirRefusalWording = {
  noun: "model_overrides",
  verb: "write",
  symlinkTail: "so the model_overrides this seat declares cannot be applied. Replace the link with a real directory, or remove model_overrides from the spec.",
};

/**
 * Pure domain decision for whether a Pi seat's agent directory can be trusted below `stateRoot`.
 * Each segment below `stateRoot` must be a real directory (never a symlink) and `realPath(agentDir)`
 * must equal `join(realPath(stateRoot), ...parts)`.
 */
export function piAgentDirRefusal(
  probe: PiAgentDirProbe,
  stateRoot: string,
  agentDir: string,
  what: AgentDirRefusalWording = MODEL_OVERRIDES_WORDING,
): string | null {
  const rel = nodePath.relative(stateRoot, agentDir);
  const parts = rel.split(nodePath.sep);
  if (rel === "" || rel.startsWith("..") || nodePath.isAbsolute(rel) || parts.some((part) => part === "" || part === "..")) {
    return `${agentDir} is not below the Pi state root ${stateRoot}; not writing ${what.noun}.`;
  }
  let walked = stateRoot;
  for (const part of parts) {
    walked = nodePath.join(walked, part);
    const entry = probe.entryAt(walked);
    if (entry.kind === "error") {
      return `cannot inspect ${walked}: ${entry.reason}; not writing ${what.noun}.`;
    }
    if (entry.kind === "absent") {
      return `cannot inspect ${walked}: missing; not writing ${what.noun}.`;
    }
    if (entry.kind === "symlink") {
      return `${walked} is a symlink; the runner never writes through a symlinked seat or agent directory, ${what.symlinkTail}`;
    }
    if (entry.kind !== "directory") {
      return `${walked} is not a directory; not writing ${what.noun}.`;
    }
  }
  const realAgent = probe.realPath(agentDir);
  if (!realAgent.ok) return `cannot resolve ${agentDir}: ${realAgent.reason}; not writing ${what.noun}.`;
  const realRoot = probe.realPath(stateRoot);
  if (!realRoot.ok) return `cannot resolve ${agentDir}: ${realRoot.reason}; not writing ${what.noun}.`;
  const expected = nodePath.join(realRoot.path, ...parts);
  if (realAgent.path !== expected) {
    return `${agentDir} resolves to ${realAgent.path}, not ${expected}; the runner will not ${what.verb} ${what.noun} through it.`;
  }
  return null;
}

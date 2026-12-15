// workspaces-dlno.5 F1: rig-declared explicit skill source directories (`skill_sources` in rig.yaml).
//
// Resolved against `rig.yaml`'s realpath at preflight/launch/resume time (zero DB column or migration),
// using the same `specTreeRoot` confinement as `agent_ref: local:...` and the same `readTrustedSeatSpec`
// trust boundary as `relaunch_checks` / `set-mcp` / `apply-spec`.
//
// Why `pi.skills` is not reused: `domain/provider/pi/pi-skills.ts` enforces Pi 1.8.0's native
// `!glob`/`+path`/`-path` override grammar (explicitly rejecting plain directory paths) and persists
// in `nodes.pi_skills`. `skill_sources` is runtime-agnostic and declares skill source directories
// owned by the rig (e.g. `["../../skills"]` in `rigs/jims-team/rig.yaml` -> `<release>/skills/`).
import nodePath from "node:path";
import { specTreeRoot } from "./agent-ref-guard.js";
import { isInside, realOrSame } from "./confined-ref.js";
import type { LogicalId } from "./logical-id.js";
import { validateAgyExplicitSkillSource, type AgyExplicitSkillSource, type PathJudgeIo } from "./provider/ports.js";
import { readTrustedSeatSpec } from "./seat-mcp-servers.js";
import type { SpecHostSelector } from "./rigspec-host-overlay.js";

export const MAX_RIG_SKILL_SOURCES = 32;
export const MAX_RIG_SKILL_SOURCE_BYTES = 1024;

function holdsControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit <= 0x1f || unit === 0x7f) return true;
  }
  return false;
}

function isAbsoluteSkillSourceEntry(entry: string): boolean {
  return nodePath.isAbsolute(entry)
    || entry.startsWith("/")
    || entry.startsWith("\\")
    || /^[A-Za-z]:[\\/]/.test(entry);
}

/**
 * True for an error `rigSkillSourcesErrors` produced: each one names the field first (`skill_sources:` or `skill_sources[<i>]:`),
 * and `RigSpecSchema.validate` forwards them unchanged. Judged on the schema's error list, never on a wrapper's wording.
 */
export function isRigSkillSourcesError(error: string): boolean {
  return error.startsWith("skill_sources:") || /^skill_sources\[\d+\]:/.test(error);
}

/** Validate top-level `skill_sources` in rig.yaml (empty array = valid; relative paths only — absolute paths refused). */
export function rigSkillSourcesErrors(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    return ["skill_sources: must be an array of directory paths"];
  }
  if (raw.length > MAX_RIG_SKILL_SOURCES) {
    return [`skill_sources: at most ${String(MAX_RIG_SKILL_SOURCES)} entries are allowed`];
  }
  const errors: string[] = [];
  const seen: Set<string> = new Set();
  const items: readonly unknown[] = raw;
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    if (typeof entry !== "string") {
      errors.push(`skill_sources[${String(i)}]: must be a non-empty string`);
      continue;
    }
    if (entry.length === 0 || entry.trim().length === 0) {
      errors.push(`skill_sources[${String(i)}]: must be a non-empty string`);
      continue;
    }
    if (entry !== entry.trim()) {
      errors.push(`skill_sources[${String(i)}]: must not have leading or trailing whitespace`);
      continue;
    }
    if (holdsControlCharacter(entry)) {
      errors.push(`skill_sources[${String(i)}]: must not contain control characters`);
      continue;
    }
    if (new TextEncoder().encode(entry).length > MAX_RIG_SKILL_SOURCE_BYTES) {
      errors.push(`skill_sources[${String(i)}]: must be at most ${String(MAX_RIG_SKILL_SOURCE_BYTES)} bytes`);
      continue;
    }
    if (isAbsoluteSkillSourceEntry(entry)) {
      errors.push(`skill_sources[${String(i)}]: must be a relative path confined to the spec tree (absolute paths are refused)`);
      continue;
    }
    if (seen.has(entry)) {
      errors.push(`skill_sources[${String(i)}]: duplicate entry ${JSON.stringify(entry)}`);
      continue;
    }
    seen.add(entry);
  }
  return errors;
}

/** Normalize validated `skill_sources` from raw rig.yaml object, or undefined when absent/empty. */
export function normalizeRigSkillSources(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out.length > 0 ? out : undefined;
}

export interface RigSkillSourceFs {
  exists(path: string): boolean;
  realpath?(path: string): string;
}

export type RigSkillSourcesResolution =
  | { ok: true; sources: readonly AgyExplicitSkillSource[]; warning?: string }
  | { ok: false; error: string };

/**
 * Resolve declared `skill_sources` entries against `realSpecDir` (`path.dirname(realpath(rig.yaml))`).
 * Every entry MUST be a relative path (such as `../../skills` in `rigs/jims-team/rig.yaml`); absolute paths
 * are refused outright (workspaces-dlno.5 F1a). Relative paths are confined inside `specTreeRoot`
 * (the nearest ancestor with both `agents/` and `rigs/` children, else `realSpecDir`) — identical to
 * `agent_ref: local:...` in `domain/agent-ref-guard.ts`. Both lexical and realpath targets must stay inside.
 */
export function resolveRigSkillSourceDirs(
  declared: readonly string[],
  realSpecDir: string,
  fs: RigSkillSourceFs,
): { ok: true; sources: AgyExplicitSkillSource[] } | { ok: false; error: string } {
  const realBase = realOrSame(fs, nodePath.resolve(realSpecDir));
  const confinementRoot = specTreeRoot(fs, realBase) ?? realBase;
  const sources: AgyExplicitSkillSource[] = [];
  const seenRoots: Set<string> = new Set();

  for (const entry of declared) {
    if (typeof entry !== "string" || entry.trim().length === 0 || entry !== entry.trim() || holdsControlCharacter(entry)) {
      return { ok: false, error: `Refused: rig skill_sources entry ${JSON.stringify(entry)} is invalid` };
    }
    if (isAbsoluteSkillSourceEntry(entry)) {
      return {
        ok: false,
        error: `Refused: rig skill_sources entry ${JSON.stringify(entry)} must be a relative path confined to the spec tree (absolute paths are refused)`,
      };
    }
    const lexical = nodePath.resolve(realBase, entry);
    const target = realOrSame(fs, lexical);
    if (!isInside(confinementRoot, lexical) || !isInside(confinementRoot, target)) {
      return {
        ok: false,
        error: `Refused: rig skill_sources entry ${JSON.stringify(entry)} resolves to "${target}", outside spec tree root "${confinementRoot}"`,
      };
    }
    const check = validateAgyExplicitSkillSource({ sourceRoot: target });
    if (!check.ok) return check;
    if (!seenRoots.has(target)) {
      seenRoots.add(target);
      sources.push({ sourceRoot: target });
    }
  }

  return { ok: true, sources };
}

function mergeSkillSources(
  rigSources: readonly AgyExplicitSkillSource[],
  envSources?: readonly AgyExplicitSkillSource[],
): AgyExplicitSkillSource[] {
  const out: AgyExplicitSkillSource[] = [];
  const seen: Set<string> = new Set();
  for (const src of [...rigSources, ...(envSources ?? [])]) {
    if (seen.has(src.sourceRoot)) continue;
    seen.add(src.sourceRoot);
    out.push(src);
  }
  return out;
}

/**
 * Resolve a seat's explicit agy skill sources from its rig's recorded `spec_source` (via `readTrustedSeatSpec`)
 * plus any additive `envSources` (`OPENRIG_AGY_SKILL_SOURCES`).
 *
 * - Unrecorded `spec_source` or absent `skill_sources`: returns `envSources` only ("unset keeps today").
 * - Untrusted or unreadable `spec_source`: never loads skills from the untrusted spec; returns `envSources`
 *   with a named warning (mirrors `seatRelaunchSettings` in `seat-lifecycle-service.ts`).
 * - Trusted `spec_source` with a `skill_sources` escape or invalid entry: fails closed (`{ ok: false, error }`).
 */
export function resolveSeatRigSkillSources(input: {
  specSource: string | null;
  rigName: string;
  node: { logicalId: LogicalId; cwd: string | null };
  trustedSpecRoots: string[];
  io: PathJudgeIo;
  recordedExactDepthRoot: () => string;
  runningInstall?: () => string | null;
  hostSelector?: SpecHostSelector;
  envSources?: readonly AgyExplicitSkillSource[];
  readSpec?: typeof readTrustedSeatSpec;
}): RigSkillSourcesResolution {
  const envSources = input.envSources ?? [];
  if (!input.specSource) {
    return { ok: true, sources: mergeSkillSources([], envSources) };
  }
  const read = (input.readSpec ?? readTrustedSeatSpec)({
    specSource: input.specSource,
    rigName: input.rigName,
    node: input.node,
    purpose: "rig skill_sources",
    surgeMembers: true,
    trustedSpecRoots: input.trustedSpecRoots,
    io: input.io,
    recordedExactDepthRoot: input.recordedExactDepthRoot,
    ...(input.runningInstall ? { runningInstall: input.runningInstall } : {}),
    ...(input.hostSelector ? { hostSelector: input.hostSelector } : {}),
  });
  if (!read.ok) {
    if (read.kind === "unrecorded") {
      return { ok: true, sources: mergeSkillSources([], envSources) };
    }
    if (read.kind === "invalid_skill_sources" || read.kind === "file_invalid_skill_sources") {
      return { ok: false, error: `Refused: ${read.message}` };
    }
    return {
      ok: true,
      sources: mergeSkillSources([], envSources),
      warning: `Rig skill_sources could not be read: ${read.message}`,
    };
  }
  const declared = read.spec.skillSources;
  if (!declared || declared.length === 0) {
    return { ok: true, sources: mergeSkillSources([], envSources) };
  }
  const specFs: RigSkillSourceFs = {
    exists: (p) => {
      try {
        input.io.realpath(p);
        return true;
      } catch {
        return false;
      }
    },
    realpath: (p) => input.io.realpath(p),
  };
  const resolved = resolveRigSkillSourceDirs(declared, nodePath.dirname(read.specPath), specFs);
  if (!resolved.ok) return resolved;
  return { ok: true, sources: mergeSkillSources(resolved.sources, envSources) };
}

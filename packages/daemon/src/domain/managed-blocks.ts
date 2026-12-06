import nodePath from "node:path";
import { excludeNewGeneratedFiles, type GeneratedFileHygieneFiles } from "./generated-file-hygiene.js";

const NO_DISK_HYGIENE_FILES: GeneratedFileHygieneFiles = {
  exists: () => false,
  realpathNative: (filePath) => filePath,
  lstat: () => ({ isFile: () => false }),
  stat: () => ({ isFile: () => false }),
  mkdir: () => {},
  readBytes: () => Buffer.alloc(0),
  appendText: () => {},
};
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "./workspace-repository.js";

// Pre-release: projection markers that land in user-managed files
// (CLAUDE.md / AGENTS.md) carry the canonical product name. New writes
// emit the OpenRig form; legacy "RIGGED" markers from prior installs
// are still recognized by stripManagedBlocks below for clean uninstall.
export const MANAGED_BLOCK_START = (id: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: ${id} -->`;
export const MANAGED_BLOCK_END = (id: string) => `<!-- END OpenRig MANAGED BLOCK: ${id} -->`;
const LEGACY_BLOCK_START = (id: string) => `<!-- BEGIN RIGGED MANAGED BLOCK: ${id} -->`;

// #25 — the file a rig's Claude Code seats receive managed blocks in
// (`managed_blocks: { claude-code: <file> }`). This is the set supported in
// this release, not every file Claude Code can load.
export const CLAUDE_MANAGED_BLOCK_FILES = ["CLAUDE.md", "CLAUDE.local.md"] as const;
export type ClaudeManagedBlockFile = (typeof CLAUDE_MANAGED_BLOCK_FILES)[number];
export const DEFAULT_CLAUDE_MANAGED_BLOCK_FILE: ClaudeManagedBlockFile = "CLAUDE.md";

// #64 — where a rig's Codex / Pi seats receive managed blocks (`managed_blocks: { codex: seat_home, pi: seat_home }`).
// `seat_home` writes into the seat's isolated home (`CODEX_HOME/AGENTS.md` or `PI_CODING_AGENT_DIR/AGENTS.md`),
// keeping any tracked repository `AGENTS.md` completely untouched and isolating roles on shared cwds.
export const AGENTS_MANAGED_BLOCK_DESTINATIONS = ["AGENTS.md", "seat_home"] as const;
export type AgentsManagedBlockDestination = (typeof AGENTS_MANAGED_BLOCK_DESTINATIONS)[number];
export const DEFAULT_AGENTS_MANAGED_BLOCK_DESTINATION: AgentsManagedBlockDestination = "AGENTS.md";

export interface RigManagedBlocks {
  "claude-code"?: ClaudeManagedBlockFile;
  codex?: AgentsManagedBlockDestination;
  pi?: AgentsManagedBlockDestination;
}
const LEGACY_BLOCK_END = (id: string) => `<!-- END RIGGED MANAGED BLOCK: ${id} -->`;

export interface ManagedBlockMergeFsOps {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  mkdirp?(path: string): void;
}

export interface ManagedBlockCleanupFsOps extends ManagedBlockMergeFsOps {
  deleteFile(path: string): void;
}

export type MergeManagedBlockOptions = {
  replaceBlockIds?: string[];
  warnings?: string[];
} & (
  | {
      /** The workspace repository the generated-file hygiene asks git through when a new file is written to disk. */
      repository: WorkspaceRepository;
      /** Filesystem port for generated-file Git exclusion hygiene (production adapters pass nodeGeneratedFileHygieneFiles). */
      hygieneFiles: GeneratedFileHygieneFiles;
    }
  | {
      repository?: undefined;
      hygieneFiles?: undefined;
    }
);

export function mergeManagedBlock(
  fs: ManagedBlockMergeFsOps,
  targetPath: string,
  blockId: string,
  content: string,
  options?: MergeManagedBlockOptions,
): void {
  const begin = MANAGED_BLOCK_START(blockId);
  const end = MANAGED_BLOCK_END(blockId);
  const block = `${begin}\n${content}\n${end}`;

  if (!fs.exists(targetPath)) {
    fs.mkdirp?.(nodePath.dirname(targetPath));
    fs.writeFile(targetPath, block);
    const warnings = excludeNewGeneratedFiles(
      options?.repository ?? UNAVAILABLE_WORKSPACE_REPOSITORY,
      nodePath.dirname(targetPath),
      [targetPath],
      options?.hygieneFiles ?? NO_DISK_HYGIENE_FILES,
    );
    options?.warnings?.push(...warnings);
    return;
  }

  const existing = fs.readFile(targetPath);
  const allReplaceIds = Array.from(new Set([blockId, ...(options?.replaceBlockIds ?? [])]));
  const replaceableIds = allReplaceIds.filter((id) => {
    const candidateBegin = MANAGED_BLOCK_START(id);
    const candidateEnd = MANAGED_BLOCK_END(id);
    const legacyBegin = LEGACY_BLOCK_START(id);
    const legacyEnd = LEGACY_BLOCK_END(id);
    return (
      (existing.includes(candidateBegin) && existing.includes(candidateEnd)) ||
      (existing.includes(legacyBegin) && existing.includes(legacyEnd))
    );
  });

  if (replaceableIds.length > 0) {
    let updated = existing;
    for (const id of replaceableIds) {
      const candidateBegin = MANAGED_BLOCK_START(id);
      const candidateEnd = MANAGED_BLOCK_END(id);
      const regex = new RegExp(`${escapeRegex(candidateBegin)}[\\s\\S]*?${escapeRegex(candidateEnd)}`, "g");
      // A replacer function inserts the block literally; a replacement string
      // would expand `$$`, `$&`, `` $` `` and `$'` in the authored content.
      const replacement = id === blockId ? block : "";
      updated = updated.replace(regex, () => replacement);
      // Legacy marker variant from prior installs — replace with the
      // OpenRig form (or strip when not the active block id).
      const legacyBegin = LEGACY_BLOCK_START(id);
      const legacyEnd = LEGACY_BLOCK_END(id);
      const legacyRegex = new RegExp(`${escapeRegex(legacyBegin)}[\\s\\S]*?${escapeRegex(legacyEnd)}`, "g");
      updated = updated.replace(legacyRegex, () => replacement);
    }
    if (!updated.includes(begin) || !updated.includes(end)) {
      updated = `${updated.trim()}\n\n${block}`.trim();
    }
    fs.writeFile(targetPath, `${updated}\n`);
    return;
  }

  fs.writeFile(targetPath, `${existing}\n\n${block}`);
}

export function removeManagedBlocksFromFile(fs: ManagedBlockCleanupFsOps, targetPath: string): boolean {
  if (!fs.exists(targetPath)) {
    return false;
  }

  const original = fs.readFile(targetPath);
  const cleaned = stripManagedBlocks(original);
  if (cleaned.length === 0) {
    fs.deleteFile(targetPath);
    return true;
  }

  if (cleaned !== original.trim()) {
    fs.writeFile(targetPath, `${cleaned}\n`);
    return true;
  }

  return false;
}

const OPENRIG_MANAGED_BLOCK_PATTERN = /(?:\n|^)\s*<!-- BEGIN OpenRig MANAGED BLOCK: [\s\S]*?<!-- END OpenRig MANAGED BLOCK: [^>]+ -->\s*(?=\n|$)/g;
const LEGACY_MANAGED_BLOCK_PATTERN = /(?:\n|^)\s*<!-- BEGIN RIGGED MANAGED BLOCK: [\s\S]*?<!-- END RIGGED MANAGED BLOCK: [^>]+ -->\s*(?=\n|$)/g;
const MANAGED_BLOCK_HEADER_PATTERN = /<!-- BEGIN (?:OpenRig|RIGGED) MANAGED BLOCK: ([^>]+?) -->/g;

/** True when `content` holds at least one complete OpenRig or legacy RIGGED managed block. */
export function hasManagedBlocks(content: string): boolean {
  OPENRIG_MANAGED_BLOCK_PATTERN.lastIndex = 0;
  if (OPENRIG_MANAGED_BLOCK_PATTERN.test(content)) return true;
  LEGACY_MANAGED_BLOCK_PATTERN.lastIndex = 0;
  return LEGACY_MANAGED_BLOCK_PATTERN.test(content);
}

/** True when a managed block ID names a rig culture overlay (never `CULTURE-default.md` or unrelated `*-culture.md`). */
export function isRigCultureBlockId(blockId: string): boolean {
  return /(?:^|[/\\:])culture\.md$/i.test(blockId.trim());
}

/** Complete rig culture overlay block IDs in `content` other than `activeBlockId`. */
export function staleCultureBlockIds(content: string, activeBlockId: string): string[] {
  const stale = new Set<string>();
  for (const match of content.matchAll(MANAGED_BLOCK_HEADER_PATTERN)) {
    const id = match[1]?.trim();
    if (!id || id === activeBlockId || !isRigCultureBlockId(id)) continue;
    const hasOpenRigPair = content.includes(MANAGED_BLOCK_START(id)) && content.includes(MANAGED_BLOCK_END(id));
    const hasLegacyPair = content.includes(LEGACY_BLOCK_START(id)) && content.includes(LEGACY_BLOCK_END(id));
    if (hasOpenRigPair || hasLegacyPair) stale.add(id);
  }
  return [...stale];
}

export interface ActiveCwdGuidanceReadPort<TRigId = string> {
  listRigs(): ReadonlyArray<{ id: TRigId }>;
  getRig(rigId: TRigId): { nodes: ReadonlyArray<{ runtime?: string | null; cwd?: string | null }> } | null;
  getRigManagedBlockDestination(rigId: TRigId, runtime: "codex" | "pi"): AgentsManagedBlockDestination | null;
}

/** True when any active non-agy seat (Codex/Pi on legacy `AGENTS.md` destination, or Stub)
 *  actively owns `cwdAgentsPath`, so an `agy` seat sharing that cwd must not strip it. */
export function isCwdAgentsSharedByOtherRuntime<TRigId>(
  rigs: ActiveCwdGuidanceReadPort<TRigId>,
  cwdAgentsPath: string,
): boolean {
  const target = nodePath.resolve(cwdAgentsPath);
  for (const rig of rigs.listRigs()) {
    const full = rigs.getRig(rig.id);
    if (!full) continue;
    for (const node of full.nodes) {
      if (!node.cwd) continue;
      if (node.runtime === "codex" || node.runtime === "pi") {
        if (rigs.getRigManagedBlockDestination(rig.id, node.runtime) === "seat_home") continue;
      } else if (node.runtime !== "stub") {
        continue;
      }
      if (nodePath.resolve(node.cwd, "AGENTS.md") === target) return true;
    }
  }
  return false;
}

export function stripManagedBlocks(content: string): string {
  // Recognize both the OpenRig form (current writes) and the legacy
  // RIGGED form (existing user files written by prior installs) so
  // uninstall + cleanup paths handle both transitional states.
  return content
    .replace(OPENRIG_MANAGED_BLOCK_PATTERN, "\n")
    .replace(LEGACY_MANAGED_BLOCK_PATTERN, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

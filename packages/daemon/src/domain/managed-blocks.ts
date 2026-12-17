import nodePath from "node:path";
import { excludeNewGeneratedFiles, type GeneratedFileHygieneFiles } from "./generated-file-hygiene.js";

const NO_DISK_HYGIENE_FILES: GeneratedFileHygieneFiles = {
  exists: () => false,
  realpathNative: (filePath) => filePath,
  lstat: () => ({ isFile: () => false }),
  stat: () => ({ isFile: () => false }),
  mkdir: (): void => undefined,
  readBytes: () => Buffer.alloc(0),
  appendText: (): void => undefined,
};
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "./workspace-repository.js";

// Pre-release: projection markers that land in user-managed files
// (CLAUDE.md / AGENTS.md) carry the canonical product name. New writes
// emit the OpenRig form; legacy "RIGGED" markers from prior installs
// are still recognized by stripManagedBlocks below for clean uninstall.
export const MANAGED_BLOCK_START = (id: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: ${id} -->`;
export const MANAGED_BLOCK_END = (id: string) => `<!-- END OpenRig MANAGED BLOCK: ${id} -->`;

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
  const staleCultureIds = isRigCultureBlockId(blockId)
    ? staleCultureBlockIds(existing, blockId)
    : [];
  const replaceSet = new Set([blockId, ...(options?.replaceBlockIds ?? []), ...staleCultureIds]);
  const { blocks } = parseManagedBlockSpans(existing);
  const matched = blocks.filter((span) => replaceSet.has(span.id));

  const firstMatched = matched[0];
  if (firstMatched) {
    // Prefer updating an existing active block in place; when upgrading from a stale id
    // (e.g. CULTURE.md -> /path/to/CULTURE.md or using-openrig.md -> openrig-start.md),
    // replace the first matched block in place and cleanly excise every other stale/duplicate span
    // so non-culture blocks and user text remain byte-identical.
    const keepSpan = matched.find((span) => span.id === blockId) ?? firstMatched;
    let out = "";
    let cursor = 0;

    for (const span of matched) {
      out += existing.slice(cursor, span.start);
      if (span === keepSpan) {
        const eol = span.end >= 2 && existing[span.end - 2] === "\r" && existing[span.end - 1] === "\n"
          ? "\r\n"
          : span.end > span.start && existing[span.end - 1] === "\n"
            ? "\n"
            : "";
        out += `${block}${eol}`;
        cursor = span.end;
      } else {
        let nextCursor = span.end;
        const sepAfter = lineBreakLengthAt(existing, nextCursor);
        if (sepAfter > 0) {
          nextCursor += sepAfter;
        } else if (nextCursor === existing.length) {
          if (out.endsWith("\r\n\r\n")) {
            out = out.slice(0, -2);
          } else if (out.endsWith("\n\n")) {
            out = out.slice(0, -1);
          }
        }
        cursor = nextCursor;
      }
    }
    out += existing.slice(cursor);
    fs.writeFile(targetPath, out.endsWith("\n") ? out : `${out}\n`);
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

const STANDALONE_MARKER_LINE_PATTERN = /^[ \t]*<!-- (BEGIN|END) (OpenRig|RIGGED) MANAGED BLOCK: ([^\r\n>]+?) -->[ \t]*$/;
const ANY_MARKER_PREFIX_PATTERN = /<!-- (BEGIN|END) (OpenRig|RIGGED) MANAGED BLOCK:/;

export type ManagedBlockPrefix = "OpenRig" | "RIGGED";

interface ManagedBlockSpan {
  prefix: ManagedBlockPrefix;
  id: string;
  start: number;
  end: number;
}

interface ManagedBlockParseDefect {
  reason: "unbalanced_markers" | "mismatched_markers";
  detail: string;
}

interface ParsedManagedBlocks {
  blocks: ManagedBlockSpan[];
  defect: ManagedBlockParseDefect | null;
}

/**
 * Exact line-based marker-pair scanner for OpenRig / legacy RIGGED managed blocks.
 * Pairs only standalone matching `(prefix, id)` BEGIN/END marker lines with no intervening BEGIN.
 * Any nested BEGIN, orphan END, unclosed BEGIN, truncated marker, marker sharing a line with
 * non-whitespace user text, or ID/prefix mismatch is recorded as a defect so callers refuse
 * destructive stripping without touching user bytes.
 */
function parseManagedBlockSpans(content: string, onlyPrefix?: ManagedBlockPrefix): ParsedManagedBlocks {
  const blocks: ManagedBlockSpan[] = [];
  let defect: ManagedBlockParseDefect | null = null;
  let open: { prefix: ManagedBlockPrefix; id: string; start: number } | null = null;

  let offset = 0;
  while (offset < content.length) {
    const nlIdx = content.indexOf("\n", offset);
    const rawLineEnd = nlIdx === -1 ? content.length : nlIdx;
    const lineEndNoCr = rawLineEnd > offset && content[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
    const line = content.slice(offset, lineEndNoCr);
    const nextOffset = nlIdx === -1 ? content.length : nlIdx + 1;

    const exact = STANDALONE_MARKER_LINE_PATTERN.exec(line);
    if (exact) {
      const rawId = exact[3];
      if (rawId === undefined) {
        throw new Error("Standalone managed-block marker matched without block id capture group");
      }
      const kind: "BEGIN" | "END" = exact[1] === "BEGIN" ? "BEGIN" : "END";
      const prefix: ManagedBlockPrefix = exact[2] === "OpenRig" ? "OpenRig" : "RIGGED";
      const id = rawId.trim();
      if (!onlyPrefix || prefix === onlyPrefix) {
        if (kind === "BEGIN") {
          if (open !== null) {
            defect ??= {
              reason: "unbalanced_markers",
              detail: `nested BEGIN for "${id}" before closing "${open.id}"`,
            };
          }
          open = { prefix, id, start: offset };
        } else if (open === null) {
          defect ??= {
            reason: "unbalanced_markers",
            detail: `unmatched END marker for "${id}"`,
          };
        } else if (open.prefix !== prefix || open.id !== id) {
          defect ??= {
            reason: "mismatched_markers",
            detail: `BEGIN "${open.prefix}:${open.id}" closed by END "${prefix}:${id}"`,
          };
          open = null;
        } else {
          blocks.push({ prefix, id, start: open.start, end: nextOffset });
          open = null;
        }
      }
    } else {
      const partial = ANY_MARKER_PREFIX_PATTERN.exec(line);
      if (partial) {
        const kind: "BEGIN" | "END" = partial[1] === "BEGIN" ? "BEGIN" : "END";
        const prefix: ManagedBlockPrefix = partial[2] === "OpenRig" ? "OpenRig" : "RIGGED";
        if (!onlyPrefix || prefix === onlyPrefix) {
          defect ??= {
            reason: "unbalanced_markers",
            detail: `malformed ${prefix} ${kind} marker line`,
          };
        }
      }
    }

    offset = nextOffset;
  }

  if (open !== null) {
    defect ??= {
      reason: "unbalanced_markers",
      detail: `unclosed BEGIN marker for "${open.id}"`,
    };
  }

  return { blocks, defect };
}

export type StripManagedBlocksResult =
  | { ok: true; content: string; strippedCount: number }
  | { ok: false; reason: "unbalanced_markers" | "mismatched_markers"; detail: string; content: string; strippedCount: 0 };

function lineBreakLengthAt(content: string, index: number): number {
  if (content[index] === "\r" && content[index + 1] === "\n") return 2;
  if (content[index] === "\n") return 1;
  return 0;
}

/**
 * Excise only matched OpenRig / legacy RIGGED managed-block spans from `content`,
 * preserving every byte before, between, and after the spans verbatim.
 * On unbalanced, malformed, or mismatched markers, changes nothing and reports the defect.
 */
export function stripManagedBlocksChecked(
  content: string,
  opts?: { prefix?: ManagedBlockPrefix },
): StripManagedBlocksResult {
  const parsed = parseManagedBlockSpans(content, opts?.prefix);
  if (parsed.defect !== null) {
    return {
      ok: false,
      reason: parsed.defect.reason,
      detail: parsed.defect.detail,
      content,
      strippedCount: 0,
    };
  }
  if (parsed.blocks.length === 0) {
    return { ok: true, content, strippedCount: 0 };
  }

  let out = "";
  let cursor = 0;

  for (const span of parsed.blocks) {
    out += content.slice(cursor, span.start);
    let nextCursor = span.end;
    const sepAfter = lineBreakLengthAt(content, nextCursor);
    if (sepAfter > 0) {
      nextCursor += sepAfter;
    } else if (nextCursor === content.length) {
      // Block sat at EOF: trim at most one blank separator line immediately preceding it,
      // without touching any extra blank lines or spaces inside user text.
      if (out.endsWith("\r\n\r\n")) {
        out = out.slice(0, -2);
      } else if (out.endsWith("\n\n")) {
        out = out.slice(0, -1);
      }
    }
    cursor = nextCursor;
  }

  out += content.slice(cursor);
  return { ok: true, content: out, strippedCount: parsed.blocks.length };
}

/** True when `content` holds at least one well-formed OpenRig or legacy RIGGED managed block
 *  and no unbalanced or mismatched managed-block markers. */
export function hasManagedBlocks(content: string): boolean {
  const parsed = stripManagedBlocksChecked(content);
  return parsed.ok && parsed.strippedCount > 0;
}

/** True when a managed block ID names a rig culture overlay (never `CULTURE-default.md` or unrelated `*-culture.md`). */
export function isRigCultureBlockId(blockId: string): boolean {
  return /(?:^|[/\\:])culture\.md$/i.test(blockId.trim());
}

/** Complete rig culture overlay block IDs in `content` other than `activeBlockId`. */
export function staleCultureBlockIds(content: string, activeBlockId: string): string[] {
  const stale: Set<string> = new Set();
  const { blocks } = parseManagedBlockSpans(content);
  for (const block of blocks) {
    if (!block.id || block.id === activeBlockId || !isRigCultureBlockId(block.id)) continue;
    stale.add(block.id);
  }
  return [...stale];
}

export type ManagedBlockGitTrackingPort = Pick<WorkspaceRepository, "topLevel" | "ignoresCase" | "workTreeFiles">;

/**
 * Pure domain check over `WorkspaceRepository`:
 * - `true` when `targetPath` is tracked by git;
 * - `false` when `targetPath` is proven untracked (outside any git repo, or untracked/ignored in the repo);
 * - `null` when git could not answer (callers fail closed and leave the file untouched).
 */
export function isWorkspaceFileGitTracked(
  repository: ManagedBlockGitTrackingPort,
  targetPath: string,
): boolean | null {
  const dir = nodePath.dirname(targetPath);
  const top = repository.topLevel(dir, 2000);
  if (top.kind === "not_a_repository") return false;
  if (top.kind === "failed") return null;
  try {
    const ignoreCase = repository.ignoresCase(dir, 2000);
    const matches = repository.workTreeFiles(dir, [nodePath.basename(targetPath)], ignoreCase, 2000);
    return matches.some((entry) => entry.tracked);
  } catch {
    return null;
  }
}

export interface ActiveCwdGuidanceReadPort<TRigId = string> {
  listRigs(): readonly { id: TRigId }[];
  getRig(rigId: TRigId): { nodes: readonly { runtime?: string | null; cwd?: string | null }[] } | null;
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
    .replace(/(?:\n|^)\s*<!-- BEGIN OpenRig MANAGED BLOCK: [\s\S]*?<!-- END OpenRig MANAGED BLOCK: [^>]+ -->\s*(?=\n|$)/g, "\n")
    .replace(/(?:\n|^)\s*<!-- BEGIN RIGGED MANAGED BLOCK: [\s\S]*?<!-- END RIGGED MANAGED BLOCK: [^>]+ -->\s*(?=\n|$)/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

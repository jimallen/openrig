// workspaces-q0ygw.9a: a commit's changes rendered as git renders them for `-p`, `--numstat` and `--stat` (with --no-renames, as a
// pipe rather than a terminal), from the tree diff and the line diff. Pure: blobs come from the repository aggregate.
import { isSecretPath } from "../policy.js";
import { GitReadError, type ObjectId } from "./git-objects.js";
import { diffHunks, isBinaryContent, lineCounts, type Hunk } from "./line-diff.js";
import type { Repository } from "./repository.js";
import type { TreeChange } from "./tree-diff.js";

/** What a renderer needs besides the changes: the store, and git's abbreviation of an id at the repository's length. */
export interface PatchContext {
  readonly repo: Repository;
  readonly abbreviate: (id: ObjectId) => string;
  readonly abbrevLength: number;
  /** 9b: a blob that is not in the store (a work-tree file, hashed by the reader); null when the id is the store's. */
  readonly content?: ((id: ObjectId) => Buffer | null) | undefined;
  /** Lines of context around each change (-U<n>); git's default is 3. */
  readonly contextLines?: number | undefined;
}

const CONTEXT_LINES = 3;
/** git's stat width when its output is not a terminal. */
const STAT_WIDTH = 80;

const C_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x07, "\\a"],
  [0x08, "\\b"],
  [0x09, "\\t"],
  [0x0a, "\\n"],
  [0x0b, "\\v"],
  [0x0c, "\\f"],
  [0x0d, "\\r"],
  [0x22, '\\"'],
  [0x5c, "\\\\"],
]);

function needsQuoting(bytes: Buffer): boolean {
  return bytes.some((byte) => byte < 0x20 || byte === 0x22 || byte === 0x5c || byte >= 0x7f);
}

function cQuoteBody(bytes: Buffer): string {
  let out = "";
  for (const byte of bytes) {
    const escape = C_ESCAPES.get(byte);
    if (escape !== undefined) out += escape;
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, "0")}`;
    else out += String.fromCharCode(byte);
  }
  return out;
}

/** git's quote_c_style with core.quotePath on: a name with a control byte, `"`, `\` or a byte past ASCII is quoted, with octal escapes. */
export function quotePath(name: string, prefix = ""): string {
  const bytes = Buffer.from(name, "utf8");
  if (!needsQuoting(bytes)) return `${prefix}${name}`;
  return `"${cQuoteBody(Buffer.from(prefix, "utf8"))}${cQuoteBody(bytes)}"`;
}

/** One side of a file pair after git splits a type change into a deletion and an addition. */
interface Side {
  readonly mode: string;
  readonly id: ObjectId;
}

interface FilePair {
  readonly path: string;
  readonly old: Side | null;
  readonly new: Side | null;
}

/**
 * C2 backstop: change sets reach the renderers already filtered (visible-paths.ts, withoutSecretPaths), so no secret path should
 * arrive here. A diff renders blob content (hunks, or line and byte counts derived from it), so if one ever does, the whole
 * output is refused rather than rendered. Every renderer below passes through here before reading a blob.
 */
function refuseSecretContent(changes: readonly TreeChange[]): void {
  for (const change of changes) {
    if (isSecretPath(change.path)) {
      throw new GitReadError("git_repo_denied", `${change.path} matches the secret denylist and reached the diff renderer (change sets are filtered first)`);
    }
  }
}

function refuseSubmodule(change: TreeChange): void {
  if (change.oldMode === "160000" || change.newMode === "160000") {
    throw new GitReadError("git_repo_unsupported", `${change.path} is a submodule; its diff is not read`);
  }
}

function sideOf(mode: string | null, id: ObjectId | null): Side | null {
  return mode !== null && id !== null ? { mode, id } : null;
}

/** git's file pairs for -p: a type change (file to symlink, say) is a deletion followed by an addition. */
function filePairs(changes: readonly TreeChange[]): FilePair[] {
  refuseSecretContent(changes);
  const pairs: FilePair[] = [];
  for (const change of changes) {
    refuseSubmodule(change);
    const old = sideOf(change.oldMode, change.oldId);
    const next = sideOf(change.newMode, change.newId);
    if (change.status === "T") {
      pairs.push({ path: change.path, old, new: null }, { path: change.path, old: null, new: next });
    } else pairs.push({ path: change.path, old, new: next });
  }
  return pairs;
}

function blob(ctx: PatchContext, side: Side | null): Buffer {
  if (side === null) return Buffer.alloc(0);
  const overlay = ctx.content?.(side.id) ?? null;
  if (overlay !== null) return overlay;
  const object = ctx.repo.read(side.id);
  if (object.type !== "blob") throw new GitReadError("git_read_failed", `${side.id.toString()} is a ${object.type}, not a blob`);
  return object.body;
}

function rangeText(start: number, count: number): string {
  return count === 1 ? String(start) : `${String(start)},${String(count)}`;
}

function hunkText(hunk: Hunk): string {
  const name = hunk.funcname.length > 0 ? ` ${hunk.funcname}` : "";
  const lines = hunk.lines.map((line) => `${line}\n`).join("");
  return `@@ -${rangeText(hunk.oldStart, hunk.oldLines)} +${rangeText(hunk.newStart, hunk.newLines)} @@${name}\n${lines}`;
}

function filePatch(ctx: PatchContext, pair: FilePair): string {
  const { path } = pair;
  const nullId = "0".repeat(ctx.abbrevLength);
  let out = `diff --git ${quotePath(path, "a/")} ${quotePath(path, "b/")}\n`;
  const old = pair.old;
  const next = pair.new;
  if (old === null && next !== null) out += `new file mode ${next.mode}\nindex ${nullId}..${ctx.abbreviate(next.id)}\n`;
  else if (old !== null && next === null) out += `deleted file mode ${old.mode}\nindex ${ctx.abbreviate(old.id)}..${nullId}\n`;
  else if (old !== null && next !== null) {
    if (old.mode !== next.mode) out += `old mode ${old.mode}\nnew mode ${next.mode}\n`;
    if (old.id.equals(next.id)) return out;
    out += `index ${ctx.abbreviate(old.id)}..${ctx.abbreviate(next.id)}${old.mode === next.mode ? ` ${old.mode}` : ""}\n`;
  }
  const oldBytes = blob(ctx, old);
  const newBytes = blob(ctx, next);
  const oldName = old === null ? "/dev/null" : quotePath(path, "a/");
  const newName = next === null ? "/dev/null" : quotePath(path, "b/");
  if (isBinaryContent(oldBytes) || isBinaryContent(newBytes)) return `${out}Binary files ${oldName} and ${newName} differ\n`;
  const hunks = diffHunks(oldBytes, newBytes, { context: ctx.contextLines ?? CONTEXT_LINES });
  if (hunks.length === 0) return out;
  // git ends a name that contains a space with a tab on these two lines, so a patch tool can find where the name stops.
  const tab = path.includes(" ") ? "\t" : "";
  out += `--- ${oldName}${old === null ? "" : tab}\n+++ ${newName}${next === null ? "" : tab}\n`;
  return out + hunks.map(hunkText).join("");
}

/** `-p`: the patch of every change. */
export function renderPatch(ctx: PatchContext, changes: readonly TreeChange[]): string {
  return filePairs(changes).map((pair) => filePatch(ctx, pair)).join("");
}

interface StatEntry {
  readonly name: string;
  readonly binary: boolean;
  /** Lines for text; bytes (old size, new size) for binary. */
  readonly added: number;
  readonly deleted: number;
}

function statEntries(ctx: PatchContext, changes: readonly TreeChange[]): StatEntry[] {
  refuseSecretContent(changes);
  return changes.map((change) => {
    refuseSubmodule(change);
    const name = quotePath(change.path);
    const old = sideOf(change.oldMode, change.oldId);
    const next = sideOf(change.newMode, change.newId);
    if (old !== null && next !== null && old.id.equals(next.id)) return { name, binary: false, added: 0, deleted: 0 };
    const oldBytes = blob(ctx, old);
    const newBytes = blob(ctx, next);
    if (isBinaryContent(oldBytes) || isBinaryContent(newBytes)) return { name, binary: true, added: newBytes.length, deleted: oldBytes.length };
    const counts = lineCounts(oldBytes, newBytes);
    return { name, binary: false, added: counts.added, deleted: counts.deleted };
  });
}

/** `--numstat`: added and deleted lines per path (`-` for a binary file). A type change is one row, as git counts it. */
export function renderNumstat(ctx: PatchContext, changes: readonly TreeChange[]): string {
  return statEntries(ctx, changes)
    .map((entry) => (entry.binary ? `-\t-\t${entry.name}\n` : `${String(entry.added)}\t${String(entry.deleted)}\t${entry.name}\n`))
    .join("");
}

function decimalWidth(n: number): number {
  return String(n).length;
}

function scaleLinear(it: number, width: number, maxChange: number): number {
  return it === 0 ? 0 : 1 + Math.floor((it * (width - 1)) / maxChange);
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** `--stat`: git's diffstat at its non-terminal width of 80 columns, with its name truncation and graph scaling. */
export function renderStat(ctx: PatchContext, changes: readonly TreeChange[]): string {
  const entries = statEntries(ctx, changes);
  if (entries.length === 0) return "";
  let maxLen = 0;
  let maxChange = 0;
  let binWidth = 0;
  for (const entry of entries) {
    maxLen = Math.max(maxLen, entry.name.length);
    if (entry.binary) {
      binWidth = Math.max(binWidth, 14 + decimalWidth(entry.deleted) + decimalWidth(entry.added));
      continue;
    }
    maxChange = Math.max(maxChange, entry.added + entry.deleted);
  }
  let width = STAT_WIDTH;
  const numberWidth = Math.max(decimalWidth(maxChange), binWidth > 0 ? 3 : 0);
  if (width < 16 + 6 + numberWidth) width = 16 + 6 + numberWidth;
  let graphWidth = maxChange + 4 > binWidth ? maxChange : binWidth - 4;
  let nameWidth = maxLen;
  if (nameWidth + numberWidth + 6 + graphWidth > width) {
    const graphCap = Math.floor((width * 3) / 8) - numberWidth - 6;
    if (graphWidth > graphCap) graphWidth = Math.max(6, graphCap);
    if (nameWidth > width - numberWidth - 6 - graphWidth) nameWidth = width - numberWidth - 6 - graphWidth;
    else graphWidth = width - numberWidth - 6 - nameWidth;
  }
  let insertions = 0;
  let deletions = 0;
  const lines = entries.map((entry) => {
    let name = entry.name;
    let prefix = "";
    let room = nameWidth;
    if (name.length > nameWidth) {
      prefix = "...";
      room = Math.max(0, nameWidth - 3);
      name = name.slice(name.length - room);
      const slash = name.indexOf("/");
      if (slash !== -1) name = name.slice(slash);
    }
    const label = ` ${prefix}${name}${" ".repeat(Math.max(0, room - name.length))} |`;
    if (entry.binary) return `${label} ${"Bin".padStart(numberWidth)} ${String(entry.deleted)} -> ${String(entry.added)} bytes\n`;
    insertions += entry.added;
    deletions += entry.deleted;
    let add = entry.added;
    let del = entry.deleted;
    if (graphWidth <= maxChange) {
      let total = scaleLinear(add + del, graphWidth, maxChange);
      if (total < 2 && add > 0 && del > 0) total = 2;
      if (add < del) {
        add = scaleLinear(add, graphWidth, maxChange);
        del = total - add;
      } else {
        del = scaleLinear(del, graphWidth, maxChange);
        add = total - del;
      }
    }
    const graph = `${"+".repeat(add)}${"-".repeat(del)}`;
    return `${label} ${String(entry.added + entry.deleted).padStart(numberWidth)}${graph === "" ? "" : ` ${graph}`}\n`;
  });
  let summary = ` ${plural(entries.length, "file")} changed`;
  if (insertions > 0 || deletions === 0) summary += `, ${String(insertions)} insertion${insertions === 1 ? "" : "s"}(+)`;
  if (deletions > 0 || insertions === 0) summary += `, ${String(deletions)} deletion${deletions === 1 ? "" : "s"}(-)`;
  return `${lines.join("")}${summary}\n`;
}

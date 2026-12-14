// workspaces-43k2.61 F404: which library pack and which declared file a library address names. The rule was held only by the
// /library/resolve-address route; it is the context-pack library's, so any caller (HTTP, CLI, TUI) gets the same split.
import type { ContextPackEntry, ContextPackEntryFile } from "./context-pack-types.js";

/** Where a library address's `<pack-ref>/<file>` part lands in the library. */
export type LibraryAddressResolution =
  | { kind: "found"; entry: ContextPackEntry; filePath: string; file: ContextPackEntryFile }
  /** No library pack is a prefix of the ref. */
  | { kind: "pack_not_found" }
  /** The ref names a pack and no file inside it: the addressable unit is the file. */
  | { kind: "missing_file_path"; entry: ContextPackEntry }
  /** The pack declares no file at the remaining path. */
  | { kind: "file_not_in_pack"; entry: ContextPackEntry; filePath: string };

/**
 * Split a library address ref (`<pack-ref>/<file>`) into its pack and declared file by the longest pack ref that is a
 * segment-boundary prefix. Pack refs and file paths share '/', so the library index decides the split, never a guess.
 *
 * BORROWED INVARIANT: the library scanner does not recurse into a pack directory, so no pack ref is a segment-boundary prefix of
 * another and at most one pack matches. If sub-pack indexing is ever added the split becomes ambiguous; the no-nested-packs pin in
 * context-pack-address-route.test.ts goes red there so the change cannot land silently.
 */
export function resolveLibraryAddress(entries: readonly ContextPackEntry[], ref: string): LibraryAddressResolution {
  const segments = ref.split("/");
  for (let cut = segments.length - 1; cut >= 1; cut--) {
    const candidateRef = segments.slice(0, cut).join("/");
    const entry = entries.find((e) => e.relativePath === candidateRef);
    if (!entry) continue;
    const filePath = segments.slice(cut).join("/");
    if (filePath.length === 0) return { kind: "missing_file_path", entry };
    const file = entry.files.find((f) => f.path === filePath);
    return file ? { kind: "found", entry, filePath, file } : { kind: "file_not_in_pack", entry, filePath };
  }
  return { kind: "pack_not_found" };
}

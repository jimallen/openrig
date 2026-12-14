import type { Action } from "./types.js";
import { hostTimeZone, localTime } from "./time.js";
import { noun } from "./words.js";

// workspaces-egy6.3: the local reading's request/result shapes and the words of its screen. Pure: the view (render.ts, startup-lines.ts) reads
// this module, never the file that runs the reader (local-reading.ts: node:child_process).

export interface LocalRequest { op: "roots" | "list" | "read"; root?: string; path?: string }
interface LocalEntry { label: string; root: string; path: string; source: string; kind: string; error?: string }
export interface LocalResult {
  entries?: LocalEntry[]; source?: string; readAt?: string; error?: string; message?: string;
  absolutePath?: string; content?: string; mtime?: string; contentHash?: string;
  binary?: boolean; truncated?: boolean; truncatedAtBytes?: number | null; totalBytes?: number;
}
export interface LocalReadingState {
  request: LocalRequest; busy: boolean; selected: number; scroll: number; result: LocalResult;
}

export function localLines(s: LocalReadingState, timeZone: string = hostTimeZone()): { text: string; action?: Action }[] {
  const r = s.result;
  const lines: { text: string; action?: Action }[] = [
    { text: "LOCAL READING · this machine's configured sources" },
    { text: "Disk snapshot only. Live queue, execution and topology are unavailable here." },
    { text: "r re-reads disk · Esc Back · ↑↓ choose/scroll · Enter read" },
    { text: `Source: ${r.absolutePath ?? r.source ?? (s.request.root ? `${s.request.root}/${s.request.path ?? ""}` : "configured workspace roots")}` },
  ];
  if (s.busy) return [...lines, { text: "Reading selected source… Help and Back remain available." }];
  if (r.error) return [...lines, { text: `UNAVAILABLE: ${r.error}` }, { text: r.message ?? "" }];
  if (r.entries) {
    lines.push({ text: `Read at ${r.readAt ? localTime(r.readAt, timeZone) : "unknown"}` }, { text: "" });
    for (const [i, entry] of r.entries.entries()) lines.push({
      text: `${i === s.selected ? "▶" : " "} ${entry.label}${entry.kind === "directory" ? "/" : ""}${entry.error ? ` · ${entry.error}` : ""}`,
      action: { type: "startup", key: `select:${String(i)}` },
    });
    if (!r.entries.length) lines.push({ text: "No visible entries in this selected directory." });
  } else {
    const size = `${String(r.totalBytes ?? "unknown")} ${noun(r.totalBytes ?? 0, "byte")}`;
    lines.push({ text: `Modified ${r.mtime ?? "unknown"} · ${size}` }, { text: `SHA-256 ${r.contentHash ?? "unknown"}` },
      { text: r.truncated ? `TRUNCATED at ${String(r.truncatedAtBytes ?? "unknown")} of ${size}.` : "Complete disk read. May change after this read; not daemon state." });
    if (r.binary) lines.push({ text: "Binary / non-UTF-8 file; text is not displayed." });
    else lines.push({ text: "" }, ...(r.content ?? "").split(/\r\n|\r|\n/).map((text) => ({ text })));
  }
  return lines;
}

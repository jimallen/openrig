import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import type { LocalReadingState, LocalRequest, LocalResult } from "./local-reading-lines.js";

export function readLocal(cliEntry: string | undefined, request: LocalRequest): Promise<LocalResult> {
  if (!cliEntry) return Promise.resolve({ error: "Local reader unavailable in this launcher; open through the installed rig CLI." });
  return new Promise((resolve) => {
    execFile(process.execPath, [join(dirname(cliEntry), "local-reading.js"), JSON.stringify(request)],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        if (error) { resolve({ error: "Local reader did not complete", message: error.message }); return; }
        try { resolve(JSON.parse(stdout) as LocalResult); }
        catch { resolve({ error: "Local reader returned invalid data" }); }
      });
  });
}

export class LocalReadingController {
  private read: (request: LocalRequest) => Promise<LocalResult>;
  private changed: () => void;
  readonly state: LocalReadingState = { request: { op: "roots" }, busy: false, selected: 0, scroll: 0, result: {} };
  private history: { request: LocalRequest; selected: number; scroll: number }[] = [];
  private generation = 0;
  constructor(read: (request: LocalRequest) => Promise<LocalResult>, changed: () => void) {
    this.read = read;
    this.changed = changed;
  }
  async load(request: LocalRequest = this.state.request): Promise<void> {
    const generation = ++this.generation;
    Object.assign(this.state, { request, busy: true, result: {} }); this.changed();
    let result: LocalResult;
    try { result = await this.read(request); }
    catch (error) { result = { error: error instanceof Error ? error.message : String(error) }; }
    if (generation !== this.generation) return;
    if (result.entries) this.state.selected = Math.max(0, Math.min(this.state.selected, result.entries.length - 1));
    Object.assign(this.state, { busy: false, result }); this.changed();
  }
  close(): void { this.generation++; }
  async key(key: string): Promise<boolean> {
    const s = this.state;
    if (key === "escape") {
      const previous = this.history.pop();
      if (!previous) { this.close(); return false; }
      Object.assign(s, previous); await this.load(); return true;
    }
    if (key === "r") { await this.load(); return true; }
    if (key === "home" || key === "end") {
      // workspaces-n7b: the first or last entry of a listing; the top or bottom of a file (the TUI clamps the scroll to its screen).
      if (s.result.entries) s.selected = key === "home" ? 0 : Math.max(0, s.result.entries.length - 1);
      else s.scroll = key === "home" ? 0 : Number.MAX_SAFE_INTEGER;
      this.changed(); return true;
    }
    if (["up", "down", "pageup", "pagedown"].includes(key) || key.startsWith("select:")) {
      const delta = (key.includes("up") ? -1 : 1) * (key.startsWith("page") ? 10 : 1);
      if (s.result.entries) s.selected = Math.max(0, Math.min(s.result.entries.length - 1,
        key.startsWith("select:") ? Number(key.slice(7)) : s.selected + delta));
      else s.scroll = Math.max(0, s.scroll + delta);
      this.changed(); return true;
    }
    if (key === "enter" && !s.busy) {
      const entry = s.result.entries?.[s.selected];
      if (entry) {
        this.history.push({ request: s.request, selected: s.selected, scroll: s.scroll });
        s.selected = 0; s.scroll = 0;
        const request: LocalRequest = { op: entry.kind === "directory" ? "list" : "read", root: entry.root, path: entry.path };
        if (entry.error) { this.generation++; s.request = request; s.result = { error: entry.error, source: entry.source }; this.changed(); }
        else await this.load(request);
      }
    }
    return true;
  }
}

// workspaces-pocg.3 (verify-sec finding 2): the real Herdr app CLI, the edge implementation of the domain's AppPort (domain/terminal/herdr-app-port.ts). It runs
// `herdr-app ls` and `herdr-app do <command> <json>` with node:child_process; the domain provider (domain/terminal/herdr-app-provider.ts) only sees the port. The
// two errors it raises are the domain's, so the provider and the placement adapter can recognise them.
import { execFile } from "node:child_process";
import { HerdrAppCommandError, HerdrAppUnavailableError } from "../domain/terminal/herdr-app-provider.js";
import type { AppLayout, AppOpenedTab, AppPort, AppSpaceView, AppSplitPane, AppTabView, AppTerminalView } from "../domain/terminal/herdr-app-port.js";

const FIX_NOT_INSTALLED = "Install the Herdr app on the daemon's host and open it, or, from a terminal on that host, attach to a seat with its `hc attach` command.";
const FIX_NOT_RUNNING = "Open the Herdr app on that machine's desktop, then run this again; with no desktop session, attach to a seat from a terminal on that host with its `hc attach` command.";

export interface HerdrAppExec {
  (file: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; missing?: boolean }>;
}

const nodeExec: HerdrAppExec = (file, args, timeoutMs) => new Promise((resolve) => {
  execFile(file, args, { timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (!err) return resolve({ code: 0, stdout, stderr });
    const e = err as NodeJS.ErrnoException & { code?: number | string };
    if (e.code === "ENOENT") return resolve({ code: null, stdout: "", stderr: "", missing: true });
    resolve({ code: typeof e.code === "number" ? e.code : null, stdout: stdout ?? "", stderr: stderr ?? "" });
  });
});

const APP_TIMEOUT_MS = 30_000;

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The tool's `ls` answer read as the domain's layout: every field named here is the tool's wire name, and nothing else of its answer survives. A space or tab
 *  the domain cannot place (a missing id), or a list that is not a list, fails the whole read with its own error, so a changed wire shape stops here. */
function layoutOf(wire: unknown): AppLayout {
  const unreadable = (what: string): HerdrAppCommandError => new HerdrAppCommandError(`herdr-app ls answered something unreadable: ${what}`);
  const record = (v: unknown, what: string): Record<string, unknown> => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw unreadable(what);
    return v as Record<string, unknown>;
  };
  const list = (v: unknown, what: string): unknown[] => { if (!Array.isArray(v)) throw unreadable(what); return v; };
  const id = (v: unknown, what: string): string => { const s = text(v); if (s === null) throw unreadable(what); return s; };
  const name = (v: unknown): string => (typeof v === "string" ? v : "");
  // A terminal the app lists without an id or a pane cannot be placed or split, so the domain never sees it; the structure around it (spaces, tabs) is held strictly.
  const terminal = (t: unknown): AppTerminalView | null => { const r = record(t, "a terminal entry"); const terminal = text(r["terminal"]); const pane = text(r["pane"]); return terminal === null || pane === null ? null : { terminal, pane }; };
  const tab = (t: unknown): AppTabView => { const r = record(t, "a tab entry"); return { id: id(r["id"], "a tab without an id"), name: name(r["name"]), terminals: list(r["terminals"], "a tab without terminals").map(terminal).filter((t): t is AppTerminalView => t !== null) }; };
  const space = (sp: unknown): AppSpaceView => { const r = record(sp, "a space entry"); return { id: id(r["id"], "a space without an id"), name: name(r["name"]), tabs: list(r["tabs"], "a space without tabs").map(tab) }; };
  return { spaces: list(record(wire, "the answer is not an object")["spaces"], "no spaces list").map(space) };
}

/** The real `AppPort`: `herdr-app ls` and `herdr-app do <verb> <json>`. This adapter owns the tool's verbs and argument names; the domain
 *  asks in its own words. The binary is the daemon's own resolution of `herdr-app` (an absolute path), or a bare name left to PATH. Never
 *  starts the app: `ls` exits non-zero when no window is open. `timeoutMs` bounds each call (default 30 s; the seat host passes 2 s, OF-281). */
export function createHerdrAppCli(binary = "herdr-app", exec: HerdrAppExec = nodeExec, timeoutMs: number = APP_TIMEOUT_MS): AppPort {
  async function run(verb: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = await exec(binary, ["do", verb, JSON.stringify(args)], timeoutMs);
    if (out.missing) throw new HerdrAppUnavailableError("herdr-app is not installed", FIX_NOT_INSTALLED);
    let body: unknown = {};
    try { body = JSON.parse(out.stdout); } catch { /* an error answer need not be JSON */ }
    const error = body !== null && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    if (out.code !== 0 || body === null || typeof body !== "object" || Array.isArray(body) || error) {
      throw new HerdrAppCommandError(`herdr-app do ${verb} failed: ${(typeof error === "string" ? error : `${out.stdout}${out.stderr}`).trim().slice(0, 200)}`);
    }
    return body as Record<string, unknown>;
  }
  const opened = (made: Record<string, unknown>): AppOpenedTab => ({ space: text(made["space"]), tab: text(made["tab"]), terminal: text(made["terminal"]) });
  return {
    async layout(): Promise<AppLayout> {
      const out = await exec(binary, ["ls"], timeoutMs);
      if (out.missing) throw new HerdrAppUnavailableError("herdr-app is not installed", FIX_NOT_INSTALLED);
      if (out.code !== 0) throw new HerdrAppUnavailableError("the Herdr app is not running (herdr-app ls found no window)", FIX_NOT_RUNNING);
      let parsed: unknown;
      try { parsed = JSON.parse(out.stdout); } catch { throw new HerdrAppCommandError("herdr-app ls answered something unreadable"); }
      return layoutOf(parsed);
    },
    async openSpace(spec): Promise<AppOpenedTab> {
      return opened(await run("space.new", { name: spec.name, tab: spec.firstTabName, argv: spec.argv }));
    },
    async openTab(spec): Promise<AppOpenedTab> {
      return opened(await run("tab.new", { name: spec.name, space: spec.space, argv: spec.argv }));
    },
    async splitPane(spec): Promise<AppSplitPane> {
      return { pane: text((await run("pane.split", { direction: spec.direction, pane: spec.pane, argv: spec.argv }))["pane"]) };
    },
    async selectTab(tab): Promise<void> { await run("tab.select", { id: tab }); },
    async renameSpace(space, name): Promise<void> { await run("space.rename", { id: space, name }); },
    async renameTab(tab, name): Promise<void> { await run("tab.rename", { id: tab, name }); },
    async parkTerminal(terminal): Promise<void> { await run("terminal.park", { terminal }); },
  };
}

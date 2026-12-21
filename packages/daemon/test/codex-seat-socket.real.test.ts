// workspaces-hfdb.3, defining test 4: a socket seat's wrapper with REAL Codex in a terminal of a private hc core (own HOME and XDG paths
// via helpers/hc-scratch.ts; the host's core is never contacted). No login and no model call: measured on Codex 0.166.0 (evidence
// hfdb3/m35), the app-server listens and answers `initialize` with no auth.json, and the remote TUI starts against it.
// For each way a seat ends -- the TUI exits (Ctrl+C), the app-server is killed, the terminal is killed -- the terminal finishes and
// leaves no app-server process and no socket. Skipped, and reported NOT RUN by the never-skip reporter, where hc or codex is absent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import type { HcTerminal } from "../src/adapters/hc-client.js";
import { codexSocketSeatCommand, codexSocketWrapperScript } from "../src/adapters/codex-socket-supervisor-sh.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
import { PROCESS_TABLE_MAX_BYTES } from "./helpers/process-table.js";

const codexBin = (process.env["PATH"] ?? "").split(path.delimiter).map((d) => path.join(d, "codex")).find((p) => {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
});
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function until<T>(read: () => T | Promise<T>, ok: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const bound = waitBound(ms);
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound, JSON.stringify(v));
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Processes whose command line names this socket and `app-server` (the Codex launcher and the program it starts). */
function appServers(sock: string): number[] {
  if (fs.existsSync("/proc")) {
    return fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => {
      try {
        const cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").join(" ");
        return cmd.includes("app-server") && cmd.includes(sock) && !cmd.includes("/bin/sh -c") ? [Number(d)] : [];
      } catch { return []; }
    });
  }
  const out = execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: PROCESS_TABLE_MAX_BYTES });
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m?.[1] === undefined || m[2] === undefined) return [];
    const cmd = m[2];
    return cmd.includes("app-server") && cmd.includes(sock) && !cmd.includes("/bin/sh -c") ? [Number(m[1])] : [];
  });
}

function pidAlive(pid: number): boolean {
  if (fs.existsSync("/proc")) return fs.existsSync(`/proc/${String(pid)}`);
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** `initialize` over the seat's socket: what the remote TUI and OpenRig's own client say first. */
function initialize(sock: string): Promise<{ userAgent?: unknown; codexHome?: unknown }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${sock}:/`);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error("initialize timed out")); }, 15_000);
    ws.on("open", () => { ws.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "hfdb3-test", version: "1" }, capabilities: {} } })); });
    ws.on("message", (raw: Buffer) => {
      const m = JSON.parse(raw.toString()) as { id?: number; result?: { userAgent?: unknown; codexHome?: unknown }; error?: unknown };
      if (m.id === 1) { clearTimeout(timer); ws.close(); if (m.error || !m.result) reject(new Error(JSON.stringify(m.error ?? m))); else resolve(m.result); }
    });
    ws.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

describe.skipIf(!findHc() || !codexBin)("a socket seat with real Codex in a private hc core", () => {
  let scratch: HcScratch | undefined;
  const activeScratch = (): HcScratch => must(scratch);
  beforeAll(() => { scratch = startHcScratch(); }, 60_000);
  afterAll(() => { scratch?.cleanup(); });

  async function start(label: string) {
    const s = activeScratch();
    const root = fs.mkdtempSync(path.join(s.root, `s-${label}-`));
    const seatHome = path.join(root, "seat"), cwd = path.join(root, "work");
    fs.mkdirSync(path.join(seatHome, "run"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(cwd);
    const sock = path.join(seatHome, "run", "app.sock");
    const script = codexSocketWrapperScript({
      seatHome, sock, log: path.join(seatHome, "run", "app-server.log"), cwd,
      serverArgs: ` -c ${q('sandbox_mode="workspace-write"')} -c check_for_update_on_startup=false app-server --listen ${q(`unix://${sock}`)}`,
      tuiArgs: ` -c check_for_update_on_startup=false --remote ${q(`unix://${sock}`)}`,
      fallbackArgs: " --no-daemon -s workspace-write",
    });
    const started = await s.client().call<{ address: string }>("terminal.run", {
      argv: ["/bin/sh", "-c", `exec ${codexSocketSeatCommand(q(must(codexBin)), script)}`], name: `hfdb3-${label}`, cwd,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: s.home, TERM: "xterm-256color", LANG: "C.UTF-8" },
      no_parent: true, no_notify: true, outlive_parent: true,
    });
    await until(() => fs.existsSync(sock), Boolean, "the seat's socket");
    const servers = await until(() => appServers(sock), (p) => p.length > 0, "the app-server process");
    const state = () => s.client().call<HcTerminal>("terminal.get", { terminal: started.address }).then((t) => t.state);
    return { address: started.address, sock, servers, state };
  }

  async function expectEnded(seat: Awaited<ReturnType<typeof start>>) {
    await until(seat.state, (s) => s === "finished", "the terminal to finish");
    await until(() => seat.servers.filter((pid) => pidAlive(pid)), (p) => p.length === 0, "the app-server to be gone");
    expect(appServers(seat.sock)).toEqual([]);
    expect(fs.existsSync(seat.sock), "the socket is removed").toBe(false);
  }

  it("the server listens and answers initialize with no login; the TUI exiting ends the seat", async () => {
    const seat = await start("tui-exit");
    const init = await initialize(seat.sock);
    expect(typeof init.userAgent, "initialize answers with Codex's user agent").toBe("string");
    expect(fs.realpathSync(String(init.codexHome)), "the server runs with the seat's own home").toBe(fs.realpathSync(path.dirname(path.dirname(seat.sock))));
    expect(await seat.state()).not.toBe("finished");
    await activeScratch().client().call("terminal.keys", { terminal: seat.address, keys: ["ctrl+c"] });
    await new Promise((r) => setTimeout(r, 500));
    if ((await seat.state()) !== "finished") await activeScratch().client().call("terminal.keys", { terminal: seat.address, keys: ["ctrl+c"] });
    await expectEnded(seat);
  }, 120_000 * MAX_LOAD_SCALE);

  it("the app-server killed: the TUI and the terminal end, and the socket goes", async () => {
    const seat = await start("server-kill");
    for (const pid of seat.servers) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    await expectEnded(seat);
  }, 120_000 * MAX_LOAD_SCALE);

  it("the terminal killed: no app-server and no socket are left behind", async () => {
    const seat = await start("terminal-kill");
    await activeScratch().client().call("terminal.kill", { terminal: seat.address });
    await expectEnded(seat);
  }, 120_000 * MAX_LOAD_SCALE);
});

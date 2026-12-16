// workspaces-hfdb.3: the socket seat's wrapper program, run for real by /bin/sh against a fake Codex entry (every executable
// here is a fixture; no Codex, no credentials). It pins what the launch relies on:
// - the app-server starts first, with the server words, and the remote TUI runs only once the socket exists;
// - both processes run with the seat's CODEX_HOME; the TUI's exit status is the seat's; the server is stopped and the
//   socket removed when the TUI ends;
// - a server that exits, or never makes its socket, gives the legacy (paste) command instead, never a failed launch;
// - a server that dies under a running TUI ends the TUI too, so the seat never sits on a TUI with no server.
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexSocketSeatCommand, codexSocketWrapperScript } from "../src/adapters/codex-socket-supervisor-sh.js";
import { codexSocketRestartCauseIo } from "../src/adapters/codex-seat-socket-files.js";
import { shellQuote } from "../src/domain/shell-quote.js";
import { hostLoad, loadScale, MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

// Every time bound here stretches with the measured load (at most MAX_LOAD_SCALE): under load the wrapper's 100 socket polls and the
// fake's node start-ups run slower, and a fixed bound failed under a mutation battery. A real hang still fails within 4x.
const scaled = (ms: number) => ms * loadScale(hostLoad());
const TEST_MS = 30000 * MAX_LOAD_SCALE;

const FAKE = `
import net from "node:net";
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const rec = (line) => appendFileSync(process.env.FAKE_RECORD, JSON.stringify(line) + "\\n");
if (argv.includes("app-server")) {
  const sock = argv[argv.indexOf("--listen") + 1].replace(/^unix:\\/\\//, "");
  rec({ who: "server", argv, home: process.env.CODEX_HOME, cwd: process.cwd(), pid: process.pid });
  // "linger" is real Codex after a model turn (measured, evidence hfdb3/m35/m37): it survives the terminal's SIGHUP and keeps
  // running for ~30 s after SIGTERM, holding the thread's writer lock.
  const onTerm = process.env.FAKE_SERVER_TERM ?? "exit";
  if (onTerm === "linger") process.on("SIGHUP", () => rec({ who: "server-hup" }));
  process.on("SIGTERM", () => { rec({ who: "server-term" }); if (onTerm !== "linger") process.exit(0); });
  const mode = process.env.FAKE_SERVER ?? "ok";
  if (mode === "fail") process.exit(3);
  if (mode === "hang") setInterval(() => {}, 1000);
  // "die": the server exits once the TUI is running with its SIGTERM handler (its "tui" record), not on a timer that load can outrun.
  else net.createServer().listen(sock, () => {
    if (mode === "die") setInterval(() => { if (readFileSync(process.env.FAKE_RECORD, "utf8").includes('"who":"tui"')) process.exit(0); }, 50);
  });
} else {
  // The handler before the record: a TERM that follows the record always finds it.
  // FAKE_TUI_TERM_MS: a TUI that takes a moment to shut down, as a real one does.
  const termMs = Number(process.env.FAKE_TUI_TERM_MS ?? 0);
  if (process.env.FAKE_TUI === "wait") process.on("SIGTERM", () => { setTimeout(() => { rec({ who: "tui-term" }); process.exit(143); }, termMs); });
  rec({ who: "tui", argv, home: process.env.CODEX_HOME, cwd: process.cwd(), pid: process.pid });
  if (process.env.FAKE_TUI === "wait") setTimeout(() => process.exit(0), 20000);
  else process.exit(Number(process.env.FAKE_TUI_RC ?? 0));
}
`;

const roots: string[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, what: string, ms: number) => {
  const bound = waitBound(ms);
  while (!cond()) {
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound);
    await new Promise((r) => setTimeout(r, 50));
  }
};
// A red run must not leave a fake server behind (a lingering one never exits on its own): every recorded server still alive is killed.
const servers: (() => number[])[] = [];
afterEach(() => {
  for (const read of servers.splice(0)) for (const pid of read()) if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function fixture(opts: { cwdMissing?: boolean; restart?: boolean } = {}) {
  // A short root: the socket path must fit sun_path.
  const root = mkdtempSync(path.join(os.tmpdir(), "csw-"));
  roots.push(root);
  const seatHome = path.join(root, "seat"), run = path.join(seatHome, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  if (opts.restart) writeFileSync(path.join(run, "restart-attempt"), "fixture-attempt\n", { mode: 0o600 });
  const work = path.join(root, "work");
  if (!opts.cwdMissing) mkdirSync(work);
  const fake = path.join(root, "fake-codex.mjs");
  writeFileSync(fake, FAKE);
  const sock = path.join(run, "app.sock"), log = path.join(run, "app-server.log"), record = path.join(root, "record.jsonl");
  const script = codexSocketWrapperScript({
    seatHome, sock, log, cwd: work,
    serverArgs: ` -c ${shellQuote('sandbox_mode="workspace-write"')} app-server --listen ${shellQuote(`unix://${sock}`)}`,
    tuiArgs: ` -p openrig-seat --remote ${shellQuote(`unix://${sock}`)} resume T1`,
    fallbackArgs: opts.restart ? null : " --no-daemon -s workspace-write resume T1",
  });
  const command = codexSocketSeatCommand(`${shellQuote(process.execPath)} ${shellQuote(fake)}`, script);
  let group = 0;
  const run1 = (env: Record<string, string>) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string; ms: number }>((resolve, reject) => {
    const started = Date.now(), bound = waitBound(20000);
    // Its own process group, as a pane job is: the server watcher ends the group, and only this one.
    const child = spawn("/bin/sh", ["-c", command], { detached: true, stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FAKE_RECORD: record, CODEX_HOME: "/not/the/seat", ...env } });
    group = must(child.pid);
    let stderr = "";
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
    const timer = setTimeout(() => { try { process.kill(-must(child.pid), "SIGKILL"); } catch { /* gone */ } reject(waitTimedOut("the wrapper did not end", bound)); }, bound.ms);
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr, ms: Date.now() - started }); });
  });
  // Only newline-ended lines are records: the fake may have created the file and not yet written its line (u978v).
  const records = () => existsSync(record) ? readFileSync(record, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as { who: string; argv?: string[]; home?: string; cwd?: string; pid?: number }) : [];
  servers.push(() => records().flatMap((x) => (x.who === "server" && x.pid ? [x.pid] : [])));
  return { seatHome, sock, work, record, run: run1, records, group: () => group };
}

/** kox5 F1 re-review: where a restart's wrapper records why it ended (the run folder of the seat home; the restart reads it there). */
const causeFile = (seatHome: string) => path.join(seatHome, "run", "restart-cause");

describe("codex socket seat wrapper (real /bin/sh, fake Codex)", { timeout: TEST_MS }, () => {
  // workspaces-u978v: the fake appends its records while the test reads them. appendFileSync creates the file, then writes the
  // line, so a reader can find the file empty or its last line not yet ended; only newline-ended lines are records.
  it("records reads only complete lines: a record file just created, and one whose last line is not yet ended", () => {
    const f = fixture();
    closeSync(openSync(f.record, "a"));
    expect(f.records()).toEqual([]);
    appendFileSync(f.record, JSON.stringify({ who: "server", pid: 1 }) + "\n" + '{"who":');
    expect(f.records()).toEqual([{ who: "server", pid: 1 }]);
  });

  it("server first, then the remote TUI, both on the seat home; the TUI's status is the seat's; server stopped, socket removed", async () => {
    const f = fixture();
    const out = await f.run({ FAKE_TUI_RC: "7" });
    expect(out.code).toBe(7);
    const rows = f.records();
    expect(rows.map((r) => r.who)).toEqual(["server", "tui", "server-term"]);
    expect(rows[0]).toMatchObject({ argv: ["-c", 'sandbox_mode="workspace-write"', "app-server", "--listen", `unix://${f.sock}`], home: f.seatHome, cwd: f.work });
    expect(rows[1]).toMatchObject({ argv: ["-p", "openrig-seat", "--remote", `unix://${f.sock}`, "resume", "T1"], home: f.seatHome, cwd: f.work });
    expect(existsSync(f.sock)).toBe(false);
  });

  it("a server that exits before its socket: the legacy command runs instead, and says why", async () => {
    const f = fixture();
    const out = await f.run({ FAKE_SERVER: "fail", FAKE_TUI_RC: "5" });
    expect(out.code).toBe(5);
    const rows = f.records();
    expect(rows.map((r) => r.who)).toEqual(["server", "tui"]);
    expect(must(rows[1]).argv).toEqual(["--no-daemon", "-s", "workspace-write", "resume", "T1"]);
    expect(out.stderr).toContain("did not start; launching without it");
  });

  it("a server that never makes its socket: stopped after the wait, then the legacy command", async () => {
    const f = fixture();
    const out = await f.run({ FAKE_SERVER: "hang" });
    expect(out.code).toBe(0);
    expect(f.records().map((r) => r.who)).toEqual(["server", "server-term", "tui"]);
    expect(must(f.records()[2]).argv).toEqual(["--no-daemon", "-s", "workspace-write", "resume", "T1"]);
    expect(out.ms).toBeGreaterThanOrEqual(9000);
  });

  it("a working directory that is gone: the legacy command runs, and no server is started", async () => {
    const f = fixture({ cwdMissing: true });
    const out = await f.run({ FAKE_TUI_RC: "4" });
    expect(out.code).toBe(4);
    const rows = f.records();
    expect(rows.map((r) => r.who)).toEqual(["tui"]);
    expect(must(rows[0]).argv).toEqual(["--no-daemon", "-s", "workspace-write", "resume", "T1"]);
  });

  // workspaces-kox5 review F1 (verify-qa2; CoS ruling: a restarted conversation never lands on paste silently): a restart's wrapper has
  // no fallback. The old TUI is already stopped, so the wrapper ends with a status and a reason, and the restart reports it unproven.
  it("a restart whose server exits before its socket: no legacy command, a non-zero status, and why", async () => {
    const f = fixture({ restart: true });
    const out = await f.run({ FAKE_SERVER: "fail", FAKE_TUI_RC: "5" });
    expect(out.code).toBe(69);
    expect(f.records().map((r) => r.who)).toEqual(["server"]);
    expect(out.stderr).toContain("did not start; this restart does not fall back to paste");
    // kox5 F1 re-review: the cause is recorded where the restart reads it.
    expect(readFileSync(causeFile(f.seatHome), "utf8")).toBe("fixture-attempt app_server_failed\n");
  });

  it("a restart whose working directory is gone: no legacy command, no server, a non-zero status, and why", async () => {
    const f = fixture({ cwdMissing: true, restart: true });
    const out = await f.run({ FAKE_TUI_RC: "4" });
    expect(out.code).toBe(70);
    expect(f.records()).toEqual([]);
    expect(out.stderr).toContain("this restart does not fall back to paste");
    expect(readFileSync(causeFile(f.seatHome), "utf8")).toBe("fixture-attempt cwd_failed\n");
  });

  // kox5 F1 round 3 (verify-qa2's stale-record case): a run folder the seat cannot write (0500, which the launch's preflight accepts)
  // holds an earlier restart's app_server_failed (0400), and the working directory is gone by the time the wrapper cds. The wrapper
  // exits 70 and cannot replace the record, so the record is not this restart's: the clear says it could not remove it, and the
  // restart (seat-restart-in-place.test.ts, round 3) never reads it. A process running as root ignores the modes, so it is not run there.
  it.skipIf(process.getuid?.() === 0)("kox5 F1 round 3: an earlier record the restart cannot clear is reported as not cleared, and the wrapper's exit 70 leaves it unchanged", async () => {
    const f = fixture({ cwdMissing: true, restart: true });
    const run = path.join(f.seatHome, "run");
    writeFileSync(causeFile(f.seatHome), "app_server_failed\n", { mode: 0o400 });
    chmodSync(run, 0o500);
    try {
      expect(codexSocketRestartCauseIo.clearRestartCause(f.seatHome)).toEqual({ cleared: false, reason: "EACCES" });
      const out = await f.run({ FAKE_TUI_RC: "4" });
      expect(out.code).toBe(70);
      expect(out.stderr).toContain("this restart does not fall back to paste");
      // The record still names the earlier failure, which is why it must not be read for this restart.
      expect(codexSocketRestartCauseIo.readRestartCause(f.seatHome, "fixture-attempt")).toBeNull();
    } finally {
      chmodSync(run, 0o700);
    }
    // Control: the same folder, writable, is cleared, and this restart's wrapper then records its own cause.
    expect(codexSocketRestartCauseIo.clearRestartCause(f.seatHome)).toEqual({ cleared: true });
    writeFileSync(path.join(run, "restart-attempt"), "fixture-attempt\n", { mode: 0o600 });
    expect((await f.run({ FAKE_TUI_RC: "4" })).code).toBe(70);
    expect(codexSocketRestartCauseIo.readRestartCause(f.seatHome, "fixture-attempt")).toBe("cwd_failed");
  });

  it("kox5 F1 re-review: a restart whose server never makes its socket records app_server_failed", async () => {
    const f = fixture({ restart: true });
    const out = await f.run({ FAKE_SERVER: "hang" });
    expect(out.code).toBe(69);
    expect(readFileSync(causeFile(f.seatHome), "utf8")).toBe("fixture-attempt app_server_failed\n");
  });

  it("a late wrapper that already read its attempt cannot overwrite the next attempt's cause", async () => {
    const f = fixture({ restart: true });
    const done = f.run({ FAKE_SERVER: "hang" });
    await until(() => f.records().some((r) => r.who === "server"), "the server to start", 10000);
    writeFileSync(path.join(f.seatHome, "run", "restart-attempt"), "next-attempt\n");
    writeFileSync(causeFile(f.seatHome), "next-attempt cwd_failed\n");
    const server = must(f.records().find((r) => r.who === "server"));
    process.kill(must(server.pid), "SIGTERM");
    expect((await done).code).toBe(69);
    expect(readFileSync(causeFile(f.seatHome), "utf8")).toBe("next-attempt cwd_failed\n");
  });

  it("kox5 F1 re-review: a restart that comes up records no cause; a fresh launch that falls back records none either", async () => {
    const ok = fixture({ restart: true });
    expect((await ok.run({ FAKE_TUI_RC: "0" })).code).toBe(0);
    expect(existsSync(causeFile(ok.seatHome))).toBe(false);
    const fresh = fixture();
    expect((await fresh.run({ FAKE_SERVER: "fail" })).code).toBe(0);
    expect(existsSync(causeFile(fresh.seatHome))).toBe(false);
  });

  it("the terminal closing (SIGHUP to the seat's process group) leaves no server and no socket", async () => {
    const f = fixture();
    const done = f.run({ FAKE_TUI: "wait" });
    await until(() => f.records().some((r) => r.who === "tui"), "the TUI to start", 10000);
    const server = must(f.records().find((r) => r.who === "server"));
    process.kill(-f.group(), "SIGHUP");
    await done;
    // The outer sh (the pane's shell) dies on the SIGHUP at once; the wrapper's trap then stops the server within its grace.
    await until(() => !alive(must(server.pid)), "the seat's app-server is gone", 6000);
    await until(() => !existsSync(f.sock), "the socket is removed", 1000);
  });

  it("a server that lingers after SIGTERM is killed when the TUI ends: the seat ends, and no server or socket is left", async () => {
    const f = fixture();
    const r = await f.run({ FAKE_SERVER_TERM: "linger" });
    expect(r.code).toBe(0);
    expect(r.ms, "stopped within the grace, not left to drain").toBeLessThan(scaled(9000));
    const server = must(f.records().find((x) => x.who === "server"));
    expect(f.records().some((x) => x.who === "server-term"), "asked to stop first").toBe(true);
    expect(alive(must(server.pid)), "the seat's app-server is gone").toBe(false);
    expect(existsSync(f.sock)).toBe(false);
  });

  it("the terminal closing with a server that survives SIGHUP and lingers after SIGTERM: no server and no socket are left", async () => {
    const f = fixture();
    const done = f.run({ FAKE_TUI: "wait", FAKE_SERVER_TERM: "linger" });
    await until(() => f.records().some((r) => r.who === "tui"), "the TUI to start", 10000);
    const server = must(f.records().find((r) => r.who === "server"));
    process.kill(-f.group(), "SIGHUP");
    await done;
    // Within the 3 s grace plus margin: SIGTERM is not enough for this server, so this needs the SIGKILL.
    await until(() => !alive(must(server.pid)), "the seat's app-server is gone, killed after its grace", 6000);
    await until(() => !existsSync(f.sock), "the socket is removed", 1000);
    expect(f.records().some((r) => r.who === "server-term"), "asked to stop first").toBe(true);
  });

  it("a server that dies under a running TUI ends the TUI", async () => {
    const f = fixture();
    // The watcher's `kill -TERM 0` also ends the outer sh (the pane's shell, no trap) at once, so its exit does not mean the TUI has
    // handled the TERM: wait for the TUI itself (a 300 ms shutdown makes that race certain, not load-dependent; evidence hfdb3/w-race).
    const out = await f.run({ FAKE_SERVER: "die", FAKE_TUI: "wait", FAKE_TUI_TERM_MS: "300" });
    const tui = must(f.records().find((r) => r.who === "tui"));
    await until(() => !alive(must(tui.pid)), "the TUI to end", 6000);
    const rows = f.records().map((r) => r.who);
    expect(rows.slice(0, 2)).toEqual(["server", "tui"]);
    expect(rows).toContain("tui-term");
    expect(out.ms).toBeLessThan(scaled(8000));
  });
});

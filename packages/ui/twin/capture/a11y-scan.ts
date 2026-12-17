// workspaces-o9o.130 — twin:a11y: an axe-core scan of every twin surface (a11y-report.ts SURFACES) in light and dark.
//
// For each surface: `twin:build` with TWIN_ROUTE, open twin-out/intent.html in headless Chrome, wait until the page is
// still, open the surface's dialog if it has one, inject axe-core's own axe.min.js and run it with its DEFAULT rules (none
// disabled, none filtered). Chrome is driven over the DevTools protocol with Node's built-in WebSocket (Node 22+), so no
// client library is added. Writes a11y-report.json and a11y-report.md to --out.
//
// Usage: tsx twin/capture/a11y-scan.ts --out <dir> [--chrome <binary>] [--no-sandbox] [--only <surface id>[,<id>...]]
//   [--start-timeout-ms <ms>]  how long Chrome has to start and answer the DevTools protocol (default 20000).
//   [--surface-timeout-ms <ms>]  how long one surface's scan in one theme may take (default 120000); past it, that scan is a
//   named failure and the run goes on (workspaces-o9o.184: a hang now names its surface instead of stalling the run).
//   [--build-timeout-ms <ms>]  how long one twin:build may take (default 600000), the same way.
//   --no-sandbox: pass it where Chrome cannot use its sandbox (a host with unprivileged user namespaces disabled, e.g.
//   Ubuntu 23.10+). The page is the twin's own file:// build.
//   --all-rules (workspaces-tfl): run every rule axe-core has, the ones off by default and the experimental ones too, for a
//   one-off audit. Each scan then checks that axe evaluated every rule, and fails, named, when it did not.
//
// The regression gate (workspaces-e7e; the pure half is a11y-baseline.ts):
//   --check   compare the run with the baseline. Exit 0: pass. Exit 1: drift, and only drift (a violation not in the
//             baseline, or a baseline entry no longer violated). Exit 2: the run cannot judge (a scan failed or did not
//             run, Chrome did not start, a bad flag, no baseline file), so a merge script never reads a broken browser as a
//             regression.
//   --update  rewrite the baseline to this run; it only shrinks. Add --accept-new to record new violations (a reviewed
//             decision). Exit codes as for --check.
//   [--baseline <file>]  default test/a11y-baseline.json (under packages/ui).
//   --check and --update need the whole scan, so neither takes --only, and they judge axe's default rules, so neither takes
//   --all-rules.
// Without --check or --update the scan reports and exits 0, or 2 when any scan failed or did not run (verify-screen N1).
// An unknown flag, a stray argument, a value after a flag that takes none, or a flag missing its value exits 2.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { profileProblem, reap, startToken, type ProcessIdentity } from "./owned-chrome.js";
import { DIALOGS_NOT_SCANNED, NOT_SCANNED, SURFACES, crashMessage, renderMarkdown, stepAction, stepProblem, summarizeByRule, type ScanRecord, type Surface, type Theme, type Violation } from "./a11y-report.js";
import { THEMES, gateOutcome, parseBaseline, plainScanOutcome, type A11yBaseline, type GateMode } from "./a11y-baseline.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "..");
const INTENT = path.join(UI_DIR, "twin-out", "intent.html");
const DEFAULT_BASELINE = path.join(UI_DIR, "test", "a11y-baseline.json");
const SETTLE_QUIET_MS = 1500;
const SETTLE_MAX_MS = 20_000;
const OPEN_MAX_MS = 10_000;

/** Under --check or --update every failure that is not drift is "cannot judge" (exit 2); otherwise the scanner's exit 1. */
const GATED = process.argv.includes("--check") || process.argv.includes("--update");

function fail(msg: string, code?: 1 | 2): never {
  process.stderr.write(`twin:a11y FAILED — ${msg}\n`);
  process.exit(code ?? (GATED ? 2 : 1));
}

/** The flags the scanner takes (verify-screen N1): those that take a value, and those that do not. */
const VALUE_FLAGS = new Set(["out", "chrome", "only", "start-timeout-ms", "surface-timeout-ms", "build-timeout-ms", "baseline"]);
const BOOLEAN_FLAGS = new Set(["no-sandbox", "check", "update", "accept-new", "all-rules"]);

function parseArgs(argv: string[]) {
  // verify-screen N1: an unknown flag, a stray argument, a value after a flag that takes none, or a flag missing its value
  // is refused with exit 2. Ignoring them let a misspelled --check run a plain scan that exited 0 whatever it found.
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (!a.startsWith("--")) fail(`unexpected argument ${JSON.stringify(a)}`, 2);
    const name = a.slice(2);
    if (BOOLEAN_FLAGS.has(name)) { out[name] = ""; continue; }
    if (!VALUE_FLAGS.has(name)) fail(`unknown flag ${a}`, 2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) fail(`${a} needs a value`, 2);
    out[name] = next; i++;
  }
  if (!out["out"]) fail("missing required flag --out <dir>");
  const ms = (flag: string, fallback: number): number => {
    const v = out[flag] ? Number(out[flag]) : fallback;
    if (!Number.isInteger(v) || v <= 0) fail(`--${flag} must be a positive integer`);
    return v;
  };
  if ("check" in out && "update" in out) fail("--check and --update are separate runs: pass one");
  const mode: GateMode | null = "check" in out ? "check" : "update" in out ? "update" : null;
  if (mode && out["only"] !== undefined) fail(`--${mode} needs the whole scan, so it does not take --only`);
  if (mode && "all-rules" in out) fail(`--${mode} judges axe's default rules, so it does not take --all-rules`, 2);
  if ("accept-new" in out && mode !== "update") fail("--accept-new only goes with --update");
  const chromeArg = out["chrome"];
  return {
    out: path.resolve(out["out"]), chrome: chromeArg !== undefined && chromeArg.length > 0 ? chromeArg : undefined, noSandbox: "no-sandbox" in out, only: out["only"] ? out["only"].split(",") : null,
    allRules: "all-rules" in out,
    startTimeoutMs: ms("start-timeout-ms", 20_000), surfaceTimeoutMs: ms("surface-timeout-ms", 120_000), buildTimeoutMs: ms("build-timeout-ms", 600_000),
    mode, acceptNew: "accept-new" in out, baseline: out["baseline"] ? path.resolve(out["baseline"]) : DEFAULT_BASELINE,
  };
}

/** The same lookup as twin-capture.ts: --chrome, CHROME_BIN, the macOS apps, then PATH. */
function resolveChrome(override?: string): string {
  for (const c of [override, process.env["CHROME_BIN"], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]) {
    if (c && existsSync(c)) return c;
  }
  const found = spawnSync("bash", ["-lc", "command -v google-chrome chromium chrome 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim().split("\n")[0];
  return found !== undefined && found.length > 0 ? found : fail("no headless Chrome found (set --chrome or CHROME_BIN)");
}

/** A minimal DevTools-protocol client over Node's built-in WebSocket. */
class Cdp {
  private ws: WebSocket;
  private id = 0;
  private pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }> = new Map();
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    });
  }
  static async connect(url: string, timeoutMs: number): Promise<Cdp> {
    const ws = new WebSocket(url);
    try {
      await withTimeout(new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => { resolve(); });
        ws.addEventListener("error", () => { reject(new Error(`cannot connect to ${url}`)); });
      }), timeoutMs, `Chrome did not answer the DevTools protocol within ${String(timeoutMs)} ms`);
    } catch (e) { ws.close(); throw e; }
    return new Cdp(ws);
  }
  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() { this.ws.close(); }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(message)); }, ms); })])
    .finally(() => { clearTimeout(timer); });
}

/** What the scan created outside itself: filled in as each is created, so cleanup sees it even when start-up fails. */
interface Held { proc?: ChildProcess; chrome?: ProcessIdentity; profile?: string; tmpRoot?: string; reaper?: ChildProcess }

/** This scanner's own identity, read once at start: the reaper is given it, so it is captured before anything can die. */
const OWNER: ProcessIdentity = { pid: process.pid, start: startToken(process.pid) };
const REAPER = path.join(__dirname, "owned-chrome.ts");

/**
 * Start Chrome and return its DevTools URL. The profile and the process are recorded in `held` the moment they exist.
 * workspaces-o9o.184 (verify-sec review): the profile is checked to be this run's (owned-chrome.ts profileProblem) before
 * anything uses it; Chrome's identity (pid and start time) is read synchronously right after the spawn, while Chrome is
 * still this process's unreaped child, so its pid cannot have been reused; and the owner-death reaper is started with both
 * identities already captured, so a scanner that dies before the reaper's first look is still seen as gone.
 */
async function launch(chrome: string, noSandbox: boolean, timeoutMs: number, held: Held): Promise<string> {
  const tmpRoot = path.resolve(os.tmpdir());
  held.profile = mkdtempSync(path.join(tmpRoot, "twin-a11y-"));
  held.tmpRoot = tmpRoot;
  const problem = profileProblem(held.profile, tmpRoot);
  if (problem !== null) throw new Error(`refusing to run Chrome: ${problem}`);
  // The reaper exists BEFORE Chrome, with this scanner's identity already captured: no instant in which Chrome runs unwatched.
  const reaper = spawn(process.execPath, [...process.execArgv, REAPER, "reap-when-gone", String(OWNER.pid), OWNER.start, held.profile, tmpRoot],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  reaper.unref();
  const isUnrefable = (value: unknown): value is { unref: () => void } =>
    typeof value === "object" && value !== null && "unref" in value && typeof value.unref === "function";
  if (isUnrefable(reaper.stdin)) {
    reaper.stdin.unref();
  }
  held.reaper = reaper;
  const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${held.profile}`, "--no-first-run", ...(noSandbox ? ["--no-sandbox"] : []), "about:blank"];
  const proc = spawn(chrome, args, { stdio: ["ignore", "ignore", "pipe"] });
  held.proc = proc;
  held.chrome = { pid: proc.pid ?? 0, start: proc.pid ? startToken(proc.pid) : "" };
  if (held.chrome.start) reaper.stdin.write(`chrome ${String(held.chrome.pid)} ${held.chrome.start}\n`);
  return withTimeout(new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stderr.on("data", (d: Buffer) => { buf += d.toString(); const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m?.[1]) resolve(m[1]); });
    proc.on("error", (e) => { reject(new Error(`chrome could not start: ${e.message}`)); });
    proc.on("exit", (code, signal) => { reject(new Error(`chrome exited (${String(code ?? signal ?? "unknown")}) before listening: ${buf.trim().split("\n").slice(-1)[0] ?? ""}`)); });
  }), timeoutMs, `chrome did not start within ${String(timeoutMs)} ms`);
}

/**
 * Stop Chrome (TERM, then KILL after 5 s, through this process's own child handle), then anything still holding this run's
 * exact profile flag, each re-checked right before its signal, and remove the profile only if it is this run's (owned-chrome.ts
 * reap). A refusal or a profile that cannot be removed is a warning naming it, not a failure: the scan's result stands. Last,
 * the reaper is stopped through its own child handle: nothing is left for it to do.
 */
async function release(held: Held): Promise<void> {
  const proc = held.proc;
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => proc.kill("SIGKILL"), 5000);
      proc.once("exit", () => { clearTimeout(kill); resolve(); });
      proc.kill("SIGTERM");
    });
  }
  if (held.profile && held.tmpRoot) {
    try {
      const r = reap({ profile: held.profile, tmpRoot: held.tmpRoot, ...(held.chrome && held.chrome.start ? { chrome: held.chrome } : {}) });
      if (r.refused !== null) process.stderr.write(`twin:a11y warning — cleanup refused: ${r.refused}\n`);
    } catch (e) {
      process.stderr.write(`twin:a11y warning — could not remove the Chrome profile ${held.profile}: ${(e as Error).message}\n`);
    }
  }
  if (held.reaper && held.reaper.exitCode === null && held.reaper.signalCode === null) { try { held.reaper.kill("SIGKILL"); } catch { /* gone */ } }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The axe.run call: default rules, or (--all-rules) every rule enabled by id, returning what ran alongside the violations. */
function axeRunExpression(allRules: boolean): string {
  const options = allRules
    ? "{ resultTypes: ['violations'], rules: Object.fromEntries(axe.getRules().map((r) => [r.ruleId, { enabled: true }])) }"
    : "{ resultTypes: ['violations'] }";
  return `axe.run(document, ${options}).then(r => ({
    all: axe.getRules().map(x => x.ruleId),
    ran: [...r.violations, ...r.passes, ...r.incomplete, ...r.inapplicable].map(x => x.id),
    violations: r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, nodes: v.nodes.map(n => ({ target: n.target })) })),
  }))`;
}

async function scanOne(cdp: Cdp, surface: Surface, theme: Theme, axeSource: string, allRules = false): Promise<ScanRecord> {
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const s = <T = unknown>(m: string, p: Record<string, unknown> = {}) => cdp.send<T>(m, p, sessionId);
  const ev = async <T>(expression: string): Promise<T> => {
    const r = await s<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const settle = async () => {
    let last = "", since = Date.now();
    for (const t0 = Date.now(); Date.now() - t0 < SETTLE_MAX_MS; ) {
      await sleep(250);
      const t = await ev<string>("document.body ? document.body.innerText : ''");
      if (t !== last) { last = t; since = Date.now(); } else if (Date.now() - since > SETTLE_QUIET_MS) return;
    }
  };
  const crashed = async (): Promise<string | null> => {
    const text = await ev<string>("document.body ? document.body.innerText : ''");
    if (crashMessage(text) === null) return null;
    await ev("[...document.querySelectorAll('button')].find((b) => /show error/i.test(b.textContent || ''))?.click(); true");
    await sleep(300);
    const crashed = crashMessage(await ev<string>("document.body.innerText"));
    return crashed !== null && crashed.length > 0 ? crashed : "(no message shown)";
  };
  try {
    await s("Page.enable"); await s("Runtime.enable");
    await s("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await s("Page.navigate", { url: `file://${INTENT}` });
    await settle();
    const pageCrash = await crashed();
    if (pageCrash !== null) return { surface: surface.id, theme, ok: false, error: `the page crashed in the twin: ${pageCrash}` };
    // workspaces-tfl: the surface's scripted steps, in order. Each action's element must exist, and a focus or hover must
    // take (:focus-visible, :hover), so a step that silently did nothing is a named failure, never a scan of the wrong state.
    for (const [i, step] of (surface.steps ?? []).entries()) {
      const n = `step ${String(i + 1)}`;
      const problem = stepProblem(step);
      if (problem !== null) return { surface: surface.id, theme, ok: false, error: `${n} is malformed: ${problem}` };
      const action = stepAction(step);
      if (action !== null) {
        const sel = JSON.stringify(action.selector);
        if (!(await ev<boolean>(`!!document.querySelector(${sel})`))) return { surface: surface.id, theme, ok: false, error: `${n}: ${action.kind} target not found: ${action.selector}` };
        await ev(`document.querySelector(${sel}).scrollIntoView({ block: "center" }); true`);
        if (action.kind === "click") {
          await ev(`document.querySelector(${sel}).click(); true`);
        } else if (action.kind === "focus") {
          // A key press first, so the browser treats the focus as keyboard focus (what :focus-visible styles).
          await s("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
          await s("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
          await ev(`document.querySelector(${sel}).focus(); true`);
          if (!(await ev<boolean>(`document.querySelector(${sel}).matches(":focus-visible")`))) return { surface: surface.id, theme, ok: false, error: `${n}: focus did not take (:focus-visible): ${action.selector}` };
        } else {
          const at = await ev<{ x: number; y: number }>(`(() => { const r = document.querySelector(${sel}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
          await s("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
          await sleep(200);
          if (!(await ev<boolean>(`document.querySelector(${sel}).matches(":hover")`))) return { surface: surface.id, theme, ok: false, error: `${n}: hover did not take (:hover): ${action.selector}` };
        }
      }
      if (step.expect !== undefined) {
        const want = JSON.stringify(step.expect);
        let seen = false;
        for (const t0 = Date.now(); !seen && Date.now() - t0 < OPEN_MAX_MS; ) { await sleep(200); seen = await ev<boolean>(`!!document.querySelector(${want})`); }
        if (!seen) return { surface: surface.id, theme, ok: false, error: `${n}: did not appear: ${step.expect}` };
      }
      if (action?.kind === "click") {
        await settle();
        const stepCrash = await crashed();
        if (stepCrash !== null) return { surface: surface.id, theme, ok: false, error: `the page crashed after ${n}: ${stepCrash}` };
      }
    }
    await ev(axeSource + "\n;true");
    const raw = await ev<{ all: string[]; ran: string[]; violations: { id: string; impact: Violation["impact"]; help: string; helpUrl: string; nodes: { target: unknown[] }[] }[] }>(axeRunExpression(allRules));
    if (allRules) {
      const ran = new Set(raw.ran);
      const missed = raw.all.filter((id) => !ran.has(id));
      if (missed.length) return { surface: surface.id, theme, ok: false, error: `--all-rules: axe did not evaluate ${String(missed.length)} rule(s): ${missed.join(", ")}` };
    }
    const violations: Violation[] = raw.violations.map((v) => ({ id: v.id, impact: v.impact ?? null, help: v.help, helpUrl: v.helpUrl, targets: v.nodes.map((n) => n.target.map(String).join(" ")) }));
    return { surface: surface.id, theme, ok: true, violations };
  } catch (e) {
    return { surface: surface.id, theme, ok: false, error: (e as Error).message };
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const chrome = resolveChrome(args.chrome);
  const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
  const axeSource = readFileSync(axePath, "utf8");
  const axeVersion = (JSON.parse(readFileSync(path.join(path.dirname(axePath), "package.json"), "utf8")) as { version: string }).version;
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: UI_DIR, encoding: "utf8" }).stdout.trim() || "unknown";
  const only = args.only;
  const surfaces = only ? SURFACES.filter((s) => only.includes(s.id)) : SURFACES;
  if (surfaces.length === 0) fail("--only matched no surface");
  // Read before the scan: a missing or malformed baseline is known in a second, not after the whole run. --update may start
  // from no file (an empty baseline); --check may not.
  let baseline: A11yBaseline = {};
  if (args.mode) {
    if (existsSync(args.baseline)) {
      try { baseline = parseBaseline(readFileSync(args.baseline, "utf8")); } catch (e) { fail(`${args.baseline}: ${(e as Error).message}`); }
    } else if (args.mode === "check") {
      fail(`no baseline at ${args.baseline}`);
    }
  }
  mkdirSync(args.out, { recursive: true });
  const held: Held = {};
  let cdp: Cdp | undefined;
  let started = false;
  const records: ScanRecord[] = [];
  try {
    // Inside the cleanup scope: a Chrome that never answers is stopped and its profile removed like any other.
    cdp = await Cdp.connect(await launch(chrome, args.noSandbox, args.startTimeoutMs, held), args.startTimeoutMs);
    started = true;
    let built = "";
    for (const surface of surfaces) {
      if (surface.route !== built) {
        const b = spawnSync("npm", ["run", "twin:build"], { cwd: UI_DIR, env: { ...process.env, TWIN_ROUTE: surface.route }, encoding: "utf8", timeout: args.buildTimeoutMs, killSignal: "SIGKILL" });
        if (b.status !== 0) {
          const errorCode = b.error && "code" in b.error ? b.error.code : undefined;
          const why = errorCode === "ETIMEDOUT" ? `twin:build timed out after ${String(args.buildTimeoutMs)} ms` : `twin:build failed (${String(b.status ?? b.signal ?? "unknown")})`;
          for (const theme of THEMES) {
            records.push({ surface: surface.id, theme, ok: false, error: why });
            process.stdout.write(`FAILED: ${why}  ${surface.id} [${theme}]\n`);
          }
          built = "";
          continue;
        }
        built = surface.route;
      }
      for (const theme of THEMES) {
        const r = await withTimeout(scanOne(cdp, surface, theme, axeSource, args.allRules), args.surfaceTimeoutMs, `timed out after ${String(args.surfaceTimeoutMs)} ms`)
          .catch((e: unknown): ScanRecord => ({ surface: surface.id, theme, ok: false, error: (e instanceof Error ? e.message : String(e)) }));
        records.push(r);
        process.stdout.write(`${r.ok ? `${String(r.violations.length)} rule(s)` : `FAILED: ${r.error}`}  ${surface.id} [${theme}]\n`);
      }
    }
  } finally {
    // The report first (only for a scan that started): a cleanup failure must not lose it.
    if (started) {
      writeFileSync(path.join(args.out, "a11y-report.json"), JSON.stringify({ axeVersion, commit, ruleSet: args.allRules ? "all" : "default", records, rules: summarizeByRule(records), notScanned: NOT_SCANNED, dialogsNotScanned: DIALOGS_NOT_SCANNED }, null, 1));
      writeFileSync(path.join(args.out, "a11y-report.md"), renderMarkdown(records, NOT_SCANNED, { axeVersion, commit, ruleSet: args.allRules ? "all" : "default" }, DIALOGS_NOT_SCANNED));
      process.stdout.write(`report: ${path.join(args.out, "a11y-report.md")}\n`);
    }
    cdp?.close();
    await release(held);
  }
  if (args.mode) {
    const outcome = gateOutcome(args.mode, records, baseline, surfaces, args.acceptNew);
    if (outcome.write !== undefined) writeFileSync(args.baseline, outcome.write);
    (outcome.exitCode === 0 ? process.stdout : process.stderr).write(outcome.message + "\n");
    process.exitCode = outcome.exitCode;
  } else {
    const outcome = plainScanOutcome(records, surfaces);
    (outcome.exitCode === 0 ? process.stdout : process.stderr).write(outcome.message + "\n");
    process.exitCode = outcome.exitCode;
  }
}

// workspaces-o9o.184: exit once main is done (the report written, cleanup awaited). A DevTools peer that never completes the
// WebSocket close, or a scan still pending past its timeout, must not keep the scanner alive after its work.
main().then(() => process.exit(process.exitCode ?? 0), (e: unknown) => fail((e as Error).message));

// workspaces-ob79.3: every CLI-through-TUI JSON reader (crash-cart pass-through,
// openTerminalInWindow, and tui-harness rig up / ps / queue parses) follows the ob79
// guided refusal document contract — including a 2xx guided-refusal document carrying
// top-level non-empty `what_to_do` — and never parses a refusal as success or a crash.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp as mkdtempAsync, readFile, rm, writeFile as writeFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { HcAttachEnd } from "../../daemon/src/adapters/hc-attach.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { crashCartRenderOpts, probeCrashCart } from "../src/crash-cart/from-emit.js";
import { DaemonRefusalError } from "../src/refusal.js";
import { openTerminalInWindow } from "../src/terminals/open-window.js";
import {
  canRunTuiHarness,
  evaluateRigUpOutcome,
  FIXTURE_ROOT,
  onlyStagedBlocked,
  rigUpRefusal,
  startTuiHarness,
  upAsStaged,
  type TuiHarness,
} from "./helpers/tui-harness.js";

const RIG_LIST = "GET /api/rigs/summary";
const HEALTHZ = "GET /healthz";
const SCREEN_WAIT_MS = 30_000;
const START_MS = 60_000;
const ROW_MS = (START_MS + SCREEN_WAIT_MS) * MAX_LOAD_SCALE;

describe("workspaces-ob79.3: crash-cart pass-through follows the ob79 refusal document", () => {
  const hint = "Connect to the trusted tailnet before retrying.";

  it("probeCrashCart recognises a pure ob79 refusal document (no state field) as a refusal with whatToDo", async () => {
    const doc = JSON.stringify({ ok: false, error: "outside_tailnet", what_to_do: hint });
    const opts = await probeCrashCart(() => Promise.resolve(doc));
    expect(opts).toEqual({
      refusal: { method: "GET", route: "/healthz", status: 0, error: "outside_tailnet", whatToDo: hint },
    });
    expect(opts.daemonState).toBeUndefined();
    expect(opts.unavailable).toBeUndefined();
    expect(opts.crashCart).toBeUndefined();
  });

  it("probeCrashCart and crashCartRenderOpts recognise a 2xx guided-refusal document with state:'up' as a refusal, never UP", async () => {
    const doc = { ok: false, status: 200, state: "up" as const, error: "outside_tailnet", what_to_do: hint };
    const probed = await probeCrashCart(() => Promise.resolve(JSON.stringify(doc)));
    expect(probed).toEqual({
      refusal: { method: "GET", route: "/healthz", status: 200, error: "outside_tailnet", whatToDo: hint },
    });
    const rendered = crashCartRenderOpts(doc);
    expect(rendered).toEqual({
      refusal: { method: "GET", route: "/healthz", status: 200, error: "outside_tailnet", whatToDo: hint },
    });
  });

  it("probeCrashCart recognises a refusal document carrying state:'down' + discovery as a refusal, never offering restore", async () => {
    const doc = {
      ok: false,
      status: 200,
      state: "down" as const,
      error: "outside_tailnet",
      what_to_do: hint,
      discovery: {
        header: { lastActivityAt: "2026-12-07T02:00:00Z" },
        foundOnHost: [{ rigName: "alpha", seatCount: 1, resumableCount: 1, lastActiveAt: "2026-12-07T02:00:00Z" }],
        whereWorkStopped: [],
      },
    };
    const probed = await probeCrashCart(() => Promise.resolve(JSON.stringify(doc)));
    expect(probed.refusal).toEqual({
      method: "GET",
      route: "/healthz",
      status: 200,
      error: "outside_tailnet",
      whatToDo: hint,
    });
    expect(probed.daemonState).toBeUndefined();
    expect(probed.crashCart).toBeUndefined();
  });

  it("probeCrashCart recognises top-level what_to_do on state:'unverified' without evidence.guidance", async () => {
    const doc = {
      ok: false,
      error: "outside_tailnet",
      what_to_do: hint,
      state: "unverified" as const,
      evidence: { pidState: "alive", probeResult: "guided", failedSignal: "HTTP 200" },
    };
    const probed = await probeCrashCart(() => Promise.resolve(JSON.stringify(doc)));
    expect(probed.refusal).toEqual({
      method: "GET",
      route: "/healthz",
      status: 0,
      error: "outside_tailnet",
      whatToDo: hint,
    });
    expect(probed.daemonState).toBeUndefined();
  });

  it("negative control: ordinary state:'up' without what_to_do (or blank what_to_do / advice-only fields) stays normal UP", async () => {
    expect(await probeCrashCart(() => Promise.resolve(JSON.stringify({ state: "up", guidance: "ordinary advice" })))).toEqual({});
    expect(await probeCrashCart(() => Promise.resolve(JSON.stringify({ state: "up", what_to_do: "   " })))).toEqual({});
  });

  it("real main.ts child process exits 1 with restored terminal and single hint on ambient ob79 refusal document", async () => {
    const root = await mkdtempAsync(path.join(tmpdir(), "ob79-cc-ambient-"));
    const cli = path.join(root, "rig.mjs");
    await writeFileAsync(
      cli,
      `const args = process.argv.slice(2);\nif (args[0] === "crash-cart") { console.log(JSON.stringify({ ok: false, error: "outside_tailnet", what_to_do: ${JSON.stringify(hint)} })); console.error("what to do: " + ${JSON.stringify(hint)}); process.exit(1); }\nelse if (args[0] === "config") console.log(JSON.stringify({ value: "UTC" }));\n`,
    );
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|AWS_|HC_)/.test(key)));
    Object.assign(env, {
      HOME: root, TMPDIR: root, TMP: root, TEMP: root, TSX_DISABLE_CACHE: "1",
      OPENRIG_HOME: root, OPENRIG_TUI_CLI_ENTRY: cli,
      OPENRIG_TUI_SOCKET: path.join(root, "t.sock"), AWS_EC2_METADATA_DISABLED: "true",
    });
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../dist/main.js", import.meta.url)), "--demo", "--instance", "ob79a", "--no-color"],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { errors += String(chunk); });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error(`TUI did not exit on ambient refusal; stderr=${errors} stdout=${output.slice(-500)}`)); }, 10_000 * MAX_LOAD_SCALE);
        child.once("exit", (c) => { clearTimeout(timer); resolve(c); });
      });
      expect(code).toBe(1);
      expect(output).toContain("\x1b[?25h\x1b[?1049l");
      expect(errors).toContain("outside_tailnet");
      expect(errors.split(hint)).toHaveLength(2);
    } finally {
      child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000 * MAX_LOAD_SCALE);

  it("real main.ts child process shows 2xx guided-refusal document on action retry and blocks further retries", async () => {
    const root = await mkdtempAsync(path.join(tmpdir(), "ob79-cc-retry-"));
    const cli = path.join(root, "rig.mjs");
    const log = path.join(root, "calls");
    await writeFileAsync(
      cli,
      `import { appendFileSync, readFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nif (args[0] === "crash-cart") { appendFileSync(${JSON.stringify(log)}, "probe\\n"); const n = readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length; if (n === 1) { console.log(JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: "timeout", failedSignal: "unavailable" } })); process.exit(1); } else { console.log(JSON.stringify({ ok: false, status: 200, state: "up", error: "outside_tailnet", what_to_do: ${JSON.stringify(hint)} })); process.exit(0); } } else if (args[0] === "config") console.log(JSON.stringify({ value: "UTC" })); else appendFileSync(${JSON.stringify(log)}, "unexpected " + args.join(" ") + "\\n");\n`,
    );
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|AWS_|HC_)/.test(key)));
    Object.assign(env, {
      HOME: root, TMPDIR: root, TMP: root, TEMP: root, TSX_DISABLE_CACHE: "1",
      OPENRIG_HOME: root, OPENRIG_TUI_CLI_ENTRY: cli,
      OPENRIG_TUI_SOCKET: path.join(root, "t.sock"), AWS_EC2_METADATA_DISABLED: "true",
    });
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../dist/main.js", import.meta.url)), "--demo", "--instance", "ob79r", "--no-color"],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { errors += String(chunk); });
    const exit: Promise<number | null> = new Promise((resolve) => child.once("exit", (c) => { resolve(c); }));
    async function until(check: () => boolean): Promise<void> {
      const bound = waitBound(8_000);
      while (!check()) {
        if (child.exitCode !== null || child.signalCode !== null || bound.expired()) {
          throw waitTimedOut(`TUI did not reach refusal frame: ${errors}\n${output.slice(-2000)}`, bound);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      await until(() => output.includes("cannot verify the daemon"));
      child.stdin.write("r");
      await until(() => output.includes(hint));
      const lastFrame = output.slice(output.lastIndexOf("\x1b[H"));
      expect(lastFrame.split(hint)).toHaveLength(2);
      child.stdin.write("rs\r");
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(child.exitCode).toBeNull();
      expect(await readFile(log, "utf8")).toBe("probe\nprobe\n");
    } finally {
      child.kill("SIGKILL");
      await exit;
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000 * MAX_LOAD_SCALE);
});

describe("workspaces-ob79.3: tui-harness rig up parse rejects guided-refusal documents", () => {
  const spec = join(FIXTURE_ROOT, "topo-tui-blocked.yaml");
  const all = ["dev.refused", "dev.held", "dev.fine"];
  const hint = "Connect to the trusted tailnet before running rig up.";

  it("upAsStaged rejects a 2xx guided-refusal document even when exit code is 0", () => {
    expect(upAsStaged({ code: 0, stdout: JSON.stringify({ status: "ok", what_to_do: hint }) }, [], spec)).toBe(false);
    expect(upAsStaged({ code: 0, stdout: JSON.stringify({ ok: false, error: "outside_tailnet", what_to_do: hint }) }, [], spec)).toBe(false);
    // Positive control: ordinary 2xx success (including non-refusal advice fields) stays accepted.
    expect(upAsStaged({ code: 0, stdout: JSON.stringify({ status: "ok", guidance: "ordinary advice" }) }, [], spec)).toBe(true);
  });

  it("onlyStagedBlocked rejects an ob79 refusal document even when partial stages match the staged roster", () => {
    const refusedPartial = JSON.stringify({
      ok: false,
      error: "outside_tailnet",
      what_to_do: hint,
      status: "partial",
      stages: [
        {
          stage: "import_rig",
          status: "blocked",
          detail: { code: "attention_required", attentionNodes: all.map((logicalId) => ({ logicalId })) },
        },
      ],
    });
    expect(onlyStagedBlocked(refusedPartial, all, all)).toBe(false);
    expect(upAsStaged({ code: 1, stdout: refusedPartial }, all, spec)).toBe(false);
  });

  it("evaluateRigUpOutcome returns refused (never poll or started) even when refusal text mentions 'may STILL BE IN PROGRESS'", () => {
    const stdout = JSON.stringify({
      ok: false,
      status: 200,
      error: "outside_tailnet: may STILL BE IN PROGRESS",
      what_to_do: hint,
    });
    expect(rigUpRefusal(stdout)).toEqual({
      method: "POST",
      route: "/api/rigs/up",
      status: 200,
      error: "outside_tailnet: may STILL BE IN PROGRESS",
      whatToDo: hint,
    });
    expect(evaluateRigUpOutcome({ code: 1, stdout, stderr: "may STILL BE IN PROGRESS" }, [], spec)).toEqual({
      kind: "refused",
      refusal: {
        method: "POST",
        route: "/api/rigs/up",
        status: 200,
        error: "outside_tailnet: may STILL BE IN PROGRESS",
        whatToDo: hint,
      },
    });
    expect(evaluateRigUpOutcome({ code: 0, stdout, stderr: "" }, [], spec).kind).toBe("refused");
    // Positive controls: non-refusal timeout polls; clean exit 0 starts.
    expect(evaluateRigUpOutcome({ code: 1, stdout: "", stderr: "may STILL BE IN PROGRESS" }, [], spec)).toEqual({ kind: "poll" });
    expect(evaluateRigUpOutcome({ code: 0, stdout: JSON.stringify({ status: "ok" }), stderr: "" }, [], spec)).toEqual({ kind: "started" });
  });
});

describe("workspaces-ob79.3: openTerminalInWindow follows the ob79 refusal document", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  function stubCli(result: unknown, exitCode = 0): string {
    const root = mkdtempSync(join(tmpdir(), "ob79-window-"));
    roots.push(root);
    const entry = join(root, "rig.mjs");
    writeFileSync(entry, `process.stdout.write(${JSON.stringify(JSON.stringify(result))});\nprocess.exit(${String(exitCode)});\n`);
    return entry;
  }

  const hint = "Connect to the trusted tailnet before opening terminals.";
  const opened = { provider: "herdr", ok: true, opened: ["operator"], absent: [], degraded: [], pages: 1 };

  it("rejects a 2xx guided-refusal document (exit 0 with opened tiles) with DaemonRefusalError", async () => {
    const entry = stubCli({ ...opened, error: "outside_tailnet", what_to_do: hint }, 0);
    await expect(openTerminalInWindow("rig:team", "http://127.0.0.1:7433", entry)).rejects.toSatisfy(
      (err: unknown) => err instanceof DaemonRefusalError && err.refusal.error === "outside_tailnet" && err.refusal.whatToDo === hint,
    );
  });

  it("rejects an ob79 refusal document (exit 1 without opened array) with DaemonRefusalError preserving whatToDo", async () => {
    const entry = stubCli({ ok: false, error: "outside_tailnet", what_to_do: hint }, 1);
    await expect(openTerminalInWindow("rig:team", "http://127.0.0.1:7433", entry)).rejects.toSatisfy(
      (err: unknown) => err instanceof DaemonRefusalError && err.refusal.error === "outside_tailnet" && err.refusal.whatToDo === hint && err.message.includes(`what to do: ${hint}`),
    );
  });

  it("negative control: ordinary opened response without what_to_do still succeeds", async () => {
    const entry = stubCli({ ...opened, notes: ["ordinary advice"] }, 0);
    expect(await openTerminalInWindow("rig:team", "http://127.0.0.1:7433", entry)).toEqual({ ...opened, notes: ["ordinary advice"] });
  });
});

describe.skipIf(!canRunTuiHarness())("workspaces-ob79.3: real-TUI row through startTuiHarness on 2xx guided-refusal document", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  let end: HcAttachEnd;
  const hint = "OB79 connect this host before continuing.";
  beforeAll(async () => {
    h = await startTuiHarness({
      cols: 120,
      rows: 36,
      daemonAnswers: {
        [RIG_LIST]: "no-answer",
        [HEALTHZ]: { status: 200, body: JSON.stringify({ ok: false, error: "outside_tailnet", what_to_do: hint }) },
      },
    });
    stopHarness = () => h.stop();
    end = await h.waitForEnd(SCREEN_WAIT_MS);
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);

  it("restores the terminal, reports the 2xx guided-refusal hint once, and exits 1", () => {
    if (!h.answers) throw new Error("expected daemon answer server on harness");
    expect(h.answers.served(RIG_LIST)).toBeGreaterThan(0);
    expect(h.answers.served(HEALTHZ)).toBeGreaterThan(0);
    expect(end).toMatchObject({ reason: "program_ended", exitCode: 1 });
    const output = h.output();
    expect(output.split(hint)).toHaveLength(2);
    expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeGreaterThanOrEqual(0);
    expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeLessThan(output.indexOf(hint));
  });
});

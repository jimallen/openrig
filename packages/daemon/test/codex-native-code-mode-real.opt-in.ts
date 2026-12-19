// workspaces-vf4pb.4 real-agent proof (opt-in, not collected by the suite). A fresh Codex seat with code_mode: true, launched by
// the real CodexRuntimeAdapter into a private hc core (helpers/hc-scratch.ts, never the host's), runs Codex's native code mode:
// its argv carries --enable code_mode_host and no openrig_code_mode MCP server, no code-mode-mcp-server.js child runs, and its
// rollout shows exec cells for an ordinary task. It drives the signed-in Codex account, so it runs only with
// OPENRIG_E2E_REAL_CODEX=1:
//   OPENRIG_E2E_REAL_CODEX=1 npx vitest run -c vitest.opt-in.config.ts test/codex-native-code-mode-real.opt-in.ts
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import nodePath from "node:path";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { resolveSharedDocsRoot } from "../src/openrig-compat.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanEnv["TMUX"];
delete cleanEnv["TMUX_TMPDIR"];
let core: HcScratch | undefined;
const REAL_CODEX_OPT_IN = process.env["OPENRIG_E2E_REAL_CODEX"] === "1";

function preflightOk(): boolean {
  if (!REAL_CODEX_OPT_IN) return false;
  try {
    if (findHc() === null) return false;
    execFileSync("sh", ["-c", "command -v codex"], { env: cleanEnv, stdio: "ignore" });
    return fs.existsSync(nodePath.join(os.homedir(), ".codex", "auth.json"));
  } catch { return false; }
}

function realFsOps(): NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["fsOps"]> {
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    listFiles: (dir: string) => fs.readdirSync(dir),
    statMode: (p: string) => fs.statSync(p).mode,
    chmod: (p: string, m: number) => { fs.chmodSync(p, m); },
    homedir: os.homedir(),
  };
}

interface Proc { pid: number; ppid: number; args: string }
function processes(): Proc[] {
  return execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf-8" }).split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] ?? "" }] : [];
  });
}

function rolloutFor(codexHome: string, cwd: string): string | null {
  const root = nodePath.join(codexHome, "sessions");
  if (!fs.existsSync(root)) return null;
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).map((f) => nodePath.join(root, f));
  for (const f of files) {
    const first = fs.readFileSync(f, "utf-8").split("\n")[0] ?? "";
    try {
      const o = JSON.parse(first) as { type?: string; payload?: { cwd?: string } };
      if (o.type === "session_meta" && o.payload?.cwd === cwd) return f;
    } catch { /* not a rollout header */ }
  }
  return null;
}

afterAll(() => { core?.cleanup(); });

describe("workspaces-vf4pb.4: a fresh code_mode Codex seat runs Codex's native code mode (real codex, private hc core)", () => {
  it.runIf(preflightOk())("launches with --enable code_mode_host and no openrig MCP server, and works in exec cells", async () => {
    core = startHcScratch();
    const realTmux = new HcAdapter(core.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
    expect(await realTmux.listSessions()).toEqual([]);
    const SEAT = "dev-probe@vf4pb4-rig";
    const cwd = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "vf4pb4-e2e-")));
    for (const [name, body] of [["a.txt", "alpha"], ["b.txt", "beta"], ["c.txt", "gamma"]] as const) fs.writeFileSync(nodePath.join(cwd, name), body + "\n");
    execFileSync("sh", ["-c", "git init -q && git add . && git -c user.name=p -c user.email=p@example.invalid commit -qm 'seed probe files'"], { cwd, env: hermeticGitEnv(cleanEnv) });
    fs.mkdirSync(nodePath.join(resolveSharedDocsRoot(), "rigs", "vf4pb4-rig", "state", "dev"), { recursive: true });
    expect(await realTmux.createSession(SEAT, cwd)).toEqual({ ok: true });
    await sleep(200);

    // The pane's interactive shell may still be starting (plugin installs on a fresh home); hc refuses a write until it settles.
    let lastScreen = "", stableFor = 0;
    for (let i = 0; i < 120 && stableFor < 3; i++) {
      await sleep(1000);
      const screen = (await realTmux.capturePaneContent(SEAT, 0).catch(() => null)) ?? "";
      stableFor = screen === lastScreen && screen.includes(nodePath.basename(cwd)) ? stableFor + 1 : 0;
      lastScreen = screen;
    }
    const adapter = new CodexRuntimeAdapter({ tmux: realTmux, fsOps: realFsOps(), listProcesses: () => [] });
    const binding: NodeBinding = {
      id: "b1", nodeId: mintNodeId("n1"), tmuxSession: mintSessionName(SEAT), tmuxWindow: null, tmuxPane: null,
      updatedAt: timeTextOf(""), cwd, codeMode: true,
      // The live rig's seats run full_bypass (-s danger-full-access -a never); this host's bubblewrap sandbox fails, which
      // would stop an ordinary read at an approval prompt.
      launchPosture: "full_bypass",
    };
    const trustApprover = (async () => {
      for (let i = 0; i < 85; i++) {
        await sleep(1000);
        const c = (await realTmux.capturePaneContent(SEAT, 0).catch(() => null)) ?? "";
        if (c.includes("Do you trust the contents of this directory") || c.includes("Trust this folder?")) {
          await realTmux.sendKeys(SEAT, ["Enter"], undefined, { blocked: "allow" }).catch(() => { return; });
          return;
        }
      }
    })();
    const launched = await adapter.launchHarness(binding, { name: mintSessionName(SEAT) });
    await trustApprover.catch(() => { return; });
    console.log("[vf4pb4-e2e] launch=" + JSON.stringify(launched).slice(0, 1500));
    console.log("[vf4pb4-e2e] pane=" + JSON.stringify(((await realTmux.capturePaneContent(SEAT, 60).catch(() => null)) ?? "").slice(-1500)));

    const codex = processes().find((p) => p.args.includes(" -C " + cwd) || p.args.includes(" -C '" + cwd + "'"));
    expect(codex, "a codex process for the probe seat runs").toBeTruthy();
    if (!codex) return;
    const children = processes().filter((p) => p.ppid === codex.pid);
    console.log("[vf4pb4-e2e] codex argv=" + codex.args);
    console.log("[vf4pb4-e2e] children=" + JSON.stringify(children.map((c) => c.args.slice(0, 160))));
    expect(codex.args).toContain("--enable code_mode_host");
    expect(codex.args).not.toContain("openrig_code_mode");
    expect(children.some((c) => c.args.includes("code-mode-mcp-server.js"))).toBe(false);

    await sleep(4000);
    await realTmux.sendText(SEAT, "Read a.txt, b.txt and c.txt in this repository and show the last git commit subject. Then reply with the three file contents joined by plus signs, nothing else.");
    await sleep(500);
    await realTmux.sendKeys(SEAT, ["Enter"], undefined, { blocked: "allow" });
    let answered = false;
    for (let i = 0; i < 240 && !answered; i++) {
      await sleep(1000);
      answered = ((await realTmux.capturePaneContent(SEAT, 200).catch(() => null)) ?? "").includes("alpha+beta+gamma");
    }
    console.log("[vf4pb4-e2e] final pane=" + JSON.stringify(((await realTmux.capturePaneContent(SEAT, 80).catch(() => null)) ?? "").slice(-2500)));

    console.log("[vf4pb4-e2e] answered=" + String(answered));
    let environ: string[] = [];
    try { environ = fs.readFileSync("/proc/" + String(codex.pid) + "/environ", "utf-8").split("\0"); } catch { /* a process the test cannot read: fall back to ~/.codex */ }
    const codexHome = environ.find((e) => e.startsWith("CODEX_HOME="))?.slice("CODEX_HOME=".length) ?? nodePath.join(os.homedir(), ".codex");
    const rollout = rolloutFor(codexHome, cwd);
    expect(rollout, "the probe seat's rollout exists").toBeTruthy();
    if (!rollout) return;
    let execCells = 0, batched = 0, nested = 0, mcpOpenrig = 0;
    const topTools: string[] = [];
    for (const line of fs.readFileSync(rollout, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      const o = JSON.parse(line) as { type?: string; payload?: { type?: string; name?: string; input?: string; tools?: { name?: string; tools?: { name?: string }[] }[] } };
      const p = o.payload;
      if (p?.type === "additional_tools") for (const ns of p.tools ?? []) for (const t of ns.tools ?? []) topTools.push((ns.name ?? "") + "." + (t.name ?? ""));
      if (p?.type === "custom_tool_call" && p.name === "exec") {
        execCells += 1;
        const calls = (p.input ?? "").match(/tools\.[A-Za-z_]+\(/g) ?? [];
        nested += calls.length;
        if (calls.length > 1 || (p.input ?? "").includes("Promise.all")) batched += 1;
      }
      if (line.includes("openrig_code_exec")) mcpOpenrig += 1;
    }
    console.log("[vf4pb4-e2e] rollout=" + rollout + " execCells=" + String(execCells) + " batched=" + String(batched) + " nested=" + String(nested) + " openrigMentions=" + String(mcpOpenrig) + " topTools=" + JSON.stringify(topTools));
    expect(topTools).toContain("functions.exec");
    expect(execCells).toBeGreaterThan(0);
    expect(mcpOpenrig).toBe(0);
    expect(answered, "the seat answered the ordinary task").toBe(true);
  }, 420_000);
});

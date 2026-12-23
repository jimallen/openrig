import { systemClock } from "../src/adapters/system-clock.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { createHash } from "node:crypto";
// OPR.0.4.6.PI1 — hermetic tests for the Pi runtime adapter, the resume
// adapter, and the runner protocol builders. No live Pi: launch/resume/fork
// COMMAND CONSTRUCTION, sidecar-driven token capture, trust-flag posture, and
// the deny-by-default env allowlist (BR-3) are all pure/fake-backed. The live
// legs are the VM proof contract.

import nodePath from "node:path";
import { describe, it, expect, vi } from "vitest";
import { NO_STARTUP_SEND, type NodeBinding, type ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { PiRuntimeAdapter, type PiAdapterFsOps } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import {
  piSeatPaths, buildPiRunnerCommand, buildPiChildArgs, buildPiChildEnv,
  providerFromModel, parsePiRunnerState, buildPendingRunnerState, PI_RUNNER_READY_MARKER,
} from "../src/adapters/pi-runner-protocol.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const STATE_ROOT = "/openrig-home/state/pi";
const RUNNER = "/daemon-dist/adapters/pi-runner.js";
const SESSION = "devpi-a@some-rig";
const SESSION_FILE = `${STATE_ROOT}/${SESSION}/sessions/2026-07-06T10-00-00_0197a2f0.jsonl`;
const PI_FLOOR_EFFECT = {
  runtime: "pi",
  axis: "resource_trust",
  state: "observed",
  value: "no-approve",
} as const;

function mockTmux(overrides?: {
  hostKind?: "tmux" | "hc";
  sendText?: (target: string, text: string) => Promise<TmuxResult>;
  sendShellCommand?: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys?: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent?: (target: string, lines?: number) => Promise<string | null>;
  hasSession?: (target: string) => Promise<boolean>;
  probeSession?: (target: string) => Promise<{ state: "present" } | { state: "absent" } | { state: "transport_unavailable"; cause: string }>;
  getPaneCommand?: (target: string) => Promise<string | null>;
}) {
  return stubOf<TmuxAdapter>({
    ...(overrides?.hostKind !== undefined ? { hostKind: overrides.hostKind } : {}),
    sendText: overrides?.sendText ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    sendShellCommand: overrides?.sendShellCommand ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? vi.fn(() => Promise.resolve({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? vi.fn(() => Promise.resolve("")),
    hasSession: overrides?.hasSession ?? vi.fn(() => Promise.resolve(true)),
    ...(overrides?.probeSession !== undefined ? { probeSession: overrides.probeSession } : {}),
    getPaneCommand: overrides?.getPaneCommand ?? vi.fn(() => Promise.resolve("node")),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
  });
}

/** Extract the --launch-id value the adapter typed into the pane (the runner
 *  would stamp this into its sidecar writes). */
function launchIdFrom(cmd: string): string {
  const m = /--launch-id '([^']+)'/.exec(cmd);
  if (!m) throw new Error("typed command carries no --launch-id");
  return must(m[1]);
}

/** In-memory fs. `files` maps absolute path -> content. */
function memFs(files: Record<string, string> = {}): PiAdapterFsOps & { files: Record<string, string>; dirs: Set<string> } {
  const dirs: Set<string> = new Set();
  return {
    files,
    dirs,
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return must(files[p]);
    },
    readFileBytes: (p) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return Buffer.from(must(files[p])); },
    readPersonaRole: (p) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); const raw = Buffer.from(must(files[p])); return { content: raw.toString("utf8"), raw, realPath: p }; },
    writeFile: (p, c) => { files[p] = c; },
    exists: (p) => p in files || dirs.has(p),
    mkdirp: (p) => { dirs.add(p); },
    listFiles: () => [],
  };
}

function readyState(sessionFile: string = SESSION_FILE, launchId?: string): string {
  return JSON.stringify({ ready: true, launchId, sessionFile, sessionId: "0197a2f0", updatedAt: "2026-07-06T10:00:01Z" });
}

function adapterWith(
  fs: PiAdapterFsOps,
  tmux: TmuxAdapter,
  trust?: "approve" | "no-approve",
  sleep?: (ms: number) => Promise<void>,
) {
  return new PiRuntimeAdapter({
      clock: systemClock,
    tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER,
    trustPosture: trust, sleep: sleep ?? (async () => { await Promise.resolve(); }),
  });
}

// ── protocol builders ─────────────────────────────────────────────────────────

describe("pi-runner-protocol", () => {
  it("derives the seat state layout from stateRoot + sessionName", () => {
    const p = piSeatPaths(STATE_ROOT, SESSION);
    expect(p.agentDir).toBe(nodePath.join(STATE_ROOT, SESSION, "agent"));
    expect(p.sessionsDir).toBe(nodePath.join(STATE_ROOT, SESSION, "sessions"));
    expect(p.runnerStatePath).toBe(nodePath.join(STATE_ROOT, SESSION, "runner-state.json"));
  });

  it("builds the pane command with an EXPLICIT trust flag (BR-5) and no @file args", () => {
    const cmd = buildPiRunnerCommand({
      runnerEntryPath: RUNNER, sessionName: mintSessionName(SESSION), stateRoot: STATE_ROOT,
      cwd: "/work", trust: "no-approve", model: "zai/glm-5.2", launchId: "launch-1",
    });
    expect(cmd).toContain(`node '${RUNNER}'`);
    expect(cmd).toContain("--launch-id 'launch-1'");
    expect(cmd).toContain("--no-approve");
    expect(cmd).toContain("--model 'zai/glm-5.2'");
    // No ARG starts with "@" (Pi's @file form). "@" INSIDE a value is fine —
    // the canonical session name (pod-member@rig) always carries one.
    expect(cmd).not.toMatch(/ '@| @/);
  });

  it("passes --session for resume and --fork for fork, never both", () => {
    const resume = buildPiRunnerCommand({
      runnerEntryPath: RUNNER, sessionName: mintSessionName(SESSION), stateRoot: STATE_ROOT,
      cwd: "/work", trust: "approve", sessionFile: SESSION_FILE, launchId: "launch-1",
    });
    expect(resume).toContain(`--session '${SESSION_FILE}'`);
    expect(resume).not.toContain("--fork");
    expect(resume).not.toContain("--resume"); // the picker is forbidden in managed paths

    const fork = buildPiRunnerCommand({
      runnerEntryPath: RUNNER, sessionName: mintSessionName(SESSION), stateRoot: STATE_ROOT,
      cwd: "/work", trust: "approve", forkRef: SESSION_FILE, launchId: "launch-1",
    });
    expect(fork).toContain(`--fork '${SESSION_FILE}'`);
    expect(fork).not.toContain("--session ");
  });

  it("builds pi child argv with rpc mode, explicit --session-dir, --name, and trust", () => {
    const args = buildPiChildArgs({
      sessionsDir: "/seat/sessions", sessionName: SESSION, trust: "no-approve", model: "kimi-coding/k2p7",
    });
    expect(args).toEqual([
      "--mode", "rpc",
      "--session-dir", "/seat/sessions",
      "--name", SESSION,
      "--no-approve",
      "--model", "kimi-coding/k2p7",
    ]);
  });

  it("OF-148: a dash-leading session name travels as its own argv element after a separate --name", () => {
    // Measured against the installed Pi 1.3.0 and 1.1.0 (dist/cli/args.js): `--name` takes the NEXT argument verbatim,
    // whatever it starts with, while `--name=-x` is not a known option and lands in unknownFlags, so the seat would
    // run without its name. Do not "fix" this to the `--name=` form claude uses.
    const args = buildPiChildArgs({ sessionsDir: "/s", sessionName: "-dash-name@rig", trust: "approve" });
    expect(args.indexOf("--name")).toBeGreaterThanOrEqual(0);
    expect(args[args.indexOf("--name") + 1]).toBe("-dash-name@rig");
    expect(args.some((arg) => arg.startsWith("--name="))).toBe(false);
  });

  it("prefers --session over --fork in child argv (mutual exclusion upstream)", () => {
    const args = buildPiChildArgs({
      sessionsDir: "/s", sessionName: SESSION, trust: "approve",
      sessionFile: "/a.jsonl", forkRef: "/b.jsonl",
    });
    expect(args).toContain("--session");
    expect(args).not.toContain("--fork");
  });

  it("parses provider from provider/id model declarations", () => {
    expect(providerFromModel("zai/glm-5.2")).toBe("zai");
    expect(providerFromModel("kimi-coding/k2p7")).toBe("kimi-coding");
    expect(providerFromModel("glm-5.2")).toBeNull();
    expect(providerFromModel(undefined)).toBeNull();
  });

  it("rejects malformed runner-state JSON honestly", () => {
    expect(parsePiRunnerState("not json")).toBeNull();
    expect(parsePiRunnerState("[]")).toBeNull();
    expect(parsePiRunnerState(JSON.stringify({ ready: "yes", updatedAt: "t" }))).toBeNull();
    expect(parsePiRunnerState(readyState())).toMatchObject({ ready: true, sessionFile: SESSION_FILE });
  });
});

describe("buildPiChildEnv — deny-by-default allowlist (BR-3)", () => {
  it("carries the seat's Beads actor to Pi shell tools", () => {
    const env = buildPiChildEnv({ BEADS_ACTOR: "seat@rig", UNRELATED_SECRET: "private" }, { agentDir: "/a", sessionsDir: "/s" });
    expect(env["BEADS_ACTOR"]).toBe("seat@rig");
    expect(env).not.toHaveProperty("UNRELATED_SECRET");
  });
  const source = {
    PATH: "/usr/bin", HOME: "/home/seat", TERM: "xterm",
    AWS_SECRET_ACCESS_KEY: "leak-me", OPENRIG_ACTIVITY_HOOK_TOKEN: "secret",
    GITHUB_TOKEN: "leak-me-too", ZAI_API_KEY: "zai-key", KIMI_API_KEY: "kimi-key",
    OPENROUTER_API_KEY: "or-key", MINIMAX_API_KEY: "minimax-key",
  };

  it("preserves managed identity and instance/context provenance, not ambient OpenRig settings", () => {
    const managed = {
      OPENRIG_NODE_ID: "node-17", OPENRIG_SESSION_NAME: SESSION,
      OPENRIG_HOME: "/private/instance", OPENRIG_URL: "http://127.0.0.1:17433",
      OPENRIG_HOST: "127.0.0.1", OPENRIG_PORT: "17433",
      OPENRIG_RUNTIME: "pi", OPENRIG_OCCUPANT_GENERATION: "generation-current",
      OPENRIG_SHARED_DOCS_ROOT: "/private/context",
    };
    const env = buildPiChildEnv({
      ...source, ...managed, OPENRIG_UNREVIEWED_SETTING: "exclude",
      OPENRIG_TERMINAL_BEARER_TOKEN: "exclude", OPENAI_API_KEY: "exclude",
      BASH_ENV: "/untrusted/startup", ENV: "/untrusted/startup", NODE_OPTIONS: "--inspect",
      TMUX: "/some/socket", TMUX_PANE: "%7", RIGGED_SESSION_NAME: "stale@other",
    }, { agentDir: "/seat/agent", sessionsDir: "/seat/sessions", model: "openrouter/example" });
    expect(env).toMatchObject(managed);
    expect(env["OPENROUTER_API_KEY"]).toBe("or-key");
    for (const name of ["OPENRIG_UNREVIEWED_SETTING", "OPENRIG_TERMINAL_BEARER_TOKEN",
      "OPENRIG_ACTIVITY_HOOK_TOKEN", "OPENAI_API_KEY", "ZAI_API_KEY", "KIMI_API_KEY",
      "MINIMAX_API_KEY",
      "BASH_ENV", "ENV", "NODE_OPTIONS", "TMUX", "TMUX_PANE", "RIGGED_SESSION_NAME"]) {
      expect(env).not.toHaveProperty(name);
    }
  });

  it("does not invent missing or empty managed identity", () => {
    const opts = { agentDir: "/seat/agent", sessionsDir: "/seat/sessions" };
    expect(buildPiChildEnv({}, opts)).not.toHaveProperty("OPENRIG_SESSION_NAME");
    expect(buildPiChildEnv({}, opts)).not.toHaveProperty("OPENRIG_NODE_ID");
    expect(buildPiChildEnv({ OPENRIG_SESSION_NAME: "" }, opts)["OPENRIG_SESSION_NAME"]).toBe("");
  });

  it("passes baseline vars + seat isolation roots, and NOTHING else", () => {
    const env = buildPiChildEnv(source, { agentDir: "/seat/agent", sessionsDir: "/seat/sessions" });
    expect(env["PATH"]).toBe("/usr/bin");
    expect(env["PI_CODING_AGENT_DIR"]).toBe("/seat/agent");
    expect(env["PI_CODING_AGENT_SESSION_DIR"]).toBe("/seat/sessions");
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("OPENRIG_ACTIVITY_HOOK_TOKEN");
    // No declared provider — neither key crosses the boundary.
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
  });

  it("passes ONLY the declared provider's key var", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "zai/glm-5.2" });
    expect(env["ZAI_API_KEY"]).toBe("zai-key");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
    expect(env).not.toHaveProperty("OPENROUTER_API_KEY");
    expect(env).not.toHaveProperty("MINIMAX_API_KEY");

    const kimi = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "kimi-coding/k2p7" });
    expect(kimi["KIMI_API_KEY"]).toBe("kimi-key");
    expect(kimi).not.toHaveProperty("ZAI_API_KEY");
    expect(kimi).not.toHaveProperty("MINIMAX_API_KEY");

    const minimax = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "minimax/MiniMax-M3" });
    expect(minimax["MINIMAX_API_KEY"]).toBe("minimax-key");
    expect(minimax).not.toHaveProperty("ZAI_API_KEY");
    expect(minimax).not.toHaveProperty("KIMI_API_KEY");
    expect(minimax).not.toHaveProperty("OPENROUTER_API_KEY");
  });

  it("openrouter passes only OPENROUTER_API_KEY", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "openrouter/z-ai/glm-4.6" });
    expect(env["OPENROUTER_API_KEY"]).toBe("or-key");
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
  });

  it("minimax passes only MINIMAX_API_KEY", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "minimax/MiniMax-M3" });
    expect(env["MINIMAX_API_KEY"]).toBe("minimax-key");
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
    expect(env).not.toHaveProperty("OPENROUTER_API_KEY");
  });

  it("unknown/custom providers get no ambient key passthrough (models.json is their path)", () => {
    const env = buildPiChildEnv(source, { agentDir: "/a", sessionsDir: "/s", model: "ollama/qwen2.5-coder" });
    expect(env).not.toHaveProperty("ZAI_API_KEY");
    expect(env).not.toHaveProperty("KIMI_API_KEY");
  });
});

// ── PiRuntimeAdapter ─────────────────────────────────────────────────────────

describe("PiRuntimeAdapter.launchHarness", () => {
  const binding = stubOf<NodeBinding>({ tmuxSession: mintSessionName(SESSION), cwd: "/work", model: "zai/glm-5.2" });

  it("fresh launch: types the runner command, then captures the session file from the sidecar", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      // The runner "starts" and writes its launch-stamped sidecar before the
      // adapter polls.
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      expect(text).toContain("--no-approve"); // default trust posture, explicit
      expect(text).toContain("--model 'zai/glm-5.2'");
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));

    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    expect(result).toEqual({ ok: true, resumeToken: SESSION_FILE, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
    // Seat isolation dirs were created.
    expect(fs.dirs.has(piSeatPaths(STATE_ROOT, SESSION).agentDir)).toBe(true);
    expect(fs.dirs.has(piSeatPaths(STATE_ROOT, SESSION).sessionsDir)).toBe(true);
  });

  it("OPR.0.7.0.2: --usage-facts only while usage.pi_cost_facts is on, read at each launch; off by default", async () => {
    let enabled = false;
    const commands: string[] = [];
    for (const deps of [{}, { usageFactsEnabled: () => enabled }, { usageFactsEnabled: () => enabled }]) {
      const fs = memFs();
      const sendShellCommand = vi.fn((_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
        commands.push(text);
        return Promise.resolve({ ok: true as const });
      });
      const adapter = new PiRuntimeAdapter({ clock: systemClock, tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, sleep: async () => { await Promise.resolve(); }, ...deps });
      expect((await adapter.launchHarness(binding, { name: mintSessionName(SESSION) })).ok).toBe(true);
      enabled = commands.length >= 2; // switched on before the third launch, which reads it again
    }
    expect(commands.map((c) => c.includes("--usage-facts"))).toEqual([false, false, true]);
  });

  it("OPR.0.7.0.2 K4: --openrouter-charge only with usage facts on too, read at each launch; off by default", async () => {
    const settings = [{ facts: false, charge: true }, { facts: true, charge: false }, { facts: true, charge: true }];
    const commands: string[] = [];
    for (const deps of [{}, ...settings.map((x) => ({ usageFactsEnabled: () => x.facts, openRouterChargeEnabled: () => x.charge }))]) {
      const fs = memFs();
      const sendShellCommand = vi.fn((_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
        commands.push(text);
        return Promise.resolve({ ok: true as const });
      });
      const adapter = new PiRuntimeAdapter({ clock: systemClock, tmux: mockTmux({ sendShellCommand }), fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, sleep: async () => { await Promise.resolve(); }, ...deps });
      expect((await adapter.launchHarness(binding, { name: mintSessionName(SESSION) })).ok).toBe(true);
    }
    expect(commands.map((c) => c.includes("--openrouter-charge"))).toEqual([false, false, false, true]);
  });

  it("explicit approve posture is honored end-to-end", async () => {
    const fs = memFs();
    let cmd = "";
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      cmd = text;
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }), "approve");
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    expect(result.ok).toBe(true);
    expect(cmd).toContain("--approve");
    expect(cmd).not.toContain("--no-approve");
  });

  it("refuses resumeToken + forkSource together", async () => {
    const adapter = adapterWith(memFs(), mockTmux());
    const result = await adapter.launchHarness(binding, {
      name: mintSessionName(SESSION), resumeToken: SESSION_FILE, forkSource: { kind: "native_id", value: "/x.jsonl" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/mutually exclusive/);
  });

  it("resume: validates the token shape, requires the file to exist, and returns the SAME token", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      expect(text).toContain(`--session '${SESSION_FILE}'`);
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION), resumeToken: SESSION_FILE });
    expect(result).toEqual({ ok: true, resumeToken: SESSION_FILE, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it("resume with a malformed token fails validation BEFORE touching the pane", async () => {
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const }));
    const adapter = adapterWith(memFs(), mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION), resumeToken: "relative/path.jsonl" });
    expect(result.ok).toBe(false);
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("resume with a missing session file returns retry_fresh (the awaiting-decision path)", async () => {
    const adapter = adapterWith(memFs(), mockTmux());
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION), resumeToken: SESSION_FILE });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.recovery).toBe("retry_fresh");
  });

  it("fork: uses --fork and returns the NEW child session file, never the parent", async () => {
    const parent = "/somewhere/parent_0196.jsonl";
    const child = `${STATE_ROOT}/${SESSION}/sessions/child_0197.jsonl`;
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      expect(text).toContain(`--fork '${parent}'`);
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(child, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, {
      name: mintSessionName(SESSION), forkSource: { kind: "native_id", value: parent },
    });
    expect(result).toEqual({ ok: true, resumeToken: child, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("fork FAILS if the runner reports the parent file as the session (post-fork token rule)", async () => {
    const parent = `${STATE_ROOT}/${SESSION}/sessions/parent_0196.jsonl`;
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(parent, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, {
      name: mintSessionName(SESSION), forkSource: { kind: "native_id", value: parent },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/parent session file/);
  });

  it("fork refuses non-native_id ref kinds in v1", async () => {
    const adapter = adapterWith(memFs(), mockTmux());
    const result = await adapter.launchHarness(binding, {
      name: mintSessionName(SESSION), forkSource: { kind: "artifact_path", value: "/x" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/native_id/);
  });

  it("reports attention_required with a transient pane tail when the runner exits before ready", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return Promise.resolve({ ok: true as const });
    });
    const capturePaneContent = vi.fn(() => Promise.resolve("[pi-runner] ERROR pi exited: bad provider config"));
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.evidence).toBeUndefined();
      expect(result.paneTail).toContain("bad provider config");
    }
  });

  // workspaces-o9o.3: the runner's own refusal was visible only by reading the dead pane; the error said "the runner exited (code 1)".
  it("keeps the runner's ERROR line out of durable fields and redacts the transient tail (workspaces-o9o.3)", async () => {
    const fs = memFs();
    const token = "sk-" + "ant0123456789abcdefXYZ";
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return Promise.resolve({ ok: true as const });
    });
    const capturePaneContent = vi.fn(() =>
      Promise.resolve(`ANTHROPIC_API_KEY=${token}\n[pi-runner] ERROR launch: No Pi credential for provider ollama in this managed seat; the launch is refused before Pi starts.\n$ `));
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toBe(
      "pi launch failed: the runner exited (code 1) — pane tail not stored [check=runner_exited] [cause=login_missing] No login or API credential is configured for this seat's provider. Configure pi.operator_login_dir, env_passthrough, or sign in for this seat, then launch fresh.",
    );
    expect(result.error).not.toContain("ollama");
    expect(result.error).not.toContain(token);
    expect(result.evidence).toBeUndefined();
    expect(result.paneTail).toContain("ANTHROPIC_API_KEY=[REDACTED]");
    expect(result.paneTail).not.toContain(token);
  });

  it("retains a Pi login diagnosis when terminal output follows the exited sidecar", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return Promise.resolve({ ok: true as const });
    });
    let captures = 0;
    const capturePaneContent = vi.fn(() => Promise.resolve(++captures === 1
      ? "booting\n"
      : "[pi-runner] ERROR launch: No Pi credential for provider ollama in this managed seat; the launch is refused before Pi starts.\n"));
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toContain("[cause=login_missing]");
    expect(result.error).not.toContain("ollama");
    expect(result.paneTail).toContain("[pi-runner] ERROR");
    expect(captures).toBeGreaterThan(1);
  });

  it("does not wait once an unclassified Pi runner exit marker is visible", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return Promise.resolve({ ok: true as const });
    });
    const capturePaneContent = vi.fn(() => Promise.resolve("unknown failure\n[pi-runner] EXITED pi exited (code 1)\n"));
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).not.toContain("[cause=");
    expect(result.paneTail).toContain("unknown failure");
    expect(capturePaneContent).toHaveBeenCalledTimes(1);
  });

  // workspaces-pe4d4: Pi writes its exited sidecar before exiting and before hc marks the terminal finished.
  it("waits on hc until the exited Pi runner's terminal is absent before returning failure (workspaces-pe4d4)", async () => {
    const fs = memFs();
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return Promise.resolve({ ok: true as const });
    });
    const capturePaneContent = vi.fn(() =>
      Promise.resolve("[pi-runner] ERROR launch: No Pi credential for provider ollama in this managed seat; the launch is refused before Pi starts.\n[pi-runner] EXITED pi exited (code 1)\n"));
    let probes = 0;
    let live = true;
    const probeSession = vi.fn(() => {
      probes += 1;
      if (probes >= 3) live = false;
      return Promise.resolve(live ? { state: "present" as const } : { state: "absent" as const });
    });
    const hasSession = vi.fn(() => Promise.resolve(live));
    const sleeps: number[] = [];
    const tmux = mockTmux({ hostKind: "hc", sendShellCommand, capturePaneContent, probeSession, hasSession });
    const adapter = adapterWith(fs, tmux, undefined, (ms) => { sleeps.push(ms); return Promise.resolve(); });
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    if (result.ok) throw new Error("expected a failure");
    expect(result.recovery).toBe("attention_required");
    expect(result.error).toContain("[check=runner_exited]");
    expect(result.error).toContain("[cause=login_missing]");
    expect(probeSession).toHaveBeenCalledTimes(3);
    expect(probeSession).toHaveBeenCalledWith(SESSION);
    expect(sleeps).toEqual([250, 250]);
    expect(await tmux.hasSession(SESSION), "terminal is gone when startup checks terminalGone()").toBe(false);
  });

  it("bounds the hc terminal-end wait on timeout and skips non-hc or transport errors for Pi (workspaces-pe4d4)", async () => {
    const makeExitedFs = () => {
      const fs = memFs();
      const sendShellCommand = vi.fn((_t: string, text: string) => {
        fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
          ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
        });
        return Promise.resolve({ ok: true as const });
      });
      const capturePaneContent = vi.fn(() => Promise.resolve("unknown failure\n[pi-runner] EXITED pi exited (code 1)\n"));
      return { fs, sendShellCommand, capturePaneContent };
    };

    const stuck = makeExitedFs();
    const stuckProbe = vi.fn(() => Promise.resolve({ state: "present" as const }));
    const stuckSleeps: number[] = [];
    const stuckResult = await adapterWith(
      stuck.fs,
      mockTmux({ hostKind: "hc", sendShellCommand: stuck.sendShellCommand, capturePaneContent: stuck.capturePaneContent, probeSession: stuckProbe }),
      undefined,
      (ms) => { stuckSleeps.push(ms); return Promise.resolve(); },
    ).launchHarness(binding, { name: mintSessionName(SESSION) });
    if (stuckResult.ok) throw new Error("expected a failure");
    expect(stuckResult.recovery).toBe("attention_required");
    expect(stuckResult.error).toContain("[check=runner_exited]");
    expect(stuckProbe).toHaveBeenCalledTimes(60);
    expect(stuckSleeps).toHaveLength(59);

    const broken = makeExitedFs();
    const brokenProbe = vi.fn(() => Promise.resolve({ state: "transport_unavailable" as const, cause: "hc down" }));
    const brokenSleeps: number[] = [];
    const brokenResult = await adapterWith(
      broken.fs,
      mockTmux({ hostKind: "hc", sendShellCommand: broken.sendShellCommand, capturePaneContent: broken.capturePaneContent, probeSession: brokenProbe }),
      undefined,
      (ms) => { brokenSleeps.push(ms); return Promise.resolve(); },
    ).launchHarness(binding, { name: mintSessionName(SESSION) });
    if (brokenResult.ok) throw new Error("expected a failure");
    expect(brokenResult.error).toContain("[check=runner_exited]");
    expect(brokenProbe).toHaveBeenCalledTimes(1);
    expect(brokenSleeps).toEqual([]);

    const onTmux = makeExitedFs();
    const tmuxProbe = vi.fn(() => Promise.resolve({ state: "present" as const }));
    const tmuxSleeps: number[] = [];
    const tmuxResult = await adapterWith(
      onTmux.fs,
      mockTmux({ hostKind: "tmux", sendShellCommand: onTmux.sendShellCommand, capturePaneContent: onTmux.capturePaneContent, probeSession: tmuxProbe }),
      undefined,
      (ms) => { tmuxSleeps.push(ms); return Promise.resolve(); },
    ).launchHarness(binding, { name: mintSessionName(SESSION) });
    if (tmuxResult.ok) throw new Error("expected a failure");
    expect(tmuxResult.error).toContain("[check=runner_exited]");
    expect(tmuxProbe).not.toHaveBeenCalled();
    expect(tmuxSleeps).toEqual([]);
  });

  // workspaces-o9o.3 review: the error is persisted (node.startup_failed), so it carries only a marker; the tail rides
  // the transient paneTail, and the pane is read with soft-wrapped lines joined.
  it("quotes the pane in the transient tail, not the durable error, when the runner never reports ready (workspaces-o9o.3)", async () => {
    const capturePaneContent = vi.fn(() => Promise.resolve("[oh-my-zsh] Would you like to update? [Y/n] node /daemon-dist/adapters/pi-runner.js\n"));
    const adapter = adapterWith(memFs(), mockTmux({ capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toBe("pi launch: timed out waiting for the runner to report ready — pane tail not stored [check=runner_not_ready]");
    expect(result.paneTail).toBe("[oh-my-zsh] Would you like to update? [Y/n] node /daemon-dist/adapters/pi-runner.js");
    expect(result.recovery).toBe("attention_required");
    expect(capturePaneContent).toHaveBeenCalledWith(SESSION, 40, { joinWrappedLines: true });
  });

  it("redacts the shapes the transcript patterns miss in a runner exit's transient tail, and reads the pane joined (workspaces-o9o.3)", async () => {
    const fs = memFs();
    const gitlab = "gl" + "pat-AbCdEfGhIjKlMnOpQrSt";
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({
        ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code: 1, at: "t" },
      });
      return Promise.resolve({ ok: true as const });
    });
    const capturePaneContent = vi.fn(() => Promise.resolve(`git push ${gitlab}\n[pi-runner] ERROR launch: refused\n$ `));
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand, capturePaneContent }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    if (result.ok) throw new Error("expected a failure");
    expect(result.evidence).toBeUndefined();
    expect(result.paneTail).toContain("git push [REDACTED]");
    expect(capturePaneContent).toHaveBeenCalledWith(SESSION, 40, { joinWrappedLines: true });
  });
});

describe("PiRuntimeAdapter.checkReady / readSessionFile", () => {
  const binding = stubOf<NodeBinding>({ tmuxSession: mintSessionName(SESSION), cwd: "/work" });

  it("ready when the sidecar says ready", async () => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: readyState() });
    const adapter = adapterWith(fs, mockTmux());
    expect(await adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it("ready via the runner's own pane marker when the sidecar is absent", async () => {
    const capturePaneContent = vi.fn(() => Promise.resolve(`banner\n${PI_RUNNER_READY_MARKER} session=x\n`));
    const adapter = adapterWith(memFs(), mockTmux({ capturePaneContent }));
    expect((await adapter.checkReady(binding)).ready).toBe(true);
  });

  it("workspaces-l61g: TUI mode relies on runner-state.json for readiness and says so when unreadable (ignoring stale pane READY), while keeping ERROR/EXITED fallbacks", async () => {
    const tuiAdapter = (fs: PiAdapterFsOps, tmux: TmuxAdapter) => new PiRuntimeAdapter({
      clock: systemClock,
      tmux, fsOps: fs, stateRoot: STATE_ROOT, runnerEntryPath: RUNNER, launchMode: "tui", sleep: () => Promise.resolve(),
    });
    const readyPane = vi.fn(() => Promise.resolve(`banner\n${PI_RUNNER_READY_MARKER} session=x\n`));
    const unreadable = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: "{corrupt" });
    const res = await tuiAdapter(unreadable, mockTmux({ capturePaneContent: readyPane })).checkReady(binding);
    expect(res.ready).toBe(false);
    expect(res.code).toBe("awaiting_runtime");
    expect(res.reason).toContain("runner-state.json");

    const exitedPane = vi.fn(() => Promise.resolve("[pi-runner] EXITED pi exited (code 1)\n"));
    expect(await tuiAdapter(unreadable, mockTmux({ capturePaneContent: exitedPane })).checkReady(binding)).toMatchObject({ ready: false, code: "runner_exited" });

    const errorPane = vi.fn(() => Promise.resolve("[pi-runner] ERROR launch: refused\n"));
    expect(await tuiAdapter(unreadable, mockTmux({ capturePaneContent: errorPane })).checkReady(binding)).toMatchObject({ ready: false, code: "runner_error" });
  });

  it("not ready + runner_exited when the sidecar records an exit", async () => {
    const fs = memFs({
      [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: JSON.stringify({ ready: false, updatedAt: "t", exited: { code: 2, at: "t" } }),
    });
    const adapter = adapterWith(fs, mockTmux());
    const result = await adapter.checkReady(binding);
    expect(result.ready).toBe(false);
    expect(result.code).toBe("runner_exited");
    expect(result.reason).toBe("pi-runner exited (code 2)");
  });

  it.each<{ code: unknown; rendered: string }>([{ code: null, rendered: "unknown" }, { code: undefined, rendered: "unknown" }, { code: "1", rendered: "unknown" }, { code: false, rendered: "unknown" }, { code: [1], rendered: "unknown" }, { code: { invalid: true }, rendered: "unknown" }])("keeps a null or malformed runner exit code unambiguous", async ({ code, rendered }) => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: JSON.stringify({ ready: false, updatedAt: "t", exited: { code } }) });
    const result = await adapterWith(fs, mockTmux()).checkReady(binding);
    expect(result).toMatchObject({ ready: false, code: "runner_exited", reason: `pi-runner exited (code ${rendered})` });
  });

  it("exposes the sidecar as the resume-token capture store (piRunnerStateStore shape)", () => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: readyState() });
    const adapter = adapterWith(fs, mockTmux());
    expect(adapter.readSessionFile(mintSessionName(SESSION))).toEqual({ ok: true, sessionFile: SESSION_FILE });
    expect(adapter.readSessionFile(mintSessionName("missing@rig"))).toEqual({ ok: false, reason: "missing_sidecar" });
  });

  it("reports parse_error for a corrupt sidecar", () => {
    const fs = memFs({ [piSeatPaths(STATE_ROOT, SESSION).runnerStatePath]: "corrupt{" });
    const adapter = adapterWith(fs, mockTmux());
    expect(adapter.readSessionFile(mintSessionName(SESSION))).toEqual({ ok: false, reason: "parse_error" });
  });
});

// ── PiResumeAdapter ──────────────────────────────────────────────────────────

describe("PiResumeAdapter", () => {
  function resumeAdapter(fs: ReturnType<typeof memFs>, tmux: TmuxAdapter) {
    return new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
      pollMs: 1, maxWaitMs: 5, sleep: async () => { await Promise.resolve(); },
    });
  }

  it.each<{ code: unknown; rendered: string }>([{ code: 1, rendered: "1" }, { code: null, rendered: "unknown" }, { code: undefined, rendered: "unknown" }, { code: "1", rendered: "unknown" }, { code: false, rendered: "unknown" }, { code: [1], rendered: "unknown" }, { code: { invalid: true }, rendered: "unknown" }])("reports a runner exit during resume without rendering malformed codes", async ({ code, rendered }) => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = JSON.stringify({ ready: false, launchId: launchIdFrom(text), updatedAt: "t", exited: { code } });
      return Promise.resolve({ ok: true as const });
    });
    const result = await resumeAdapter(fs, mockTmux({ sendShellCommand })).resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result).toMatchObject({ ok: false, code: "resume_failed", message: `Pi resume failed: the runner exited (code ${rendered})` });
  });

  it("canResume: pi_session_file + token only", () => {
    const a = resumeAdapter(memFs(), mockTmux());
    expect(a.canResume("pi_session_file", SESSION_FILE)).toBe(true);
    expect(a.canResume("pi_session_file", null)).toBe(false);
    expect(a.canResume("codex_id", SESSION_FILE)).toBe(false);
  });

  it("missing session file -> retry_fresh (maps to awaiting-decision, never silent fresh)", async () => {
    const a = resumeAdapter(memFs(), mockTmux());
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("retry_fresh");
  });

  it("resumes: types the runner --session command and confirms via the sidecar", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      expect(text).toContain(`--session '${SESSION_FILE}'`);
      expect(text).not.toContain("--resume");
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("fails honestly when the runner reports a DIFFERENT session file than requested", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[piSeatPaths(STATE_ROOT, SESSION).runnerStatePath] = readyState("/other/file.jsonl", launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/does not report the requested session file/);
  });

  it("surfaces a staged launch failure without sending another submit", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendShellCommand = vi.fn((): Promise<TmuxResult> =>
      Promise.resolve({ ok: false, code: "send_failed", message: "enter failed" }));
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand, sendKeys }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result).toMatchObject({ ok: false, message: "enter failed" });
    expect(sendKeys).not.toHaveBeenCalled();
  });
});

// ── stale-artifact scoping (guard fold, code-review qitem-20260707011908) ────
// Durable runner-state.json and pane READY/EXIT scrollback survive stop/crash;
// launch/resume/readiness must never consume a PRIOR instance's artifacts.

describe("launch-attempt scoping — stale artifacts never count", () => {
  const binding = stubOf<NodeBinding>({ tmuxSession: mintSessionName(SESSION), cwd: "/work" });
  const OLD_FILE = `${STATE_ROOT}/${SESSION}/sessions/OLD_0100.jsonl`;
  const NEW_FILE = `${STATE_ROOT}/${SESSION}/sessions/NEW_0200.jsonl`;
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;

  it("fresh launch ignores a PRE-EXISTING ready sidecar and returns the NEW launch's token", async () => {
    const fs = memFs({ [statePath]: readyState(OLD_FILE, "stale-launch") });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      // Pre-launch reset must already have replaced the stale record with a
      // pending one stamped for THIS attempt.
      const pending: unknown = JSON.parse(must(fs.files[statePath]));
      expect(pending).toMatchObject({ ready: false, launchId: launchIdFrom(text) });
      // Then the "runner" reports ready for THIS attempt with the NEW file.
      fs.files[statePath] = readyState(NEW_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    expect(result).toEqual({ ok: true, resumeToken: NEW_FILE, resumeType: "pi_session_file", appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("fresh launch ignores a PRE-EXISTING exited sidecar (no instant attention_required)", async () => {
    const fs = memFs({
      [statePath]: JSON.stringify({ ready: false, launchId: "stale-launch", updatedAt: "t", exited: { code: 1, at: "t" } }),
    });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[statePath] = readyState(NEW_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    expect(result.ok).toBe(true);
  });

  it("a ready sidecar WITHOUT this attempt's launchId never completes the launch", async () => {
    // The "runner" writes a ready record stamped with a DIFFERENT launch id
    // (e.g. a racing older instance) — the poll must time out, not accept it.
    const fs = memFs();
    const sendShellCommand = vi.fn(() => {
      fs.files[statePath] = readyState(OLD_FILE, "some-other-launch");
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(binding, { name: mintSessionName(SESSION) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/timed out/);
  });

  it("checkReady: stale ready sidecar + pane back at a shell -> runner_exited, never ready", async () => {
    const fs = memFs({ [statePath]: readyState(SESSION_FILE, "stale-launch") });
    const adapter = adapterWith(fs, mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("zsh")) }));
    const result = await adapter.checkReady(binding);
    expect(result.ready).toBe(false);
    expect(result.code).toBe("runner_exited");
  });

  it("checkReady: stale READY scrollback + pane at a shell -> runner_exited, never ready", async () => {
    const adapter = adapterWith(memFs(), mockTmux({
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
      capturePaneContent: vi.fn(() => Promise.resolve(`old output\n${PI_RUNNER_READY_MARKER} session=${SESSION_FILE}\n$ `)),
    }));
    const result = await adapter.checkReady(binding);
    expect(result.ready).toBe(false);
    expect(result.code).toBe("runner_exited");
  });
});

describe("PiResumeAdapter — stale-artifact scoping", () => {
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;

  function resumeAdapter(fs: ReturnType<typeof memFs>, tmux: TmuxAdapter) {
    return new PiResumeAdapter(tmux, fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
      pollMs: 1, maxWaitMs: 5, sleep: async () => { await Promise.resolve(); },
    });
  }

  it("a PRE-EXISTING ready sidecar (even naming the requested file) never false-greens resume", async () => {
    // Stale record from the seat's PREVIOUS run of the SAME session file.
    const fs = memFs({ [SESSION_FILE]: "jsonl", [statePath]: readyState(SESSION_FILE, "stale-launch") });
    const sendShellCommand = vi.fn(() => Promise.resolve({ ok: true as const })); // new runner never reports
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/timed out/);
    // And the stale record was overwritten with a pending one before typing.
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it("a stale READY pane marker (same file) is never consulted", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const capturePaneContent = vi.fn(() => Promise.resolve(`${PI_RUNNER_READY_MARKER} session=${SESSION_FILE}`));
    const a = resumeAdapter(fs, mockTmux({ capturePaneContent }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
  });

  it("resumes only when THIS attempt's sidecar is ready AND names the requested file", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
  });

  it("this attempt's sidecar ready WITHOUT a sessionFile is not proof (no optional match)", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl" });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      fs.files[statePath] = JSON.stringify({ ready: true, launchId: launchIdFrom(text), updatedAt: "t" });
      return Promise.resolve({ ok: true as const });
    });
    const a = resumeAdapter(fs, mockTmux({ sendShellCommand }));
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/does not report the requested session file/);
  });
});

// ── FR-5 durable cursor survives the launch-scoped reset (guard re-verdict,
// qitem-20260707013815) ──────────────────────────────────────────────────────

describe("durable catch-up cursor survives launch-attempt resets", () => {
  const statePath = piSeatPaths(STATE_ROOT, SESSION).runnerStatePath;
  const priorWithCursor = JSON.stringify({
    ready: true, launchId: "stale-launch", sessionFile: SESSION_FILE,
    lastEntryId: "entry-42", updatedAt: "t",
  });

  it("buildPendingRunnerState carries ONLY the cursor forward (everything else reset)", () => {
    const prior = must(parsePiRunnerState(priorWithCursor));
    const pending = buildPendingRunnerState("launch-2", "t2", prior);
    // workspaces-d7l: the gate is the launch's own declaration (this package's runner always carries it), not carried from the prior record.
    expect(pending).toEqual({ ready: false, launchId: "launch-2", lastEntryId: "entry-42", updatedAt: "t2", seatGate: 1 });
    expect(buildPendingRunnerState("launch-2", "t2", null).lastEntryId).toBeUndefined();
  });

  it("adapter resume pre-write preserves lastEntryId through the pending reset", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl", [statePath]: priorWithCursor });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      const pending: unknown = JSON.parse(must(fs.files[statePath]));
      expect(pending).toMatchObject({ ready: false, launchId: launchIdFrom(text), lastEntryId: "entry-42" });
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const adapter = adapterWith(fs, mockTmux({ sendShellCommand }));
    const result = await adapter.launchHarness(
      stubOf<NodeBinding>({ tmuxSession: mintSessionName(SESSION), cwd: "/work" }),
      { name: mintSessionName(SESSION), resumeToken: SESSION_FILE },
    );
    expect(result.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  it("PiResumeAdapter pre-write preserves lastEntryId through the pending reset", async () => {
    const fs = memFs({ [SESSION_FILE]: "jsonl", [statePath]: priorWithCursor });
    const sendShellCommand = vi.fn((_t: string, text: string) => {
      const pending: unknown = JSON.parse(must(fs.files[statePath]));
      expect(pending).toMatchObject({ ready: false, launchId: launchIdFrom(text), lastEntryId: "entry-42" });
      fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
      return Promise.resolve({ ok: true as const });
    });
    const a = new PiResumeAdapter(mockTmux({ sendShellCommand }), fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
      pollMs: 1, maxWaitMs: 5, sleep: async () => { await Promise.resolve(); },
    });
    const result = await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
    expect(result).toEqual({ ok: true, appliedLaunch: PI_FLOOR_EFFECT });
    expect(sendShellCommand).toHaveBeenCalledOnce();
  });

  // OPR.0.4.8.2: Pi RESTORE resource-trust posture (RESOURCE TRUST, NOT a permission policy). Direct
  // PiResumeAdapter call-site pin so pi-resume.ts cannot regress while the pure piTrust helper stays
  // green. OFF keeps the configured/no-approve trust; YOLO ON forces --approve.
  it("PiResumeAdapter restore trust: OFF -> --no-approve; ON (YOLO) -> --approve", async () => {
    async function resumeCmd(): Promise<string> {
      const fs = memFs({ [SESSION_FILE]: "jsonl" });
      let cmd = "";
      const sendShellCommand = vi.fn((_t: string, text: string) => {
        cmd = text;
        fs.files[statePath] = readyState(SESSION_FILE, launchIdFrom(text));
        return Promise.resolve({ ok: true as const });
      });
      const a = new PiResumeAdapter(mockTmux({ sendShellCommand }), fs, { stateRoot: STATE_ROOT, runnerEntryPath: RUNNER }, {
        pollMs: 1, maxWaitMs: 5, sleep: async () => { await Promise.resolve(); },
      });
      await a.resume(mintSessionName(SESSION), "pi_session_file", SESSION_FILE, "/work");
      return cmd;
    }
    try {
      delete process.env["OPENRIG_YOLO"];
      const off = await resumeCmd();
      expect(off).toContain("--no-approve");
      expect(off).not.toContain("--approve"); // "--no-approve" does not contain the "--approve" token

      process.env["OPENRIG_YOLO"] = "1";
      const on = await resumeCmd();
      expect(on).toContain("--approve");
      expect(on).not.toContain("--no-approve");
    } finally {
      delete process.env["OPENRIG_YOLO"];
    }
  });
});

// S4g: a Pi send_text startup file goes by the one send, the orchestrator's, which strips it (OF-160, OF-169: startup-pump.test.ts).
describe("S4g: Pi send_text startup files go by the one send", () => {
  const file = {
    orientation: "role" as const, path: "startup/pack.md", absolutePath: "/work/startup/pack.md", ownerRoot: "/work",
    deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const],
  };

  it("hands the text to it and types nothing itself", async () => {
    const tmux = mockTmux();
    const adapter = adapterWith(memFs({ "/work/startup/pack.md": "text" }), tmux);
    const send = vi.fn(() => Promise.resolve(undefined));
    const result = await adapter.deliverStartup([stubOf<ResolvedStartupFile>(file)], stubOf<NodeBinding>({ tmuxSession: mintSessionName(SESSION), cwd: "/work" }), send);
    expect(result).toMatchObject({ delivered: 1, failed: [] });
    expect(result.deliveredFiles).toContainEqual({ absolutePath: "/work/startup/pack.md", realPath: "/work/startup/pack.md", digest: "982d9e3eb996f559e633f4d194def3761d909f5a3b647d1a851fead67c32c9d1" });
    expect(send).toHaveBeenCalledWith("text", expect.objectContaining({ path: "startup/pack.md" }));
    expect(Reflect.get(tmux, "sendText")).not.toHaveBeenCalled();
    expect(Reflect.get(tmux, "sendKeys")).not.toHaveBeenCalled();
  });

  it("with no send, a required file fails and nothing is typed", async () => {
    const tmux = mockTmux();
    const adapter = adapterWith(memFs({ "/work/startup/pack.md": "text" }), tmux);
    const result = await adapter.deliverStartup([stubOf<ResolvedStartupFile>(file)], stubOf<NodeBinding>({ tmuxSession: mintSessionName(SESSION), cwd: "/work" }));
    expect(result.failed).toEqual([{ path: "startup/pack.md", error: NO_STARTUP_SEND }]);
    expect(result.deliveredFiles).toBeUndefined();
    expect(Reflect.get(tmux, "sendText")).not.toHaveBeenCalled();
  });
});


describe("Pi persona raw delivery evidence", () => {
  it("reports both delivered roles when one byte read fails", async () => {
    const fs = { ...memFs({ "/work/a.md": "a", "/work/b.md": "b" }), readPersonaRole: (path: string) => {
      if (path.endsWith("a.md")) throw new Error("transient"); const raw = Buffer.from("b"); return { content: raw.toString("utf8"), raw, realPath: path };
    } };
    const adapter = adapterWith(fs, mockTmux());
    const files: ResolvedStartupFile[] = ["a", "b"].map((name) => ({ orientation: "role", path: `${name}.md`, absolutePath: `/work/${name}.md`, ownerRoot: "/work", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }));
    const binding: NodeBinding = { id: "binding", nodeId: mintNodeId("node"), tmuxSession: mintSessionName(SESSION), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/work" };
    const send = vi.fn(() => Promise.resolve());
    const result = await adapter.deliverStartup(files, binding, send);
    expect(send.mock.calls.length).toBe(2);
    expect(result.deliveredRoleFiles).toEqual(["/work/a.md", "/work/b.md"]);
    expect(result.deliveredFiles?.map((file) => file.absolutePath)).toEqual(["/work/b.md"]);
  });
  it.each([0xff, 0xfe])("hashes the bytes it decoded for delivery (%s)", async (byte) => {
    const raw = Buffer.from([0x61, byte, 0x62]);
    const fs = { ...memFs({ "/work/bytes.md": raw.toString("utf8") }), readPersonaRole: (path: string) => ({ content: raw.toString("utf8"), raw, realPath: path }) };
    const adapter = adapterWith(fs, mockTmux());
    const file: ResolvedStartupFile = { orientation: "role", path: "bytes.md", absolutePath: "/work/bytes.md", ownerRoot: "/work", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] };
    const binding: NodeBinding = { id: "binding", nodeId: mintNodeId("node"), tmuxSession: mintSessionName(SESSION), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/work" };
    const send = vi.fn(() => Promise.resolve());
    const result = await adapter.deliverStartup([file], binding, send);
    expect(send).toHaveBeenCalledWith(raw.toString("utf8"), expect.objectContaining({ path: "bytes.md" }));
    expect(result.deliveredFiles).toEqual([{ absolutePath: "/work/bytes.md", realPath: "/work/bytes.md", digest: createHash("sha256").update(raw).digest("hex") }]);
  });
});

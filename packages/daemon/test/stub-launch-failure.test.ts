import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStubScript, StubScriptError } from "../src/adapters/stub-script.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { stubSeatScriptPath, stubSeatSidecarPath } from "../src/adapters/stub-runner-protocol.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { must } from "./helpers/must.js";

// workspaces-o9o.29: a stub seat can be held short of ready, so the launch-failure paths o9o.3 reports (a readiness
// timeout, a runner that exits before ready) can be exercised end to end. The runner used to write its ready sidecar
// before it read its script, so no script could hold a seat back; and a stub launch failure carried no pane tail and no
// runner ERROR line, which o9o.3 gave only to Pi.

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, "../src/adapters/stub-runner.ts");

describe("o9o.29: a stub script's readiness", () => {
  it("defaults to ready, and reads hold and exit", () => {
    expect(parseStubScript('{"steps":[]}').readiness ?? "ready").toBe("ready");
    expect(parseStubScript('{"readiness":"hold","steps":[{"kind":"say","text":"held"}]}')).toMatchObject({ readiness: "hold" });
    expect(parseStubScript('{"readiness":"exit","error":"refused: no seat login","steps":[]}'))
      .toMatchObject({ readiness: "exit", error: "refused: no seat login" });
  });

  it.each([
    ["an unknown readiness", '{"readiness":"later","steps":[]}', /readiness/],
    ["exit without an error", '{"readiness":"exit","steps":[]}', /error/],
    ["exit with an empty error", '{"readiness":"exit","error":"","steps":[]}', /error/],
    ["an error on a seat that does not exit", '{"readiness":"hold","error":"x","steps":[]}', /error/],
    ["an emit on a held seat", '{"readiness":"hold","steps":[{"kind":"emit","behavior":"compaction"}]}', /ready seat/],
    ["an emit on a seat that exits", '{"readiness":"exit","error":"x","steps":[{"kind":"emit","behavior":"restore"}]}', /ready seat/],
  ])("refuses %s", (_label, raw, message) => {
    expect(() => parseStubScript(raw)).toThrow(StubScriptError);
    expect(() => parseStubScript(raw)).toThrow(message);
  });
});

/** A stub adapter on its runner path, with a fake filesystem holding the sidecar and a fake pane. */
function adapterWith(
  sidecar: () => string | null,
  pane: string,
  capture?: (opts?: { joinWrappedLines?: boolean }) => string,
  extra?: {
    hostKind?: "tmux" | "hc";
    probeSession?: (name: string) => Promise<{ state: "present" } | { state: "absent" } | { state: "transport_unavailable"; cause: string }>;
    hasSession?: (name: string) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
  },
) {
  const files: Map<string, string> = new Map([["/r.js", ""]]);
  const tmux = Object.assign(mockTmuxAdapter(), {
    sendShellCommand: () => Promise.resolve({ ok: true as const }),
    capturePaneContent: (_pane: string, _lines?: number, opts?: { joinWrappedLines?: boolean }) => Promise.resolve(capture ? capture(opts) : pane),
    ...(extra?.hostKind !== undefined ? { hostKind: extra.hostKind } : {}),
    ...(extra?.probeSession !== undefined ? { probeSession: extra.probeSession } : {}),
    ...(extra?.hasSession !== undefined ? { hasSession: extra.hasSession } : {}),
  });
  const adapter = new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(),
    tmux,
    runnerEntryPath: "/r.js",
    newLaunchId: () => "launch-1",
    sleep: extra?.sleep ?? (() => Promise.resolve()),
    fsOps: {
      readFile: (p) => (p === stubSeatSidecarPath("/work") ? sidecar() ?? "" : files.get(p) ?? ""),
      writeFile: () => { return; },
      exists: (p) => (p === stubSeatSidecarPath("/work") ? sidecar() !== null : files.has(p)),
      mkdirp: () => { return; },
    },
  });
  return adapter.launchHarness({ tmuxSession: "dev@rig", cwd: "/work" } as Parameters<StubRuntimeAdapter["launchHarness"]>[0], { name: mintSessionName("dev@rig") });
}

describe("o9o.29: a stub launch failure says what the pane showed", () => {
  it("a runner that exits reports a bounded failure and carries the pane tail apart", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    const result = await adapterWith(() => exited, "booting\n[stub-runner] ERROR refused: no seat login\n");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe(
      "stub launch failed: the runner exited (code 1) — pane tail not stored [check=runner_exited] [cause=login_missing] No seat login is configured. Sign the seat in, then launch fresh.",
    );
    expect(result.error).not.toContain("[stub-runner] ERROR");
    expect(result.recovery).toBe("attention_required");
    expect(result.paneTail).toBe("booting | [stub-runner] ERROR refused: no seat login");
  });

  it("waits for delayed pane output after the runner has recorded its exit", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    let captures = 0;
    const result = await adapterWith(() => exited, "", () => ++captures === 1
      ? "booting\n"
      : "booting\n[stub-runner] ERROR no seat login\n[stub-runner] EXITED\n");
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toContain("[cause=login_missing]");
    expect(result.error).not.toContain("[stub-runner] ERROR");
    expect(result.paneTail).toContain("[stub-runner] ERROR no seat login");
    expect(captures).toBeGreaterThan(1);
  });

  it("stops waiting once an unclassified exit marker is visible", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    let captures = 0;
    const result = await adapterWith(() => exited, "", () => { captures++; return "unknown failure\n[stub-runner] EXITED\n"; });
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toContain("[check=runner_exited]");
    expect(result.error).not.toContain("[cause=");
    expect(result.paneTail).toContain("unknown failure");
    expect(captures).toBe(1);
  });

  it("returns the generic bounded failure when no final pane evidence arrives", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    let captures = 0;
    const result = await adapterWith(() => exited, "", () => { captures++; return "booting\n"; });
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toContain("[check=runner_exited]");
    expect(result.error).not.toContain("[cause=");
    expect(result.paneTail).toBe("booting");
    expect(captures).toBe(60);
  });

  it("keeps the last observed pane tail if later captures are unavailable", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    let captures = 0;
    const result = await adapterWith(() => exited, "", () => ++captures === 1 ? "earlier output\n" : "");
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).not.toContain("earlier output");
    expect(result.paneTail).toBe("earlier output");
    expect(captures).toBe(60);
  });

  it("a seat held short of ready times out with the pane tail, and its durable error does not store the tail", async () => {
    const result = await adapterWith(() => null, "[stub] held line one\n[stub] held line two\n");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("stub launch: timed out waiting for the runner to report ready — pane tail not stored [check=runner_not_ready]");
    expect(result.paneTail).toBe("[stub] held line one | [stub] held line two");
  });

  // workspaces-o9o.98 (from verify-qa2's o9o.29 review): the pane is read with soft-wrapped lines joined, so a token wider than the pane
  // is redacted whole. The fake pane honours the option the way tmux does: without the join the token arrives split over two rows, and
  // neither half is a token shape the redaction knows.
  it("the pane tail is read with wrapped lines joined, so a token split by the pane width is redacted whole", async () => {
    const token = ["xox", "b-", "1234567890", "-", "abcdefghijklmnop"].join("");
    const cut = 2;
    const pane = (opts?: { joinWrappedLines?: boolean }) =>
      opts?.joinWrappedLines === true ? `[stub] login ${token}\n` : `[stub] login ${token.slice(0, cut)}\n${token.slice(cut)}\n`;
    const result = await adapterWith(() => null, "", pane);
    if (result.ok) throw new Error("expected a failure");
    expect(result.paneTail).toBe("[stub] login [REDACTED]");
    expect(result.paneTail ?? "").not.toContain(token.slice(cut));
  });

  it("an ERROR line carrying a token is redacted in the error and the tail", async () => {
    const token = ["xox", "b-", "1234567890", "-", "abcdefghijklmnop"].join("");
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    const result = await adapterWith(() => exited, `[stub-runner] ERROR refused with ${token}\n`);
    if (result.ok) throw new Error("expected a failure");
    expect(result.error).not.toContain(token);
    expect(result.paneTail ?? "").not.toContain(token);
    expect(result.evidence).toBeUndefined();
    expect(result.paneTail).toContain("[stub-runner] ERROR refused with");
    expect(result.error).not.toContain("[stub-runner] ERROR refused with");
  });

  // workspaces-pe4d4: the runner writes state.exited before Node exits and hc marks the terminal finished.
  // Waiting for hc probeSession -> absent ensures StartupOrchestrator.terminalGone() observes the ended terminal.
  it("waits on hc until the exited stub runner's terminal is absent before returning failure (workspaces-pe4d4)", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    let probes = 0;
    const probeSession = vi.fn(() => {
      probes += 1;
      return Promise.resolve(probes < 3 ? { state: "present" as const } : { state: "absent" as const });
    });
    const sleeps: number[] = [];
    const result = await adapterWith(
      () => exited,
      "booting\n[stub-runner] ERROR no seat login\n[stub-runner] EXITED\n",
      undefined,
      {
        hostKind: "hc",
        probeSession,
        sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      },
    );
    if (result.ok) throw new Error("expected a failure");
    expect(result.recovery).toBe("attention_required");
    expect(result.error).toContain("[check=runner_exited]");
    expect(result.error).toContain("[cause=login_missing]");
    expect(probeSession).toHaveBeenCalledTimes(3);
    expect(probeSession).toHaveBeenCalledWith("dev@rig");
    expect(sleeps).toEqual([250, 250]);
  });

  it("bounds the hc terminal-end wait on timeout and still returns the runner_exited failure (workspaces-pe4d4)", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });
    const probeSession = vi.fn(() => Promise.resolve({ state: "present" as const }));
    const sleeps: number[] = [];
    const result = await adapterWith(
      () => exited,
      "[stub-runner] ERROR no seat login\n[stub-runner] EXITED\n",
      undefined,
      {
        hostKind: "hc",
        probeSession,
        sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      },
    );
    if (result.ok) throw new Error("expected a failure");
    expect(result.recovery).toBe("attention_required");
    expect(result.error).toContain("[check=runner_exited]");
    expect(result.error).toContain("[cause=login_missing]");
    expect(probeSession).toHaveBeenCalledTimes(60);
    expect(sleeps).toHaveLength(59);
  });

  it("stops waiting immediately on hc transport_unavailable or probe error, and skips non-hc hosts (workspaces-pe4d4)", async () => {
    const exited = JSON.stringify({ ready: false, launchId: "launch-1", exited: { code: 1, at: "t" }, updatedAt: "t" });

    const unavailableProbe = vi.fn(() => Promise.resolve({ state: "transport_unavailable" as const, cause: "core down" }));
    const unavailableSleeps: number[] = [];
    const unavailable = await adapterWith(
      () => exited,
      "[stub-runner] ERROR no seat login\n[stub-runner] EXITED\n",
      undefined,
      {
        hostKind: "hc",
        probeSession: unavailableProbe,
        sleep: (ms) => { unavailableSleeps.push(ms); return Promise.resolve(); },
      },
    );
    if (unavailable.ok) throw new Error("expected a failure");
    expect(unavailable.error).toContain("[check=runner_exited]");
    expect(unavailableProbe).toHaveBeenCalledTimes(1);
    expect(unavailableSleeps).toEqual([]);

    const throwingProbe = vi.fn(() => Promise.reject(new Error("socket closed")));
    const throwingSleeps: number[] = [];
    const threw = await adapterWith(
      () => exited,
      "[stub-runner] ERROR no seat login\n[stub-runner] EXITED\n",
      undefined,
      {
        hostKind: "hc",
        probeSession: throwingProbe,
        sleep: (ms) => { throwingSleeps.push(ms); return Promise.resolve(); },
      },
    );
    if (threw.ok) throw new Error("expected a failure");
    expect(threw.error).toContain("[check=runner_exited]");
    expect(throwingProbe).toHaveBeenCalledTimes(1);
    expect(throwingSleeps).toEqual([]);

    const tmuxProbe = vi.fn(() => Promise.resolve({ state: "present" as const }));
    const tmuxSleeps: number[] = [];
    const onTmux = await adapterWith(
      () => exited,
      "[stub-runner] ERROR no seat login\n[stub-runner] EXITED\n",
      undefined,
      {
        hostKind: "tmux",
        probeSession: tmuxProbe,
        sleep: (ms) => { tmuxSleeps.push(ms); return Promise.resolve(); },
      },
    );
    if (onTmux.ok) throw new Error("expected a failure");
    expect(onTmux.error).toContain("[check=runner_exited]");
    expect(tmuxProbe).not.toHaveBeenCalled();
    expect(tmuxSleeps).toEqual([]);
  });
});

describe("o9o.29: the real stub runner held short of ready, or exiting before ready", () => {
  let child: ChildProcess | undefined;
  let dir: string | undefined;
  afterEach(() => {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function spawnWith(script: object, priorSidecar?: object): { out: () => string; exit: Promise<number | null> } {
    dir = mkdtempSync(join(tmpdir(), "o9o29-"));
    mkdirSync(dirname(stubSeatScriptPath(dir)), { recursive: true });
    if (priorSidecar) writeFileSync(stubSeatSidecarPath(dir), JSON.stringify(priorSidecar));
    writeFileSync(stubSeatScriptPath(dir), JSON.stringify(script));
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !["OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_HOST", "OPENRIG_ACTIVITY_HOOK_TOKEN"].includes(key))), OPENRIG_HOME: join(dir, "home") };
    let out = "";
    child = execFile("node", ["--import", "tsx", RUNNER, "--session-name", "dev@rig", "--cwd", dir, "--launch-id", "launch-9", "--posture", "floor"], { env });
    child.stdout?.on("data", (d) => { out += String(d); });
    child.stderr?.on("data", (d) => { out += String(d); });
    const exit: Promise<number | null> = new Promise((done) => must(child).on("exit", (code) => { done(code); }));
    return { out: () => out, exit };
  }

  const sidecar = (): { ready?: boolean; launchId?: string; exited?: { code?: number } } | null =>
    existsSync(stubSeatSidecarPath(must(dir)))
      ? (JSON.parse(readFileSync(stubSeatSidecarPath(must(dir)), "utf8")) as { ready?: boolean; launchId?: string; exited?: { code?: number } })
      : null;
  const until = async (cond: () => boolean, ms: number, what: string, out: () => string) => {
    const bound = waitBound(ms);
    while (!cond()) {
      if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound, out());
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it("hold: prints its lines, never reports ready, and stays running until a signal, which it records", async () => {
    const run = spawnWith({ readiness: "hold", steps: [{ kind: "say", text: "o9o29 held seat line" }] });
    await until(() => run.out().includes("o9o29 held seat line"), 15_000, "the held seat's line", run.out);
    expect(run.out()).toContain("o9o29 held seat line");
    await new Promise((r) => setTimeout(r, 1500));
    expect(sidecar()?.ready ?? false).toBe(false);
    expect(run.out()).not.toContain("[stub-runner] READY");
    expect(must(child).exitCode).toBeNull();
    must(child).kill("SIGTERM");
    expect(await run.exit).toBe(0);
    expect(sidecar()).toMatchObject({ ready: false, launchId: "launch-9", exited: { code: 0 } });
  }, 30_000 * MAX_LOAD_SCALE);

  // A held relaunch must not leave the previous launch's ready record readable: checkReady reads the sidecar without the
  // launch scoping the launch wait has, so the held launch replaces it with its own not-ready record.
  it("hold: replaces a previous launch's ready record with its own, not ready", async () => {
    const run = spawnWith({ readiness: "hold", steps: [{ kind: "say", text: "o9o29 held again" }] },
      { ready: true, launchId: "launch-before", updatedAt: "t" });
    await until(() => run.out().includes("o9o29 held again") && sidecar()?.launchId === "launch-9", 15_000, "the held seat's line and its own sidecar record", run.out);
    expect(sidecar()).toMatchObject({ ready: false, launchId: "launch-9" });
  }, 30_000 * MAX_LOAD_SCALE);

  it("exit: prints its lines and its ERROR line, records the exit for this launch, and exits 1 without ever being ready", async () => {
    const run = spawnWith({ readiness: "exit", error: "o9o29 refused: no seat login", steps: [{ kind: "say", text: "o9o29 checking login" }] });
    const code = await Promise.race([run.exit, new Promise<"alive">((r) => setTimeout(() => { r("alive"); }, 15_000))]);
    expect(code).toBe(1);
    expect(run.out()).toContain("o9o29 checking login");
    expect(run.out()).toContain("[stub-runner] ERROR o9o29 refused: no seat login");
    expect(run.out()).not.toContain("[stub-runner] READY");
    expect(sidecar()).toMatchObject({ ready: false, launchId: "launch-9", exited: { code: 1 } });
  }, 30_000);
});

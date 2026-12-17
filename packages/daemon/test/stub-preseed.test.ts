// workspaces-o9o.136 (GAP-7 in the hc era): a seat must run with the HOME the daemon preseeds into, even on a seat host started with another
// HOME. Measured at release-7: every seat's env is built by seatEnvironment (hc-seat.ts) from the daemon's env, for every runtime, so a seat
// gets the daemon's HOME and not the hc core's. The stub makes that observable: its adapter writes a per-launch preseed record under the
// daemon's HOME before the runner starts, and the runner reports on its pane whether it found that record under its OWN HOME.
import { afterEach, describe, expect, it } from "vitest";
import { execFile, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StubRuntimeAdapter, type StubRuntimeAdapterDeps } from "../src/adapters/stub-runtime-adapter.js";
import { stubSeatSidecarPath } from "../src/adapters/stub-runner-protocol.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, "../src/adapters/stub-runner.ts");
// The record's place, stated here as the contract: <HOME>/.openrig-stub/preseed/<session, URI-encoded>, holding {"launchId": ...}.
const preseedPath = (home: string, session: string) => join(home, ".openrig-stub", "preseed", encodeURIComponent(session));

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), "o9o136-")); dirs.push(d); return d; };

describe("the stub runner reports whether the daemon's preseed reached its HOME", () => {
  let child: ChildProcess | undefined;
  afterEach(() => { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); child = undefined; });

  async function runnerOutput(home: string, launchId: string): Promise<string> {
    const cwd = temp();
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !["OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_HOST", "OPENRIG_ACTIVITY_HOOK_TOKEN", "CLAUDE_CONFIG_DIR"].includes(key))),
    HOME: home, OPENRIG_HOME: join(cwd, "openrig-home") };
    let out = "";
    child = execFile("node", ["--import", "tsx", RUNNER, "--session-name", "dev@rig", "--cwd", cwd, "--launch-id", launchId, "--posture", "floor"], { env });
    child.stdout?.on("data", (d) => { out += String(d); });
    child.stderr?.on("data", (d) => { out += String(d); });
    const reported = waitBound(10_000);
    while (!out.includes('preseed') && child.exitCode === null) {
      if (reported.expired()) throw waitTimedOut("the runner reported no preseed line and did not exit", reported, out);
      await new Promise((r) => setTimeout(r, 50));
    }
    return out;
  }

  it("a record for THIS launch under its HOME: 'trust reached'", async () => {
    const home = temp();
    mkdirSync(dirname(preseedPath(home, "dev@rig")), { recursive: true });
    writeFileSync(preseedPath(home, "dev@rig"), JSON.stringify({ launchId: "launch-136" }));
    expect(await runnerOutput(home, "launch-136")).toContain("[stub-runner] preseed: trust reached|");
  }, 10_000 * MAX_LOAD_SCALE + 10_000);

  it("no record under its HOME: the miss is visible, naming the HOME it ran with", async () => {
    const home = temp();
    const out = await runnerOutput(home, "launch-136");
    expect(out).toContain("[stub-runner] preseed NOT reached");
    expect(out).toContain(`HOME=${home}|`);
    expect(out).not.toContain("trust reached");
  }, 10_000 * MAX_LOAD_SCALE + 10_000);

  // verify-qa review (CoS ruling): the runner CONSUMES the record, so nothing accumulates under the daemon's HOME.
  it("the runner deletes this launch's record once it has read it", async () => {
    const home = temp();
    mkdirSync(dirname(preseedPath(home, "dev@rig")), { recursive: true });
    writeFileSync(preseedPath(home, "dev@rig"), JSON.stringify({ launchId: "launch-136" }));
    expect(await runnerOutput(home, "launch-136")).toContain("trust reached");
    expect(existsSync(preseedPath(home, "dev@rig"))).toBe(false);
  }, 10_000 * MAX_LOAD_SCALE + 10_000);

  it("a stale record (another launch's) is deleted too, and is not this launch's preseed", async () => {
    const home = temp();
    mkdirSync(dirname(preseedPath(home, "dev@rig")), { recursive: true });
    writeFileSync(preseedPath(home, "dev@rig"), JSON.stringify({ launchId: "launch-earlier" }));
    expect(await runnerOutput(home, "launch-136")).toContain("preseed NOT reached");
    expect(existsSync(preseedPath(home, "dev@rig"))).toBe(false);
  }, 10_000 * MAX_LOAD_SCALE + 10_000);

  it("a record left by ANOTHER launch is not this launch's preseed", async () => {
    const home = temp();
    mkdirSync(dirname(preseedPath(home, "dev@rig")), { recursive: true });
    writeFileSync(preseedPath(home, "dev@rig"), JSON.stringify({ launchId: "launch-earlier" }));
    const out = await runnerOutput(home, "launch-136");
    expect(out).toContain("[stub-runner] preseed NOT reached");
    expect(out).not.toContain("trust reached");
  }, 10_000 * MAX_LOAD_SCALE + 10_000);
});

describe("the stub adapter preseeds under the daemon's HOME before the runner starts", () => {
  function launch(daemonHome: string | undefined) {
    const files: Map<string, string> = new Map([["/r.js", ""]]);
    const order: string[] = [];
    const cwd = "/work";
    const tmux = Object.assign(mockTmuxAdapter(), {
      sendShellCommand: () => { order.push("launch-command"); return Promise.resolve({ ok: true as const }); },
      capturePaneContent: () => Promise.resolve(""),
      hasSession: () => Promise.resolve(true),
      getPaneCommand: () => Promise.resolve("node"),
    });
    const deps: StubRuntimeAdapterDeps = {
      workspaceRepository: createNodeWorkspaceRepository(),
      tmux,
      runnerEntryPath: "/r.js",
      newLaunchId: () => "launch-136",
      sleep: async () => { await Promise.resolve(); },
      daemonHome,
      fsOps: {
        readFile: (p: string) => (p === stubSeatSidecarPath(cwd) ? JSON.stringify({ ready: true, launchId: "launch-136", updatedAt: "t" }) : files.get(p) ?? ""),
        writeFile: (p: string, c: string) => { order.push(`write ${p}`); files.set(p, c); },
        exists: (p: string) => p === stubSeatSidecarPath(cwd) || files.has(p),
        mkdirp: () => { return; },
      },
    };
    const adapter = new StubRuntimeAdapter(deps);
    const binding = { tmuxSession: "dev@rig", cwd } as Parameters<StubRuntimeAdapter["launchHarness"]>[0];
    return { files, order, run: adapter.launchHarness(binding, { name: mintSessionName("dev@rig") }) };
  }

  it("writes {launchId} at <daemon HOME>/.openrig-stub/preseed/<session> before the launch command", async () => {
    const { files, order, run } = launch("/daemon-home");
    expect((await run).ok).toBe(true);
    const at = preseedPath("/daemon-home", "dev@rig");
    expect(JSON.parse(files.get(at) ?? "null")).toEqual({ launchId: "launch-136" });
    expect(order.indexOf(`write ${at}`)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(`write ${at}`)).toBeLessThan(order.indexOf("launch-command"));
  });

  // verify-qa review (CoS ruling, one source): the adapter writes under the HOME it is GIVEN, never one it reads from the env itself.
  it("an adapter given no daemonHome writes no record, even with HOME set in the env", async () => {
    const saved = process.env["HOME"];
    process.env["HOME"] = "/env-home-not-the-source";
    try {
      const { files, run } = launch(undefined);
      expect((await run).ok).toBe(true);
      expect([...files.keys()].some((p) => p.includes(".openrig-stub"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env["HOME"]; else process.env["HOME"] = saved;
    }
  });

  it("a daemon with no HOME writes no record and still launches (the runner then reports the miss)", async () => {
    const { files, run } = launch("");
    expect((await run).ok).toBe(true);
    expect([...files.keys()].some((p) => p.includes(".openrig-stub"))).toBe(false);
  });
});

describe("source pins", () => {
  it("the record's place is one shared definition (stub-runner-protocol.ts), used by the adapter and the runner", () => {
    const protocol = readFileSync(resolve(HERE, "../src/adapters/stub-runner-protocol.ts"), "utf8");
    expect(protocol).toContain('".openrig-stub", "preseed"');
    for (const f of ["stub-runtime-adapter.ts", "stub-runner.ts"]) {
      expect(readFileSync(resolve(HERE, `../src/adapters/${f}`), "utf8"), f).toContain("stubPreseedPath(");
    }
    expect(existsSync(resolve(HERE, "../src/adapters/stub-runner-protocol.ts"))).toBe(true);
  });
});

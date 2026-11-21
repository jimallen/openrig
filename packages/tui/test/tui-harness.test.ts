// workspaces-caj: the harness that drives the real `rig tui` (test/helpers/tui-harness.ts), its guards, and one real TUI test through it.
// Every row runs the shipped CLI in a private hc core against a private daemon; nothing reaches the account's HOME, config, terminal
// server or desktop (incident workspaces-ve1). Linux rows read /proc.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { startHcScratch } from "../../daemon/test/helpers/hc-scratch.js";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import {
  canRunTuiHarness, checkFixtureSource, checkFixtureTopology, checkProcessCensus, checkStubScripts, FIXTURE_ROOT, HARNESS_LABEL, launchesAsStaged,
  onlyStagedBlocked,
  processesCarrying, stageFixture, startTuiHarness,
  STOP_MS, stopHarnesses, TuiHarnessRefused, type TuiHarness,
} from "./helpers/tui-harness.js";

/** The fixture rig, by name in the harness's fixture tree, and its spec file (read by rows that make variants of it). */
const FIXTURE = "topo-stub-baton";
const TOPOLOGY = join(FIXTURE_ROOT, `${FIXTURE}.yaml`);
const HAS_PROC = existsSync("/proc/self/environ");
/** The harness's start (daemon, fixture rig, core, TUI) and one bounded screen wait, at the load ceiling. */
const SCREEN_WAIT_MS = 30_000;
const START_MS = 60_000;
const ROW_MS = (START_MS + SCREEN_WAIT_MS) * MAX_LOAD_SCALE;

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
const environOf = (pid: number): Record<string, string> => Object.fromEntries(
  readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("the TUI harness, against a fixture rig (workspaces-caj)", () => {
  let h: TuiHarness;
  /** What the test's own working directory held before the harness started (row f). */
  let cwdBefore: string[] = [];
  beforeAll(async () => {
    cwdBefore = readdirSync(process.cwd()).sort();
    h = await startTuiHarness({ cols: 120, rows: 36, topology: FIXTURE });
    await h.waitForScreen(/EXPLORER/, SCREEN_WAIT_MS, "the TUI's first screen");
  }, ROW_MS);
  afterAll(async () => { await h?.stop(); }, ROW_MS);

  it("(a) the TUI runs with exactly the launcher's environment, every path in it private, and no display, session bus or other server", () => {
    const pid = h.pid();
    expect(pid, "positive control: hc reports the TUI's pid").toBeGreaterThan(0);
    const env = environOf(pid!);
    expect(env).toEqual(h.tuiEnv);
    for (const name of Object.keys(env)) expect(name).not.toMatch(/^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|TMUX|TMUX_PANE|SSH_AUTH_SOCK|HC_.*)$/);
    const roots = h.privateRoots;
    expect(roots, "positive control: the scaffold, the seats' core and the TUI's core").toHaveLength(3);
    const paths = Object.entries(env).filter(([name, value]) => /^(HOME|OPENRIG_HOME|XDG_[A-Z_]+|TMPDIR|TMUX_TMPDIR)$/.test(name) && isAbsolute(value));
    expect(paths.map(([name]) => name), "positive control: the path variables checked").toEqual(expect.arrayContaining(["HOME", "OPENRIG_HOME"]));
    for (const [name, value] of paths) expect(roots.some((r) => inside(r, value)), `${name}=${value}`).toBe(true);
    expect(env.OPENRIG_URL).toBe(h.daemon.baseUrl);
    expect(inside(h.coreRoot, readlinkSync(`/proc/${pid}/cwd`)), "its working directory").toBe(true);
    // The terminal server's own environment is private too: its HOME and XDG dirs are inside its root.
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
      expect(inside(h.coreRoot, h.coreEnv[name] ?? ""), `core ${name}`).toBe(true);
    }
  }, ROW_MS);

  it("(b) keys go only to its own terminal: another terminal, even one carrying its label, is refused", () => {
    const other = h.startDecoy("other");
    const labelled = h.startDecoy("copy", { [HARNESS_LABEL]: h.id });
    // Both decoys are `sleep 60` terminals of the TUI's own core: the harness's stop() ends them with the core.
    expect(() => h.keysTo(other, ["a"])).toThrow(TuiHarnessRefused);
    expect(() => h.keysTo(labelled, ["a"])).toThrow(TuiHarnessRefused);
    expect(() => h.keysTo("t999", ["a"])).toThrow(TuiHarnessRefused);
    expect(() => h.keysTo(h.terminal, ["esc"]), "positive control: its own terminal takes keys").not.toThrow();
  }, ROW_MS);

  it("(f) bringing the fixture rig up writes nothing where the test runs: its seats' files land in the scaffold", () => {
    expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore);
    expect(cwdBefore, "positive control: what OpenRig writes into a seat's folder was not there before").not.toContain("AGENTS.md");
    // The seat's cwd is "." of the fixture copy the harness staged in its seats folder (workspaces-h896).
    expect(existsSync(join(h.scaffoldRoot, "seats", "fixture", "AGENTS.md")), "positive control: the seat's AGENTS.md is in the scaffold").toBe(true);
  });

  it("(e) a wait for a screen that never comes gives up through waitTimedOut, bounded, with the last screen as its evidence", async () => {
    const started = Date.now();
    const err = await h.waitForScreen(/a screen the TUI never draws/, 1_000, "a screen that never comes").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toMatch(/^tui harness: timed out waiting for a screen that never comes after \d+ ms \(bound 1000 ms x /);
    expect(message, "the last screen is in the evidence").toMatch(/last: [\s\S]*\S/);
    expect(Date.now() - started, "bounded by its load-scaled bound, not the test's timeout").toBeLessThan(1_000 * MAX_LOAD_SCALE + 5_000);
  });

  it("(d) the real TUI shows the fixture rig's seat and its state", async () => {
    await h.waitForScreen(/scn-baton/, SCREEN_WAIT_MS, "the fixture rig in the Explorer");
    for (const key of ["down", "down", "enter"]) h.keys(key);
    const screen = await h.waitForScreen(/^.*\bdev\b.*\bworker\b.*$/m, SCREEN_WAIT_MS, "the rig's seat table");
    const row = screen.split("\n").find((line) => /\bdev\b.*\bworker\b/.test(line)) ?? "";
    expect(row, "the seat's row names its state").toMatch(/\bworker\b.*\b(idle|ready|working|running|stopped|unknown)\b/);
    expect(screen).toMatch(/rig scn-baton/);
  }, ROW_MS);
});

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("the TUI harness tears down only what it started (workspaces-caj)", () => {
  it("(g) stop() names a process that still carries one of its roots, and does not return as if it were clean", async () => {
    const h = await startTuiHarness({ cols: 80, rows: 24 });
    // A stray of this test's own, carrying the TUI core's root in its environment, as a core restarted outside the harness would.
    const stray = spawn("sleep", ["60"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: join(h.coreRoot, "r") } });
    try {
      expect(processesCarrying(h.coreRoot), "positive control: the stray carries the root").toContain(stray.pid);
      const err = await h.stop().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AggregateError);
      const causes = err instanceof AggregateError ? err.errors.map((e: unknown) => (e instanceof Error ? e.message : String(e))) : [];
      expect(causes.join("\n")).toMatch(new RegExp(`processes still carry its private roots .*pids .*\\b${stray.pid}\\b`));
    } finally {
      stray.kill("SIGKILL");
    }
  }, (START_MS + STOP_MS) * MAX_LOAD_SCALE);

  it("(c) after stop no process carries either of its private roots, both roots are gone, and stop is idempotent", async () => {
    const h = await startTuiHarness({ cols: 80, rows: 24 });
    const roots = [...h.privateRoots];
    await h.waitForScreen(/EXPLORER/, SCREEN_WAIT_MS, "the TUI's first screen");
    expect(roots.flatMap((r) => processesCarrying(r)).length, "positive control: its processes carry its roots while it runs").toBeGreaterThan(0);
    await h.stop();
    expect(roots.flatMap((r) => processesCarrying(r))).toEqual([]);
    expect(roots.filter((r) => existsSync(r))).toEqual([]);
    await expect(h.stop()).resolves.toBeUndefined();
  }, ROW_MS);
});

// verify-sec2's review of 38ca66728 (FAIL): three ways an honest caller could still leave the private scope.
describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("the TUI harness leaves no way out of its private scope (workspaces-caj, verify-sec2 F1-F3)", () => {
  const made: string[] = [];
  const started: TuiHarness[] = [];
  afterEach(async () => {
    const dirs = made.splice(0);
    // A stop() that fails fails the test (verify-sec2 F4), and its directories stay on disk to be looked at.
    await stopHarnesses(started.splice(0));
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
  const tempDir = (prefix: string): string => { const d = fs.mkdtempSync(join(os.tmpdir(), prefix)); made.push(d); return d; };

  it("F1: the harness hands out no raw core runner and no arbitrary-argv runner, only its guarded operations", async () => {
    const mod = await import("./helpers/tui-harness.js");
    expect(Object.keys(mod)).not.toContain("runInBackground");
    const h = await startTuiHarness({ cols: 80, rows: 24 });
    started.push(h);
    expect("core" in h, "no raw HcScratch on the harness").toBe(false);
    expect(Object.values(h).some((v) => typeof v === "object" && v !== null && "run" in v), "no object with a run() on it").toBe(false);
  }, ROW_MS);

  it("F1: a program in a private hc core sees a TMUX_TMPDIR inside the core's root, so a tmux it runs cannot reach the account's default socket", () => {
    const core = startHcScratch();
    try {
      expect(inside(core.root, core.env.TMUX_TMPDIR ?? ""), "the core's own env").toBe(true);
      const r = core.run(["run", "--json", "--bg", "--cwd", core.root, "--name", "tmuxdir", "--", "sleep", "30"]);
      const address: unknown = JSON.parse(r.stdout);
      const addr = typeof address === "object" && address !== null && "address" in address && typeof address.address === "string" ? address.address : "";
      const got: unknown = JSON.parse(core.run(["get", "--json", addr]).stdout);
      const pid = typeof got === "object" && got !== null && "pid" in got && typeof got.pid === "number" ? got.pid : 0;
      expect(pid, "positive control: the program runs").toBeGreaterThan(0);
      expect(inside(core.root, environOf(pid).TMUX_TMPDIR ?? ""), "the program's TMUX_TMPDIR").toBe(true);
    } finally {
      core.cleanup();
    }
  }, ROW_MS);

  it("F2: a topology whose member writes outside the private roots, or that is not a stub fixture, or that names a file outside its tree, is refused", () => {
    const base = fs.readFileSync(TOPOLOGY, "utf8");
    expect(() => checkFixtureTopology(base), "control: the fixture itself").not.toThrow();
    const variants: Array<[string, string]> = [
      ["an absolute member cwd", base.replace("cwd: .", "cwd: /tmp/elsewhere")],
      ["a member cwd that climbs out", base.replace("cwd: .", "cwd: ../..")],
      ["a runtime that is not stub", base.replace("runtime: stub", "runtime: claude-code")],
      ["a key the harness does not allow", base.replace("pods:", "workspace:\n  root: /tmp/elsewhere\npods:")],
      ["an absolute culture file", base.replace("culture_file: culture.md", "culture_file: /home/someone/.claude/culture.md")],
      ["a culture file that climbs out", base.replace("culture_file: culture.md", "culture_file: ../../culture.md")],
      ["a local agent that climbs out", base.replace('"local:agents/worker"', '"local:../../../agents/worker"')],
      ["an absolute local agent", base.replace('"local:agents/worker"', '"local:/home/someone/agents/worker"')],
    ];
    for (const [what, text] of variants) {
      expect(text, `${what}: the variant differs`).not.toBe(base);
      expect(() => checkFixtureTopology(text), what).toThrow(/tui harness: refused/);
    }
  });

  it("F2: the source check reads only fixture names, and refuses a spec, culture file or agent a symlink takes outside the tree", () => {
    const root = tempDir("tui-harness-fixtures-");
    const outside = tempDir("tui-harness-elsewhere-");
    fs.cpSync(FIXTURE_ROOT, root, { recursive: true });
    expect(checkFixtureSource(FIXTURE, root), "control: the fixture in its own tree").toBe(join(root, `${FIXTURE}.yaml`));
    for (const name of ["../topo-stub-baton", "topo-stub-baton.yaml", "a/b", TOPOLOGY, ""]) {
      expect(() => checkFixtureSource(name, root), JSON.stringify(name)).toThrow(/is not a fixture name/);
    }
    expect(() => checkFixtureSource("missing-fixture", root)).toThrow(/the spec .* does not exist/);
    const swap = (rel: string, target: string): void => {
      fs.renameSync(join(root, rel), join(root, `${rel}.orig`));
      fs.symlinkSync(target, join(root, rel));
    };
    const restore = (rel: string): void => { fs.unlinkSync(join(root, rel)); fs.renameSync(join(root, `${rel}.orig`), join(root, rel)); };
    fs.cpSync(FIXTURE_ROOT, outside, { recursive: true });
    for (const rel of [`${FIXTURE}.yaml`, "culture.md", "agents"]) {
      swap(rel, join(outside, rel));
      expect(() => checkFixtureSource(FIXTURE, root), rel).toThrow(/resolves outside it/);
      restore(rel);
    }
    expect(checkFixtureSource(FIXTURE, root), "control: restored").toBe(join(root, `${FIXTURE}.yaml`));
  });

  // verify-sec2's second review (FAIL at 4b6192a10): F2 the topology source and what it references are not confined; F3 a caller can
  // choose the process root; F4 this describe's teardown swallowed a stop() failure.
  it("F2b: a topology outside the harness's fixture tree is refused before it is read, even a valid stub fixture copied elsewhere", async () => {
    const outside = tempDir("tui-harness-src-");
    fs.cpSync(new URL("../../daemon/test/fixtures/scenarios", import.meta.url), outside, { recursive: true });
    for (const topology of [join(outside, "topo-stub-baton.yaml"), TOPOLOGY]) {
      const err = await startTuiHarness({ cols: 80, rows: 24, topology }).then((h) => { started.push(h); return null; }, (e: unknown) => e);
      expect(err instanceof Error ? err.message : "", topology).toMatch(/tui harness: refused: .* is not a fixture name/);
    }
  }, ROW_MS * 2);

  it("F3b: the process root is not a caller option: a fake root that looks enumerable is refused, never used as the census", async () => {
    const fake = tempDir("tui-harness-fakeproc-");
    fs.mkdirSync(join(fake, "self"));
    fs.writeFileSync(join(fake, "self", "environ"), "");
    const opts = { cols: 80, rows: 24, procRoot: fake };
    const err = await startTuiHarness(opts).then((h) => { started.push(h); return null; }, (e: unknown) => e);
    expect(err instanceof Error ? err.message : "").toMatch(/tui harness: refused: .*procRoot/);
  }, ROW_MS);

  it("F4: this describe's teardown fails the test on a stop() failure and keeps its directories", () => {
    const self = fs.readFileSync(new URL(import.meta.url), "utf8");
    const hook = self.slice(self.indexOf("leaves no way out of its private scope"));
    const body = hook.slice(hook.indexOf("afterEach("), hook.indexOf("const tempDir"));
    expect(body, "no stop() error is converted to success").not.toMatch(/\.catch\(/);
    expect(body, "every harness is stopped and the failures thrown together").toMatch(/stopHarnesses\(/);
  });

  it("F3: the census source must be a real proc filesystem: a missing one and a directory dressed as one are refused", () => {
    expect(() => checkProcessCensus("/proc"), "control: the live /proc").not.toThrow();
    expect(() => checkProcessCensus(join(tempDir("tui-harness-noproc-"), "proc"))).toThrow(/tui harness: refused: .*cannot enumerate processes .*no /);
    const fake = tempDir("tui-harness-fakeproc2-");
    fs.mkdirSync(join(fake, "self"));
    fs.writeFileSync(join(fake, "self", "environ"), "");
    expect(() => checkProcessCensus(fake)).toThrow(/is not a proc filesystem/);
  });

  it("F4: stopHarnesses stops every harness even when one fails, and throws every failure", async () => {
    const stopped: string[] = [];
    const ok = (name: string) => ({ stop: () => { stopped.push(name); return Promise.resolve(); } });
    const bad = (name: string) => ({ stop: () => { stopped.push(name); return Promise.reject(new Error(`${name} left a process`)); } });
    const err: unknown = await stopHarnesses([bad("a"), ok("b"), bad("c")]).catch((e: unknown) => e);
    expect(stopped).toEqual(["a", "b", "c"]);
    expect(err).toBeInstanceOf(AggregateError);
    expect(err instanceof AggregateError ? err.errors.map((e: unknown) => (e instanceof Error ? e.message : "")) : []).toEqual(["a left a process", "c left a process"]);
    await expect(stopHarnesses([ok("d")])).resolves.toBeUndefined();
  });
});

// workspaces-h896: the harness stages its fixture in its own folder and may stage stub scripts there, so a test can bring up a seat
// whose launch fails or holds. What it stages, and what it refuses, before anything starts.
describe("the harness's staged fixture and stub scripts (workspaces-h896)", () => {
  const made: string[] = [];
  afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const tempDir = (prefix: string): string => { const d = fs.mkdtempSync(join(os.tmpdir(), prefix)); made.push(d); return d; };
  const BLOCKED = join(FIXTURE_ROOT, "topo-tui-blocked.yaml");

  it("stageFixture copies the spec, its culture file and its local agents and nothing else, with a folder for each member's cwd", () => {
    const dest = join(tempDir("tui-harness-stage-"), "fixture");
    const staged = stageFixture("topo-tui-blocked", FIXTURE_ROOT, dest);
    expect(staged).toBe(join(dest, "topo-tui-blocked.yaml"));
    const files = (fs.readdirSync(dest, { recursive: true, encoding: "utf8" })).sort();
    expect(files).toEqual(["agents", "agents/worker", "agents/worker/agent.yaml", "culture.md", "fine", "held", "refused", "topo-tui-blocked.yaml"]);
    expect(fs.readFileSync(staged, "utf8")).toBe(fs.readFileSync(BLOCKED, "utf8"));
  });

  it("stageFixture refuses a symlink anywhere in what it copies", () => {
    const root = tempDir("tui-harness-stage-src-");
    fs.cpSync(FIXTURE_ROOT, root, { recursive: true });
    const outside = tempDir("tui-harness-stage-out-");
    fs.writeFileSync(join(outside, "secret"), "x");
    fs.symlinkSync(join(outside, "secret"), join(root, "agents", "worker", "leak"));
    expect(() => stageFixture("topo-tui-blocked", root, join(tempDir("tui-harness-stage-"), "fixture"))).toThrow(/staging the fixture: .*leak is a symlink/);
  });

  // verify-sec2 (h896 review): exported, so each applies the fixture checks itself, called directly, before it reads or writes.
  const outOfTree = (): { root: string; outside: string } => {
    const root = tempDir("tui-harness-direct-");
    fs.cpSync(FIXTURE_ROOT, root, { recursive: true });
    const outside = tempDir("tui-harness-direct-out-");
    fs.writeFileSync(join(outside, "elsewhere.yaml"), fs.readFileSync(BLOCKED, "utf8"));
    fs.symlinkSync(join(outside, "elsewhere.yaml"), join(root, "topo-elsewhere.yaml"));
    fs.writeFileSync(join(root, "topo-climbs.yaml"), fs.readFileSync(BLOCKED, "utf8").replace(/^culture_file: .*$/m, "culture_file: ../culture.md"));
    fs.mkdirSync(join(outside, "agent"));
    fs.writeFileSync(join(outside, "agent", "agent.yaml"), "x");
    fs.renameSync(join(root, "agents", "worker"), join(root, "agents", "worker-moved"));
    fs.symlinkSync(join(outside, "agent"), join(root, "agents", "worker"));
    return { root, outside };
  };
  const DIRECT_REFUSALS: Array<[string, string, (root: string) => string, RegExp]> = [
    ["a path for a name", "../topo-tui-blocked", () => FIXTURE_ROOT, /is not a fixture name/],
    ["an absolute path for a name", "/etc/passwd", () => FIXTURE_ROOT, /is not a fixture name/],
    ["a spec a symlink takes outside the root", "topo-elsewhere", (root) => root, /the spec .* resolves outside it/],
    ["a culture file that climbs", "topo-climbs", (root) => root, /culture_file "\.\.\/culture\.md"/],
    ["an agent a symlink takes outside the root", "topo-tui-blocked", (root) => root, /its agent .* resolves outside it/],
  ];

  it("stageFixture, called directly, refuses what startTuiHarness refuses, and a destination that exists, before it writes anything", () => {
    const { root } = outOfTree();
    for (const [what, name, rootOf, message] of DIRECT_REFUSALS) {
      const dest = join(tempDir("tui-harness-direct-dest-"), "fixture");
      expect(() => stageFixture(name, rootOf(root), dest), what).toThrow(message);
      expect(existsSync(dest), `${what}: nothing written`).toBe(false);
    }
    const there = tempDir("tui-harness-direct-there-");
    expect(() => stageFixture("topo-tui-blocked", FIXTURE_ROOT, there), "a destination that exists").toThrow(/staging the fixture: the destination .* already exists/);
    expect(fs.readdirSync(there), "the existing destination untouched").toEqual([]);
    expect(() => stageFixture("topo-tui-blocked", FIXTURE_ROOT, "relative/fixture"), "a relative destination").toThrow(/not an absolute path/);
    expect(existsSync("relative"), "a relative destination: nothing written").toBe(false);
  });

  it("checkStubScripts, called directly, refuses what startTuiHarness refuses before it reads the spec", () => {
    const { root } = outOfTree();
    for (const [what, name, rootOf, message] of DIRECT_REFUSALS) {
      expect(() => checkStubScripts({ "dev.refused": "launch-exit" }, name, rootOf(root)), what).toThrow(message);
    }
  });

  it("checkStubScripts pairs each scripted member with its own cwd and a script in the tree", () => {
    expect(checkStubScripts({ "dev.refused": "launch-exit", "dev.held": "launch-hold" }, "topo-tui-blocked", FIXTURE_ROOT)).toEqual([
      ["dev.refused", "refused", join(FIXTURE_ROOT, "scripts", "launch-exit.json")],
      ["dev.held", "held", join(FIXTURE_ROOT, "scripts", "launch-hold.json")],
    ]);
  });

  it("checkStubScripts refuses a member the topology lacks, a script that is not a name or does not exist, one a symlink takes outside, and a shared cwd", () => {
    const refusals: Array<[string, Record<string, string>, string, RegExp]> = [
      ["no such member", { "dev.nobody": "launch-exit" }, "topo-tui-blocked", /is not a member of the topology/],
      ["a path, not a name", { "dev.refused": "../launch-exit" }, "topo-tui-blocked", /is not a script name/],
      ["a name with its extension", { "dev.refused": "launch-exit.json" }, "topo-tui-blocked", /is not a script name/],
      ["a missing script", { "dev.refused": "no-such-script" }, "topo-tui-blocked", /does not exist/],
      ["a shared cwd", { "dev.worker": "launch-exit" }, "topo-stub-scripts", /is not a member/],
      ["a cwd shared with others", { "dev.alpha": "launch-exit" }, "topo-stub-scripts", /cwd "\." is shared with dev\.beta, dev\.gamma/],
    ];
    for (const [what, scripts, spec, message] of refusals) expect(() => checkStubScripts(scripts, spec, FIXTURE_ROOT), what).toThrow(message);
    const root = tempDir("tui-harness-scripts-");
    fs.cpSync(FIXTURE_ROOT, root, { recursive: true });
    const outside = tempDir("tui-harness-scripts-out-");
    fs.writeFileSync(join(outside, "x.json"), "{}");
    fs.symlinkSync(join(outside, "x.json"), join(root, "scripts", "escape.json"));
    expect(() => checkStubScripts({ "dev.refused": "escape" }, "topo-tui-blocked", root), "a symlink out of the tree").toThrow(/resolves outside/);
  });

  it("stubScripts without a topology is refused before anything starts", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, stubScripts: { "dev.refused": "launch-exit" } })).rejects.toThrow(/stubScripts needs a topology/);
  });

  it("onlyStagedBlocked accepts a partial up only when exactly the scripted seats need attention and the rest launched", () => {
    const up = (nodes: Array<[string, string]>, status = "partial", stage = "blocked"): string => JSON.stringify({
      status, stages: [{ stage: "import_rig", status: stage, detail: { nodes: nodes.map(([logicalId, s]) => ({ logicalId, status: s })) } }],
    });
    const staged = ["dev.refused", "dev.held"];
    expect(onlyStagedBlocked(up([["dev.fine", "launched"], ["dev.held", "attention_required"], ["dev.refused", "attention_required"]]), staged)).toBe(true);
    expect(onlyStagedBlocked(up([["dev.fine", "attention_required"], ["dev.held", "attention_required"], ["dev.refused", "attention_required"]]), staged), "an unscripted seat blocked").toBe(false);
    expect(onlyStagedBlocked(up([["dev.fine", "launched"], ["dev.held", "launched"], ["dev.refused", "attention_required"]]), staged), "a scripted seat that launched").toBe(false);
    expect(onlyStagedBlocked(up([["dev.fine", "failed"], ["dev.held", "attention_required"], ["dev.refused", "attention_required"]]), staged), "a seat that failed").toBe(false);
    expect(onlyStagedBlocked(up([["dev.held", "attention_required"], ["dev.refused", "attention_required"]], "failed"), staged), "not partial").toBe(false);
    expect(onlyStagedBlocked(up([["dev.held", "attention_required"], ["dev.refused", "attention_required"]], "partial", "failed"), staged), "a failed stage").toBe(false);
    expect(onlyStagedBlocked("not json", staged)).toBe(false);
    expect(onlyStagedBlocked(up([["dev.fine", "launched"]]), []), "no scripts: any non-zero up fails").toBe(false);
  });

  it("launchesAsStaged, read after the CLI stopped waiting: all launched passes only with no scripts; the scripted seats blocked passes", () => {
    const n = (logicalId: string, status: string) => ({ logicalId, status });
    expect(launchesAsStaged([n("crew.w01", "launched"), n("crew.w02", "launched")], [], true), "a clean start").toBe(true);
    expect(launchesAsStaged([n("crew.w01", "launched"), n("crew.w02", "launched")], [], false), "not from rig up's own output").toBe(false);
    expect(launchesAsStaged([n("crew.w01", "launched"), n("crew.w02", "failed")], [], true), "a seat that failed").toBe(false);
    expect(launchesAsStaged([n("crew.w01", "attention_required")], [], true), "a seat blocked with no script").toBe(false);
    expect(launchesAsStaged([n("dev.fine", "launched"), n("dev.held", "attention_required")], ["dev.held"], true)).toBe(true);
    expect(launchesAsStaged([n("dev.fine", "launched"), n("dev.held", "launched")], ["dev.held"], true), "a scripted seat that launched").toBe(false);
    expect(launchesAsStaged([], [], true), "no seats read").toBe(false);
  });
});

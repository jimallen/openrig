// workspaces-caj: the harness that drives the real `rig tui` (test/helpers/tui-harness.ts), its guards, and one real TUI test through it.
// Every row runs the shipped CLI in a private hc core against a private daemon; nothing reaches the account's HOME, config, terminal
// server or desktop (incident workspaces-ve1). Linux rows read /proc.
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { startHcScratch } from "../../daemon/test/helpers/hc-scratch.js";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import {
  canRunTuiHarness, checkFixtureSource, checkFixtureTopology, checkProcessCensus, FIXTURE_ROOT, HARNESS_LABEL, launchesAsStaged,
  onlyStagedBlocked,
  processesCarrying, startTuiHarness,
  topologyRoster, upAsStaged,
  STOP_MS, stopHarnesses, TuiHarnessRefused, type StartTuiHarnessOptions, type TuiHarness,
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
  readFileSync(`/proc/${String(pid)}/environ`, "utf8").split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("the TUI harness, against a fixture rig (workspaces-caj)", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  /** What the test's own working directory held before the harness started (row f). */
  let cwdBefore: string[] = [];
  beforeAll(async () => {
    cwdBefore = readdirSync(process.cwd()).sort();
    h = await startTuiHarness({ cols: 120, rows: 36, topology: FIXTURE });
    stopHarness = () => h.stop();
    await h.waitForScreen(/EXPLORER/, SCREEN_WAIT_MS, "the TUI's first screen");
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);

  it("(a) the TUI runs with exactly the launcher's environment, every path in it private, and no display, session bus or other server", () => {
    const pid = h.pid();
    expect(pid, "positive control: hc reports the TUI's pid").toBeGreaterThan(0);
    assert(pid !== null, "the TUI's pid");
    const env = environOf(pid);
    expect(env).toEqual(h.tuiEnv);
    for (const name of Object.keys(env)) expect(name).not.toMatch(/^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|TMUX|TMUX_PANE|SSH_AUTH_SOCK|HC_.*)$/);
    const roots = h.privateRoots;
    expect(roots, "positive control: the scaffold, the seats' core and the TUI's core").toHaveLength(3);
    const paths = Object.entries(env).filter(([name, value]) => /^(HOME|OPENRIG_HOME|XDG_[A-Z_]+|TMPDIR|TMUX_TMPDIR)$/.test(name) && isAbsolute(value));
    expect(paths.map(([name]) => name), "positive control: the path variables checked").toEqual(expect.arrayContaining(["HOME", "OPENRIG_HOME"]));
    for (const [name, value] of paths) expect(roots.some((r) => inside(r, value)), `${name}=${value}`).toBe(true);
    expect(env["OPENRIG_URL"]).toBe(h.daemon.baseUrl);
    expect(inside(h.coreRoot, readlinkSync(`/proc/${String(pid)}/cwd`)), "its working directory").toBe(true);
    // The terminal server's own environment is private too: its HOME and XDG dirs are inside its root.
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
      expect(inside(h.coreRoot, h.coreEnv[name] ?? ""), `core ${name}`).toBe(true);
    }
  }, ROW_MS);

  it("(b) keys go only to its own terminal: another terminal, even one carrying its label, is refused", () => {
    const other = h.startDecoy("other");
    const labelled = h.startDecoy("copy", { [HARNESS_LABEL]: h.id });
    // Both decoys are `sleep 60` terminals of the TUI's own core: the harness's stop() ends them with the core.
    expect(() => { h.keysTo(other, ["a"]); }).toThrow(TuiHarnessRefused);
    expect(() => { h.keysTo(labelled, ["a"]); }).toThrow(TuiHarnessRefused);
    expect(() => { h.keysTo("t999", ["a"]); }).toThrow(TuiHarnessRefused);
    expect(() => { h.keysTo(h.terminal, ["esc"]); }, "positive control: its own terminal takes keys").not.toThrow();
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
    // workspaces-n12k: a blank screen at load 47 said nothing about why; the evidence now says how many times the screen changed while it waited.
    expect(message, "the screen's change count is in the evidence").toMatch(/last: \d+ screen read\(s\), \d+ change\(s\)/);
    expect(Number(/last: (\d+) screen read/.exec(message)?.[1]), "the wait read the screen again while it waited").toBeGreaterThan(1);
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
      assert(stray.pid !== undefined, "the stray started");
      expect(processesCarrying(h.coreRoot), "positive control: the stray carries the root").toContain(stray.pid);
      const err = await h.stop().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AggregateError);
      const causes = err instanceof AggregateError ? err.errors.map((e: unknown) => (e instanceof Error ? e.message : String(e))) : [];
      expect(causes.join("\n")).toMatch(new RegExp(`processes still carry its private roots .*pids .*\\b${String(stray.pid)}\\b`));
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
      expect(inside(core.root, core.env["TMUX_TMPDIR"] ?? ""), "the core's own env").toBe(true);
      const r = core.run(["run", "--json", "--bg", "--cwd", core.root, "--name", "tmuxdir", "--", "sleep", "30"]);
      const address: unknown = JSON.parse(r.stdout);
      const addr = typeof address === "object" && address !== null && "address" in address && typeof address.address === "string" ? address.address : "";
      const got: unknown = JSON.parse(core.run(["get", "--json", addr]).stdout);
      const pid = typeof got === "object" && got !== null && "pid" in got && typeof got.pid === "number" ? got.pid : 0;
      expect(pid, "positive control: the program runs").toBeGreaterThan(0);
      expect(inside(core.root, environOf(pid)["TMUX_TMPDIR"] ?? ""), "the program's TMUX_TMPDIR").toBe(true);
    } finally {
      core.cleanup();
    }
  }, ROW_MS);

  it("F2: a topology whose member writes outside the private roots, or that is not a stub fixture, or that names a file outside its tree, is refused", () => {
    const base = fs.readFileSync(TOPOLOGY, "utf8");
    expect(() => { checkFixtureTopology(base); }, "control: the fixture itself").not.toThrow();
    const variants: [string, string][] = [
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
      expect(() => { checkFixtureTopology(text); }, what).toThrow(/tui harness: refused/);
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
    expect(() => { checkProcessCensus("/proc"); }, "control: the live /proc").not.toThrow();
    expect(() => { checkProcessCensus(join(tempDir("tui-harness-noproc-"), "proc")); }).toThrow(/tui harness: refused: .*cannot enumerate processes .*no /);
    const fake = tempDir("tui-harness-fakeproc2-");
    fs.mkdirSync(join(fake, "self"));
    fs.writeFileSync(join(fake, "self", "environ"), "");
    expect(() => { checkProcessCensus(fake); }).toThrow(/is not a proc filesystem/);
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
// whose launch fails or holds. The staging helpers are internal to startTuiHarness (verify-sec2, h896 review): what it refuses is
// read here, before anything starts; what it stages is read in tui-real-terminal-blocked.test.ts, from a started harness.
describe("the harness's staged fixture and stub scripts (workspaces-h896)", () => {
  const started: TuiHarness[] = [];
  afterEach(async () => { await stopHarnesses(started.splice(0)); }, (STOP_MS + 5_000) * MAX_LOAD_SCALE);
  /** startTuiHarness's refusal, or null if it started (a started harness is stopped after the row). */
  const refusal = (opts: StartTuiHarnessOptions): Promise<string | null> => startTuiHarness(opts).then(
    (h) => { started.push(h); return null; }, (e: unknown) => (e instanceof Error ? e.message : String(e)));

  it("the staging helpers are not exported: only startTuiHarness stages a fixture, from its own tree into its own scaffold", async () => {
    const exported = Object.keys(await import("./helpers/tui-harness.js"));
    expect(exported, "positive control: the module's exports are read").toContain("startTuiHarness");
    for (const name of ["stageFixture", "checkStubScripts"]) expect(exported, name).not.toContain(name);
  });

  it("startTuiHarness refuses a script for a member the topology lacks, a script that is not a name or does not exist, and a shared cwd", async () => {
    const refusals: [string, Record<string, string>, string, RegExp][] = [
      ["no such member", { "dev.nobody": "launch-exit" }, "topo-tui-blocked", /stubScripts: .* is not a member of the topology/],
      ["a path, not a name", { "dev.refused": "../launch-exit" }, "topo-tui-blocked", /stubScripts: .* is not a script name/],
      ["a name with its extension", { "dev.refused": "launch-exit.json" }, "topo-tui-blocked", /stubScripts: .* is not a script name/],
      ["a missing script", { "dev.refused": "no-such-script" }, "topo-tui-blocked", /stubScripts: the script .* does not exist/],
      ["a shared cwd", { "dev.worker": "launch-exit" }, "topo-stub-scripts", /stubScripts: .* is not a member/],
      ["a cwd shared with others", { "dev.alpha": "launch-exit" }, "topo-stub-scripts", /cwd "\." is shared with dev\.beta, dev\.gamma/],
    ];
    for (const [what, stubScripts, topology, message] of refusals) {
      expect(await refusal({ cols: 80, rows: 24, topology, stubScripts }), what).toMatch(message);
    }
    expect(started, "nothing started").toEqual([]);
  }, ROW_MS);

  it("stubScripts without a topology is refused before anything starts", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, stubScripts: { "dev.refused": "launch-exit" } })).rejects.toThrow(/stubScripts needs a topology/);
  });

  it("onlyStagedBlocked accepts a partial up only when exactly the scripted seats need attention and the rest launched", () => {
    const up = (nodes: [string, string][], status = "partial", stage = "blocked"): string => JSON.stringify({
      // As the daemon sends it (bootstrap-orchestrator): the blocked import_rig carries code attention_required beside its nodes.
      status, stages: [{ stage: "import_rig", status: stage, detail: { code: "attention_required", nodes: nodes.map(([logicalId, s]) => ({ logicalId, status: s })) } }],
    });
    const staged = ["dev.refused", "dev.held"];
    const roster = ["dev.refused", "dev.held", "dev.fine"];
    expect(onlyStagedBlocked(up([["dev.fine", "launched"], ["dev.held", "attention_required"], ["dev.refused", "attention_required"]]), staged, roster)).toBe(true);
    expect(onlyStagedBlocked(up([["dev.fine", "attention_required"], ["dev.held", "attention_required"], ["dev.refused", "attention_required"]]), staged, roster), "an unscripted seat blocked").toBe(false);
    expect(onlyStagedBlocked(up([["dev.fine", "launched"], ["dev.held", "launched"], ["dev.refused", "attention_required"]]), staged, roster), "a scripted seat that launched").toBe(false);
    expect(onlyStagedBlocked(up([["dev.fine", "failed"], ["dev.held", "attention_required"], ["dev.refused", "attention_required"]]), staged, roster), "a seat that failed").toBe(false);
    expect(onlyStagedBlocked(up([["dev.held", "attention_required"], ["dev.refused", "attention_required"]], "failed"), staged, roster), "not partial").toBe(false);
    expect(onlyStagedBlocked(up([["dev.held", "attention_required"], ["dev.refused", "attention_required"]], "partial", "failed"), staged, roster), "a failed stage").toBe(false);
    expect(onlyStagedBlocked("not json", staged, roster)).toBe(false);
    expect(onlyStagedBlocked(up([["dev.fine", "launched"]]), [], roster), "no scripts: any non-zero up fails").toBe(false);
    // workspaces-e8r5 (CoS ruling, as q6h1's for the all-attention answer): the seats come from the one import_rig stage, every
    // other stage is "ok".
    const node = (logicalId: string, status: string) => ({ logicalId, status });
    const mixed = (seats = [node("dev.fine", "launched"), node("dev.held", "attention_required"), node("dev.refused", "attention_required")]) =>
      ({ stage: "import_rig", status: "blocked", detail: { code: "attention_required", nodes: seats } });
    const answer = (...stages: unknown[]): string => JSON.stringify({ status: "partial", stages });
    expect(onlyStagedBlocked(answer({ stage: "resolve_spec", status: "ok", detail: {} }, mixed()), staged, roster), "positive control: an ok stage beside it").toBe(true);
    expect(onlyStagedBlocked(answer(mixed(), { stage: "verify_runtimes", status: "blocked", detail: { code: "runtime_missing" } }), staged, roster),
      "another blocked stage (a missing runtime) beside it").toBe(false);
    expect(onlyStagedBlocked(answer({ stage: "probe_requirements", status: "skipped", detail: {} }, mixed()), staged, roster), "a skipped stage beside it").toBe(false);
    expect(onlyStagedBlocked(answer({ ...mixed(), stage: "verify_runtimes" }), staged, roster), "the seats on a stage that is not import_rig").toBe(false);
    expect(onlyStagedBlocked(answer(mixed([node("dev.fine", "launched")]), mixed([node("dev.held", "attention_required"), node("dev.refused", "attention_required")])), staged, roster),
      "two import_rig stages, together every seat").toBe(false);
    expect(onlyStagedBlocked(answer(mixed(), { stage: "other", status: "ok", detail: { nodes: [node("dev.extra", "launched")] } }), staged, roster),
      "seats on an ok stage that is not import_rig").toBe(false);
    // verify-sec's e8r5 probe, as rows (CoS ruling): import_rig must be blocked with attention_required, and no other stage carries seats.
    expect(onlyStagedBlocked(answer(mixed(), { stage: "verify_runtimes", status: "ok", detail: { attentionNodes: [{ logicalId: "dev.fine" }] } }), staged, roster),
      "attentionNodes on another ok stage").toBe(false);
    expect(onlyStagedBlocked(answer({ ...mixed(), status: "skipped" }), staged, roster), "a skipped import_rig").toBe(false);
    expect(onlyStagedBlocked(answer({ ...mixed(), detail: { nodes: mixed().detail.nodes } }), staged, roster), "import_rig without the attention code").toBe(false);
  });

  // workspaces-q6h1: no seat launched, so the daemon reports its all-attention shape: a blocked import_rig stage with attentionNodes
  // and no nodes. That path leaves a failed seat out of attentionNodes, so only "every seat scripted and every one blocked" passes.
  it("onlyStagedBlocked accepts the all-attention shape only when every seat of the topology was scripted and every one needs attention", () => {
    const all = ["dev.refused", "dev.held", "dev.fine"];
    const shape = (ids: unknown[], o: { status?: string; stage?: string; code?: string } = {}): string => JSON.stringify({
      status: o.status ?? "partial",
      stages: [{ stage: "import_rig", status: o.stage ?? "blocked", detail: {
        code: o.code ?? "attention_required", attentionNodes: ids.map((logicalId) => ({ logicalId, sessionName: "s", reason: "r" })),
      } }],
    });
    expect(onlyStagedBlocked(shape(all), all, all), "every seat scripted, every one blocked").toBe(true);
    expect(onlyStagedBlocked(shape(["dev.fine", "dev.refused", "dev.held"]), all, ["dev.held", "dev.fine", "dev.refused"]), "in any order").toBe(true);
    expect(onlyStagedBlocked(shape(all), ["dev.refused", "dev.held"], all), "an unscripted seat blocked").toBe(false);
    expect(onlyStagedBlocked(shape(["dev.refused", "dev.held"]), ["dev.refused", "dev.held"], all),
      "a seat missing from attentionNodes (the path leaves a failed seat out)").toBe(false);
    expect(onlyStagedBlocked(shape(["dev.refused", "dev.held"]), all, all), "a scripted seat not blocked").toBe(false);
    expect(onlyStagedBlocked(shape(["dev.refused", "dev.held", 7]), all, all), "a seat with no string id").toBe(false);
    expect(onlyStagedBlocked(shape(all, { stage: "ok" }), all, all), "the stage is not blocked").toBe(false);
    expect(onlyStagedBlocked(shape(all, { code: "instantiate_error" }), all, all), "not the attention code").toBe(false);
    expect(onlyStagedBlocked(shape(all, { status: "failed" }), all, all), "not partial").toBe(false);
    expect(onlyStagedBlocked(JSON.stringify({ status: "partial", stages: [
      { stage: "import_rig", status: "blocked", detail: { code: "attention_required", attentionNodes: all.map((logicalId) => ({ logicalId })) } },
      { stage: "other", status: "ok", detail: { nodes: [{ logicalId: "dev.fine", status: "launched" }] } },
    ] }), all, all), "both shapes in one answer").toBe(false);
    expect(onlyStagedBlocked(shape(all), all, []), "no roster").toBe(false);
    // verify-sec (q6h1 review), CoS ruling: import_rig is the answer's SOLE blocked stage and every other stage is "ok".
    const attention = { stage: "import_rig", status: "blocked", detail: { code: "attention_required", attentionNodes: all.map((logicalId) => ({ logicalId })) } };
    const answer = (...stages: unknown[]): string => JSON.stringify({ status: "partial", stages });
    expect(onlyStagedBlocked(answer({ stage: "resolve_spec", status: "ok", detail: {} }, attention), all, all), "positive control: an ok stage beside it").toBe(true);
    expect(onlyStagedBlocked(answer(attention, { stage: "verify_runtimes", status: "blocked", detail: { code: "runtime_missing" } }), all, all),
      "another blocked stage (a missing runtime) beside it").toBe(false);
    expect(onlyStagedBlocked(answer({ stage: "probe_requirements", status: "skipped", detail: {} }, attention), all, all), "a skipped stage beside it").toBe(false);
    expect(onlyStagedBlocked(answer({ ...attention, stage: "verify_runtimes" }), all, all), "the attention shape on a stage that is not import_rig").toBe(false);
    const part = (ids: string[]) => ({ ...attention, detail: { ...attention.detail, attentionNodes: ids.map((logicalId) => ({ logicalId })) } });
    expect(onlyStagedBlocked(answer(part(["dev.refused", "dev.held"]), part(["dev.fine"])), all, all), "two attention stages, together every seat").toBe(false);
    expect(onlyStagedBlocked(answer(attention, { stage: "verify_runtimes", status: "ok", detail: { nodes: [] } }), all, all), "nodes on another ok stage").toBe(false);
    expect(onlyStagedBlocked(answer({ ...attention, status: "skipped" }), all, all), "a skipped import_rig (all-attention)").toBe(false);
    // The mixed answer as the daemon sends it (bootstrap-orchestrator): one blocked stage with nodes AND attentionNodes; read by nodes.
    expect(onlyStagedBlocked(JSON.stringify({ status: "partial", stages: [{ stage: "import_rig", status: "blocked", detail: {
      code: "attention_required",
      nodes: [{ logicalId: "dev.fine", status: "launched" }, { logicalId: "dev.held", status: "attention_required" }, { logicalId: "dev.refused", status: "attention_required" }],
      attentionNodes: [{ logicalId: "dev.held" }, { logicalId: "dev.refused" }],
    } }] }), ["dev.refused", "dev.held"], all), "the mixed answer, with both lists in one stage").toBe(true);
  });

  it("upAsStaged judges rig up against the staged spec's whole roster, never only the scripted members (q6h1, H9)", () => {
    const spec = join(FIXTURE_ROOT, "topo-tui-blocked.yaml");
    const allBlocked = (ids: string[]): string => JSON.stringify({ status: "partial", stages: [
      { stage: "import_rig", status: "blocked", detail: { code: "attention_required", attentionNodes: ids.map((logicalId) => ({ logicalId })) } },
    ] });
    expect(upAsStaged({ code: 0, stdout: "" }, [], spec), "a clean exit").toBe(true);
    expect(upAsStaged({ code: 1, stdout: allBlocked(["dev.refused", "dev.held", "dev.fine"]) }, ["dev.refused", "dev.held", "dev.fine"], spec),
      "every seat scripted, every one blocked").toBe(true);
    // dev.fine has no script and is missing from attentionNodes (as a seat that failed outright would be): not started.
    expect(upAsStaged({ code: 1, stdout: allBlocked(["dev.refused", "dev.held"]) }, ["dev.refused", "dev.held"], spec),
      "an unscripted seat missing from the answer").toBe(false);
  });

  it("topologyRoster lists every seat of a fixture as <pod>.<member>, in spec order", () => {
    expect(topologyRoster(join(FIXTURE_ROOT, "topo-tui-blocked.yaml"))).toEqual(["dev.refused", "dev.held", "dev.fine"]);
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

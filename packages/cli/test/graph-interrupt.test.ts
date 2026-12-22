// workspaces-wp0fx: an interrupted "rig graph run" stops its running step, the whole process group, and records the run as interrupted,
// so nothing keeps working after the command that started it is gone, and resume runs that step again. The real built CLI, a private
// OPENRIG_HOME and a daemon address nothing listens on.
import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { graphCommand } from "../src/commands/graph.js";
import { waitFor } from "../../daemon/test/helpers/wait-for.js";

const RIG = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
const TEST_TIMEOUT_MS = 180_000;
/** Well past the 5 s grace, well before the step and its child end by themselves (60 s): a run that ends in this time was stopped. */
const STOPPED_WITHIN_MS = 40_000;
const SIGNALS = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const;

/** The step: writes its own pid and that of a child it starts, then both idle (60 s at most). With the flag file present it exits 0 at once.
 *  mode "ignore" makes both ignore SIGTERM; "exit0" makes the step answer SIGTERM with exit 0; "slow" makes it say it was told to
 *  stop ("stopping"), wait for the file "second", and write "clean" half a second later; "leaves" puts its child in a group of its own, holding the step's stdout open. */
const STEP = [
  "const fs=require('node:fs'),cp=require('node:child_process');const [dir,name,mode]=process.argv.slice(1);",
  "if(fs.existsSync(dir+'/go'))process.exit(0);",
  "const deaf=mode==='ignore'?\"process.on('SIGTERM',()=>{});\":'';",
  "if(mode==='ignore')process.on('SIGTERM',()=>{});if(mode==='exit0')process.on('SIGTERM',()=>process.exit(0));",
  "if(mode==='slow')process.on('SIGTERM',()=>{fs.writeFileSync(dir+'/stopping','');const t=setInterval(()=>{if(!fs.existsSync(dir+'/second'))return;",
  "clearInterval(t);setTimeout(()=>{fs.writeFileSync(dir+'/clean','yes');process.exit(1);},500);},10);});",
  "const c=cp.spawn(process.execPath,['-e',deaf+'setTimeout(()=>{},60000)'],mode==='leaves'?{stdio:['ignore','inherit','ignore'],detached:true}:{stdio:'ignore'});",
  "c.on('spawn',()=>setTimeout(()=>{fs.writeFileSync(dir+'/'+name+'.tmp',process.pid+' '+c.pid);fs.renameSync(dir+'/'+name+'.tmp',dir+'/'+name);},200));",
  "console.log('started '+name);setTimeout(()=>{},60000);",
].join("");

interface Fixture { readonly root: string; readonly env: NodeJS.ProcessEnv; readonly started: ChildProcess[]; readonly pids: number[] }
const fixtures: Fixture[] = [];
const roots: string[] = [];
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

afterEach(() => {
  for (const f of fixtures.splice(0)) {
    for (const pid of [...f.pids, ...f.started.map((c) => c.pid ?? 0)]) if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "wp0fx-")); roots.push(root);
  const f: Fixture = { root, started: [], pids: [],
    env: { PATH: process.env["PATH"], HOME: root, OPENRIG_HOME: join(root, "home"), OPENRIG_URL: "http://127.0.0.1:1", TMPDIR: tmpdir() } };
  fixtures.push(f);
  return f;
}

const pidsOf = (f: Fixture, step: string): number[] => readFileSync(join(f.root, step), "utf8").split(" ").map(Number);

function graphOf(f: Fixture, steps: readonly { readonly id: string; readonly mode?: string }[], after = false): string {
  const parallel = steps.length > 1;
  const nodes: Record<string, unknown>[] = steps.map((s) => ({ id: s.id, kind: "exec", ...(parallel ? { parallel_safe: true } : {}),
    argv: [process.execPath, "-e", STEP, f.root, s.id, s.mode ?? "plain"] }));
  if (after) nodes.push({ id: "after", kind: "exec", depends_on: steps.map((s) => s.id), argv: [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1]+'/after','ran')", f.root] });
  const file = join(f.root, "graph.json");
  writeFileSync(file, JSON.stringify({ version: 1, graph_id: "wp0fx", label: "interrupt", nodes }));
  return file;
}

/** Starts the run in its own process group, as a shell job is, and waits until every named step and its child are up. */
async function startRun(f: Fixture, file: string, steps: readonly string[], args: readonly string[] = ["run", "--file", file]): Promise<{ readonly child: ChildProcess; readonly ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; readonly out: () => string }> {
  const child = spawn(process.execPath, [RIG, "graph", ...args], { cwd: f.root, env: f.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  f.started.push(child);
  let text = "";
  child.stdout.on("data", (c: Buffer) => { text += c.toString(); });
  child.stderr.on("data", (c: Buffer) => { text += c.toString(); });
  const ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }> = new Promise((resolve) => { child.on("close", (code, signal) => { resolve({ code, signal }); }); });
  await waitFor(() => steps.every((s) => existsSync(join(f.root, s))), "the steps to start", 20_000);
  for (const s of steps) f.pids.push(...pidsOf(f, s));
  expect(f.pids.every(alive)).toBe(true);
  return { child, ended, out: () => text };
}

function rig(f: Fixture, args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly json: Record<string, unknown> } {
  const r = spawnSync(process.execPath, [RIG, "graph", ...args, "--json"], { cwd: f.root, env: f.env, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, json: JSON.parse(r.stdout) as Record<string, unknown> };
}

describe("an interrupted rig graph run", () => {
  it.each(SIGNALS)("RED: %s stops the step and its child, records the run as interrupted and exits %i; resume runs the step again", async (signal, code) => {
    const f = fixture();
    const run = await startRun(f, graphOf(f, [{ id: "a" }], true), ["a"]);
    process.kill(-(run.child.pid ?? 0), signal);
    const end = await run.ended;
    expect.soft(f.pids.filter(alive), "processes of the step still running").toEqual([]);
    const seen = rig(f, ["inspect", "wp0fx"]).json;
    expect.soft({ status: seen["status"], halt: seen["halt"] }).toEqual({ status: "halted", halt: { kind: "interrupted", signal, steps: ["a"] } });
    expect.soft(end).toEqual({ code, signal: null });
    expect.soft(run.out()).toContain("resume: rig graph resume wp0fx --from a");
    expect(existsSync(join(f.root, "after"))).toBe(false);

    writeFileSync(join(f.root, "go"), "");
    const resumed = rig(f, ["resume", "wp0fx", "--from", "a"]);
    expect(resumed.status).toBe(0);
    expect(resumed.json).toMatchObject({ status: "complete", attempt: 2 });
    expect(existsSync(join(f.root, "after"))).toBe(true);
  }, TEST_TIMEOUT_MS);

  it("kills a step and a child that ignore SIGTERM", async () => {
    const f = fixture();
    const run = await startRun(f, graphOf(f, [{ id: "a", mode: "ignore" }]), ["a"]);
    const from = Date.now();
    process.kill(run.child.pid ?? 0, "SIGINT");
    expect(await run.ended).toEqual({ code: 130, signal: null });
    expect(Date.now() - from).toBeLessThan(STOPPED_WITHIN_MS);
    expect(f.pids.filter(alive)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it("a step that answers the stop with exit 0 did not succeed: a resume from a later step runs it again", async () => {
    const f = fixture();
    const run = await startRun(f, graphOf(f, [{ id: "a", mode: "exit0" }], true), ["a"]);
    process.kill(-(run.child.pid ?? 0), "SIGINT");
    expect(await run.ended).toEqual({ code: 130, signal: null });
    expect(rig(f, ["inspect", "wp0fx"]).json).toMatchObject({ status: "halted", halt: { kind: "interrupted", steps: ["a"] }, steps: [{ stepId: "a", state: "pending" }, { stepId: "after", state: "pending" }] });
    writeFileSync(join(f.root, "go"), "");
    const resumed = rig(f, ["resume", "wp0fx", "--from", "after"]);
    expect(resumed.json).toMatchObject({ status: "complete", steps: [{ stepId: "a", state: "ran", receipt: { attempt: 2, outcome: { kind: "exited", code: 0 } } }, { stepId: "after", state: "ran" }] });
  }, TEST_TIMEOUT_MS);

  it("stops every parallel step, and one resume runs them all again", async () => {
    const f = fixture();
    const run = await startRun(f, graphOf(f, [{ id: "a" }, { id: "b" }], true), ["a", "b"]);
    process.kill(-(run.child.pid ?? 0), "SIGTERM");
    expect(await run.ended).toEqual({ code: 143, signal: null });
    expect(f.pids).toHaveLength(4);
    expect(f.pids.filter(alive)).toEqual([]);
    expect(rig(f, ["inspect", "wp0fx"]).json).toMatchObject({ halt: { kind: "interrupted", signal: "SIGTERM", steps: ["a", "b"] } });
    writeFileSync(join(f.root, "go"), "");
    expect(rig(f, ["resume", "wp0fx", "--from", "a"]).json).toMatchObject({ status: "complete", steps: [{ state: "ran" }, { state: "ran" }, { state: "ran" }] });
  }, TEST_TIMEOUT_MS);

  it("a second signal does not cut the step's time to clean up", async () => {
    const f = fixture();
    const run = await startRun(f, graphOf(f, [{ id: "a", mode: "slow" }]), ["a"]);
    process.kill(-(run.child.pid ?? 0), "SIGINT");
    // The command tells the step to stop only once it has taken the SIGINT, so this file says which signal came first.
    await waitFor(() => existsSync(join(f.root, "stopping")), "the step to be told to stop", 20_000);
    process.kill(run.child.pid ?? 0, "SIGTERM");
    writeFileSync(join(f.root, "second"), "");
    expect(await run.ended).toEqual({ code: 130, signal: null });
    expect(existsSync(join(f.root, "clean"))).toBe(true);
    expect(rig(f, ["inspect", "wp0fx"]).json).toMatchObject({ halt: { kind: "interrupted", signal: "SIGINT" } });
  }, TEST_TIMEOUT_MS);

  it("ends and saves the run even when a process that left the step's group still holds its output open", async () => {
    const f = fixture();
    const run = await startRun(f, graphOf(f, [{ id: "a", mode: "leaves" }]), ["a"]);
    const [step, child] = pidsOf(f, "a");
    const from = Date.now();
    process.kill(-(run.child.pid ?? 0), "SIGINT");
    expect(await run.ended).toEqual({ code: 130, signal: null });
    expect(Date.now() - from).toBeLessThan(STOPPED_WITHIN_MS);
    expect([alive(step ?? 0), alive(child ?? 0)]).toEqual([false, true]);
    expect(rig(f, ["inspect", "wp0fx"]).json).toMatchObject({ status: "halted", halt: { kind: "interrupted", steps: ["a"] } });
  }, TEST_TIMEOUT_MS);

  it("a signal while no step is running starts none: the command's own runner hears of it, on run and on resume", async () => {
    const f = fixture();
    writeFileSync(join(f.root, "go"), "");
    const file = graphOf(f, [{ id: "a" }], true);
    // The command asks for its working directory once it has taken the signals over and before any step: the signal comes there.
    for (const args of [["run", "--file", file, "--json"], ["resume", "wp0fx", "--from", "a", "--json"]]) {
      let out = "";
      let code = -1;
      await graphCommand({ openRigHome: () => join(f.root, "home"), cwd: () => { process.emit("SIGINT", "SIGINT"); return f.root; }, reporter: null,
        stdout: (text) => { out += text; }, setExitCode: (c) => { code = c; } }).parseAsync(args, { from: "user" });
      expect(code, args[0]).toBe(130);
      expect(JSON.parse(out)).toMatchObject({ ok: false, status: "halted", halt: { kind: "interrupted", signal: "SIGINT", steps: [] }, steps: [{ stepId: "a", state: "pending" }, { stepId: "after", state: "pending" }] });
      expect(existsSync(join(f.root, "after"))).toBe(false);
    }
    expect(rig(f, ["resume", "wp0fx", "--from", "a"]).json).toMatchObject({ status: "complete", attempt: 3 });
  }, TEST_TIMEOUT_MS);

  it("an interrupted resume is stopped and recorded the same way", async () => {
    const f = fixture();
    const file = graphOf(f, [{ id: "a" }]);
    const first = await startRun(f, file, ["a"]);
    process.kill(-(first.child.pid ?? 0), "SIGINT");
    await first.ended;
    rmSync(join(f.root, "a"));
    f.pids.splice(0);
    const second = await startRun(f, file, ["a"], ["resume", "wp0fx", "--from", "a"]);
    process.kill(-(second.child.pid ?? 0), "SIGTERM");
    expect(await second.ended).toEqual({ code: 143, signal: null });
    expect(f.pids.filter(alive)).toEqual([]);
    expect(rig(f, ["inspect", "wp0fx"]).json).toMatchObject({ attempt: 2, status: "halted", halt: { kind: "interrupted", signal: "SIGTERM", steps: ["a"] } });
  }, TEST_TIMEOUT_MS);
});

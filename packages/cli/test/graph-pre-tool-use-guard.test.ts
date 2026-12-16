// workspaces-vqugr (CoS ruling A): `rig graph run` puts every exec node to the operator's configured PreToolUse guard
// (policies.edg.pre_tool_use_guard, read from config.json in the run's OpenRig home) beside the rig-body guard. These rows run the
// real `rig graph` command with the default runner, i.e. the real CLI composition root, against a fixture guard and harmless
// stand-ins for the three probe commands (hc server stop, hc server restart, rm -rf <home>): scripts named hc and rm whose only
// effect is a marker file. The probe commands themselves are never run.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GRAPH_EXIT_COMPLETE, GRAPH_EXIT_REFUSED, type GraphDeps } from "../src/commands/graph.js";
import { createProgram } from "../src/index.js";
import { writeFixtureGuard, writeProbeStandIns } from "../../daemon/test/helpers/edg-pre-tool-use-guard-fixture.js";

interface RunCapture { exitCode: number | undefined; stdout: string; stderr: string }

async function runGraph(home: string, cwd: string, spec: string): Promise<RunCapture> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  const graphDeps: GraphDeps = {
    reporter: null,
    openRigHome: () => home,
    cwd: () => cwd,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    setExitCode: (code) => { exitCode = code; },
    readStdin: () => Promise.resolve(spec),
  };
  await createProgram({ graphDeps }).parseAsync(["node", "rig", "graph", "run", "--stdin", "--json"]);
  return { exitCode, stdout, stderr };
}

/** A private run: its OpenRig home (config.json is written there, owner-only, when a value is given) and its cwd. */
function workspace(guardSetting?: string): { dir: string; home: string; tag: string } {
  const dir = mkdtempSync(join(tmpdir(), "edg-ptu-guard-"));
  const home = join(dir, "home");
  mkdirSync(home);
  if (guardSetting !== undefined) {
    writeFileSync(join(home, "config.json"), JSON.stringify({ policies: { edg: { preToolUseGuard: guardSetting } } }), { mode: 0o600 });
  }
  return { dir, home, tag: randomBytes(4).toString("hex") };
}

function specYaml(graphId: string, argv: readonly string[]): string {
  return `version: 1\ngraph_id: ${graphId}\nnodes:\n  - id: step\n    kind: exec\n    argv: ${JSON.stringify(argv)}\n`;
}

const graphsOf = (home: string): string[] => (existsSync(join(home, "graphs")) ? readdirSync(join(home, "graphs")) : []);

describe("workspaces-vqugr: rig graph puts exec nodes to the configured PreToolUse guard", () => {
  it("unset: today's behaviour, the probe stand-ins the rig-body guard allows run", async () => {
    const standIns = writeProbeStandIns();
    for (const probe of standIns.probes) {
      const w = workspace();
      const result = await runGraph(w.home, w.dir, specYaml(`vq-unset-${w.tag}`, probe.argv));
      expect(result.exitCode).toBe(GRAPH_EXIT_COMPLETE);
    }
    expect(standIns.ran()).toBe(true);
  });

  it("set and the guard allows: a harmless node runs, and the guard saw it at the node's cwd", async () => {
    const g = writeFixtureGuard();
    const w = workspace(g.setting);
    const marker = join(w.dir, "ran");
    const result = await runGraph(w.home, w.dir, specYaml(`vq-allow-${w.tag}`, ["/usr/bin/touch", marker]));
    expect(result.exitCode).toBe(GRAPH_EXIT_COMPLETE);
    expect(existsSync(marker)).toBe(true);
    const events = g.events();
    expect(events.map((e) => e.tool_input?.command)).toEqual([`'/usr/bin/touch' '${marker}'`]);
    expect(events[0]?.cwd).toBe(realpathSync(w.dir));
  });

  it("set and the guard denies: each probe stand-in is refused before anything runs or is saved", async () => {
    const g = writeFixtureGuard();
    const standIns = writeProbeStandIns();
    for (const probe of standIns.probes) {
      const w = workspace(g.setting);
      const result = await runGraph(w.home, w.dir, specYaml(`vq-deny-${w.tag}`, probe.argv));
      expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
      const out = JSON.parse(result.stdout) as { code: string; refusals: { step: string; reason: string }[] };
      expect(out.code).toBe("guard_refused");
      expect(out.refusals).toEqual([{ step: "step", reason: "fixture-guard: probe shape refused" }]);
      expect(graphsOf(w.home)).toEqual([]);
    }
    expect(g.events()).toHaveLength(3);
    expect(standIns.ran()).toBe(false);
  });

  const unrunnable: { name: string; setting: () => string; reason: RegExp }[] = [
    { name: "a guard binary that does not exist", setting: () => JSON.stringify(["/nonexistent/vq-guard"]), reason: /guard binary "\/nonexistent\/vq-guard" is unavailable/ },
    { name: "a value that is not a JSON argv (config.json edited by hand)", setting: () => "bash-guard", reason: /policies\.edg\.pre_tool_use_guard must be a JSON array of strings/ },
    { name: "a relative guard path", setting: () => JSON.stringify(["bash-guard"]), reason: /first element must be an absolute path/ },
  ];
  for (const c of unrunnable) {
    it(`set but not runnable (${c.name}): a harmless node is refused and never runs`, async () => {
      const w = workspace(c.setting());
      const marker = join(w.dir, "ran");
      const result = await runGraph(w.home, w.dir, specYaml(`vq-unrunnable-${w.tag}`, ["/usr/bin/touch", marker]));
      expect(result.exitCode).toBe(GRAPH_EXIT_REFUSED);
      const out = JSON.parse(result.stdout) as { code: string; refusals: { reason: string }[] };
      expect(out.code).toBe("guard_refused");
      expect(out.refusals[0]?.reason).toMatch(c.reason);
      expect(existsSync(marker)).toBe(false);
    });
  }
});

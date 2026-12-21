// workspaces-egtav: rig graph reads the host's EDG wall ceiling (policies.edg.max_wall_ceiling_ms) from OPENRIG_HOME/config.json for
// validate, run and resume. Real adapters, temp OPENRIG_HOME, a real child process.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphDeps } from "../src/commands/graph.js";
import { ConfigStore } from "../src/config-store.js";
import { createProgram } from "../src/index.js";

const ENV = "OPENRIG_POLICIES_EDG_MAX_WALL_CEILING_MS";
let root = "";
let home = "";
let work = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "graph-wall-ceiling-"));
  home = join(root, "home");
  work = join(root, "work");
  mkdirSync(home);
  mkdirSync(work);
  vi.stubEnv(ENV, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function graphCli(args: readonly string[], stdinText?: string): Promise<{ exitCode: number | undefined; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  const graphDeps: GraphDeps = {
    reporter: null,
    openRigHome: () => home,
    cwd: () => work,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    setExitCode: (code) => { exitCode = code; },
    ...(stdinText !== undefined ? { readStdin: () => Promise.resolve(stdinText) } : {}),
  };
  await createProgram({ graphDeps }).parseAsync(["node", "rig", "graph", ...args]);
  return { exitCode, stdout, stderr };
}

const hourGraph = JSON.stringify({
  version: 1, graph_id: "hour1", limits: { max_wall_ms: 3_600_000 },
  nodes: [{ id: "chunk", kind: "exec", argv: [process.execPath, "-e", "process.exit(0)"], timeout_ms: 2_700_000 }],
});
const setCeiling = (ms: number): void => {
  writeFileSync(join(home, "config.json"), JSON.stringify({ policies: { edg: { maxWallCeilingMs: ms } } }));
};

describe("rig graph under the host's wall ceiling", () => {
  it("unset, a one-hour graph is refused as a limit by validate and by run", async () => {
    for (const verb of ["validate", "run"]) {
      const r = await graphCli([verb, "--stdin", "--json"], hourGraph);
      expect(r.exitCode, r.stderr).toBe(3);
      const parsed = JSON.parse(r.stdout) as { code: string; refusals: { code: string; at: string; message: string }[] };
      expect(parsed.code).toBe("invalid_graph");
      // The step's timeout_ms is then also refused, bounded by the default max_wall_ms the refused value falls back to.
      expect(parsed.refusals[0]).toEqual({ code: "limit", at: "$.limits.max_wall_ms", message: "must be within 1000..1800000; it is not clamped" });
    }
  });

  it("raised to an hour in config.json, validate takes it and the runner (which validates again under its own policy port) runs it", async () => {
    setCeiling(3_600_000);
    const v = await graphCli(["validate", "--stdin", "--json"], hourGraph);
    expect(v.exitCode, v.stdout + v.stderr).toBe(0);
    const r = await graphCli(["run", "--stdin", "--json"], hourGraph);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, graphId: "hour1", status: "complete" });
  });

  it("lowered again, resume refuses the stored graph as a limit; raised, it resumes", async () => {
    setCeiling(3_600_000);
    expect((await graphCli(["run", "--stdin", "--json"], hourGraph)).exitCode).toBe(0);
    setCeiling(1_800_000);
    const lowered = await graphCli(["resume", "hour1", "--from", "chunk", "--json"]);
    expect(lowered.exitCode, lowered.stdout + lowered.stderr).toBe(3);
    expect(lowered.stdout).toContain("max_wall_ms");
    setCeiling(3_600_000);
    const raised = await graphCli(["resume", "hour1", "--from", "chunk", "--json"]);
    expect(raised.exitCode, raised.stdout + raised.stderr).toBe(0);
  });

  it("the environment overrides the file; an invalid value is dropped as rig config get drops it, never widening the ceiling", async () => {
    vi.stubEnv(ENV, "3600000");
    expect((await graphCli(["validate", "--stdin", "--json"], hourGraph)).exitCode).toBe(0);
    vi.stubEnv(ENV, "99999999");
    expect((await graphCli(["validate", "--stdin", "--json"], hourGraph)).exitCode).toBe(3);
    setCeiling(3_600_000);
    expect((await graphCli(["validate", "--stdin", "--json"], hourGraph)).exitCode).toBe(0);
    vi.stubEnv(ENV, "");
    setCeiling(14_400_001);
    expect((await graphCli(["validate", "--stdin", "--json"], hourGraph)).exitCode).toBe(3);
  });

  it("rig config get shows the ceiling in force, the default included", () => {
    const store = new ConfigStore(join(home, "config.json"));
    expect(store.resolveWithSource("policies.edg.max_wall_ceiling_ms")).toEqual({ value: 1_800_000, source: "default", defaultValue: 1_800_000 });
    setCeiling(7_200_000);
    expect(store.resolveWithSource("policies.edg.max_wall_ceiling_ms")).toMatchObject({ value: 7_200_000, source: "file" });
  });
});

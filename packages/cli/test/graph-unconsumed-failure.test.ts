// workspaces-2d9g9: through the real CLI, the real process executor and the daemon's record and summary routes. A failed sink step no guard
// read is a halt (exit 2, ok:false, halted unconsumed_failure), reported as an aborted fallback under its own cause; a failure a guard read
// still completes with exit 0.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EdgSummaryReport } from "@openrig/daemon/edg";
import { edgReportSnapshot } from "../src/adapters/edg-http-reporter.js";
import { graphRoutes } from "../../daemon/src/routes/graphs.js";
import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { InMemoryEdgGraphStore } from "../../daemon/src/domain/edg/in-memory-edg-graph-store.js";
import { createProgram } from "../src/index.js";
import { formatEdgSummaryLines } from "../src/commands/usage.js";
import type { GraphDeps } from "../src/commands/graph.js";
import { must } from "./helpers/must.js";

interface Outcome { exitCode: number | undefined; json: Record<string, unknown>; cause: unknown; posted: number; summary: EdgSummaryReport; lines: string; inspect: { exitCode: number | undefined; stdout: string } }

async function runRecordAndInspect(stdinText: string): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), "openrig-2d9g9-"));
  const snapshots: ReturnType<typeof edgReportSnapshot>[] = [];
  const cli = async (args: readonly string[]): Promise<{ exitCode: number | undefined; stdout: string }> => {
    let stdout = ""; let exitCode: number | undefined;
    const graphDeps: GraphDeps = {
      openRigHome: () => dir, cwd: () => dir,
      stdout: (text) => { stdout += text; }, stderr: () => undefined, setExitCode: (code) => { exitCode = code; },
      readStdin: () => Promise.resolve(stdinText),
      reporter: { report: (input) => { snapshots.push(edgReportSnapshot(input)); return Promise.resolve(); } },
    };
    await createProgram({ graphDeps }).parseAsync(["node", "rig", "graph", ...args]);
    return { exitCode, stdout };
  };
  try {
    const run = await cli(["run", "--stdin", "--json"]);
    const json = JSON.parse(run.stdout) as Record<string, unknown>;
    const inspect = await cli(["inspect", String(json["graphId"])]);
    const wire = must(snapshots.at(-1));
    const app = graphRoutes(new InMemoryEdgGraphStore(), { clock: systemClock });
    const posted = await app.request("/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(wire) });
    const summary = (await (await app.request("/summary")).json()) as EdgSummaryReport;
    return { exitCode: run.exitCode, json, cause: wire.graph.fallbackCause, posted: posted.status, summary, lines: formatEdgSummaryLines(summary).join("\n"), inspect };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const node = JSON.stringify(process.execPath);
const buildLint = (lintGuard: string): string => "version: 1\nnodes:\n" +
  "  - id: build\n    kind: exec\n    argv: [" + node + ", \"-e\", \"process.exit(0)\"]\n" +
  "  - id: lint\n    kind: exec\n    depends_on: [build]\n    argv: [" + node + ", \"-e\", \"process.exit(1)\"]\n" + lintGuard;

describe("workspaces-2d9g9: rig graph run with a failed step no guard read", () => {
  it("RED: build -> lint, lint exits 1 as a sink: exit 2, ok:false, halted unconsumed_failure; inspect, the report and usage agree", async () => {
    const r = await runRecordAndInspect(buildLint(""));
    expect(r.exitCode).toBe(2);
    expect(r.json).toMatchObject({ ok: false, status: "halted", halt: { kind: "unconsumed_failure", steps: ["lint"] } });
    expect(r.inspect.exitCode).toBe(0);
    expect(r.inspect.stdout).toContain("attempt 1: halted: unconsumed failure at lint (no guard reads its exit)");
    expect(r.inspect.stdout).toContain("--from lint");
    expect(r.posted).toBe(200);
    expect(r.cause).toBe("unconsumed_failure");
    expect(r.summary).toMatchObject({ fallbackGraphs: 1, guardMissFallbacks: 0, fallbacksByCause: { unconsumed_failure: 1 } });
    expect(r.lines).toContain("fallbacks=1 (unconsumed_failure=1)  guard_miss_fallbacks=0");
  });

  it("control: the same failure read by a later guard (exit_code_not 0) completes with exit 0 and no fallback", async () => {
    const yaml = buildLint("  - id: report\n    kind: exec\n    depends_on: [lint]\n    guard: { op: exit_code_not, node: lint, neq: 0 }\n    argv: [" + node + ", \"-e\", \"process.exit(0)\"]\n");
    const r = await runRecordAndInspect(yaml);
    expect(r.exitCode).toBe(0);
    expect(r.json).toMatchObject({ ok: true, status: "complete", halt: null });
    expect(r.cause).toBeNull();
    expect(r.summary).toMatchObject({ fallbackGraphs: 0 });
  });
});

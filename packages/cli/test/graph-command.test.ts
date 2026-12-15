// workspaces-q0ygw.1.4 (EDG U4): end-to-end tests for `rig graph run | resume | inspect | validate`
// using the real U3 adapters (EdgFileStore, EdgProcessExecutor, EdgWorkingDirectory), temp OPENRIG_HOME,
// and real child processes.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import type { GraphId } from "@openrig/daemon/edg";
import { EdgFileStore } from "../src/adapters/edg-file-store.js";
import { EdgHttpReporter, edgDaemonClient } from "../src/adapters/edg-http-reporter.js";
import { graphSnapshotOf } from "../../daemon/src/routes/graph-snapshot-input.js";
import { graphRoutes } from "../../daemon/src/routes/graphs.js";
import { InMemoryEdgGraphStore } from "../../daemon/src/domain/edg/in-memory-edg-graph-store.js";
import { runProgram } from "../src/cli-error.js";
import {
  GRAPH_INPUT_MAX_BYTES,
  graphCommand,
  readBoundedFile,
  type GraphDeps,
} from "../src/commands/graph.js";
import { createProgram } from "../src/index.js";

interface RunCapture {
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
}

async function runGraphCli(
  args: readonly string[],
  opts: {
    openRigHome: string;
    cwd: string;
    stdinText?: string;
    deps?: Partial<GraphDeps>;
  },
): Promise<RunCapture> {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  const graphDeps: GraphDeps = {
    reporter: null,
    openRigHome: () => opts.openRigHome,
    cwd: () => opts.cwd,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    setExitCode: (code) => { exitCode = code; },
    ...(opts.stdinText !== undefined
      ? {
          readStdin: (maxBytes: number) => {
            if (Buffer.byteLength(opts.stdinText!, "utf8") > maxBytes) {
              return Promise.reject(new Error(`graph input exceeds ${String(maxBytes)} byte limit`));
            }
            return Promise.resolve(opts.stdinText!);
          },
        }
      : {}),
    ...opts.deps,
  };
  const program = createProgram({ graphDeps });
  await program.parseAsync(["node", "rig", "graph", ...args]);
  return { exitCode, stdout, stderr };
}

function rfc42GraphYaml(opts: {
  graphId?: string;
  buildScript: string;
  testScript: string;
  lintScript: string;
  handoffScript: string;
  maxOutputBytes?: number;
}): string {
  const lines = [
    "version: 1",
    ...(opts.graphId ? [`graph_id: ${opts.graphId}`] : []),
    'label: "RFC 4.2 build-test-lint-handoff"',
    ...(opts.maxOutputBytes !== undefined ? ["limits:", `  max_output_bytes: ${String(opts.maxOutputBytes)}`] : []),
    "nodes:",
    "  - id: build",
    "    kind: exec",
    `    argv: [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(opts.buildScript)}]`,
    "  - id: test",
    "    kind: exec",
    "    depends_on: [build]",
    `    argv: [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(opts.testScript)}]`,
    "  - id: lint",
    "    kind: exec",
    "    depends_on: [test]",
    `    argv: [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(opts.lintScript)}]`,
    "  - id: handoff",
    "    kind: exec",
    "    depends_on: [test, lint]",
    `    argv: [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(opts.handoffScript)}]`,
  ];
  return `${lines.join("\n")}\n`;
}

describe("workspaces-q0ygw.1.4: rig graph CLI (real U3 adapters + real processes)", () => {
  it.each([302, 409, 500, 0])("keeps a successful local run when a real daemon returns %s or stalls", async (status) => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-edg-report-refusal-"));
    const requests: string[] = [];
    let savedAtReport = "";
    let received: unknown;
    const server = createServer((req, res) => {
      requests.push(`${req.method ?? ""} ${req.url ?? ""}`); const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      req.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        savedAtReport = readFileSync(join(dir, "graphs", "report-refused", "run.json"), "utf8");
        if (status !== 0) { res.writeHead(status, { "content-type": "application/json", ...(status === 302 ? { location: "/unexpected" } : {}) }); res.end('{"error":"refused"}'); }
      });
    });
    try {
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture server did not bind");
      const url = `http://127.0.0.1:${String(address.port)}`;
      const reporter = new EdgHttpReporter(() => edgDaemonClient(url));
      const result = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: dir, cwd: dir,
        stdinText: `version: 1\ngraph_id: report-refused\nnodes:\n  - id: one\n    kind: exec\n    argv: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]\n`, deps: { reporter } });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, graphId: "report-refused", status: "complete" });
      expect(result.stderr).toContain("daemon report unavailable");
      expect(requests).toEqual(["POST /api/graphs/record"]);
      expect(() => graphSnapshotOf(received)).not.toThrow();
      expect(existsSync(join(dir, "graphs", "report-refused", "run.json"))).toBe(true);
      expect(readFileSync(join(dir, "graphs", "report-refused", "run.json"), "utf8")).toBe(savedAtReport);
    } finally { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("keeps a successful local run when no daemon is listening", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-edg-report-down-"));
    const server = createServer();
    try {
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture server did not bind");
      const url = `http://127.0.0.1:${String(address.port)}`;
      await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
      const reporter = new EdgHttpReporter(() => edgDaemonClient(url));
      const result = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: dir, cwd: dir,
        stdinText: `version: 1\ngraph_id: report-down\nnodes:\n  - id: one\n    kind: exec\n    argv: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]\n`, deps: { reporter } });
      expect(result.exitCode).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, status: "complete" });
      expect(result.stderr).toContain("daemon report unavailable");
      expect(existsSync(join(dir, "graphs", "report-down", "run.json"))).toBe(true);
    } finally { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("reuses the saved owner when a different seat resumes and the daemon accepts both reports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-edg-report-owner-"));
    const oldSession = process.env["OPENRIG_SESSION_NAME"];
    const store = new InMemoryEdgGraphStore(); const app = graphRoutes(store); const statuses: number[] = []; const creationTimes: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []; req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      req.on("end", () => { void (async () => {
        const body = Buffer.concat(chunks).toString("utf8"); creationTimes.push(graphSnapshotOf(JSON.parse(body) as unknown).graph.createdAt);
        const reply = await app.request("http://fixture/record", { method: "POST", headers: { "content-type": "application/json" }, body });
        statuses.push(reply.status); res.writeHead(reply.status, { "content-type": "application/json" }); res.end(await reply.text());
      })().catch(() => { res.writeHead(500); res.end(); }); });
    });
    try {
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture server did not bind");
      const reporter = new EdgHttpReporter(() => edgDaemonClient(`http://127.0.0.1:${String(address.port)}`));
      process.env["OPENRIG_SESSION_NAME"] = "first@rig";
      const run = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: dir, cwd: dir,
        stdinText: `version: 1\ngraph_id: report-owner\nnodes:\n  - id: one\n    kind: exec\n    argv: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]\n  - id: two\n    kind: exec\n    depends_on: [one]\n    argv: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]\n`, deps: { reporter } });
      process.env["OPENRIG_SESSION_NAME"] = "later@rig";
      const resume = await runGraphCli(["resume", "report-owner", "--from", "one", "--json"], { openRigHome: dir, cwd: dir, deps: { reporter } });
      process.env["OPENRIG_SESSION_NAME"] = "third@rig";
      const again = await runGraphCli(["resume", "report-owner", "--from", "one", "--json"], { openRigHome: dir, cwd: dir, deps: { reporter } });
      expect(run.exitCode).toBe(0); expect(resume.exitCode).toBe(0); expect(again.exitCode).toBe(0); expect(statuses).toEqual([200, 200, 200]);
      expect(creationTimes).toHaveLength(3); expect(creationTimes.every(value => value === creationTimes[0])).toBe(true);
      expect(store.getGraph("report-owner")?.ownerSession).toBe("first@rig");
      expect(store.listExecutions("report-owner").map(e => e.attempt)).toEqual([1, 1, 2, 2, 3, 3]);
      expect(store.listCertificates("report-owner")).toHaveLength(3);
      expect(resume.stderr).toBe(""); expect(again.stderr).toBe("");
    } finally {
      if (oldSession === undefined) delete process.env["OPENRIG_SESSION_NAME"]; else process.env["OPENRIG_SESSION_NAME"] = oldSession;
      server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true });
    }
  });
  it("records no reporting owner outside a seat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-edg-report-no-owner-"));
    const oldSession = process.env["OPENRIG_SESSION_NAME"]; const oldLegacy = process.env["RIGGED_SESSION_NAME"];
    const owners: (string | null | undefined)[] = [];
    try {
      delete process.env["OPENRIG_SESSION_NAME"]; delete process.env["RIGGED_SESSION_NAME"];
      const result = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: dir, cwd: dir,
        stdinText: `version: 1\ngraph_id: report-no-owner\nnodes:\n  - id: one\n    kind: exec\n    argv: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]\n`,
        deps: { reporter: { report: ({ run }) => { owners.push(run.reportOwner); return Promise.resolve(); } } } });
      expect(result.exitCode).toBe(0); expect(owners).toEqual([null]);
    } finally {
      if (oldSession === undefined) delete process.env["OPENRIG_SESSION_NAME"]; else process.env["OPENRIG_SESSION_NAME"] = oldSession;
      if (oldLegacy === undefined) delete process.env["RIGGED_SESSION_NAME"]; else process.env["RIGGED_SESSION_NAME"] = oldLegacy;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("runs the RFC 4.2 4-step graph to completion (exit 0), shows 3 certificates and every argv in inspect, and never leaks env values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u4-happy-"));
    const prevSecret = process.env["OPENRIG_EDG_TEST_CANARY"];
    const canary = ["sk", "edg-u4-canary-never-record-918273"].join("-");
    process.env["OPENRIG_EDG_TEST_CANARY"] = canary;
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const specPath = join(work, "graph.yaml");
      writeFileSync(
        specPath,
        rfc42GraphYaml({
          graphId: "rfc42-happy",
          buildScript: "process.stdout.write('built\\n')",
          testScript: "process.stdout.write('tested\\n')",
          lintScript: "process.stdout.write('linted\\n')",
          handoffScript: "process.stdout.write('handed-off\\n')",
        }),
        "utf8",
      );

      const runRes = await runGraphCli(["run", "--file", specPath], { openRigHome: home, cwd: work });
      expect(runRes.exitCode, runRes.stderr).toBe(0);
      expect(runRes.stdout).toContain("graph rfc42-happy attempt 1: complete");
      expect(runRes.stdout).toContain("argv build:");
      expect(runRes.stdout).toContain("argv test:");
      expect(runRes.stdout).toContain("argv lint:");
      expect(runRes.stdout).toContain("argv handoff:");
      expect(runRes.stdout).not.toContain(canary);
      expect(runRes.stderr).toBe("");

      const inspectHuman = await runGraphCli(["inspect", "rfc42-happy"], { openRigHome: home, cwd: work });
      expect(inspectHuman.exitCode, inspectHuman.stderr).toBe(0);
      expect(inspectHuman.stdout).toContain("argv build:");
      expect(inspectHuman.stdout).toContain("argv handoff:");
      expect(inspectHuman.stdout).toContain("certificates (3):");
      expect(inspectHuman.stdout).toContain("test: attempt 1 selector=deterministic");
      expect(inspectHuman.stdout).toContain("lint: attempt 1 selector=deterministic");
      expect(inspectHuman.stdout).toContain("handoff: attempt 1 selector=deterministic");
      expect(inspectHuman.stdout).not.toContain(canary);

      const inspectJson = await runGraphCli(["inspect", "rfc42-happy", "--json"], { openRigHome: home, cwd: work });
      expect(inspectJson.exitCode, inspectJson.stderr).toBe(0);
      const parsed = JSON.parse(inspectJson.stdout) as {
        ok: boolean;
        graphId: string;
        status: string;
        attempt: number;
        certificates: { stepId: string; attempt: number; selectorKind: string }[];
        steps: { stepId: string; state: string; attempt: number }[];
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.graphId).toBe("rfc42-happy");
      expect(parsed.status).toBe("complete");
      expect(parsed.attempt).toBe(1);
      expect(parsed.certificates.map((c) => c.stepId)).toEqual(["test", "lint", "handoff"]);
      expect(parsed.steps.map((s) => `${s.stepId}:${s.state}`)).toEqual([
        "build:ran", "test:ran", "lint:ran", "handoff:ran",
      ]);
      expect(inspectJson.stdout).not.toContain(canary);

      const storedRun = readFileSync(join(home, "graphs", "rfc42-happy", "run.json"), "utf8");
      const storedSpec = readFileSync(join(home, "graphs", "rfc42-happy", "spec.json"), "utf8");
      expect(storedRun).not.toContain(canary);
      expect(storedSpec).not.toContain(canary);
    } finally {
      if (prevSecret === undefined) delete process.env["OPENRIG_EDG_TEST_CANARY"];
      else process.env["OPENRIG_EDG_TEST_CANARY"] = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("halts on a failing step (exit 2) within max_output_bytes, prints the working resume command, and resumes only from the failing step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u4-resume-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const buildCountPath = join(work, "build-count.txt");
      const gateFlagPath = join(work, "test-pass.flag");
      const specPath = join(work, "graph.yaml");

      const budget = 1024;
      writeFileSync(
        specPath,
        rfc42GraphYaml({
          graphId: "rfc42-resume",
          maxOutputBytes: budget,
          buildScript: `const fs=require('node:fs'); const p=${JSON.stringify(buildCountPath)}; const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1; fs.writeFileSync(p,String(n));`,
          testScript: `const fs=require('node:fs'); if(!fs.existsSync(${JSON.stringify(gateFlagPath)})){ process.stderr.write('FAIL '.repeat(1200)+'\\n'); process.exit(1); } process.stdout.write('pass\\n');`,
          lintScript: "process.stdout.write('lint-ok\\n')",
          handoffScript: "process.stdout.write('handoff-ok\\n')",
        }),
        "utf8",
      );

      const haltedRes = await runGraphCli(["run", "--file", specPath], { openRigHome: home, cwd: work });
      expect(haltedRes.exitCode, haltedRes.stderr).toBe(2);
      expect(Buffer.byteLength(haltedRes.stdout, "utf8")).toBeLessThanOrEqual(budget);
      expect(haltedRes.stdout).toContain("resume: rig graph resume rfc42-resume --from test");
      expect(readFileSync(buildCountPath, "utf8")).toBe("1");

      const haltedInspect = await runGraphCli(["inspect", "rfc42-resume", "--json"], { openRigHome: home, cwd: work });
      expect(haltedInspect.exitCode).toBe(0);
      const haltedJson = JSON.parse(haltedInspect.stdout) as {
        ok: boolean;
        status: string;
        halt: { kind: string; step?: string } | null;
        steps: { stepId: string; state: string }[];
      };
      expect(haltedJson.ok).toBe(true);
      expect(haltedJson.status).toBe("halted");
      expect(haltedJson.halt?.kind).toBe("guard_miss");
      expect(haltedJson.steps.find((s) => s.stepId === "lint")?.state).toBe("skipped");
      expect(haltedJson.steps.find((s) => s.stepId === "handoff")?.state).toBe("pending");

      // Fix the underlying test failure and execute the exact resume command printed in the packet.
      writeFileSync(gateFlagPath, "ok", "utf8");
      const resumed = await runGraphCli(["resume", "rfc42-resume", "--from", "test", "--json"], { openRigHome: home, cwd: work });
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      const resumedJson = JSON.parse(resumed.stdout) as {
        ok: boolean;
        status: string;
        attempt: number;
        steps: { stepId: string; state: string; receipt?: { attempt: number } }[];
        certificates: { stepId: string; attempt: number }[];
      };
      expect(resumedJson.ok).toBe(true);
      expect(resumedJson.status).toBe("complete");
      expect(resumedJson.attempt).toBe(2);
      // build kept its attempt-1 receipt and was NOT re-executed on resume --from test.
      expect(readFileSync(buildCountPath, "utf8")).toBe("1");
      expect(resumedJson.steps.find((s) => s.stepId === "build")?.receipt?.attempt).toBe(1);
      expect(resumedJson.steps.find((s) => s.stepId === "test")?.receipt?.attempt).toBe(2);
      expect(resumedJson.steps.find((s) => s.stepId === "lint")?.receipt?.attempt).toBe(2);
      expect(resumedJson.steps.find((s) => s.stepId === "handoff")?.receipt?.attempt).toBe(2);
      expect(resumedJson.certificates.some((c) => c.stepId === "handoff" && c.attempt === 2)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validate exits 3 with the named invariant for a cyclic graph, never creates a run folder, and supports --stdin YAML/JSON + --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u4-validate-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      const cyclicYaml = [
        "version: 1",
        "nodes:",
        "  - id: a",
        "    kind: exec",
        "    depends_on: [b]",
        '    argv: ["true"]',
        "  - id: b",
        "    kind: exec",
        "    depends_on: [a]",
        '    argv: ["true"]',
      ].join("\n");
      const cyclicPath = join(work, "cyclic.yaml");
      writeFileSync(cyclicPath, cyclicYaml, "utf8");

      const badHuman = await runGraphCli(["validate", "--file", cyclicPath], { openRigHome: home, cwd: work });
      expect(badHuman.exitCode).toBe(3);
      expect(badHuman.stderr).toContain("cycle");
      expect(existsSync(join(home, "graphs"))).toBe(false);

      const badJson = await runGraphCli(["validate", "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: cyclicYaml });
      expect(badJson.exitCode).toBe(3);
      const badParsed = JSON.parse(badJson.stdout) as { ok: boolean; code: string; refusals: { code: string }[] };
      expect(badParsed.ok).toBe(false);
      expect(badParsed.code).toBe("invalid_graph");
      expect(badParsed.refusals.some((r) => r.code === "cycle")).toBe(true);
      expect(existsSync(join(home, "graphs"))).toBe(false);

      const validJsonSpec = JSON.stringify({
        version: 1,
        nodes: [{ id: "only", kind: "exec", argv: [process.execPath, "-e", "process.exit(0)"] }],
      });
      const okJson = await runGraphCli(["validate", "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: validJsonSpec });
      expect(okJson.exitCode, okJson.stderr).toBe(0);
      const okParsed = JSON.parse(okJson.stdout) as { ok: boolean; stepCount: number; graphHash: string };
      expect(okParsed.ok).toBe(true);
      expect(okParsed.stepCount).toBe(1);
      expect(okParsed.graphHash).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(home, "graphs"))).toBe(false);

      // Run via --stdin JSON directly too.
      const stdinRun = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: validJsonSpec });
      expect(stdinRun.exitCode, stdinRun.stderr).toBe(0);
      const stdinParsed = JSON.parse(stdinRun.stdout) as { ok: boolean; status: string; graphId: string };
      expect(stdinParsed.ok).toBe(true);
      expect(stdinParsed.status).toBe("complete");
      expect(stdinParsed.graphId.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces exit 3 for malformed id/input/cap errors without touching the store, and exit 4 for unknown/exists/locked/spec_changed/unknown_step refusals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u4-refusals-"));
    try {
      const home = join(dir, "home");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });

      // Malformed graph-id and step-id syntax -> exit 3, store untouched (CoS Q2 ruling).
      const badInspect = await runGraphCli(["inspect", "../escape", "--json"], { openRigHome: home, cwd: work });
      expect(badInspect.exitCode).toBe(3);
      expect(JSON.parse(badInspect.stdout)).toMatchObject({ ok: false, code: "invalid_graph_id" });
      expect(existsSync(join(home, "graphs"))).toBe(false);

      const badResumeId = await runGraphCli(["resume", "../escape", "--from", "step1", "--json"], { openRigHome: home, cwd: work });
      expect(badResumeId.exitCode).toBe(3);
      expect(JSON.parse(badResumeId.stdout)).toMatchObject({ ok: false, code: "invalid_graph_id" });
      expect(existsSync(join(home, "graphs"))).toBe(false);

      const badResumeStep = await runGraphCli(["resume", "good-id", "--from", "BAD_STEP", "--json"], { openRigHome: home, cwd: work });
      expect(badResumeStep.exitCode).toBe(3);
      expect(JSON.parse(badResumeStep.stdout)).toMatchObject({ ok: false, code: "invalid_step_id" });
      expect(existsSync(join(home, "graphs"))).toBe(false);

      // Missing/conflicting input flags, oversized (>1 MiB), unreadable, directory, invalid YAML -> exit 3, store untouched.
      const neither = await runGraphCli(["run", "--json"], { openRigHome: home, cwd: work });
      expect(neither.exitCode).toBe(3);
      expect(JSON.parse(neither.stdout)).toMatchObject({ ok: false, code: "invalid_input" });

      const both = await runGraphCli(["run", "--file", join(work, "x.yaml"), "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: "{}" });
      expect(both.exitCode).toBe(3);
      expect(JSON.parse(both.stdout)).toMatchObject({ ok: false, code: "invalid_input" });

      const overCapPath = join(work, "huge.yaml");
      writeFileSync(overCapPath, "a".repeat(GRAPH_INPUT_MAX_BYTES + 1), "utf8");
      expect(() => readBoundedFile(overCapPath, 64)).toThrow("graph input exceeds 64 byte limit");
      const overCapFile = await runGraphCli(["validate", "--file", overCapPath, "--json"], { openRigHome: home, cwd: work });
      expect(overCapFile.exitCode).toBe(3);
      expect(JSON.parse(overCapFile.stdout)).toMatchObject({ ok: false, code: "invalid_input" });

      const overCapStdin = await runGraphCli(["validate", "--stdin", "--json"], {
        openRigHome: home, cwd: work, stdinText: "a".repeat(GRAPH_INPUT_MAX_BYTES + 1),
      });
      expect(overCapStdin.exitCode).toBe(3);
      expect(JSON.parse(overCapStdin.stdout)).toMatchObject({ ok: false, code: "invalid_input" });

      const dirAsFile = await runGraphCli(["validate", "--file", work, "--json"], { openRigHome: home, cwd: work });
      expect(dirAsFile.exitCode).toBe(3);
      const dirParsed = JSON.parse(dirAsFile.stdout) as { ok: boolean; code: string; message: string };
      expect(dirParsed.ok).toBe(false);
      expect(dirParsed.code).toBe("invalid_input");
      expect(dirParsed.message).toContain("is not a regular file");

      const missingFile = await runGraphCli(["validate", "--file", join(work, "nope.yaml"), "--json"], { openRigHome: home, cwd: work });
      expect(missingFile.exitCode).toBe(3);

      const badYaml = await runGraphCli(["validate", "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: "version: [unclosed" });
      expect(badYaml.exitCode).toBe(3);
      expect(JSON.parse(badYaml.stdout)).toMatchObject({ ok: false, code: "parse_error" });

      let runnerConstructedOnInvalidRun = 0;
      const disallowedKind = await runGraphCli(["run", "--stdin", "--json"], {
        openRigHome: home,
        cwd: work,
        stdinText: JSON.stringify({ version: 1, nodes: [{ id: "s1", kind: "rig_action", argv: ["rig", "ps"] }] }),
        deps: {
          createRunner: () => {
            runnerConstructedOnInvalidRun += 1;
            throw new Error("runner must not be constructed for invalid graphs");
          },
        },
      });
      expect(disallowedKind.exitCode).toBe(3);
      expect(JSON.parse(disallowedKind.stdout)).toMatchObject({ ok: false, code: "invalid_graph" });
      expect(runnerConstructedOnInvalidRun).toBe(0);
      expect(existsSync(join(home, "graphs"))).toBe(false);

      // Well-formed unknown graph id -> exit 4 (unknown_graph).
      const unknownInspect = await runGraphCli(["inspect", "does-not-exist", "--json"], { openRigHome: home, cwd: work });
      expect(unknownInspect.exitCode).toBe(4);
      expect(JSON.parse(unknownInspect.stdout)).toMatchObject({ ok: false, code: "unknown_graph" });

      // Seed a valid run so we can test exists, unknown_step, locked, and spec_changed -> all exit 4.
      const seededSpec = JSON.stringify({
        version: 1,
        graph_id: "seeded-1",
        nodes: [{ id: "step1", kind: "exec", argv: [process.execPath, "-e", "process.exit(0)"] }],
      });
      const firstRun = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: seededSpec });
      expect(firstRun.exitCode).toBe(0);

      const dupRun = await runGraphCli(["run", "--stdin", "--json"], { openRigHome: home, cwd: work, stdinText: seededSpec });
      expect(dupRun.exitCode).toBe(4);
      expect(JSON.parse(dupRun.stdout)).toMatchObject({ ok: false, code: "exists" });

      const unknownStep = await runGraphCli(["resume", "seeded-1", "--from", "missing-step", "--json"], { openRigHome: home, cwd: work });
      expect(unknownStep.exitCode).toBe(4);
      expect(JSON.parse(unknownStep.stdout)).toMatchObject({ ok: false, code: "unknown_step" });

      // Lock the graph externally via EdgFileStore and verify resume refuses with exit 4 (locked).
      const store = new EdgFileStore(home);
      expect(store.lock("seeded-1" as GraphId)).toBe(true);
      try {
        const lockedResume = await runGraphCli(["resume", "seeded-1", "--from", "step1", "--json"], { openRigHome: home, cwd: work });
        expect(lockedResume.exitCode).toBe(4);
        expect(JSON.parse(lockedResume.stdout)).toMatchObject({ ok: false, code: "locked" });
      } finally {
        store.unlock("seeded-1" as GraphId);
      }

      // Tamper stored spec.json -> resume refuses with exit 4 (spec_changed).
      writeFileSync(
        join(home, "graphs", "seeded-1", "spec.json"),
        JSON.stringify({ version: 1, graph_id: "seeded-1", nodes: [{ id: "step1", kind: "exec", argv: [process.execPath, "-e", "process.exit(1)"] }] }),
        "utf8",
      );
      const tampered = await runGraphCli(["resume", "seeded-1", "--from", "step1", "--json"], { openRigHome: home, cwd: work });
      expect(tampered.exitCode).toBe(4);
      expect(JSON.parse(tampered.stdout)).toMatchObject({ ok: false, code: "spec_changed" });

      // Human-mode error/success output checks (stderr on refusals, stdout on valid validate).
      const unknownHuman = await runGraphCli(["inspect", "no-such-graph"], { openRigHome: home, cwd: work });
      expect(unknownHuman.exitCode).toBe(4);
      expect(unknownHuman.stderr).toContain("unknown_graph:");
      expect(unknownHuman.stdout).toBe("");

      const validPath = join(work, "valid.json");
      writeFileSync(validPath, seededSpec, "utf8");
      const validHuman = await runGraphCli(["validate", "--file", validPath], { openRigHome: home, cwd: work });
      expect(validHuman.exitCode).toBe(0);
      expect(validHuman.stdout).toMatch(/^valid graph: 1 steps, hash [0-9a-f]{64}\n$/);

      // Symlinked graphs dir rejected by U3 EdgFileStore -> exits 4 cleanly as store_error (no unhandled throw).
      const symlinkHome = join(dir, "symlink-home");
      const symlinkTarget = join(dir, "elsewhere");
      mkdirSync(symlinkHome, { recursive: true });
      mkdirSync(symlinkTarget, { recursive: true });
      symlinkSync(symlinkTarget, join(symlinkHome, "graphs"));
      const symlinkRun = await runGraphCli(["run", "--file", validPath, "--json"], { openRigHome: symlinkHome, cwd: work });
      expect(symlinkRun.exitCode).toBe(4);
      expect(JSON.parse(symlinkRun.stdout)).toMatchObject({ ok: false, code: "store_error" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires graph into createProgram() and preserves JSON error rendering through runProgram()", async () => {
    const program = createProgram();
    const graph = program.commands.find((c) => c.name() === "graph");
    expect(graph).toBeDefined();
    expect(graph!.commands.map((c) => c.name()).sort()).toEqual(["inspect", "resume", "run", "validate"]);

    const direct = graphCommand();
    expect(direct.name()).toBe("graph");

    let out = "";
    let code: number | undefined;
    await runProgram(createProgram(), ["node", "rig", "graph", "resume", "g1", "--json"], {
      out: (line) => { out += `${line}\n`; },
      err: () => {},
      exit: (c) => { code = c; },
    });
    expect(code).toBe(1);
    const errJson = JSON.parse(out) as { ok: boolean; error: { code: string } };
    expect(errJson.ok).toBe(false);
    expect(typeof errJson.error.code).toBe("string");
  });

  it("exercises the real readBoundedStdin stream limit: >1 MiB exits 3 with nothing written, just under 1 MiB succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openrig-u4-real-stdin-"));
    const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    expect(originalStdin).toBeDefined();

    const makeSizedValidYaml = (targetBytes: number, graphId: string): Buffer => {
      const header = [
        "version: 1",
        `graph_id: ${graphId}`,
        "nodes:",
        "  - id: step1",
        "    kind: exec",
        `    argv: [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]`,
        "# ",
      ].join("\n");
      const headerBytes = Buffer.byteLength(header, "utf8");
      const padLen = targetBytes - headerBytes - 1;
      expect(padLen).toBeGreaterThan(0);
      const buf = Buffer.from(`${header}${"x".repeat(padLen)}\n`, "utf8");
      expect(buf.length).toBe(targetBytes);
      return buf;
    };

    const runWithRealStdin = async (
      args: readonly string[],
      opts: { openRigHome: string; cwd: string },
      payload: Buffer,
    ): Promise<{ res: RunCapture; stream: PassThrough; bytesFed: number }> => {
      const stream = new PassThrough({ autoDestroy: false });
      Object.defineProperty(process, "stdin", {
        value: stream,
        configurable: true,
        enumerable: true,
      });
      try {
        const chunkSize = 64 * 1024;
        let offset = 0;
        const pump = (): void => {
          if (stream.destroyed) return;
          if (offset >= payload.length) {
            stream.end();
            return;
          }
          const end = Math.min(offset + chunkSize, payload.length);
          stream.write(payload.subarray(offset, end));
          offset = end;
          setImmediate(pump);
        };
        setImmediate(pump);
        const res = await runGraphCli(args, { openRigHome: opts.openRigHome, cwd: opts.cwd });
        return { res, stream, bytesFed: offset };
      } finally {
        Object.defineProperty(process, "stdin", originalStdin!);
      }
    };

    try {
      const overHome = join(dir, "home-over");
      const underHome = join(dir, "home-under");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });

      // Over 1 MiB (valid YAML padded beyond GRAPH_INPUT_MAX_BYTES with trailing chunks):
      // readBoundedStdin must abort mid-stream before EOF, destroy stdin, exit 3, and write nothing.
      const overPayload = makeSizedValidYaml(GRAPH_INPUT_MAX_BYTES + 128 * 1024, "stdin-over-cap");
      const { res: overRes, stream: overStream, bytesFed: overBytesFed } = await runWithRealStdin(
        ["run", "--stdin", "--json"],
        { openRigHome: overHome, cwd: work },
        overPayload,
      );
      expect(overRes.exitCode, overRes.stderr).toBe(3);
      const overParsed = JSON.parse(overRes.stdout) as { ok: boolean; code: string; message: string };
      expect(overParsed.ok).toBe(false);
      expect(overParsed.code).toBe("invalid_input");
      expect(overParsed.message).toContain(`exceeds ${String(GRAPH_INPUT_MAX_BYTES)} byte limit`);
      expect(overStream.destroyed).toBe(true);
      expect(overStream.readableEnded).toBe(false);
      expect(overBytesFed).toBeLessThan(overPayload.length);
      expect(existsSync(join(overHome, "graphs"))).toBe(false);
      expect(overStream.listenerCount("data")).toBe(0);
      expect(overStream.listenerCount("end")).toBe(0);
      expect(overStream.listenerCount("error")).toBe(0);

      // Just under 1 MiB (valid YAML padded to GRAPH_INPUT_MAX_BYTES - 1): succeeds and runs cleanly.
      const underPayload = makeSizedValidYaml(GRAPH_INPUT_MAX_BYTES - 1, "stdin-under-cap");
      const { res: underRes, stream: underStream, bytesFed: underBytesFed } = await runWithRealStdin(
        ["run", "--stdin", "--json"],
        { openRigHome: underHome, cwd: work },
        underPayload,
      );
      expect(underRes.exitCode, underRes.stderr).toBe(0);
      const underParsed = JSON.parse(underRes.stdout) as { ok: boolean; status: string; graphId: string };
      expect(underParsed.ok).toBe(true);
      expect(underParsed.status).toBe("complete");
      expect(underParsed.graphId).toBe("stdin-under-cap");
      expect(underBytesFed).toBe(underPayload.length);
      expect(underStream.readableEnded).toBe(true);
      expect(existsSync(join(underHome, "graphs", "stdin-under-cap", "run.json"))).toBe(true);
      expect(underStream.listenerCount("data")).toBe(0);
      expect(underStream.listenerCount("end")).toBe(0);
      expect(underStream.listenerCount("error")).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

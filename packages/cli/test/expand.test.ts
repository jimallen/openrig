import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { createProgram } from "../src/index.js";
import { Command } from "commander";
import { expandCommand } from "../src/commands/expand.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { writeFileSync, mkdirSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const stdout: string[] = [], stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stdout.push(line); };
  console.error = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stderr.push(line); };
  try { await fn(); } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExitCode;
  return { logs, stdout, stderr, exitCode };
}

const OK_RESPONSE = {
  ok: true,
  status: "ok",
  podId: "pod-123",
  podNamespace: "infra",
  nodes: [{ logicalId: "infra.server", nodeId: "n1", status: "launched", sessionName: "infra-server@test" }],
  warnings: ["Startup submission unverified in worker@fixture"],
  retryTargets: [],
};

const PARTIAL_RESPONSE = {
  ok: true,
  status: "partial",
  podId: "pod-123",
  podNamespace: "dev",
  nodes: [
    { logicalId: "dev.impl", nodeId: "n1", status: "launched", sessionName: "dev-impl@test" },
    { logicalId: "dev.qa", nodeId: "n2", status: "failed", error: "tmux unavailable" },
  ],
  warnings: [],
  retryTargets: ["dev.qa"],
};

describe("rig expand", () => {
  let server: http.Server;
  let port: number;
  let tmpDir: string;
  let fragmentPath: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.includes("/expand")) {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => { body += chunk; });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { pod?: { id?: string } };
          if (parsed.pod?.id === "fail-pod") {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, code: "rig_not_found", error: "Rig not found" }));
          } else if (parsed.pod?.id === "partial-pod") {
            res.writeHead(207, { "Content-Type": "application/json" });
            res.end(JSON.stringify(PARTIAL_RESPONSE));
          } else {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(OK_RESPONSE));
          }
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "expand-test-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(tmpDir, { recursive: true });
    fragmentPath = join(tmpDir, "pod.yaml");
    writeFileSync(fragmentPath, `id: infra\nlabel: Infrastructure\nmembers:\n  - id: server\n    runtime: terminal\n    agent_ref: "builtin:terminal"\nedges: []\n`);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function runningDeps(): StatusDeps {
    return {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => {
          if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-07T00:00:00Z" });
          return null;
        }),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
      },
      clientFactory: (url) => new DaemonClient(url),
    };
  }

  function makeCmd(deps?: StatusDeps): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(expandCommand(deps ?? runningDeps()));
    return prog;
  }

  it.each([false, true])("expand preserves daemon refusal guidance (json=%s)", async json => {
    const body = { ok: false, error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const post = vi.fn(() => Promise.resolve({ status: 403, data: body }));
    const deps = { ...runningDeps(), clientFactory: () => asDaemonClient({ post }) };
    const { logs, stdout, stderr, exitCode } = await captureLogs(() => makeCmd(deps).parseAsync(["node", "rig", "expand", "rig-123", fragmentPath, ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    if (json) { expect(JSON.parse(stdout.join("\n"))).toMatchObject(body); expect(stderr.join("\n")).toContain(body.what_to_do); }
    else expect(logs.join("\n")).toContain(body.what_to_do);
    expect(post).toHaveBeenCalledOnce();
    expect(exitCode).toBe(1);
  });

  // OF-85: the daemon launches every seat inside the expand request; at the 5 s client default a
  // multi-seat expand that then succeeded was reported "outcome UNKNOWN". The ceiling is literal on
  // purpose (restated, not imported): a value under 60 s is the reported defect.
  it("gives the expand request a long client timeout, not the 5 s default", async () => {
    const post = vi.fn(() => Promise.resolve({ status: 201, data: OK_RESPONSE }));
    const deps: StatusDeps = { ...runningDeps(), clientFactory: () => asDaemonClient({ post }) };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });
    expect(post).toHaveBeenCalledTimes(1);
    const options = (post.mock.calls[0] as unknown[])[2] as { timeoutMs?: number } | undefined;
    expect(options?.timeoutMs).toBe(120_000);
  });

  // workspaces-gy8r fix round: every seat an expansion adds is admitted for one task; --task rides the request body, and without it no key is sent.
  it("--task rides the expand request body; without it the body carries no task key", async () => {
    const post = vi.fn(() => Promise.resolve({ status: 201, data: OK_RESPONSE }));
    const deps: StatusDeps = { ...runningDeps(), clientFactory: () => asDaemonClient({ post }) };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "expand", "rig-123", fragmentPath, "--task", "workspaces-gy8r"]);
      await makeCmd(deps).parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect((post.mock.calls[0] as unknown[])[1]).toMatchObject({ task: "workspaces-gy8r" });
    expect((post.mock.calls[1] as unknown[])[1]).not.toHaveProperty("task");
  });

  // T1: Parses arguments
  it("parses rig-id and pod-fragment-path", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });
    expect(logs.join("\n")).toContain("infra");
    expect(logs.join("\n")).toContain("ok");
    expect(logs.join("\n")).toContain("Startup submission unverified in worker@fixture");
  });

  // T2: --json returns raw API response
  it("--json returns raw API response", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath, "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; status: string; nodes: unknown };
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("ok");
    expect(parsed.nodes).toBeDefined();
  });

  // T3a: Partial prints failed nodes + honest recovery guidance.
  //
  // OPR.0.5.6.3: the pod-aware /launch route now runs every pod-bearing node
  // (which every expand-created node is) through the managed subset launch
  // with full startup orchestration — the old refusal is gone from the
  // daemon. The honest recovery path is fix-the-cause + per-node
  // `rig launch <rigId> <logicalId>`.
  it("partial result prints failed nodes with per-node relaunch recovery guidance", async () => {
    writeFileSync(fragmentPath, `id: partial-pod\nlabel: Dev\nmembers:\n  - id: impl\n    runtime: claude-code\n  - id: qa\n    runtime: codex\nedges: []\n`);

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });

    const output = logs.join("\n");
    expect(output).toContain("FAIL");
    expect(output).toContain("dev.qa");
    expect(output).toContain("rig launch rig-123 dev.qa");
    expect(output).toContain("Failed targets: dev.qa");
    expect(exitCode).toBe(1);
  });

  it("partial output does not leak raw API relaunch routes", async () => {
    writeFileSync(fragmentPath, `id: partial-pod\nlabel: Dev\nmembers:\n  - id: impl\n    runtime: claude-code\n  - id: qa\n    runtime: codex\nedges: []\n`);

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });

    const output = logs.join("\n");
    expect(output).not.toContain("/api/rigs/");
    expect(output).not.toContain("/launch");
  });

  // T3b: The retry guidance may not name removed mechanisms (the 0.5.4 S4
  // bar). Pin the ABSENCE of the false claim in every encoding: the removed
  // refusal code and the cannot-be-relaunched claim built on it.
  it("partial output never names the removed refusal or the false cannot-relaunch claim", async () => {
    writeFileSync(fragmentPath, `id: partial-pod\nlabel: Dev\nmembers:\n  - id: impl\n    runtime: claude-code\n  - id: qa\n    runtime: codex\nedges: []\n`);

    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });

    const output = logs.join("\n");
    expect(output).not.toContain("pod_aware_launch_unsupported");
    expect(output).not.toContain("cannot be relaunched");
    expect(output).not.toContain("bypasses startup orchestration");
  });

  // T4: API error -> exit 1
  it("API error returns exit 1 with message", async () => {
    writeFileSync(fragmentPath, `id: fail-pod\nlabel: Fail\nmembers:\n  - id: x\n    runtime: terminal\nedges: []\n`);

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("not found");
  });

  // T2b: --json exits non-zero for partial/failed
  it("--json exits non-zero for partial result", async () => {
    writeFileSync(fragmentPath, `id: partial-pod\nlabel: Dev\nmembers:\n  - id: impl\n    runtime: claude-code\n  - id: qa\n    runtime: codex\nedges: []\n`);

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath, "--json"]);
    });

    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; status: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("partial");
    expect(exitCode).toBe(1);
  });

  // T5: Wired via createProgram
  it("wired via createProgram", () => {
    const program = createProgram();
    const cmd = program.commands.find((c) => c.name() === "expand");
    expect(cmd).toBeDefined();
  });

  // T6: Human output shows per-node status
  it("human output shows per-node status table", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "expand", "rig-123", fragmentPath]);
    });

    const output = logs.join("\n");
    expect(output).toContain("[OK]");
    expect(output).toContain("infra.server");
    expect(output).toContain("infra-server@test");
  });
});

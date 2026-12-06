// workspaces-1ze8: `rig add`, `rig remove`, `rig shrink`, and MCP `rig_add` perform live
// terminal creation/teardown in hc that routinely exceeds DaemonClient's 5 s default deadline
// (measured on a private daemon+hc: ~15.7 s for `rig remove`, ~6.1 s even for `stub` `rig add`).
// Without an explicit long-running deadline each command prints "outcome is UNKNOWN" although the
// daemon completes the operation. If even the long deadline passes, DaemonConnectionError.recheck
// must name the read (`rig ps --nodes -A`) that settles whether the change landed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonConnectionError, DaemonTimeoutError, type DaemonResponse } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { addMemberCommand } from "../src/commands/add.js";
import { removeCommand } from "../src/commands/remove.js";
import { shrinkCommand } from "../src/commands/shrink.js";
import { createMcpServer } from "../src/mcp-server.js";
import type { StatusDeps } from "../src/commands/status.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

const ADD_LAUNCH_MIN_MS = 60_000;
const REMOVE_KILL_MIN_MS = 30_000;
const SHRINK_POD_MIN_MS = 60_000;
const RECHECK = "rig ps --nodes -A";

type RequestOptions = { timeoutMs?: number; headers?: Record<string, string> } | undefined;

function runningLifecycleDeps(): LifecycleDeps {
  const state: DaemonState = { pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-12-06T00:00:00Z" };
  return asLifecycleDeps({
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
    exists: vi.fn((p: string) => p === STATE_FILE),
    isProcessAlive: vi.fn(() => true),
  });
}

function capturingClient() {
  const get = vi.fn<(path: string, options?: RequestOptions) => Promise<DaemonResponse>>(() =>
    Promise.resolve({ status: 200, data: [{ id: "rig-1", name: "probe", status: "running" }] }),
  );
  const post = vi.fn<(path: string, body?: unknown, options?: RequestOptions) => Promise<DaemonResponse>>(() =>
    Promise.resolve({
      status: 201,
      data: {
        ok: true,
        result: {
          podId: "pod-1",
          podNamespace: "build",
          node: { logicalId: "build.impl2", nodeId: "n1", status: "launched", sessionName: "build-impl2@probe" },
        },
      },
    }),
  );
  const del = vi.fn<(path: string, options?: RequestOptions) => Promise<DaemonResponse>>(() =>
    Promise.resolve({
      status: 200,
      data: {
        ok: true,
        status: "ok",
        rigId: "rig-1",
        namespace: "build",
        logicalId: "build.impl2",
        sessionsKilled: 1,
        removedLogicalIds: ["build.impl2"],
        nodes: [{ logicalId: "build.impl2", nodeId: "n1", status: "removed", sessionsKilled: 1 }],
      },
    }),
  );
  const deps: StatusDeps = {
    lifecycleDeps: runningLifecycleDeps(),
    clientFactory: () => asDaemonClient({ get, post, delete: del }),
  };
  return { get, post, del, deps };
}

describe("rig add / remove / shrink: request deadlines fit terminal lifecycle (workspaces-1ze8)", () => {
  let tmpDir: string;
  let fragmentPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "openrig-1ze8-cli-"));
    fragmentPath = join(tmpDir, "impl2.member.json");
    writeFileSync(fragmentPath, JSON.stringify({ id: "impl2", agent_ref: "local:agents/a", runtime: "stub", profile: "default" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("rig add sends POST /members with a launch-sized deadline (>= 60 s)", async () => {
    const { post, deps } = capturingClient();
    await addMemberCommand(deps).parseAsync(["node", "rig", "probe", "build", fragmentPath, "--task", "workspaces-1ze8"]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, , options] = post.mock.calls[0]!;
    expect(url).toBe("/api/rigs/rig-1/pods/build/members");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(ADD_LAUNCH_MIN_MS);
  });

  it("control: rig add handle resolution GET /api/rigs keeps the default read deadline", async () => {
    const { get, deps } = capturingClient();
    await addMemberCommand(deps).parseAsync(["node", "rig", "probe", "build", fragmentPath, "--task", "workspaces-1ze8"]);
    const rigsGet = get.mock.calls.find(([url]) => url.startsWith("/api/rigs"));
    expect(rigsGet, "handle resolution GET /api/rigs was called").toBeDefined();
    expect(rigsGet![1]?.timeoutMs).toBeUndefined();
  });

  it("rig add names the re-read when the daemon still times out", async () => {
    const { post, deps } = capturingClient();
    const timeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: fixture");
    post.mockRejectedValueOnce(timeout);
    await expect(addMemberCommand(deps).parseAsync(["node", "rig", "probe", "build", fragmentPath, "--task", "workspaces-1ze8"])).rejects.toBe(timeout);
    expect(timeout.recheck).toBe(RECHECK);
  });

  it("rig add names the re-read on an indeterminate connection drop", async () => {
    const { post, deps } = capturingClient();
    const dropped = new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://127.0.0.1:7433: fixture");
    dropped.writeOutcome = "unknown";
    post.mockRejectedValueOnce(dropped);
    await expect(addMemberCommand(deps).parseAsync(["node", "rig", "probe", "build", fragmentPath, "--task", "workspaces-1ze8"])).rejects.toBe(dropped);
    expect(dropped.recheck).toBe(RECHECK);
  });

  it("rig remove sends DELETE /nodes/:ref with a teardown-sized deadline (>= 30 s)", async () => {
    const { del, deps } = capturingClient();
    await removeCommand(deps).parseAsync(["node", "rig", "rig-1", "build.impl2"]);
    expect(del).toHaveBeenCalledTimes(1);
    const [url, options] = del.mock.calls[0]!;
    expect(url).toBe("/api/rigs/rig-1/nodes/build.impl2");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(REMOVE_KILL_MIN_MS);
  });

  it("rig remove names the re-read when the daemon still times out", async () => {
    const { del, deps } = capturingClient();
    const timeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: fixture");
    del.mockRejectedValueOnce(timeout);
    await expect(removeCommand(deps).parseAsync(["node", "rig", "rig-1", "build.impl2"])).rejects.toBe(timeout);
    expect(timeout.recheck).toBe(RECHECK);
  });

  it("rig shrink sends DELETE /pods/:ref with a multi-seat teardown deadline (>= 60 s)", async () => {
    const { del, deps } = capturingClient();
    await shrinkCommand(deps).parseAsync(["node", "rig", "rig-1", "build"]);
    expect(del).toHaveBeenCalledTimes(1);
    const [url, options] = del.mock.calls[0]!;
    expect(url).toBe("/api/rigs/rig-1/pods/build");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(SHRINK_POD_MIN_MS);
  });

  it("rig shrink names the re-read when the daemon still times out", async () => {
    const { del, deps } = capturingClient();
    const timeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: fixture");
    del.mockRejectedValueOnce(timeout);
    await expect(shrinkCommand(deps).parseAsync(["node", "rig", "rig-1", "build"])).rejects.toBe(timeout);
    expect(timeout.recheck).toBe(RECHECK);
  });

  it("MCP rig_add sends POST /members with a launch-sized deadline (>= 60 s)", async () => {
    const post = vi.fn<(path: string, body?: unknown, options?: RequestOptions) => Promise<DaemonResponse>>(() =>
      Promise.resolve({
        status: 201,
        data: {
          ok: true,
          result: { podId: "pod-1", podNamespace: "build", node: { logicalId: "build.impl2", nodeId: "n1", status: "launched" } },
        },
      }),
    );
    const client = asDaemonClient({ post });
    const server = createMcpServer(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test-1ze8", version: "1.0.0" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    try {
      await mcp.callTool({
        name: "rig_add",
        arguments: {
          rigId: "rig-1",
          podNamespace: "build",
          member: { id: "impl2", agent_ref: "local:agents/a", runtime: "stub", profile: "default" },
          task: "workspaces-1ze8",
        },
      });
      expect(post).toHaveBeenCalledTimes(1);
      const [url, , options] = post.mock.calls[0]!;
      expect(url).toBe("/api/rigs/rig-1/pods/build/members");
      expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(ADD_LAUNCH_MIN_MS);
    } finally {
      await mcp.close();
      await server.close();
    }
  });
});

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
import { downCommand } from "../src/commands/down.js";
import { forkCommand } from "../src/commands/fork.js";
import { removeCommand } from "../src/commands/remove.js";
import { seatCommand } from "../src/commands/seat.js";
import { shrinkCommand } from "../src/commands/shrink.js";
import { createMcpServer } from "../src/mcp-server.js";
import type { StatusDeps } from "../src/commands/status.js";
import type { RemoteHostDeps } from "../src/remote-host-ops.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

const ADD_LAUNCH_MIN_MS = 60_000;
const REMOVE_KILL_MIN_MS = 30_000;
const SHRINK_POD_MIN_MS = 60_000;
const RECHECK = "rig ps --nodes -A";

type RequestOptions = { timeoutMs?: number; headers?: Record<string, string> } | undefined;

function requireDefined<T>(value: T | undefined, label: string): T {
  expect(value, label).toBeDefined();
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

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
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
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
    const [url, , options] = requireDefined(post.mock.calls[0], "POST /members call");
    expect(url).toBe("/api/rigs/rig-1/pods/build/members");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(ADD_LAUNCH_MIN_MS);
  });

  it("control: rig add handle resolution GET /api/rigs keeps the default read deadline", async () => {
    const { get, deps } = capturingClient();
    await addMemberCommand(deps).parseAsync(["node", "rig", "probe", "build", fragmentPath, "--task", "workspaces-1ze8"]);
    const rigsGet = requireDefined(get.mock.calls.find(([url]) => url.startsWith("/api/rigs")), "handle resolution GET /api/rigs was called");
    expect(rigsGet[1]?.timeoutMs).toBeUndefined();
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
    const [url, options] = requireDefined(del.mock.calls[0], "DELETE /nodes call");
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
    const [url, options] = requireDefined(del.mock.calls[0], "DELETE /pods call");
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
      const [url, , options] = requireDefined(post.mock.calls[0], "MCP rig_add POST call");
      expect(url).toBe("/api/rigs/rig-1/pods/build/members");
      expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(ADD_LAUNCH_MIN_MS);
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  // F1 (verify-qa2 review): rig fork runs add_member launch (plus optional image capture).
  it("rig fork sends POST /api/agent-images/fork with a launch-sized deadline (>= 60 s)", async () => {
    const { post, deps } = capturingClient();
    await forkCommand(deps).parseAsync(["node", "rig", "dev-impl@probe", "--rig", "rig-1", "--pod", "build", "--member", "impl2", "--task", "workspaces-1ze8"]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, , options] = requireDefined(post.mock.calls[0], "rig fork POST call");
    expect(url).toBe("/api/agent-images/fork");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(ADD_LAUNCH_MIN_MS);
  });

  it("rig fork names the re-read and propagates DaemonTimeoutError when the daemon times out", async () => {
    const { post, deps } = capturingClient();
    const timeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: fixture");
    post.mockRejectedValueOnce(timeout);
    await expect(
      forkCommand(deps).parseAsync(["node", "rig", "dev-impl@probe", "--rig", "rig-1", "--pod", "build", "--member", "impl2", "--task", "workspaces-1ze8"]),
    ).rejects.toBe(timeout);
    expect(timeout.recheck).toBe(RECHECK);
  });

  it("rig fork names the re-read on an indeterminate connection drop", async () => {
    const { post, deps } = capturingClient();
    const dropped = new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://127.0.0.1:7433: fixture");
    dropped.writeOutcome = "unknown";
    post.mockRejectedValueOnce(dropped);
    await expect(
      forkCommand(deps).parseAsync(["node", "rig", "dev-impl@probe", "--rig", "rig-1", "--pod", "build", "--member", "impl2", "--task", "workspaces-1ze8"]),
    ).rejects.toBe(dropped);
    expect(dropped.recheck).toBe(RECHECK);
  });

  // F2 (verify-qa2 review): rig seat stop and rig seat clean run hc terminal.kill teardown.
  it.each<"stop" | "clean">(["stop", "clean"])("rig seat %s sends POST with a teardown-sized deadline (>= 30 s)", async (verb) => {
    const { post, deps } = capturingClient();
    post.mockResolvedValueOnce({ status: 200, data: { ok: true, seat: { logicalId: "build.impl2", rigName: "probe" }, sessionName: "build-impl2@probe", alreadyStopped: false } });
    await seatCommand(deps).parseAsync(["node", "rig", verb, "build-impl2@probe", "--reason", "workspaces-1ze8"]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, , options] = requireDefined(post.mock.calls[0], "rig seat POST call");
    expect(url).toBe(`/api/seat/${verb}/build-impl2%40probe`);
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(REMOVE_KILL_MIN_MS);
  });

  it.each<"stop" | "clean">(["stop", "clean"])("rig seat %s reports structured unknown outcome and rig seat status guidance on DaemonTimeoutError", async (verb) => {
    const { post, deps } = capturingClient();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const timeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: fixture");
    post.mockRejectedValueOnce(timeout);
    await seatCommand(deps).parseAsync(["node", "rig", verb, "build-impl2@probe", "--reason", "workspaces-1ze8", "--json"]);
    expect(process.exitCode).toBe(1);
    const raw = String(logSpy.mock.calls[0]?.[0] ?? "{}");
    const printed: unknown = JSON.parse(raw);
    expect(printed).toMatchObject({ ok: false, code: `${verb}_outcome_unknown`, status: "unknown" });
    expect(raw).toContain("rig seat status build-impl2@probe");
  });

  it.each<"stop" | "clean">(["stop", "clean"])("rig seat %s sets recheck naming rig seat status on an indeterminate connection drop", async (verb) => {
    const { post, deps } = capturingClient();
    const dropped = new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://127.0.0.1:7433: fixture");
    dropped.writeOutcome = "unknown";
    post.mockRejectedValueOnce(dropped);
    await expect(
      seatCommand(deps).parseAsync(["node", "rig", verb, "build-impl2@probe", "--reason", "workspaces-1ze8"]),
    ).rejects.toBe(dropped);
    expect(dropped.recheck).toBe("rig seat status build-impl2@probe");
  });

  // F3 (verify-qa2 review): MCP rig_down calls POST /api/down (matching CLI rig down 45 s).
  it("MCP rig_down sends POST /api/down with a teardown-sized deadline (>= 30 s)", async () => {
    const post = vi.fn<(path: string, body?: unknown, options?: RequestOptions) => Promise<DaemonResponse>>(() =>
      Promise.resolve({
        status: 200,
        data: { rigId: "rig-1", sessionsKilled: 1, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] },
      }),
    );
    const client = asDaemonClient({ post });
    const server = createMcpServer(client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test-1ze8-down", version: "1.0.0" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    try {
      await mcp.callTool({ name: "rig_down", arguments: { rigId: "rig-1" } });
      expect(post).toHaveBeenCalledTimes(1);
      const [url, , options] = requireDefined(post.mock.calls[0], "MCP rig_down POST call");
      expect(url).toBe("/api/down");
      expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(REMOVE_KILL_MIN_MS);
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  // F4 (verify-qa2 review): remote rig down --host passes teardown deadline through runRemoteHttpOp.
  it("remote rig down --host sends POST /api/down with a teardown-sized deadline (>= 30 s)", async () => {
    const get = vi.fn<(path: string, options?: RequestOptions) => Promise<DaemonResponse>>((url) =>
      url.startsWith("/api/ps")
        ? Promise.resolve({ status: 200, data: [{ rigId: "rig-1", name: "probe" }] })
        : Promise.resolve({ status: 200, data: [] }),
    );
    const post = vi.fn<(path: string, body?: unknown, options?: RequestOptions) => Promise<DaemonResponse>>(() =>
      Promise.resolve({ status: 200, data: { rigId: "rig-1", sessionsKilled: 1, errors: [] } }),
    );
    const deps: StatusDeps & Pick<RemoteHostDeps, "hostRegistryLoader"> = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({ get, post }),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "sparky-test", transport: "http", url: "http://127.0.0.1:7433" }] } }),
    };
    await downCommand(deps).parseAsync(["node", "rig", "probe", "--host", "sparky-test", "--json"]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, , options] = requireDefined(post.mock.calls[0], "remote rig down POST call");
    expect(url).toBe("/api/down");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(REMOVE_KILL_MIN_MS);
  });
});

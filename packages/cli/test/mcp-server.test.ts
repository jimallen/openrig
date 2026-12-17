import { describe, it, expect, vi, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp-server.js";
import { DaemonClient, type DaemonResponse } from "../src/client.js";
import { must } from "./helpers/must.js";
import { wireDaemonClient } from "./helpers/wire-daemon-client.js";
import { getCliVersion } from "../src/commands/bundle.js";

function firstText(content: unknown): string {
  if (!Array.isArray(content)) throw new Error("expected content array");
  const first: unknown = must(content[0], "first content block");
  if (typeof first !== "object" || first === null || !("text" in first) || typeof first.text !== "string") {
    throw new Error("expected first content block to have string text");
  }
  return first.text;
}

function mockClient(overrides?: {
  get?: (path: string) => Promise<DaemonResponse>;
  post?: (path: string, body?: unknown, options?: { timeoutMs?: number }) => Promise<DaemonResponse>;
  postText?: (path: string, text: string, contentType?: string, extraHeaders?: Record<string, string>) => Promise<DaemonResponse>;
}): DaemonClient {
  const client = new DaemonClient("http://127.0.0.1:9999");
  client.get = (overrides?.get ?? vi.fn(() => Promise.resolve(({ status: 200, data: { status: "ok" } })))) as DaemonClient["get"];
  client.post = (overrides?.post ?? vi.fn(() => Promise.resolve(({ status: 200, data: { status: "ok" } })))) as DaemonClient["post"];
  client.postText = (overrides?.postText ?? vi.fn(() => Promise.resolve(({ status: 200, data: { valid: true, errors: [] } })))) as DaemonClient["postText"];
  return client;
}

describe("MCP Server", () => {
  let mcpClient: Client;
  let daemonClient: DaemonClient;
  let cleanup: () => Promise<void> = () => Promise.resolve();

  async function setup(clientOverrides?: Parameters<typeof mockClient>[0]) {
    daemonClient = mockClient(clientOverrides);
    const server = createMcpServer(daemonClient);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    mcpClient = new Client({ name: "test-client", version: "1.0.0" });

    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    cleanup = async () => {
      await mcpClient.close();
      await server.close();
    };
  }

  afterAll(async () => {
    await cleanup();
  });

  // workspaces-o9o.78: the transport routes take the terminal token whenever the daemon listens beyond loopback, so the MCP server sends
  // it on rig_send and rig_capture, as the rig CLI does (OPENRIG_TERMINAL_BEARER_TOKEN, else <OPENRIG_HOME>/terminal-token). Since
  // workspaces-1tob the DaemonClient sent it itself. Since workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token") the
  // daemon gates by the peer's socket address and no token exists: the row reads what left a real client, and the request it finds
  // carries no Authorization, whatever a leftover variable holds.
  it.each([
    ["rig_send", { session: "dev@r", text: "hi" }, "/api/transport/send"],
    ["rig_capture", { session: "dev@r" }, "/api/transport/capture"],
  ])("%s reaches its route with no token", async (tool, args, route) => {
    const token = "tok-" + "c".repeat(16);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", token);
    try {
      const { client, seen } = wireDaemonClient("http://127.0.0.1:9999", () => ({ status: 200, data: { ok: true } }));
      const server = createMcpServer(client);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const caller = new Client({ name: "test-client", version: "1.0.0" });
      await server.connect(serverTransport);
      await caller.connect(clientTransport);
      try {
        await caller.callTool({ name: tool, arguments: args });
      } finally {
        await caller.close();
        await server.close();
      }
      // null (sent, no header), not undefined (never sent).
      expect(seen.find((r) => r.path === route)?.authorization).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // T1: MCP server lists all 16 tools
  it("lists all 16 tools", async () => {
    await setup();
    const result = await mcpClient.listTools();
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "rig_add",
      "rig_agent_validate",
      "rig_bundle_inspect",
      "rig_capture",
      "rig_chatroom_send",
      "rig_chatroom_watch",
      "rig_down",
      "rig_ps",
      "rig_restore",
      "rig_rig_nodes",
      "rig_rig_validate",
      "rig_send",
      "rig_snapshot_create",
      "rig_snapshot_list",
      "rig_status",
      "rig_up",
    ]);
    await cleanup();
  });

  // rig_add: posts the member fragment to the pod-members route.
  it("rig_add posts to the pod-members route and returns the added node", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: {
        ok: true,
        result: {
          podId: "pod-1",
          podNamespace: "infra",
          node: { logicalId: "infra.server2", nodeId: "n2", status: "launched", sessionName: "infra-server2@r" },
          warnings: [],
        },
      },
    })));
    await setup({ post: postFn });

    const member = { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member },
    });

    expect(postFn).toHaveBeenCalledWith("/api/rigs/rig-1/pods/infra/members", { member }, { timeoutMs: 120_000 });
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(must(content[0], "the first content block").text) as { ok: boolean; result: { node: { logicalId: string } } };
    expect(parsed.ok).toBe(true);
    expect(parsed.result.node.logicalId).toBe("infra.server2");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  it("rig_add forwards optional pod-local edges in the request body", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: { ok: true, result: { podId: "pod-1", podNamespace: "infra", node: { logicalId: "infra.server2", nodeId: "n2", status: "launched" }, edges: [{ from: "infra.server2", to: "infra.server", kind: "delegates_to" }] } },
    })));
    await setup({ post: postFn });

    const member = { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
    const edges = [{ from: "server2", to: "server", kind: "delegates_to" }];
    await mcpClient.callTool({ name: "rig_add", arguments: { rigId: "rig-1", podNamespace: "infra", member, edges } });

    expect(postFn).toHaveBeenCalledWith("/api/rigs/rig-1/pods/infra/members", { member, edges }, { timeoutMs: 120_000 });
    await cleanup();
  });

  // `rig add --task` parity (workspaces-gy8r): the task rides the request body as given.
  it("rig_add forwards task as the request body's task", async () => {
    const postFn = vi.fn(() => Promise.resolve({
      status: 201,
      data: { ok: true, result: { podId: "pod-1", podNamespace: "infra", node: { logicalId: "infra.server2", nodeId: "n2", status: "launched" } } },
    }));
    await setup({ post: postFn });
    const member = { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
    const result = await mcpClient.callTool({ name: "rig_add", arguments: { rigId: "rig-1", podNamespace: "infra", member, task: "workspaces-gy8r" } });
    expect(result.isError).toBeFalsy();
    expect(postFn).toHaveBeenCalledWith("/api/rigs/rig-1/pods/infra/members", { member, task: "workspaces-gy8r" }, { timeoutMs: 120_000 });
    await cleanup();
  });

  // `rig add --culture` parity: a seat added to a running rig gets the rig's own culture file.
  it("rig_add forwards an absolute cultureFile as the request body's cultureFile", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: { ok: true, result: { podId: "pod-1", podNamespace: "infra", node: { logicalId: "infra.server2", nodeId: "n2", status: "launched" } } },
    })));
    await setup({ post: postFn });

    const member = { id: "server2", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member, cultureFile: "/srv/my-rig/CULTURE.md" },
    });

    expect(result.isError).toBeFalsy();
    expect(postFn).toHaveBeenCalledWith("/api/rigs/rig-1/pods/infra/members", { member, cultureFile: "/srv/my-rig/CULTURE.md" }, { timeoutMs: 120_000 });
    await cleanup();
  });

  it("rig_add refuses a relative cultureFile before any request, since an MCP caller has no cwd the daemon shares", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({ status: 201, data: { ok: true } })));
    await setup({ post: postFn });

    for (const cultureFile of ["CULTURE.md", "./my-rig/CULTURE.md", ""]) {
      const result = await mcpClient.callTool({
        name: "rig_add",
        arguments: { rigId: "rig-1", podNamespace: "infra", member: { id: "server2" }, cultureFile },
      });
      expect(result.isError).toBe(true);
      const content = result.content as { type: string; text: string }[];
      expect(must(content[0], "the first content block").text).toContain("cultureFile must be an absolute path");
    }
    expect(postFn).not.toHaveBeenCalled();
    await cleanup();
  });

  it("rig_add surfaces a member_conflict (HTTP 409) as isError", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 409,
      data: { ok: false, code: "member_conflict", message: 'Member "infra.server" already exists' },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member: { id: "server" } },
    });

    expect(result.isError).toBe(true);
    const content = result.content as { type: string; text: string }[];
    expect((JSON.parse(must(content[0], "the first content block").text) as { code: string }).code).toBe("member_conflict");
    await cleanup();
  });

  it("rig_add flags a persisted-but-not-launched node as isError", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: {
        ok: true,
        result: {
          podId: "pod-1",
          podNamespace: "infra",
          node: { logicalId: "infra.server2", nodeId: "n2", status: "failed", error: "harness launch failed" },
        },
      },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_add",
      arguments: { rigId: "rig-1", podNamespace: "infra", member: { id: "server2" } },
    });

    expect(result.isError).toBe(true);
    await cleanup();
  });

  // T2: rig_up calls POST /api/up
  it("rig_up calls POST /api/up with correct params", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: { runId: "run-1", status: "completed", rigId: "rig-1", stages: [], errors: [] },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_up",
      arguments: { sourceRef: "/tmp/rig.yaml", plan: false, autoApprove: true },
    });

    expect(postFn).toHaveBeenCalledWith(
      "/api/up",
      {
        sourceRef: "/tmp/rig.yaml",
        plan: false,
        autoApprove: true,
        targetRoot: undefined,
        cliVersion: getCliVersion(),
        skipVersionCheck: false,
      },
      { timeoutMs: 120_000 },
    );
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(must(content[0], "the first content block").text) as { status: string };
    expect(parsed.status).toBe("completed");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  // workspaces-ej8u: a bundle's min_cli_version is judged by the daemon against the version the request sends; rig_up sends it like rig up does.
  it("rig_up sends the CLI version and skipVersionCheck=false, so a bundle's minimum CLI is judged", async () => {
    const postFn = vi.fn<DaemonClient["post"]>().mockResolvedValue({ status: 200, data: { status: "planned", stages: [], errors: [] } });
    await setup({ post: postFn });
    await mcpClient.callTool({ name: "rig_up", arguments: { sourceRef: "/tmp/team.rigbundle", plan: true } });
    const call = postFn.mock.calls.find((c) => c[0] === "/api/up");
    expect(call?.[1]).toMatchObject({ sourceRef: "/tmp/team.rigbundle", plan: true, cliVersion: getCliVersion(), skipVersionCheck: false });
    await cleanup();
  });

  // T3: rig_down calls POST /api/down
  it("rig_down calls POST /api/down with correct params", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: { rigId: "rig-1", sessionsKilled: 2, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_down",
      arguments: { rigId: "rig-1", delete: true, force: false, snapshot: false },
    });

    expect(postFn).toHaveBeenCalledWith("/api/down", {
      rigId: "rig-1",
      delete: true,
      force: false,
      snapshot: false,
    }, { timeoutMs: 45_000 });
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(must(content[0], "the first content block").text) as { sessionsKilled: number };
    expect(parsed.sessionsKilled).toBe(2);
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  // T4: rig_ps calls GET /api/ps
  it("rig_ps calls GET /api/ps and returns entries", async () => {
    const getFn = vi.fn(() => Promise.resolve(({
      status: 200,
      data: [{ rigId: "rig-1", name: "test", nodeCount: 2, runningCount: 2, status: "running", uptime: "1h", latestSnapshot: null }],
    })));
    await setup({ get: getFn });

    const result = await mcpClient.callTool({ name: "rig_ps", arguments: {} });

    expect(getFn).toHaveBeenCalledWith("/api/ps");
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(must(content[0], "the first content block").text) as { rigId: string }[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(must(parsed[0], "first ps entry").rigId).toBe("rig-1");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  // T5: Tool schemas have required properties
  it("tool schemas have correct required properties", async () => {
    await setup();
    const result = await mcpClient.listTools();

    const upTool = must(result.tools.find((t) => t.name === "rig_up"), "rig_up tool");
    expect(upTool.description).toBe("Bootstrap a rig from a spec or bundle");
    expect(upTool.inputSchema.required).toContain("sourceRef");
    expect(upTool.inputSchema.properties).toHaveProperty("plan");
    expect(upTool.inputSchema.properties).toHaveProperty("autoApprove");

    const downTool = must(result.tools.find((t) => t.name === "rig_down"), "rig_down tool");
    expect(downTool.description).toBe("Tear down a rig");
    expect(downTool.inputSchema.required).toContain("rigId");

    const restoreTool = must(result.tools.find((t) => t.name === "rig_restore"), "rig_restore tool");
    expect(restoreTool.inputSchema.required).toContain("rigId");
    expect(restoreTool.inputSchema.required).toContain("snapshotId");

    await cleanup();
  });

  it("rejects an invalid tool argument without calling the daemon", async () => {
    const post = vi.fn(() => Promise.resolve({ status: 200, data: {} }));
    await setup({ post });
    const result = await mcpClient.callTool({ name: "rig_up", arguments: { plan: true } });
    expect(result.isError).toBe(true);
    expect(post).not.toHaveBeenCalled();
    await cleanup();
  });

  // T6: HTTP 404 -> isError:true
  it("HTTP error maps to isError:true", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 404,
      data: { error: "Rig not found" },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_down",
      arguments: { rigId: "missing" },
    });

    expect(result.isError).toBe(true);
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(must(content[0], "the first content block").text) as { error: string };
    expect(parsed.error).toBe("Rig not found");
    await cleanup();
  });

  // T7: In-body errors -> isError:true
  it("in-body errors map to isError:true", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: { rigId: "rig-1", sessionsKilled: 1, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: ["Kill failed"] },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_down",
      arguments: { rigId: "rig-1" },
    });

    expect(result.isError).toBe(true);
    await cleanup();
  });

  // T8: Transport connect/disconnect lifecycle
  it("transport connects and disconnects cleanly", async () => {
    await setup();

    // Verify server is responsive
    const result = await mcpClient.listTools();
    expect(result.tools.length).toBe(16);

    // Clean disconnect
    await cleanup();

    // Create a fresh pair to verify we can reconnect
    daemonClient = mockClient();
    const server2 = createMcpServer(daemonClient);
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "test-client-2", version: "1.0.0" });
    await server2.connect(st2);
    await client2.connect(ct2);

    const result2 = await client2.listTools();
    expect(result2.tools.length).toBe(16);

    await client2.close();
    await server2.close();
  });

  // T9: bundle inspect integrityResult.passed=false -> isError:true
  it("bundle inspect integrity failure maps to isError:true", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: {
        manifest: { name: "test", version: "1.0.0", packages: [] },
        digestValid: true,
        integrityResult: { passed: false, mismatches: ["pkg-a"], missing: [], extra: [], errors: [] },
      },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_bundle_inspect",
      arguments: { bundlePath: "/tmp/test.rigbundle" },
    });

    expect(result.isError).toBe(true);
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(must(content[0], "the first content block").text) as { integrityResult: { passed: boolean } };
    expect(parsed.integrityResult.passed).toBe(false);
    await cleanup();
  });

  // T10: MCP server lists rig_agent_validate + rig_rig_validate tools
  it("rig_agent_validate and rig_rig_validate tools are registered", async () => {
    await setup();
    const result = await mcpClient.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("rig_agent_validate");
    expect(names).toContain("rig_rig_validate");

    // Verify schema: both have required "yaml" input
    const agentTool = must(result.tools.find((t) => t.name === "rig_agent_validate"), "rig_agent_validate tool");
    expect(agentTool.inputSchema.required).toContain("yaml");
    const rigTool = must(result.tools.find((t) => t.name === "rig_rig_validate"), "rig_rig_validate tool");
    expect(rigTool.inputSchema.required).toContain("yaml");

    await cleanup();
  });

  // T10b: rig_agent_validate calls postText with correct path
  it("rig_agent_validate calls postText on /api/agents/validate", async () => {
    const postTextFn = vi.fn(() => Promise.resolve(({
      status: 200,
      data: { valid: true, errors: [] },
    })));
    await setup({ postText: postTextFn });

    const result = await mcpClient.callTool({
      name: "rig_agent_validate",
      arguments: { yaml: "name: my-agent\nversion: 1.0.0\n" },
    });

    expect(postTextFn).toHaveBeenCalledWith("/api/agents/validate", "name: my-agent\nversion: 1.0.0\n");
    expect(result.isError).toBeFalsy();
    await cleanup();
  });

  // T11: MCP tools URL-encode path parameters
  it("snapshot_create URL-encodes rigId in path", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: { id: "snap-1", rigId: "rig/with/slashes", kind: "manual", status: "complete" },
    })));
    await setup({ post: postFn });

    await mcpClient.callTool({
      name: "rig_snapshot_create",
      arguments: { rigId: "rig/with/slashes" },
    });

    const calledPath = must(postFn.mock.calls[0], "the post call")[0];
    expect(calledPath).toBe(`/api/rigs/${encodeURIComponent("rig/with/slashes")}/snapshots`);
    expect(calledPath).toContain("rig%2Fwith%2Fslashes");
    await cleanup();
  });

  // NS-T09: rig_rig_nodes calls GET /api/rigs/:rigId/nodes
  it("rig_rig_nodes returns node inventory", async () => {
    const getFn = vi.fn((path: string) => {
      if (path.includes("/nodes")) {
        return Promise.resolve({
          status: 200,
          data: [
            { rigId: "rig-1", rigName: "test", logicalId: "dev.impl", nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", tmuxAttachCommand: "tmux attach -t dev-impl@test" },
          ],
        });
      }
      return Promise.resolve({ status: 200, data: {} });
    });
    await setup({ get: getFn });

    const result = await mcpClient.callTool({
      name: "rig_rig_nodes",
      arguments: { rigId: "rig-1" },
    });

    expect(getFn).toHaveBeenCalled();
    const calledPath = must(getFn.mock.calls.find((c) => (c[0]).includes("/nodes")), "nodes request")[0];
    expect(calledPath).toBe("/api/rigs/rig-1/nodes");
    expect(result.isError).toBeUndefined();
    const parsed: unknown = JSON.parse(firstText(result.content));
    expect(Array.isArray(parsed)).toBe(true);
    if (!Array.isArray(parsed)) throw new Error("expected node array");
    expect(must(parsed[0], "first node entry")).toMatchObject({ nodeKind: "agent" });
    await cleanup();
  });

  // T14: rig_send returns structured result
  it("rig_send returns structured result", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello" },
    });

    expect(postFn).toHaveBeenCalled();
    expect(postFn.mock.calls[0]?.[2], "hc-w45: the shared send budget, not the client's 5 s read default").toEqual({ timeoutMs: 45_000 });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(firstText(result.content))).toMatchObject({ ok: true, sessionName: "dev-impl@my-rig" });
    await cleanup();
  });

  // 43k2.54: the daemon's "accepted, outcome unknown" (HTTP 202, ok false) is a tool error, never a success result.
  it("rig_send: an HTTP 202 ok-false answer (delivery_outcome_unknown) is isError with the daemon's body", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 202,
      data: { ok: false, sessionName: "dev-impl@my-rig", reason: "delivery_outcome_unknown", error: "The delivery failed after the attempt began; input may have landed." },
    })));
    await setup({ post: postFn });
    const result = await mcpClient.callTool({ name: "rig_send", arguments: { session: "dev-impl@my-rig", text: "hello" } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(firstText(result.content))).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
    await cleanup();
  });

  it("rig_send with waitForIdleSeconds extends request timeout", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello", waitForIdleSeconds: 30 },
    });

    expect(postFn).toHaveBeenCalledWith(
      "/api/transport/send",
      expect.objectContaining({
        session: "dev-impl@my-rig",
        text: "hello",
        waitForIdleMs: 30000,
      }),
      { timeoutMs: 75000 },
    );
    expect(result.isError).toBeUndefined();
    await cleanup();
  });

  it("rig_send rejects waitForIdleSeconds with force before daemon contact", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: { ok: true },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_send",
      arguments: { session: "dev-impl@my-rig", text: "hello", waitForIdleSeconds: 30, force: true },
    });

    expect(result.isError).toBe(true);
    expect(postFn).not.toHaveBeenCalled();
    const parsed: unknown = JSON.parse(firstText(result.content));
    expect(typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : undefined).toContain("cannot be combined");
    await cleanup();
  });

  // T-chatroom-send: rig_chatroom_send returns result
  it("rig_chatroom_send returns result", async () => {
    const getFn = vi.fn(() => Promise.resolve(({
      status: 200,
      data: [{ id: "rig-1", name: "my-rig", nodeCount: 2 }],
    })));
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 201,
      data: { id: "msg-1", rigId: "rig-1", sender: "mcp", kind: "message", body: "hello", topic: null, createdAt: "2026-03-31T10:00:00Z" },
    })));
    await setup({ get: getFn, post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_chatroom_send",
      arguments: { rigName: "my-rig", body: "hello" },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(firstText(result.content))).toMatchObject({ sender: "mcp", body: "hello" });
    await cleanup();
  });

  // T-chatroom-watch: rig_chatroom_watch returns recent history
  it("rig_chatroom_watch returns recent history", async () => {
    const getFn = vi.fn((path: string) => {
      if (path === "/api/rigs/summary") {
        return Promise.resolve({
          status: 200,
          data: [{ id: "rig-1", name: "my-rig", nodeCount: 2 }],
        });
      }
      if (path.includes("/chat/history")) {
        return Promise.resolve({
          status: 200,
          data: [
            { id: "msg-1", rigId: "rig-1", sender: "alice", kind: "message", body: "hello", topic: null, createdAt: "2026-03-31T10:00:00Z" },
          ],
        });
      }
      return Promise.resolve({ status: 200, data: {} });
    });
    await setup({ get: getFn });

    const result = await mcpClient.callTool({
      name: "rig_chatroom_watch",
      arguments: { rigName: "my-rig" },
    });

    expect(result.isError).toBeFalsy();
    const parsed: unknown = JSON.parse(firstText(result.content));
    expect(Array.isArray(parsed)).toBe(true);
    if (!Array.isArray(parsed)) throw new Error("expected chat history array");
    expect(must(parsed[0], "first chat message")).toMatchObject({ sender: "alice" });
    await cleanup();
  });

  it.each([
    ["rig_chatroom_send", 403, { rigName: "my-rig", body: "hello" }],
    ["rig_chatroom_watch", 403, { rigName: "my-rig" }],
    ["rig_chatroom_send", 200, { rigName: "my-rig", body: "hello" }],
    ["rig_chatroom_watch", 200, { rigName: "my-rig" }],
  ] as const)("%s preserves a daemon summary refusal and its guidance (HTTP %i)", async (tool, status, args) => {
    const refusal = { error: "peer not trusted", what_to_do: "Use a trusted local connection." };
    const get = vi.fn(() => Promise.resolve({ status, data: refusal }));
    const post = vi.fn(() => Promise.resolve({ status: 200, data: { ok: true } }));
    await setup({ get, post });
    try {
      const result = await mcpClient.callTool({ name: tool, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.parse(firstText(result.content))).toEqual(refusal);
      expect(get).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledWith("/api/rigs/summary");
      expect(post).not.toHaveBeenCalled();
    } finally { await cleanup(); }
  });

  it.each([
    ["rig_chatroom_send", { rigName: "my-rig", body: "hello" }],
    ["rig_chatroom_watch", { rigName: "my-rig" }],
  ] as const)("%s preserves an invalid summary as an error", async (tool, args) => {
    const invalid = { unexpected: "summary shape" };
    const get = vi.fn(() => Promise.resolve({ status: 200, data: invalid }));
    await setup({ get });
    try {
      const result = await mcpClient.callTool({ name: tool, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.parse(firstText(result.content))).toEqual(invalid);
      expect(get).toHaveBeenCalledTimes(1);
    } finally { await cleanup(); }
  });

  // T-chatroom-ambiguous: MCP rig_chatroom_send with ambiguous rig name -> error
  it("rig_chatroom_send with ambiguous rig name returns error", async () => {
    const getFn = vi.fn(() => Promise.resolve(({
      status: 200,
      data: [
        { id: "rig-1", name: "my-rig", nodeCount: 2 },
        { id: "rig-2", name: "my-rig", nodeCount: 1 },
      ],
    })));
    await setup({ get: getFn });

    const result = await mcpClient.callTool({
      name: "rig_chatroom_send",
      arguments: { rigName: "my-rig", body: "hello" },
    });

    expect(result.isError).toBe(true);
    const parsed: unknown = JSON.parse(firstText(result.content));
    expect(typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : undefined).toContain("ambiguous");
    await cleanup();
  });

  // T15: rig_capture returns structured result
  it("rig_capture returns structured result", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig", content: "pane output", lines: 20 },
    })));
    await setup({ post: postFn });

    const result = await mcpClient.callTool({
      name: "rig_capture",
      arguments: { session: "dev-impl@my-rig" },
    });

    expect(postFn).toHaveBeenCalled();
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(firstText(result.content))).toMatchObject({ ok: true, content: "pane output" });
    await cleanup();
  });
});

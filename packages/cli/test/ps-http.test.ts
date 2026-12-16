import { describe, it, expect, vi, afterEach } from "vitest";
import type { HostEntry, HostRegistryLoadResult } from "../src/host-registry.js";
import { Command } from "commander";
import { psCommand, type PsDeps } from "../src/commands/ps.js";
import type { DaemonClient } from "../src/client.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";

function mockClient(responses: Record<string, { status: number; data: unknown }>): DaemonClient & { _calls: { path: string; headers?: Record<string, string> | undefined }[] } {
  const calls: { path: string; headers?: Record<string, string> | undefined }[] = [];
  return Object.assign(asDaemonClient({
    baseUrl: "http://remote:7433",
    get: (path: string, options?: { headers?: Record<string, string> }) => {
      calls.push({ path, headers: options?.headers });
      const r = responses[path] ?? { status: 404, data: { error: "not found" } };
      return Promise.resolve({ status: r.status, data: r.data });
    },
    post: () => Promise.resolve({ status: 200, data: {} }),
  }), { _calls: calls });
}

function makeCmd(deps: PsDeps): Command {
  const prog = new Command();
  prog.exitOverride();
  prog.addCommand(psCommand(deps));
  return prog;
}

function mockRegistry(hosts: HostEntry[]) {
  return (): HostRegistryLoadResult => ({ ok: true, registry: { hosts } });
}

async function captureLogs(fn: () => Promise<void>): Promise<{ stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);
  console.log = (...args: unknown[]) => { stdout.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { stderr.push(args.map(String).join(" ")); };
  process.stdout.write = ((c: unknown) => { stdout.push(String(c)); return true; });
  process.stderr.write = ((c: unknown) => { stderr.push(String(c)); return true; });
  try { await fn(); } catch { /* expected */ }
  console.log = origLog;
  console.error = origErr;
  process.stdout.write = origStdout;
  process.stderr.write = origStderr;
  return { stdout, stderr };
}

afterEach(() => { vi.unstubAllEnvs(); process.exitCode = undefined; });

describe("rig ps --host HTTP", () => {
  it("preserves already-fetched nodes in the ob79 JSON refusal document when another rig is refused", async () => {
    const client = mockClient({ "/api/ps": { status: 200, data: [{ rigId: "good", name: "good" }, { rigId: "denied", name: "denied" }] },
      "/api/rigs/good/nodes": { status: 200, data: [{ logicalId: "dev.ok" }] },
      "/api/rigs/denied/nodes": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "--all-rigs", "--json"]); });
    expect(JSON.parse(output.stdout.join(""))).toMatchObject({
      ok: false,
      error: "outside_tailnet",
      what_to_do: "Connect the violet observatory.",
      entries: [expect.objectContaining({ logicalId: "dev.ok" })],
    });
    expect(output.stderr.join("\n")).toContain("Connect the violet observatory.");
    expect(process.exitCode).toBe(1);
  });
  it.each([false, true])("keeps nodes rig-list refusal guidance (json=%s)", async (json) => {
    const client = mockClient({ "/api/ps": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "--rig", "r", ...(json ? ["--json"] : [])]); });
    expect(client._calls.map((call) => call.path)).toContain("/api/ps");
    expect(output.stderr.join("\n")).toContain("Connect the violet observatory.");
    if (json) expect(JSON.parse(output.stdout.join(""))).toMatchObject({ ok: false, error: "outside_tailnet", what_to_do: "Connect the violet observatory." });
    else expect(output.stdout).toEqual([]);
    expect(process.exitCode).toBe(json ? 1 : 2);
  });
  it.each([false, true])("keeps a partial node-list refusal guidance (json=%s)", async (json) => {
    const client = mockClient({ "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "r" }] },
      "/api/rigs/rig-1/nodes": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "--rig", "r", ...(json ? ["--json"] : [])]); });
    expect(client._calls.map((call) => call.path)).toContain("/api/rigs/rig-1/nodes");
    expect(output.stderr.join("\n")).toContain("Connect the violet observatory.");
    if (json) {
      expect(JSON.parse(output.stdout.join(""))).toMatchObject({ ok: false, error: "outside_tailnet", what_to_do: "Connect the violet observatory." });
    }
    expect(process.exitCode).toBe(1);
  });
  it.each([false, true])("keeps remote resources refusal guidance (json=%s)", async (json) => {
    const client = mockClient({ "/api/ps/resources": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--resources", ...(json ? ["--json"] : [])]); });
    expect(client._calls.map((call) => call.path)).toContain("/api/ps/resources");
    if (json) expect(JSON.parse(output.stdout.join(""))).toMatchObject({ what_to_do: "Connect the violet observatory." });
    else expect(output.stderr.join("\n")).toContain("Connect the violet observatory.");
  });
  it.each([false, true])("keeps fan-out node refusal guidance (json=%s)", async (json) => {
    const client = mockClient({ "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "r" }] },
      "/api/rigs/rig-1/nodes": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--nodes", "-A", ...(json ? ["--json"] : [])]); });
    expect(client._calls.map((call) => call.path)).toContain("/api/rigs/rig-1/nodes");
    if (json) expect((JSON.parse(output.stdout.join("")) as { hosts: { error: string }[] }).hosts[0]?.error).toContain("Connect the violet observatory.");
    else expect(output.stdout.join("\n")).toContain("Connect the violet observatory.");
  });
  it.each([false, true])("keeps fan-out rig-list refusal guidance (json=%s)", async (json) => {
    const client = mockClient({ "/api/ps": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", ...(json ? ["--json"] : [])]); });
    expect(client._calls.map((call) => call.path)).toContain("/api/ps");
    if (json) expect((JSON.parse(output.stdout.join("")) as { hosts: { error: string }[] }).hosts[0]?.error).toContain("Connect the violet observatory.");
    else expect(output.stdout.join("\n")).toContain("Connect the violet observatory.");
  });
  it.each([false, true])("keeps remote rig-list refusal guidance (json=%s)", async (json) => {
    const client = mockClient({ "/api/ps": { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } } });
    const deps: PsDeps = { lifecycleDeps: {} as PsDeps["lifecycleDeps"], clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "host-b", transport: "http", url: "http://x" }]) };
    const output = await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", ...(json ? ["--json"] : [])]); });
    expect(client._calls.map((call) => call.path)).toContain("/api/ps");
    if (json) expect(JSON.parse(output.stdout.join(""))).toMatchObject({ what_to_do: "Connect the violet observatory." });
    else expect(output.stderr.join("\n")).toContain("Connect the violet observatory.");
  });
  // workspaces-06u5: no bearer is sent. The rows still put a token in the environment, so each also pins that it is never read.
  it("calls /api/ps with no Authorization header", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-secret-123");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "test-rig" }] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://192.168.64.97:7433" },
      ]),
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--json"]);
    });
    expect(client._calls.length).toBeGreaterThanOrEqual(1);
    const [firstCall] = client._calls;
    if (!firstCall) throw new Error("Expected /api/ps call");
    expect(firstCall.path).toContain("/api/ps");
    expect(firstCall.headers?.["Authorization"]).toBeUndefined();
  });

  it("--nodes calls /api/rigs/:rigId/nodes with no Authorization header", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-secret");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "test-rig" }] },
      "/api/rigs/rig-1/nodes": { status: 200, data: [{ logicalId: "dev.impl" }] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    await captureLogs(async () => {
      // OPR.0.4.4.21 FR-2: remote --nodes requires an explicit target
      // (implicit scope defaults don't cross host boundaries).
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "--rig", "test-rig", "--json"]);
    });
    const nodesCalls = client._calls.filter((c) => c.path.includes("/nodes"));
    expect(nodesCalls.length).toBe(1);
    const [nodesCall] = nodesCalls;
    if (!nodesCall) throw new Error("Expected /nodes call");
    expect(nodesCall.headers?.["Authorization"]).toBeUndefined();
  });

  it("no token anywhere => the request still goes out, with no Authorization (workspaces-06u5)", async () => {
    const client = mockClient({ "/api/ps": { status: 200, data: [] } });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--json"]);
    });
    expect(client._calls.length).toBeGreaterThan(0);
    for (const call of client._calls) expect(call.headers?.["Authorization"]).toBeUndefined();
  });

  it("--summary returns summary object", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "r1", name: "rig", status: "running", nodeCount: 2, runningCount: 2 }] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--summary", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { totalRigs: number };
    expect(parsed.totalRigs).toBe(1);
  });

  it("invalid --limit rejected before HTTP request", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({});
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stderr } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--limit", "abc", "--json"]);
    });
    expect(client._calls.length).toBe(0);
    expect(stderr.some((s) => s.includes("non-negative integer"))).toBe(true);
  });

  it("--active sugar works on HTTP path", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({
      "/api/ps": { status: 200, data: [
        { rigId: "r1", name: "a", status: "running" },
        { rigId: "r2", name: "b", status: "stopped" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--active", "--json"]);
    });
    expect(client._calls.length).toBeGreaterThanOrEqual(1);
  });

  it("--active + --filter conflict rejected before HTTP request", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({});
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stderr } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--active", "--filter", "status=running", "--json"]);
    });
    expect(client._calls.length).toBe(0);
    expect(stderr.some((s) => s.includes("cannot be combined"))).toBe(true);
  });
  it("--nodes --json returns flattened node array (not rig wrappers)", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "r1", name: "alpha" }, { rigId: "r2", name: "beta" }] },
      "/api/rigs/r1/nodes": { status: 200, data: [{ logicalId: "dev.a", rigName: "alpha" }] },
      "/api/rigs/r2/nodes": { status: 200, data: [{ logicalId: "dev.b", rigName: "beta" }] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "-A", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { rigName?: string }[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBe(2);
    const [firstNode] = parsed;
    if (!firstNode) throw new Error("Expected first node");
    expect(firstNode.rigName).toBeDefined();
  });

  it("--nodes --limit 1 --fields logicalId,rigName returns envelope with totalNodes", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "r1", name: "alpha" }] },
      "/api/rigs/r1/nodes": { status: 200, data: [
        { logicalId: "dev.a", rigName: "alpha", runtime: "claude-code" },
        { logicalId: "dev.b", rigName: "alpha", runtime: "codex" },
        { logicalId: "dev.c", rigName: "alpha", runtime: "claude-code" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "--rig", "alpha", "--json", "--limit", "1", "--fields", "logicalId,rigName"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { entries: unknown[]; totalNodes: number; truncated: boolean };
    expect(parsed.entries).toBeDefined();
    expect(parsed.entries.length).toBe(1);
    expect(parsed.totalNodes).toBe(3);
    expect(parsed.truncated).toBe(true);
  });

  it("--nodes --summary --limit 1 counts all nodes before limit", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "r1", name: "alpha" }] },
      "/api/rigs/r1/nodes": { status: 200, data: [
        { logicalId: "dev.a", sessionStatus: "running" },
        { logicalId: "dev.b", sessionStatus: "running" },
        { logicalId: "dev.c", sessionStatus: "stopped" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--nodes", "--rig", "alpha", "--summary", "--limit", "1", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { totalNodes: number };
    expect(parsed.totalNodes).toBe(3);
  });

  it("--summary --limit 1 counts all rigs before limit", async () => {
    vi.stubEnv("HOST_B_TOKEN", "tok");
    const client = mockClient({
      "/api/ps": { status: 200, data: [
        { rigId: "r1", name: "a", status: "running" },
        { rigId: "r2", name: "b", status: "stopped" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--host", "host-b", "--summary", "--limit", "1", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { totalRigs: number };
    expect(parsed.totalRigs).toBe(2);
  });
});

describe("rig ps --all-hosts fan-out", () => {
  it("unknown --hosts id returns error", async () => {
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => mockClient({}),
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    };
    const { stderr } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--hosts", "typo-host", "--json"]);
    });
    expect(stderr.some((s) => s.includes("unknown host ids"))).toBe(true);
  });

  it("ssh-only --hosts id gets per-host failure entry", async () => {
    vi.stubEnv("TOK", "secret");
    const client = mockClient({
      "/api/ps": { status: 200, data: [] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "ssh-host", transport: "ssh", target: "vm.local" },
        { id: "http-host", transport: "http", url: "http://x" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--hosts", "ssh-host", "--json"]);
    });
    // OPR.0.4.4.21 FR-5 — the shared P4 contract: an SSH-declared host is a
    // STRUCTURED unsupported-transport status in hosts[], never silence.
    const parsed = JSON.parse(stdout.join("")) as { items: unknown[]; hosts: { hostId: string; status: string }[] };
    expect(Array.isArray(parsed.items)).toBe(true);
    const sshEntry = parsed.hosts.find((h) => h.hostId === "ssh-host");
    expect(sshEntry).toBeDefined();
    if (!sshEntry) throw new Error("Expected ssh-host entry");
    expect(sshEntry.status).toBe("unsupported-transport");
  });

  // OPR.0.4.4.21 FR-5 — the intra-P4 shared payload contract
  // (fanout-contract.ts): items stamped with origin hostId + the per-host
  // structured status array covering EVERY targeted host.
  it("fan-out --json emits AggregatedPayload: hostId-stamped items + closed-enum statuses", async () => {
    // workspaces-06u5: no bearer is resolved; host-c's own daemon refuses this host (403 outside_tailnet) -> auth-failed.
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "remote-rig", nodeCount: 2, runningCount: 2, status: "running" }] },
    });
    const refusing = mockClient({ "/api/ps": { status: 403, data: { error: "outside_tailnet" } } });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: (url: string) => (url.startsWith("http://c") ? refusing : client),
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
        { id: "host-c", transport: "http", url: "http://c" },
        { id: "ssh-d", transport: "ssh", target: "d.local" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { items: { hostId: string; name: string }[]; hosts: { hostId: string; status: string }[] };
    // items: only reachable hosts contribute rows; every row carries its origin
    expect(parsed.items).toHaveLength(1);
    const [item] = parsed.items;
    if (!item) throw new Error("Expected first fan-out item");
    expect(item.hostId).toBe("host-b");
    expect(item.name).toBe("remote-rig");
    // hosts[]: every targeted host appears with a closed-enum status
    const byId = Object.fromEntries(parsed.hosts.map((h) => [h.hostId, h.status]));
    expect(byId["host-b"]).toBe("ok");
    expect(byId["host-c"]).toBe("auth-failed");
    expect(byId["ssh-d"]).toBe("unsupported-transport");
    expect(parsed.hosts).toHaveLength(3);
  });

  // OPR.0.4.4.21 FR-5 — fan-out per-node requires the FULL explicit ladder
  // (--nodes -A); anything less errors (never silent rig-tier data under a
  // --nodes flag).
  it("fan-out --nodes WITHOUT -A errors, teaching the full ladder", async () => {
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => mockClient({}),
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
      ]),
    };
    const { stderr } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--nodes", "--json"]);
    });
    const err = stderr.join("\n");
    expect(err).toContain("FULL explicit ladder");
    expect(err).toContain("--nodes -A");
  });

  // OPR.0.4.4.21 FR-5 — the PRD's full-ladder exception implemented:
  // --all-hosts --nodes -A fans out per-node, PROJECTED rows stamped with
  // their origin hostId; non-HTTP hosts still appear as
  // unsupported-transport statuses.
  it("fan-out --nodes -A returns AggregatedPayload of projected node rows (full ladder)", async () => {
    vi.stubEnv("TOK_B", "secret-b");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "remote-rig", rigName: "remote-rig" }] },
      "/api/rigs/rig-1/nodes": { status: 200, data: [
        { nodeId: "01NODEIDX", rigId: "rig-1", rigName: "remote-rig", logicalId: "dev.impl", sessionStatus: "running", resumeToken: "SECRET" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
        { id: "ssh-d", transport: "ssh", target: "d.local" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--nodes", "-A", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as {
      items: { hostId: string; logicalId: string; nodeId: string; resumeTokenPresent: boolean }[];
      hosts: { hostId: string; status: string }[];
    };
    expect(parsed.items).toHaveLength(1);
    const [item] = parsed.items;
    if (!item) throw new Error("Expected first projected node item");
    expect(item.hostId).toBe("host-b");
    expect(item.logicalId).toBe("dev.impl");
    // the fan-out map rebuilds rows from the projection; nodeId must survive it
    expect(item.nodeId).toBe("01NODEIDX");
    // projected rows: resumeTokenPresent boolean, never the token value
    expect(item.resumeTokenPresent).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain("SECRET");
    const byId = Object.fromEntries(parsed.hosts.map((h) => [h.hostId, h.status]));
    expect(byId["host-b"]).toBe("ok");
    expect(byId["ssh-d"]).toBe("unsupported-transport");
  });

  // OPR.0.4.4.21 rev1-r2 B1 — the SECURITY pin: explicit --fields on the
  // full fan-out ladder projects ONLY the named fields (+ the hostId origin
  // carriage) — resume material can never survive a projection.
  it("fan-out --nodes -A --full --fields projects named fields only (no resume leakage)", async () => {
    vi.stubEnv("TOK_B", "secret-b");
    const client = mockClient({
      "/api/ps": { status: 200, data: [{ rigId: "rig-1", name: "remote-rig", rigName: "remote-rig" }] },
      "/api/rigs/rig-1/nodes": { status: 200, data: [
        { rigId: "rig-1", rigName: "remote-rig", logicalId: "dev.impl", sessionStatus: "running",
          resumeToken: "SECRET-TOKEN", resumeCommand: "claude --resume SECRET-TOKEN" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
      ]),
    };
    const { stdout } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--nodes", "-A", "--full", "--json", "--fields", "logicalId"]);
    });
    const raw = stdout.join("");
    const parsed = JSON.parse(raw) as { items: Record<string, unknown>[] };
    expect(parsed.items).toHaveLength(1);
    const [item] = parsed.items;
    if (!item) throw new Error("Expected first projected item");
    expect(Object.keys(item).sort()).toEqual(["hostId", "logicalId"]);
    expect(item).toEqual({ logicalId: "dev.impl", hostId: "host-b" });
    expect(raw).not.toContain("SECRET-TOKEN");
    expect(raw).not.toContain("resumeToken");
    expect(raw).not.toContain("resumeCommand");
  });

  it("fan-out honors --limit and --filter on the merged items (shared composition)", async () => {
    vi.stubEnv("TOK_B", "secret-b");
    vi.stubEnv("TOK_C", "secret-c");
    const client = mockClient({
      "/api/ps": { status: 200, data: [
        { rigId: "rig-1", name: "run-rig", rigName: "run-rig", status: "running" },
        { rigId: "rig-2", name: "stop-rig", rigName: "stop-rig", status: "stopped" },
      ] },
    });
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
        { id: "host-c", transport: "http", url: "http://c" },
      ]),
    };
    // --filter status=running: 2 hosts × 1 matching rig each
    const { stdout: filteredOut } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--json", "--filter", "status=running"]);
    });
    const filtered = JSON.parse(filteredOut.join("")) as { items: { name: string }[] };
    expect(filtered.items).toHaveLength(2);
    expect(filtered.items.every((i) => i.name === "run-rig")).toBe(true);
    // --limit 1 applies to the MERGED list; hosts[] stays complete
    const { stdout: limitedOut } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--json", "--limit", "1"]);
    });
    const limited = JSON.parse(limitedOut.join("")) as { items: unknown[]; hosts: unknown[] };
    expect(limited.items).toHaveLength(1);
    expect(limited.hosts).toHaveLength(2);
  });

  it("fan-out --summary errors honestly (no summary member in the shared contract)", async () => {
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => mockClient({}),
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
      ]),
    };
    const { stderr } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--summary", "--json"]);
    });
    expect(stderr.join("\n")).toContain("does not compose with the merged fan-out payload");
  });

  it("fan-out rejects bogus --fields BEFORE any HTTP call", async () => {
    const client = mockClient({});
    const deps: PsDeps = {
      lifecycleDeps: {} as PsDeps["lifecycleDeps"],
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://b" },
      ]),
    };
    const { stderr } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ps", "--all-hosts", "--json", "--fields", "bogus"]);
    });
    expect(stderr.join("\n")).toContain("bogus");
    expect(client._calls).toHaveLength(0);
  });
});

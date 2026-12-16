import { describe, it, expect, vi, afterEach } from "vitest";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { validateHostRegistry, type HostEntry, type HostRegistryLoadResult } from "../src/host-registry.js";
import { Command } from "commander";
import type { DaemonClient } from "../src/client.js";
import { runRemoteHttpOp, type RemoteHostDeps } from "../src/remote-host-ops.js";
import type { StatusDeps } from "../src/commands/status.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";

function mockClient(responses: Record<string, { status: number; data: unknown }>): DaemonClient & { _calls: { method: string; path: string; body?: unknown; headers?: Record<string, string> | undefined; timeoutMs?: number | undefined }[] } {
  const calls: { method: string; path: string; body?: unknown; headers?: Record<string, string> | undefined; timeoutMs?: number | undefined }[] = [];
  return Object.assign(asDaemonClient({
    baseUrl: "http://remote:7433",
    get: (path: string, options?: { headers?: Record<string, string>; timeoutMs?: number }) => {
      calls.push({ method: "GET", path, headers: options?.headers, timeoutMs: options?.timeoutMs });
      const r = responses[path] ?? { status: 404, data: { error: "not found" } };
      return Promise.resolve({ status: r.status, data: r.data });
    },
    post: (path: string, body?: unknown, options?: { headers?: Record<string, string>; timeoutMs?: number }) => {
      calls.push({ method: "POST", path, body, headers: options?.headers, timeoutMs: options?.timeoutMs });
      const r = responses[path] ?? { status: 200, data: { ok: true } };
      return Promise.resolve({ status: r.status, data: r.data });
    },
  }), { _calls: calls });
}

function mockRegistry(hosts: HostEntry[]) {
  return (): HostRegistryLoadResult => ({ ok: true, registry: { hosts } });
}

function remoteDeps(client: DaemonClient, hosts: HostEntry[]): StatusDeps & RemoteHostDeps {
  return {
    lifecycleDeps: asLifecycleDeps({}),
    clientFactory: () => client,
    hostRegistryLoader: mockRegistry(hosts),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origStdout = process.stdout.write.bind(process.stdout);
  const origStderr = process.stderr.write.bind(process.stderr);
  const origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { stdout.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { stderr.push(args.map(String).join(" ")); };
  process.stdout.write = ((c: unknown) => { stdout.push(String(c)); return true; });
  process.stderr.write = ((c: unknown) => { stderr.push(String(c)); return true; });
  try { await fn(); } catch { /* expected */ }
  const exitCode = process.exitCode;
  console.log = origLog;
  console.error = origErr;
  process.stdout.write = origStdout;
  process.stderr.write = origStderr;
  process.exitCode = origExit;
  return { stdout, stderr, exitCode };
}

afterEach(() => { vi.unstubAllEnvs(); });

it("keeps configured host URL userinfo out of remote operation failures", async () => {
  const raw = "https://alice:synthetic-secret@host.invalid:7433";
  const client = asDaemonClient({ get: () => Promise.reject(new Error(`failed at ${raw}/api/ps`)) });
  const result = await runRemoteHttpOp("edge", "GET", "/api/ps", undefined,
    remoteDeps(client, [{ id: "edge", transport: "http", url: raw }]), {});
  expect(result.ok).toBe(false);
  expect(result.error).toContain("host.invalid:7433");
  expect(result.error).not.toContain("synthetic-secret");
});

it("scrubs an opaque URL echoed by a remote operation after registry validation", async () => {
  const raw = "alice:synthetic-secret-bzttc@host.invalid";
  const loaded = validateHostRegistry({ hosts: [{ id: "edge", transport: "http", url: raw }] }, "test.yaml");
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const client = asDaemonClient({ get: () => Promise.reject(new Error(`failed at ${raw}/api/ps`)) });
  const result = await runRemoteHttpOp("edge", "GET", "/api/ps", undefined,
    remoteDeps(client, loaded.registry.hosts), {});
  expect(result).toMatchObject({ ok: false, error: "failed at [redacted host URL]/api/ps" });
});

describe("rig up --host HTTP", () => {
  it("sends correct body shape with no Authorization (workspaces-06u5) and the long-running timeout", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({ "/api/up": { status: 200, data: { ok: true, rigId: "r1" } } });
    const { upCommand } = await import("../src/commands/up.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "my-rig.yaml", "--host", "host-b", "--yes", "--cwd", "/work", "--json"]);
    });
    const postCalls = client._calls.filter((c) => c.method === "POST" && c.path === "/api/up");
    expect(postCalls.length).toBe(1);
    const postCall = must(postCalls[0], "POST /api/up call");
    expect(postCall.body).toMatchObject({ sourceRef: "my-rig.yaml", autoApprove: true, cwdOverride: "/work" });
    expect(postCall.headers?.["Authorization"]).toBeUndefined(); // workspaces-06u5: the stubbed HOST_B_TOKEN is never sent
    expect(postCall.timeoutMs).toBe(120_000);
  });

  it("sends all body fields including plan/targetRoot/existing/freshLogicalIds", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({ "/api/up": { status: 200, data: { ok: true } } });
    const { upCommand } = await import("../src/commands/up.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "spec.yaml", "--host", "host-b", "--plan", "--target", "/tgt", "--existing", "--fresh", "dev.impl", "dev.qa", "--yes", "--cwd", "/w", "--json"]);
    });
    const body = client._calls.find((c) => c.path === "/api/up")?.body as Record<string, unknown>;
    expect(body["sourceRef"]).toBe("spec.yaml");
    expect(body["plan"]).toBe(true);
    expect(body["autoApprove"]).toBe(true);
    expect(body["cwdOverride"]).toBe("/w");
    expect(body["targetRoot"]).toBe("/tgt");
    expect(body["existing"]).toBe(true);
    expect(body["freshLogicalIds"]).toEqual(["dev.impl", "dev.qa"]);
  });

  it("no token anywhere (workspaces-06u5): the request still goes out, with no Authorization", async () => {
    const client = mockClient({});
    const { upCommand } = await import("../src/commands/up.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(upCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "up", "spec.yaml", "--host", "host-b", "--json"]);
    });
    void exitCode; // the mock answers no path, so the exit status says nothing about the bearer
    expect(client._calls.length).toBeGreaterThan(0);
    for (const call of client._calls) expect(call.headers?.["Authorization"]).toBeUndefined();
  });
});

describe("rig down --host HTTP", () => {
  it("resolves rig name via remote /api/ps then posts resolved id", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/ps?includeArchived=true": { status: 200, data: [{ rigId: "rig-abc", name: "my-rig" }] },
      "/api/down": { status: 200, data: { ok: true } },
    });
    const { downCommand } = await import("../src/commands/down.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(downCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "down", "my-rig", "--host", "host-b", "--json"]);
    });
    const downCalls = client._calls.filter((c) => c.method === "POST" && c.path === "/api/down");
    expect(downCalls.length).toBe(1);
    const downCall = must(downCalls[0], "POST /api/down call");
    expect(downCall.body).toMatchObject({ rigId: "rig-abc" });
    expect(downCall.headers?.["Authorization"]).toBeUndefined(); // workspaces-06u5: the stubbed HOST_B_TOKEN is never sent
  });

  it("ambiguous name exits nonzero with no /api/down request", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/ps?includeArchived=true": { status: 200, data: [
        { rigId: "r1", name: "dup" },
        { rigId: "r2", name: "dup" },
      ] },
    });
    const { downCommand } = await import("../src/commands/down.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(downCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "down", "dup", "--host", "host-b", "--json"]);
    });
    const downCalls = client._calls.filter((c) => c.path === "/api/down");
    expect(downCalls.length).toBe(0);
    expect(exitCode).toBe(1);
  });

  it("exact id match takes precedence over same-named rig", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/ps?includeArchived=true": { status: 200, data: [
        { rigId: "rig-abc", name: "my-rig" },
        { rigId: "my-rig", name: "other-name" },
      ] },
      "/api/down": { status: 200, data: { ok: true } },
    });
    const { downCommand } = await import("../src/commands/down.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(downCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "down", "my-rig", "--host", "host-b", "--json"]);
    });
    const downCalls = client._calls.filter((c) => c.path === "/api/down");
    expect(downCalls.length).toBe(1);
    expect(must(downCalls[0], "POST /api/down call").body).toMatchObject({ rigId: "my-rig" });
  });

  it("no token anywhere (workspaces-06u5): the remote read still goes out, with no Authorization", async () => {
    const client = mockClient({});
    const { downCommand } = await import("../src/commands/down.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(downCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "down", "some-rig", "--host", "host-b", "--json"]);
    });
    void exitCode; // the mock answers no path, so the exit status says nothing about the bearer
    expect(client._calls.length).toBeGreaterThan(0);
    for (const call of client._calls) expect(call.headers?.["Authorization"]).toBeUndefined();
  });
});

describe("rig whoami --host HTTP", () => {
  it("returns remote identity from /api/info + /api/ps with no Authorization (workspaces-06u5)", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/info": { status: 200, data: { installRoot: "/opt/openrig" } },
      "/api/ps": { status: 200, data: [{ rigId: "r1", name: "my-rig" }] },
    });
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand({
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://remote:7433" },
      ]),
    }));
    const { stdout } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "whoami", "--host", "host-b", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { host: string; installRoot: string; rigs: unknown[] };
    expect(parsed.host).toBe("host-b");
    expect(parsed.installRoot).toBe("/opt/openrig");
    expect(parsed.rigs).toEqual([{ id: "r1", name: "my-rig" }]);
    const infoCall = must(client._calls.find((c) => c.path === "/api/info"), "GET /api/info call");
    expect(infoCall.headers?.["Authorization"]).toBeUndefined(); // workspaces-06u5: the stubbed HOST_B_TOKEN is never sent
  });

  it("non-2xx /api/info fails without fake identity", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/info": { status: 401, data: { error: "unauthorized" } },
    });
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand({
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://remote:7433" },
      ]),
    }));
    const { stdout, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "whoami", "--host", "host-b", "--json"]);
    });
    expect(exitCode).toBe(1);
    const output = stdout.join("");
    expect(output).not.toContain("installRoot");
  });

  it("non-2xx /api/ps fails without fake identity", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/info": { status: 200, data: { installRoot: "/opt/openrig" } },
      "/api/ps": { status: 500, data: { error: "internal" } },
    });
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand({
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://remote:7433" },
      ]),
    }));
    const { stdout, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "whoami", "--host", "host-b", "--json"]);
    });
    expect(exitCode).toBe(1);
    const output = stdout.join("");
    expect(output).not.toContain("rigs");
  });
});

describe("rig whoami --all-hosts fan-out", () => {
  it.each(["whoami", "ps"] as const)("scrubs an opaque URL in %s single and fan-out failures", async (verb) => {
    const raw = "alice:synthetic-secret-bzttc@host.invalid";
    const loaded = validateHostRegistry({ hosts: [{ id: "edge", transport: "http", url: raw }] }, "test.yaml");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const client = asDaemonClient({ get: () => Promise.reject(new Error(`failed at ${raw}/api/ps`)) });
    const command = verb === "whoami"
      ? (await import("../src/commands/whoami.js")).whoamiCommand
      : (await import("../src/commands/ps.js")).psCommand;
    for (const flag of ["--host", "--all-hosts"] as const) {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(command(remoteDeps(client, loaded.registry.hosts)));
      const args = flag === "--host" ? [flag, "edge"] : [flag];
      const output = await captureLogs(async () => { await prog.parseAsync(["node", "rig", verb, ...args, "--json"]); });
      const text = output.stdout.join("\n") + output.stderr.join("\n");
      expect(text).toContain("[redacted host URL]");
      expect(text).not.toContain("synthetic-secret-bzttc");
    }
  });
  it.each(["whoami", "ps"] as const)("keeps URL userinfo out of %s single and fan-out transport failures", async (verb) => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433";
    const client = asDaemonClient({
      get: () => Promise.reject(new Error(`failed at ${raw}/api/ps`)),
    });
    const command = verb === "whoami"
      ? (await import("../src/commands/whoami.js")).whoamiCommand
      : (await import("../src/commands/ps.js")).psCommand;
    for (const flag of ["--host", "--all-hosts"] as const) {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(command(remoteDeps(client, [{ id: "edge", transport: "http", url: raw }])));
      const args = flag === "--host" ? [flag, "edge"] : [flag];
      const output = await captureLogs(async () => { await prog.parseAsync(["node", "rig", verb, ...args, "--json"]); });
      const text = output.stdout.join("\n") + output.stderr.join("\n");
      expect(text).toContain("host.invalid:7433");
      expect(text).not.toContain("synthetic-secret");
    }
  });

  it("keeps URL userinfo out of the ps human host banner", async () => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433";
    const client = mockClient({ "/api/ps": { status: 200, data: [] } });
    const { psCommand } = await import("../src/commands/ps.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(psCommand(remoteDeps(client, [{ id: "edge", transport: "http", url: raw }])));
    const output = await captureLogs(async () => { await prog.parseAsync(["node", "rig", "ps", "--host", "edge"]); });
    expect(output.stdout.join("\n")).toContain("host.invalid:7433");
    expect(output.stdout.join("\n")).not.toContain("synthetic-secret");
  });

  it.each(["--host", "--all-hosts"] as const)("keeps registry URL userinfo out of whoami %s output", async (flag) => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433";
    const client = mockClient({
      "/api/info": { status: 200, data: { installRoot: "/opt/openrig" } },
      "/api/ps": { status: 200, data: [] },
    });
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    for (const json of [false, true]) {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(whoamiCommand(remoteDeps(client, [{ id: "edge", transport: "http", url: raw }])));
      const args = flag === "--host" ? [flag, "edge"] : [flag];
      const output = await captureLogs(async () => { await prog.parseAsync(["node", "rig", "whoami", ...args, ...(json ? ["--json"] : [])]); });
      expect(output.stdout.join("\n") + output.stderr.join("\n")).not.toContain("synthetic-secret");
      expect(output.stdout.join("\n")).toContain("host.invalid:7433");
    }
  });

  it("returns per-host identity envelope with partial failure", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/info": { status: 200, data: { installRoot: "/opt/openrig" } },
      "/api/ps": { status: 200, data: [{ rigId: "r1", name: "my-rig" }] },
    });
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand({
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "host-a", transport: "http", url: "http://a:7433" },
        { id: "host-b", transport: "http", url: "http://b:7433" },
      ]),
    }));
    const { stdout } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "whoami", "--all-hosts", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { hosts: { ok: boolean; identity: { installRoot: string } }[] };
    expect(parsed.hosts).toBeDefined();
    expect(parsed.hosts.length).toBe(2);
    const firstHost = must(parsed.hosts[0], "first host entry");
    expect(firstHost.ok).toBe(true);
    expect(firstHost.identity.installRoot).toBe("/opt/openrig");
  });

  it("ssh-only host in --hosts gets failure entry", async () => {
    vi.stubEnv("TOK", "tok");
    const client = mockClient({
      "/api/info": { status: 200, data: { installRoot: "/opt" } },
      "/api/ps": { status: 200, data: [] },
    });
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand({
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([
        { id: "ssh-host", transport: "ssh", target: "vm.local" },
        { id: "http-host", transport: "http", url: "http://x" },
      ]),
    }));
    const { stdout } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "whoami", "--hosts", "ssh-host", "--json"]);
    });
    const parsed = JSON.parse(stdout.join("")) as { hosts?: { host: string; ok: boolean }[] };
    const ssh = must(parsed.hosts?.find((h) => h.host === "ssh-host"), "ssh-host entry");
    expect(ssh.ok).toBe(false);
  });

  it("unknown --hosts id returns error", async () => {
    const { whoamiCommand } = await import("../src/commands/whoami.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand({
      lifecycleDeps: asLifecycleDeps({}),
      clientFactory: () => mockClient({}),
      hostRegistryLoader: mockRegistry([
        { id: "host-b", transport: "http", url: "http://x" },
      ]),
    }));
    const { stderr, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "whoami", "--hosts", "typo", "--json"]);
    });
    expect(stderr.some((s) => s.includes("unknown host ids"))).toBe(true);
    expect(exitCode).toBe(1);
  });
});

describe("rig launch --host HTTP", () => {
  it("single-node launch sends correct API path with no Authorization (workspaces-06u5)", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/rigs/rig-1/nodes/dev.impl/launch": { status: 200, data: { ok: true, sessionName: "dev-impl@rig" } },
    });
    const { launchCommand } = await import("../src/commands/launch.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(launchCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "dev.impl", "--host", "host-b", "--json"]);
    });
    const launchCalls = client._calls.filter((c) => c.path.includes("/launch"));
    expect(launchCalls.length).toBe(1);
    const launchCall = must(launchCalls[0], "launch call");
    expect(launchCall.path).toBe("/api/rigs/rig-1/nodes/dev.impl/launch");
    expect(launchCall.headers?.["Authorization"]).toBeUndefined(); // workspaces-06u5: the stubbed HOST_B_TOKEN is never sent
  });

  it("single-node launch with --hold-reason refuses before remote mutation", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/rigs/rig-1/nodes/dev.impl/launch": { status: 200, data: { ok: true } },
    });
    const { launchCommand } = await import("../src/commands/launch.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(launchCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    const output = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "dev.impl", "--host", "host-b", "--hold-reason", "audit test", "--json"]);
    });
    const launchCalls = client._calls.filter((c) => c.path.includes("/launch"));
    expect(launchCalls).toHaveLength(0);
    expect(output.stderr.join("\n")).toContain("single-seat launch never changes non-targets");
    expect(output.exitCode).toBe(1);
  });

  it("subset launch sends launch-subset with seats", async () => {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient({
      "/api/rigs/rig-1/nodes/launch-subset": { status: 200, data: { ok: true } },
    });
    const { launchCommand } = await import("../src/commands/launch.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(launchCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "--seats", "dev.impl,dev.qa", "--host", "host-b", "--json"]);
    });
    const subsetCalls = client._calls.filter((c) => c.path.includes("launch-subset"));
    expect(subsetCalls.length).toBe(1);
    expect(must(subsetCalls[0], "launch-subset call").body).toMatchObject({ seats: ["dev.impl", "dev.qa"] });
  });

  function remoteLaunch(responses: Record<string, { status: number; data: unknown }>) {
    vi.stubEnv("HOST_B_TOKEN", "remote-tok");
    const client = mockClient(responses);
    return import("../src/commands/launch.js").then(({ launchCommand }) => {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(launchCommand(remoteDeps(client, [
        { id: "host-b", transport: "http", url: "http://remote:7433" },
      ])));
      return { prog, client };
    });
  }
  const SUBSET = "/api/rigs/rig-1/nodes/launch-subset";
  const VERSION = "/api/health-summary/version";
  const HEALTH = "/healthz";

  it.each([
    ["an older stamped remote daemon", { [HEALTH]: { status: 200, data: { status: "ok", semver: "0.5.8" } } }],
    ["an older unstamped remote daemon", { [HEALTH]: { status: 200, data: { status: "ok" } }, [VERSION]: { status: 200, data: { version: "0.5.8" } } }],
    ["an unstamped remote daemon whose version route says unknown", { [HEALTH]: { status: 200, data: { status: "ok" } }, [VERSION]: { status: 200, data: { version: "unknown" } } }],
    ["a remote daemon that reports no version", {}],
  ])("--plan refuses %s before posting", async (_label, responses) => {
    const { prog, client } = await remoteLaunch(responses);
    const { stdout, stderr, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "--seats", "dev.impl", "--plan", "--host", "host-b", "--json"]);
    });
    expect(client._calls.every((c) => c.method === "GET")).toBe(true);
    expect(must(client._calls[0], "first health call").path).toBe(HEALTH);
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("0.5.9 or later");
    expect(stdout).toEqual([]);
  });

  it("--plan on a stamped remote daemon reads /healthz, then prints the plan, even when its version route says unknown", async () => {
    const plan = { ok: true, planOnly: true, nonTargetEffects: { mode: "unchanged", reason: null, affected: [] } };
    const { prog, client } = await remoteLaunch({
      [HEALTH]: { status: 200, data: { status: "ok", semver: "0.6.4-rc.1" } },
      [VERSION]: { status: 200, data: { version: "unknown" } },
      [SUBSET]: { status: 200, data: plan },
    });
    const { stdout, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "--seats", "dev.impl", "--plan", "--host", "host-b", "--json"]);
    });
    expect(client._calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${HEALTH}`, `POST ${SUBSET}`]);
    expect(must(client._calls[1], "POST launch-subset call").body).toMatchObject({ seats: ["dev.impl"], plan: true });
    expect(exitCode).toBeUndefined();
    expect(JSON.parse(stdout.join(""))).toMatchObject({ ok: true, data: { planOnly: true } });
  });

  it.each([[["--json"]], [[]]])("--plan on a remote daemon that answers without planOnly exits non-zero (%j)", async (extra) => {
    const { prog } = await remoteLaunch({
      [HEALTH]: { status: 200, data: { status: "ok", semver: "0.6.8" } },
      [SUBSET]: { status: 201, data: { ok: true, launched: [{ nodeId: "n1", logicalId: "dev.impl", status: "fresh" }] } },
    });
    const { stderr, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "--seats", "dev.impl", "--plan", "--host", "host-b", ...extra]);
    });
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("did not return a plan");
  });

  it("--plan on a remote daemon that answers 409 without planOnly says it may have acted", async () => {
    const { prog } = await remoteLaunch({
      [HEALTH]: { status: 200, data: { status: "ok", semver: "0.6.8" } },
      [SUBSET]: { status: 409, data: { ok: false, launched: [{ nodeId: "n1", logicalId: "dev.impl", status: "attention_required" }] } },
    });
    const { stderr, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "--seats", "dev.impl", "--plan", "--host", "host-b"]);
    });
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("did not return a plan");
    expect(stderr.join("\n")).toContain("rig ps --host host-b --nodes -A");
  });

  it("--plan on a remote daemon that refuses an unmatched seat keeps its own error, not may-have-acted", async () => {
    const { prog } = await remoteLaunch({
      [HEALTH]: { status: 200, data: { status: "ok", semver: "0.6.8" } },
      [SUBSET]: { status: 404, data: { ok: false, code: "no_matching_nodes", error: "no seats match dev.typo" } },
    });
    const { stderr, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "--seats", "dev.typo", "--plan", "--host", "host-b"]);
    });
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).not.toContain("may have acted");
    expect(stderr.join("\n")).toContain("Error on host host-b");
  });

  it("single nodeRef launch with --plan sends launch-subset with single seat array on remote host (#887)", async () => {
    const plan = { ok: true, planOnly: true, nonTargetEffects: { mode: "unchanged", reason: null, affected: [] } };
    const { prog, client } = await remoteLaunch({
      [HEALTH]: { status: 200, data: { status: "ok", semver: "0.6.8" } },
      [SUBSET]: { status: 200, data: plan },
    });
    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "dev.impl", "--host", "host-b", "--plan", "--json"]);
    });
    const subsetCalls = client._calls.filter((c) => c.path.includes("launch-subset"));
    expect(subsetCalls.length).toBe(1);
    expect(must(subsetCalls[0], "launch-subset call").body).toMatchObject({ seats: ["dev.impl"], plan: true, nonTargetMode: "unchanged" });
    expect(exitCode).toBeUndefined();
  });

  it("single nodeRef launch with --plan exits non-zero on remote host when daemon answers detach_and_hold (#887)", async () => {
    const plan = { ok: true, planOnly: true, nonTargetEffects: { mode: "detach_and_hold", reason: "excluded_from_subset", affected: [] } };
    const { prog } = await remoteLaunch({
      [HEALTH]: { status: 200, data: { status: "ok", semver: "0.6.8" } },
      [SUBSET]: { status: 200, data: plan },
    });
    const { stderr, stdout, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "dev.impl", "--host", "host-b", "--plan"]);
    });
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("this daemon can't preview a single-seat launch; upgrade or restart it, or preview the subset with --seats <seat>");
    expect(stdout.join("\n")).not.toContain("Plan only");
  });

  it("no token anywhere (workspaces-06u5): the launch request still goes out, with no Authorization", async () => {
    const client = mockClient({});
    const { launchCommand } = await import("../src/commands/launch.js");
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(launchCommand(remoteDeps(client, [
      { id: "host-b", transport: "http", url: "http://remote:7433" },
    ])));
    const { exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "launch", "rig-1", "dev.impl", "--host", "host-b", "--json"]);
    });
    void exitCode; // the mock answers no path, so the exit status says nothing about the bearer
    expect(client._calls.length).toBeGreaterThan(0);
    for (const call of client._calls) expect(call.headers?.["Authorization"]).toBeUndefined();
  });
});

describe("SSH fallback", () => {
  it("cross-host-executor rejects non-ssh transport with honest error", async () => {
    const { runCrossHostCommand } = await import("../src/cross-host-executor.js");
    const result = await runCrossHostCommand(
      { id: "http-host", transport: "http", url: "http://x" },
      ["rig", "ps"],
    );
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe("ssh-unreachable");
  });

  it("SSH host entry still works through the executor", async () => {
    const { runCrossHostCommand } = await import("../src/cross-host-executor.js");
    const result = await runCrossHostCommand(
      { id: "ssh-host", transport: "ssh", target: "nonexistent.local" },
      ["rig", "ps"],
      { connectTimeoutSeconds: 1, spawn: () => {
        const proc = new ChildProcess();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdin = new PassThrough();
        proc.stdout = stdout;
        proc.stderr = stderr;
        proc.stdin = stdin;
        setTimeout(() => {
          stderr.emit("data", Buffer.from("ssh: Could not resolve hostname"));
          proc.emit("close", 255);
        }, 10);
        return proc;
      } },
    );
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe("ssh-unreachable");
  });
});

describe("runRemoteHttpOp — anonymous (URL-only) host omits Authorization", () => {
  it("URL-only http host: request carries NO Authorization header; still succeeds", async () => {
    const client = mockClient({ "/api/ps": { status: 200, data: [] } });
    const res = await runRemoteHttpOp("anon-b", "GET", "/api/ps", undefined, {
      clientFactory: () => client,
      hostRegistryLoader: mockRegistry([{ id: "anon-b", transport: "http", url: "http://anon-b:7433" }]),
    }, {});
    expect(res.ok).toBe(true);
    const call = must(client._calls.find((c) => c.path === "/api/ps"), "GET /api/ps call");
    expect(call.headers && "Authorization" in call.headers).toBeFalsy();
  });

  // workspaces-06u5 (Jim, 2026-12-03: "no tokens"): there is no configured bearer any more. A token sitting in the environment
  // (the old pointer's variable, or the operator bearer) is never read and never sent, and the request still goes out.
  it("a token in the environment is never sent: no Authorization, and the request goes out", async () => {
    vi.stubEnv("ANON_CFG_TOKEN", "tok-xyz");
    vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "tok-operator");
    try {
      const client = mockClient({ "/api/ps": { status: 200, data: [] } });
      const res = await runRemoteHttpOp("cfg-b", "GET", "/api/ps", undefined, {
        clientFactory: () => client,
        hostRegistryLoader: mockRegistry([{ id: "cfg-b", transport: "http", url: "http://cfg-b:7433" }]),
      }, {});
      expect(res.ok).toBe(true);
      const call = must(client._calls.find((c) => c.path === "/api/ps"), "GET /api/ps call");
      expect(JSON.stringify(call.headers ?? {})).not.toMatch(/authorization|tok-xyz|tok-operator/i);
    } finally { vi.unstubAllEnvs(); }
  });
});

// OPR.0.3.4.11 — CLI rig launch --seats tests.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { launchCommand } from "../src/commands/launch.js";
import { DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkTemp } from "./helpers/temp-roots.js";
import { must } from "./helpers/must.js";

function mockClient(responses: Record<string, { status: number; data: unknown }>) {
  return {
    post: vi.fn<(url: string, body?: unknown) => Promise<{ status: number; data: unknown }>>((url) => {
      for (const [pattern, resp] of Object.entries(responses)) {
        if (url.includes(pattern)) return Promise.resolve(resp);
      }
      return Promise.resolve({ status: 404, data: { ok: false, error: "not found" } });
    }),
    get: vi.fn<(path: string) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(({ status: 200, data: {} }))),
  };
}

function makeDeps(clientResponses: Record<string, { status: number; data: unknown }>) {
  const client = mockClient(clientResponses);
  return {
    lifecycleDeps: { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
      spawn: vi.fn(),
      fetch: vi.fn(() => Promise.resolve(({ ok: true }))),
      kill: vi.fn(() => true),
      readFile: vi.fn(() => JSON.stringify({ pid: 1, port: 3000, db: "t.sqlite", startedAt: new Date().toISOString() })),
      writeFile: vi.fn(),
      removeFile: vi.fn(),
      exists: vi.fn(() => true),
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 1),
      isProcessAlive: vi.fn(() => true),
    },
    clientFactory: () => asDaemonClient(client),
    _client: client,
  };
}

describe("rig launch --seats", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
    // OPR.0.4.3.28 — non-blocking launch warnings print via console.warn (stderr).
    vi.spyOn(console, "warn").mockImplementation((...args) => { errors.push(args.join(" ")); });
    process.exitCode = undefined;
  });

  it.each([
    ["single seat", ["dev.driver"], "dev.driver/launch"],
    ["seat subset", ["--seats", "dev.driver"], "launch-subset"],
  ])("%s launch prints daemon refusal guidance", async (_label, args, route) => {
    const deps = makeDeps({ [route]: { status: 403, data: { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", ...args]);
    expect(errors.join("\n")).toContain("Connect to the trusted tailnet first");
    expect(process.exitCode).toBe(1);
  });

  it("a refused plan version read prints daemon guidance", async () => {
    const deps = makeDeps({});
    deps._client.get.mockResolvedValue({ status: 403, data: { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);
    expect(errors.join("\n")).toContain("Connect to the trusted tailnet first");
    expect(process.exitCode).toBe(1);
    expect(deps._client.post).not.toHaveBeenCalled();
  });

  it("remote launch prints daemon refusal guidance", async () => {
    const base = makeDeps({ "dev.driver/launch": { status: 403, data: { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" } } });
    const deps = { ...base, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: "http://h1.invalid:7433" }] } }) };
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.driver", "--host", "h1"]);
    expect(errors.join("\n")).toContain("Connect to the trusted tailnet first");
    expect(process.exitCode).toBe(1);
  });

  it("a refused remote plan version read prints daemon guidance", async () => {
    const base = makeDeps({});
    base._client.get.mockResolvedValue({ status: 403, data: { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" } });
    const deps = { ...base, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: "http://h1.invalid:7433" }] } }) };
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan", "--host", "h1"]);
    expect(errors.join("\n")).toContain("Connect to the trusted tailnet first");
    expect(process.exitCode).toBe(1);
    expect(base._client.post).not.toHaveBeenCalled();
  });

  it.each([false, true])("a refused plan version read returns guidance in JSON (remote=%s)", async remote => {
    const base = makeDeps({});
    base._client.get.mockResolvedValue({ status: 403, data: { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" } });
    const deps = { ...base, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: "http://h1.invalid:7433" }] } }) };
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan", "--json", ...(remote ? ["--host", "h1"] : [])]);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({ what_to_do: "Connect to the trusted tailnet first" });
    expect(process.exitCode).toBe(1);
    expect(base._client.post).not.toHaveBeenCalled();
  });

  it.each([
    ["single", ["dev.driver"], "dev.driver/launch", false],
    ["subset", ["--seats", "dev.driver"], "launch-subset", false],
    ["remote", ["dev.driver", "--host", "h1"], "dev.driver/launch", true],
  ])("%s launch preserves refusal guidance in JSON", async (_label, args, route, remote) => {
    const base = makeDeps({ [route]: { status: 403, data: { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" } } });
    const deps = { ...base, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: "http://h1.invalid:7433" }] } }) };
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", ...args, "--json"]);
    expect(JSON.parse(logs.join("\n"))).toMatchObject(remote ? { data: { what_to_do: "Connect to the trusted tailnet first" } } : { what_to_do: "Connect to the trusted tailnet first" });
    expect(process.exitCode).toBe(1);
  });

  it("posts to launch-subset with seats array and holdReason", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [
            { nodeId: "n1", logicalId: "dev.driver", status: "fresh" },
            { nodeId: "n2", logicalId: "dev.guard", status: "fresh" },
          ],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,dev.guard", "--hold-reason", "codex auth expired"]);

    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver", "dev.guard"], holdReason: "codex auth expired" },
      { timeoutMs: 120_000 }, // workspaces-z79g: a launch waits for its restore
    );
    expect(logs.some((l) => l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("dev.guard"))).toBe(true);
  });

  it("posts an explicit original member retry to the existing single-node route", async () => {
    const directory = mkTemp(join(tmpdir(), "first-start-cli-"));
    const fragment = join(directory, "member.yaml");
    writeFileSync(fragment, "member:\n  id: pi\n  runtime: pi\n  agent_ref: local:agent\n  profile: default\n  cwd: /project\n");
    const deps = makeDeps({ "dev.pi/launch": { status: 201, data: { ok: true, nodeId: "same-node", logicalId: "dev.pi", status: "launched" } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--retry-startup-from", fragment, "--rig-root", directory]);
    expect(deps._client.post).toHaveBeenCalledWith("/api/rigs/rig-1/nodes/dev.pi/launch", {
      retryStartupFrom: { member: { id: "pi", runtime: "pi", agent_ref: "local:agent", profile: "default", cwd: "/project" }, rigRoot: directory },
    }, { timeoutMs: 120_000 }); // workspaces-z79g: a launch waits for its restore
    expect(logs.join("\n")).toContain("Launched node dev.pi");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([["--snapshot-id", "s"], ["--seats", "dev.pi"], ["--plan"], ["--hold-reason", "reason"]])("refuses ambiguous retry options %j before a request", async (...extra) => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--retry-startup-from", "/absent", "--rig-root", "/project", ...extra]);
    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("keeps retry refusal nonzero and does not claim launch", async () => {
    const directory = mkTemp(join(tmpdir(), "first-start-cli-"));
    const fragment = join(directory, "member.json");
    writeFileSync(fragment, JSON.stringify({ id: "pi" }));
    const deps = makeDeps({ "dev.pi/launch": { status: 409, data: { ok: false, code: "first_start_retry_refused", message: "Seat is still bound" } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.pi", "--retry-startup-from", fragment, "--rig-root", directory]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Seat is still bound");
    expect(logs.join("\n")).not.toContain("Launched");
  });

  it("passes --plan through and renders non-target effects without claiming launch", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: {
            mode: "detach_and_hold",
            reason: "operator hold",
            affected: [{ logicalId: "dev.guard", reason: "operator hold" }],
          },
        },
      },
    });

    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "--seats", "dev.driver", "--hold-reason", "operator hold", "--plan",
    ]);

    expect(deps._client.get).toHaveBeenCalledWith("/api/health-summary/version");
    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver"], holdReason: "operator hold", plan: true },
    );
    expect(logs.join("\n")).toContain("Plan only; no changes made.");
    expect(logs.join("\n")).toContain("dev.guard: operator hold");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ["an older daemon", { status: 200, data: { version: "0.5.8" } }],
    ["a daemon without the version route", { status: 404, data: { error: "not found" } }],
    ["a daemon reporting an unknown version", { status: 200, data: { version: "unknown" } }],
  ])("refuses --plan against %s before sending anything", async (_label, versionAnswer) => {
    const deps = makeDeps({ "launch-subset": { status: 201, data: { ok: true, launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }] } } });
    deps._client.get.mockResolvedValue(versionAnswer);

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan", "--json"]);

    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("0.5.9 or later");
    expect(logs).toEqual([]);
  });

  it("allows --plan on a packaged daemon whose stamp is on /healthz while its version route says unknown", async () => {
    // Packaged 0.5.9 to 0.6.5 answer "unknown" on /api/health-summary/version; /healthz carries the semver.
    const deps = makeDeps({ "launch-subset": { status: 200, data: { ok: true, planOnly: true, nonTargetEffects: { mode: "unchanged", reason: null, affected: [] } } } });
    deps._client.get.mockImplementation((path: string) => Promise.resolve(path === "/healthz"
      ? { status: 200, data: { status: "ok", semver: "0.6.4-rc.1" } }
      : { status: 200, data: { version: "unknown" } }));

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);

    expect(deps._client.post).toHaveBeenCalledOnce();
    expect(logs.join("\n")).toContain("Plan only; no changes made.");
    expect(process.exitCode).toBeUndefined();
  });

  it("names the version-read failure when it refuses --plan locally", async () => {
    const deps = makeDeps({});
    deps._client.get.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:7433"));

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);

    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("(version read: connect ECONNREFUSED 127.0.0.1:7433)");
  });

  it("warns that the daemon may have acted when a --plan request gets a 409 launch answer", async () => {
    const deps = makeDeps({ "launch-subset": { status: 409, data: { ok: false, launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "attention_required" }] } } });
    deps._client.get.mockResolvedValue({ status: 200, data: { status: "ok", semver: "0.6.8" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan"]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("did not return a plan");
  });

  it("keeps a plan error's own message when the answer shows no action (unmatched seat)", async () => {
    const deps = makeDeps({ "launch-subset": { status: 404, data: { ok: false, code: "no_matching_nodes", error: "no seats match dev.typo" } } });
    deps._client.get.mockResolvedValue({ status: 200, data: { status: "ok", semver: "0.6.8" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.typo", "--plan"]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("no seats match dev.typo");
    expect(errors.join("\n")).not.toContain("may have acted");
  });

  it.each([[["--json"]], [[]]])("exits non-zero when a --plan answer has no planOnly (%j)", async (extra) => {
    // A daemon that reports a new version but launches anyway: the answer must not read as a plan.
    const launched = { ok: true, launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }], held: [], alreadyRunning: [] };
    const deps = makeDeps({ "launch-subset": { status: 201, data: launched } });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver", "--plan", ...extra]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("did not return a plan");
    expect(logs.join("\n")).not.toContain("Launched");
    expect(logs.join("\n")).not.toContain("Plan only");
  });

  it("passes --plan through on single-target nodeRef form and renders plan without claiming launch (#887)", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: {
            mode: "unchanged",
            reason: null,
            affected: [],
          },
        },
      },
    });

    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--plan",
    ]);

    expect(deps._client.get).toHaveBeenCalledWith("/api/health-summary/version");
    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver"], plan: true, nonTargetMode: "unchanged" },
    );
    expect(logs.join("\n")).toContain("Plan only; no changes made.");
    expect(logs.join("\n")).toContain("Non-target effect: unchanged");
    expect(process.exitCode).toBeUndefined();
  });

  it("refuses --hold-reason with single-target --plan form (#887)", async () => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--plan", "--hold-reason", "hold other seats",
    ]);
    expect(errors.join("\n")).toContain("single-seat launch never changes non-targets");
    expect(process.exitCode).toBe(1);
  });

  it("allows --hold-reason when --seats is specified with --plan (#887)", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: { mode: "detach_and_hold", reason: "hold other seats", affected: [] },
        },
      },
    });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--seats", "dev.driver,dev.guard", "--plan", "--hold-reason", "hold other seats",
    ]);

    expect(errors.join("\n")).not.toContain("single-seat launch never changes non-targets");
    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/launch-subset",
      { seats: ["dev.driver", "dev.guard"], plan: true, holdReason: "hold other seats" },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[["--json"]], [[]]])("exits non-zero when a single-seat --plan answer has mode detach_and_hold instead of unchanged (%j) (#887)", async (extra) => {
    const deps = makeDeps({
      "launch-subset": {
        status: 200,
        data: {
          ok: true,
          planOnly: true,
          snapshotSelection: { snapshotId: "snap-1", mode: "automatic" },
          nonTargetEffects: {
            mode: "detach_and_hold",
            reason: "excluded_from_subset",
            affected: [{ logicalId: "dev.guard", reason: "excluded_from_subset" }],
          },
        },
      },
    });
    deps._client.get.mockResolvedValue({ status: 200, data: { version: "0.6.8" } });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--plan", ...extra,
    ]);

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("this daemon can't preview a single-seat launch; upgrade or restart it, or preview the subset with --seats <seat>");
    expect(logs.join("\n")).not.toContain("Plan only; no changes made.");
    expect(logs.join("\n")).not.toContain("Non-target effect: detach_and_hold");
  });

  it("refuses empty filtered --seats with --plan without sending requests (#887)", async () => {
    const deps = makeDeps({});
    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--seats", ",,,", "--plan",
    ]);
    expect(errors.join("\n")).toContain("--seats requires a non-empty comma-separated list of seat IDs");
    expect(deps._client.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("allows empty --seats without --plan and falls through to single-seat launch (#887)", async () => {
    const deps = makeDeps({
      "dev.driver/launch": {
        status: 200,
        data: { ok: true, logicalId: "dev.driver", nodeId: "n1", alreadyRunning: [] },
      },
    });

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--seats", ",,,",
    ]);

    expect(deps._client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/nodes/dev.driver/launch",
      {},
      { timeoutMs: 120_000 }, // workspaces-z79g: a launch waits for its restore
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("reports held and failedTargets honestly in human output", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [{ nodeId: "n2", logicalId: "dev.guard", reason: "codex auth expired" }],
          alreadyRunning: [],
          failedTargets: [{ nodeId: "n3", logicalId: "dev.reviewer", reason: "tmux_probe_error" }],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,dev.guard,dev.reviewer"]);

    expect(logs.some((l) => l.includes("Launched") && l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("Held") && l.includes("dev.guard") && l.includes("codex auth expired"))).toBe(true);
    expect(errors.some((l) => l.includes("Failed") && l.includes("dev.reviewer"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("FR-7: a --seats awaiting-decision restore is NOT printed as Launched and exits non-zero", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 409,
        data: {
          ok: false,
          launched: [
            { nodeId: "n1", logicalId: "dev.driver", status: "fresh" },
            { nodeId: "n2", logicalId: "dev.guard", status: "awaiting-decision", error: "Original session unresumable: resume requested but runtime continuity could not be verified. Re-run with --fresh dev.guard ..." },
          ],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
        },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,dev.guard"]);
    // The running seat is Launched; the awaiting-decision seat is NOT reported as launched.
    expect(logs.some((l) => l.includes("Launched") && l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("Launched") && l.includes("dev.guard"))).toBe(false);
    // The awaiting-decision seat is surfaced honestly on stderr + the run exits non-zero.
    expect(errors.some((l) => l.includes("dev.guard") && l.includes("awaiting-decision"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("FR-7: a single-node launch that lands awaiting-decision exits non-zero, not Launched", async () => {
    const deps = makeDeps({
      "dev.driver/launch": {
        status: 409,
        data: { ok: false, logicalId: "dev.driver", code: "awaiting-decision", status: "awaiting-decision", error: "Original session unresumable: resume requested but no token available. Re-run with --fresh dev.driver ..." },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "dev.driver"]);
    expect(logs.some((l) => l.includes("Launched node"))).toBe(false);
    expect(errors.some((l) => l.includes("--fresh"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it.each([["dev.driver"], ["--seats", "dev.driver"]])("explains a missing snapshot for launch %j", async (...args) => {
    const message = "No usable snapshot for rig rig-1";
    const deps = makeDeps({
      "/api/rigs/rig-1/nodes/": {
        status: 404,
        data: { ok: false, code: "no_usable_snapshot", message },
      },
    });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", ...args]);

    expect(errors).toContain(message);
    expect(logs.some((line) => line.includes("Launched"))).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("requires nodeRef or --seats", async () => {
    const deps = makeDeps({});
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1"]);

    expect(errors.some((l) => l.includes("--seats"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("single-target already_running prints honest message, not Launched", async () => {
    const deps = makeDeps({
      "/launch": {
        status: 200,
        data: {
          ok: true,
          rigId: "rig-1",
          nodeId: "n1",
          logicalId: "dev.driver",
          code: "already_running",
          alreadyRunning: [{ nodeId: "n1", logicalId: "dev.driver" }],
          launched: [],
          held: [],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "dev.driver"]);

    expect(logs.some((l) => l.includes("already running"))).toBe(true);
    expect(logs.some((l) => l.includes("Launched"))).toBe(false);
  });

  it("workspaces-y6h49: single-target already_running exits 0 and names the one command that replaces the running occupant", async () => {
    const deps = makeDeps({
      "/launch": {
        status: 200,
        data: {
          ok: true,
          rigId: "rig-1",
          rigName: "my-rig",
          nodeId: "n1",
          logicalId: "dev.driver",
          code: "already_running",
          alreadyRunning: [{ nodeId: "n1", logicalId: "dev.driver" }],
          launched: [],
          held: [],
        },
      },
    });

    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.driver"]);

    expect(logs.filter((l) => l.includes("(not relaunched)") && l.includes("rig seat launch 'dev.driver@my-rig' --fresh --stop --reason \"<why>\""))).toHaveLength(1);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("refuses a single-target hold reason because single launch leaves non-targets unchanged", async () => {
    const deps = makeDeps({});

    await launchCommand(deps).parseAsync([
      "node", "rig", "rig-1", "dev.driver", "--hold-reason", "hold everyone else",
    ]);

    expect(deps._client.post).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("single-seat launch never changes non-targets");
    expect(process.exitCode).toBe(1);
  });

  // OPR.0.4.3.28 correction — the liveness_probe_unknown warning is a non-blocking
  // proceed-with-warning: it prints on human output and does NOT set a non-zero exit.
  it("prints liveness warnings in --seats human output with exit 0 (proceed-with-warning)", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
          warnings: ["liveness_probe_unknown: launched 'dev.driver' despite a failed tmux liveness probe — verify no live seat was squatted"],
        },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver"]);
    expect(errors.some((l) => l.includes("Warning") && l.includes("liveness_probe_unknown") && l.includes("dev.driver"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("prints liveness warnings in single-target human output with exit 0 (proceed-with-warning)", async () => {
    const deps = makeDeps({
      "dev.driver/launch": {
        status: 201,
        data: {
          ok: true,
          rigId: "rig-1",
          nodeId: "n1",
          logicalId: "dev.driver",
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          snapshotSelection: {
            snapshotId: "snap-manual",
            kind: "manual",
            createdAt: "2026-09-04 00:00:00",
            ageMs: 5000,
            mode: "explicit",
            rationale: "operator selected this exact restore-usable snapshot",
            newerUsableAlternative: null,
          },
          warnings: ["liveness_probe_unknown: launched 'dev.driver' despite a failed tmux liveness probe — verify no live seat was squatted"],
        },
      },
    });
    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "dev.driver"]);
    expect(logs.some((l) => l.includes("Launched node") && l.includes("dev.driver"))).toBe(true);
    expect(logs.some((l) => l.includes("snap-manual") && l.includes("manual") && l.includes("explicit"))).toBe(true);
    expect(logs.some((l) => l.includes("operator selected this exact restore-usable snapshot"))).toBe(true);
    expect(errors.some((l) => l.includes("Warning") && l.includes("liveness_probe_unknown"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("reports unmatchedIds in --seats mode", async () => {
    const deps = makeDeps({
      "launch-subset": {
        status: 201,
        data: {
          ok: true,
          launched: [{ nodeId: "n1", logicalId: "dev.driver", status: "fresh" }],
          held: [],
          alreadyRunning: [],
          failedTargets: [],
          unmatchedIds: ["typo.seat"],
        },
      },
    });

    const cmd = launchCommand(deps);
    await cmd.parseAsync(["node", "rig", "rig-1", "--seats", "dev.driver,typo.seat"]);

    expect(errors.some((l) => l.includes("Unmatched") && l.includes("typo.seat"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });
});

// workspaces-z79g: a restore takes longer than the client's 5 s default deadline (measured ~10 s on Sparky and stu), so every seat
// relaunch printed "did not respond in time ... outcome is UNKNOWN" although the launch completed. The daemon's launch routes answer
// only after the restore has run, so the launch call must wait for it: the same 120 s `rig seat launch` already uses.
describe("rig launch: the request deadline fits a restore (workspaces-z79g)", () => {
  const RESTORE_FITTING_MS = 60_000;
  const launched = { status: 201, data: { ok: true, rigId: "rig-1", nodeId: "n1", logicalId: "dev.impl", launched: [{ nodeId: "n1", logicalId: "dev.impl", status: "fresh" }], held: [], alreadyRunning: [], failedTargets: [] } };

  type Options = { timeoutMs?: number; headers?: Record<string, string> } | undefined;
  function capturingDeps() {
    const post = vi.fn<(url: string, body: unknown, options?: Options) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve(launched));
    // The plan guard reads the daemon's version before it sends a preview (the existing plan rows answer it the same way).
    const get = vi.fn<(path: string) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { version: "0.6.8" } }));
    const client = { post, get };
    const base = makeDeps({});
    return { post, deps: { ...base, clientFactory: () => asDaemonClient(client) } };
  }

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "warn").mockImplementation(() => { /* noop */ });
    process.exitCode = undefined;
  });

  it("a single-node launch waits for the restore: the request carries a deadline of at least a minute", async () => {
    const { post, deps } = capturingDeps();
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.impl"]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, , options] = must(post.mock.calls[0], "first post call");
    expect(url).toBe("/api/rigs/rig-1/nodes/dev.impl/launch");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(RESTORE_FITTING_MS);
  });

  it("a --seats launch waits for the restore too", async () => {
    const { post, deps } = capturingDeps();
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.impl,dev.guard"]);
    const [url, , options] = must(post.mock.calls[0], "first post call");
    expect(url).toBe("/api/rigs/rig-1/nodes/launch-subset");
    expect(options?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(RESTORE_FITTING_MS);
  });

  it("a launch on another host (--host) passes the deadline to that host's request", async () => {
    const { post, deps } = capturingDeps();
    const hostDeps = { ...deps, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "h1", transport: "http" as const, url: "http://h1.invalid:7433" }] } }) };
    await launchCommand(hostDeps).parseAsync(["node", "rig", "rig-1", "dev.impl", "--host", "h1"]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(must(post.mock.calls[0], "first post call")[2]?.timeoutMs ?? 5_000).toBeGreaterThanOrEqual(RESTORE_FITTING_MS);
  });

  // Controls: a --plan preview is read-only and answers at once, so it keeps the default deadline (as `rig seat launch --plan` does).
  it("control: a --plan preview keeps the default deadline", async () => {
    const { post, deps } = capturingDeps();
    post.mockResolvedValueOnce({ status: 200, data: { ok: true, planOnly: true, nonTargetEffects: { mode: "unchanged", reason: null, affected: [] } } });
    await launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.impl", "--plan"]).catch(() => { /* noop */ });
    const planCall = must(post.mock.calls.find(([url]) => url.includes("launch-subset")), "the plan request was sent");
    expect(planCall[2]?.timeoutMs).toBeUndefined();
  });

  it("a launch that still times out names the re-read, so no operator retries blind", async () => {
    const { post, deps } = capturingDeps();
    const timeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: fixture");
    post.mockRejectedValueOnce(timeout);
    await expect(launchCommand(deps).parseAsync(["node", "rig", "rig-1", "dev.impl"])).rejects.toBe(timeout);
    expect(timeout.recheck).toBe("rig ps --nodes -A");
  });

  // workspaces-uxo3: a --host launch returns a result (runRemoteHttpOp never throws), so it never reached the local re-read wording.
  // Its re-read reads the host that was launched on, not this machine's daemon.
  describe("on another host (workspaces-uxo3)", () => {
    const REREAD = "Re-read with 'rig ps --host h1 --nodes -A' before any retry, and do not redo the work.";
    function hostDeps(deps: ReturnType<typeof capturingDeps>["deps"], id = "h1") {
      return { ...deps, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id, transport: "http" as const, url: "http://h1.invalid:7433" }] } }) };
    }
    const errorText = () => vi.mocked(console.error).mock.calls.map((c) => c.join(" ")).join("\n");
    // the spies are re-used across the file's tests; start each row with empty call lists
    beforeEach(() => {
      vi.mocked(console.error).mockClear();
      vi.mocked(console.log).mockClear();
    });

    it("a --host launch that times out names the re-read of that host", async () => {
      const { post, deps } = capturingDeps();
      post.mockRejectedValueOnce(new DaemonTimeoutError("The OpenRig daemon at http://h1.invalid:7433 did not respond in time: fixture"));
      await launchCommand(hostDeps(deps)).parseAsync(["node", "rig", "rig-1", "dev.impl", "--host", "h1"]);
      expect(errorText()).toContain("Error on host h1: ");
      expect(errorText()).toContain(REREAD);
      expect(process.exitCode).toBe(1);
    });

    it("a --host --seats launch whose connection is lost after sending names it too", async () => {
      const { post, deps } = capturingDeps();
      const lost = new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://h1.invalid:7433: fixture");
      lost.writeOutcome = "unknown";
      post.mockRejectedValueOnce(lost);
      await launchCommand(hostDeps(deps)).parseAsync(["node", "rig", "rig-1", "--seats", "dev.impl", "--host", "h1"]);
      expect(errorText()).toContain(REREAD);
    });

    it("--json carries the same re-read beside the result", async () => {
      const { post, deps } = capturingDeps();
      post.mockRejectedValueOnce(new DaemonTimeoutError("did not respond in time: fixture"));
      await launchCommand(hostDeps(deps)).parseAsync(["node", "rig", "rig-1", "dev.impl", "--host", "h1", "--json"]);
      const printed = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
      const result = JSON.parse(must(printed.at(-1), "last printed JSON line")) as { ok: boolean; outcomeUnknown?: boolean; recheck?: string };
      expect(result.ok).toBe(false);
      expect(result.outcomeUnknown).toBe(true);
      expect(result.recheck).toBe("rig ps --host h1 --nodes -A");
    });

    it("a host id that needs quoting is quoted in the re-read", async () => {
      const { post, deps } = capturingDeps();
      post.mockRejectedValueOnce(new DaemonTimeoutError("did not respond in time: fixture"));
      await launchCommand(hostDeps(deps, "my host")).parseAsync(["node", "rig", "rig-1", "dev.impl", "--host", "my host"]);
      expect(errorText()).toContain("Re-read with `rig ps --host 'my host' --nodes -A` before any retry, and do not redo the work.");
    });

    it("a --plan preview writes nothing, so a timed-out preview names no re-read", async () => {
      const { post, deps } = capturingDeps();
      post.mockRejectedValueOnce(new DaemonTimeoutError("did not respond in time: fixture"));
      await launchCommand(hostDeps(deps)).parseAsync(["node", "rig", "rig-1", "--seats", "dev.impl", "--plan", "--host", "h1"]);
      expect(errorText()).toContain("Error on host h1: ");
      expect(errorText()).not.toContain("Re-read");
    });

    // Controls: a failure that proves nothing was sent, and an answer from the host, are not "outcome unknown".
    it("control: a connection that provably never reached the host prints no re-read", async () => {
      const { post, deps } = capturingDeps();
      const refused = new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://h1.invalid:7433: refused");
      refused.provablyNotSent = true;
      post.mockRejectedValueOnce(refused);
      await launchCommand(hostDeps(deps)).parseAsync(["node", "rig", "rig-1", "dev.impl", "--host", "h1"]);
      expect(errorText()).toContain("Error on host h1: ");
      expect(errorText()).not.toContain("Re-read");
    });

    it("control: an answer from the host (HTTP 404) prints no re-read", async () => {
      const { post, deps } = capturingDeps();
      post.mockResolvedValueOnce({ status: 404, data: { ok: false, error: "no such seat" } });
      await launchCommand(hostDeps(deps)).parseAsync(["node", "rig", "rig-1", "dev.impl", "--host", "h1"]);
      expect(errorText()).toContain("Error on host h1: HTTP 404");
      expect(errorText()).not.toContain("Re-read");
    });
  });

  it("a launch whose connection is lost after sending names the same re-read", async () => {
    const { post, deps } = capturingDeps();
    const lost = new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://127.0.0.1:7433: fixture");
    lost.writeOutcome = "unknown";
    post.mockRejectedValueOnce(lost);
    await expect(launchCommand(deps).parseAsync(["node", "rig", "rig-1", "--seats", "dev.impl"])).rejects.toBe(lost);
    expect(lost.recheck).toBe("rig ps --nodes -A");
  });
});


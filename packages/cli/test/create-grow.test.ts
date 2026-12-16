import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { createProgram } from "../src/index.js";
import type { StatusDeps } from "../src/commands/status.js";
import type { RigDeps } from "../src/commands/rig.js";
import { asDaemonClient, type KnownClientMembers } from "./helpers/mock-daemon-client.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";

function lifecycleDeps(): LifecycleDeps {
  const state: DaemonState = {
    pid: 123,
    port: 7433,
    db: "test.sqlite",
    startedAt: "2026-08-31T00:00:00Z",
  };
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((path: string) => path === STATE_FILE ? JSON.stringify(state) : null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((path: string) => path === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function captureLogs(run: () => Promise<unknown>): Promise<{ logs: string[]; stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const stdout: string[] = [], stderr: string[] = [];
  const oldLog = console.log;
  const oldError = console.error;
  const oldExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stdout.push(line); };
  console.error = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stderr.push(line); };
  try {
    await run();
  } finally {
    console.log = oldLog;
    console.error = oldError;
  }
  const exitCode = process.exitCode;
  process.exitCode = oldExitCode;
  return { logs, stdout, stderr, exitCode };
}

function deps<T extends object>(client: T & KnownClientMembers<T>): StatusDeps {
  return {
    lifecycleDeps: lifecycleDeps(),
    clientFactory: () => asDaemonClient(client),
  };
}

const library = [{
  kind: "agent",
  name: "orchestrator",
  sourceType: "builtin",
  sourcePath: "/opt/openrig/specs/agents/orchestration/orchestrator/agent.yaml",
}];

afterEach(() => vi.restoreAllMocks());

describe("rig create", () => {
  it.each([false, true])("preserves daemon refusal guidance from creation (json=%s)", async json => {
    const body = { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const client = {
      get: vi.fn(() => Promise.resolve({ status: 200, data: library })),
      postText: vi.fn(() => Promise.resolve({ status: 403, data: body })),
    };
    const program = createProgram({ createDeps: deps(client) });
    program.exitOverride();
    const { logs, stdout, stderr, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "create", "alpha", ...(json ? ["--json"] : [])]));
    expect(logs.join("\n")).toContain(body.what_to_do);
    if (json) {
      expect(JSON.parse(stdout.join("\n"))).toMatchObject({ ok: false, ...body });
      expect(stderr.join("\n")).toContain(`what to do: ${body.what_to_do}`);
    } else {
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain(body.what_to_do);
    }
    expect(exitCode).toBe(1);
  });
  it("creates one launched seat from the shipped agent without user-authored YAML", async () => {
    let sentYaml = "";
    let sentHeaders: Record<string, string> | undefined;
    const client = {
      get: vi.fn(() => Promise.resolve({ status: 200, data: library })),
      postText: vi.fn((_path: string, yaml: string, _contentType: string, headers?: Record<string, string>) => {
        void _path;
        void _contentType;
        sentYaml = yaml;
        sentHeaders = headers;
        return Promise.resolve({
          status: 201,
          data: {
            rigId: "rig-1",
            specName: "alpha",
            specVersion: "0.2",
            nodes: [{ logicalId: "main.lead", status: "launched", sessionName: "main-lead@alpha" }],
          },
        });
      }),
    };

    const program = createProgram({ createDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "create", "alpha", "--cwd", "/work", "--json"]));

    expect(exitCode).toBeUndefined();
    expect(client.postText).toHaveBeenCalledWith(
      "/api/rigs/import",
      expect.any(String),
      "text/yaml",
      { "X-Rig-Root": "/work", "X-Cwd-Override": "/work" },
      { timeoutMs: 120_000 },
    );
    const spec: unknown = parseYaml(sentYaml);
    expect(spec).toEqual({
      version: "0.2",
      name: "alpha",
      pods: [{
        id: "main",
        label: "Main",
        members: [{
          id: "lead",
          agent_ref: "path:/opt/openrig/specs/agents/orchestration/orchestrator",
          runtime: "claude-code",
          profile: "default",
          cwd: "/work",
        }],
        edges: [],
      }],
      edges: [],
    });
    expect(sentHeaders).toEqual({ "X-Rig-Root": "/work", "X-Cwd-Override": "/work" });
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      ok: true,
      rigId: "rig-1",
      pod: "main",
      seat: "main.lead",
    });
  });

  it("fails plainly when the shipped default agent is unavailable", async () => {
    const client = {
      get: vi.fn(() => Promise.resolve({ status: 200, data: [] })),
      postText: vi.fn(),
    };
    const program = createProgram({ createDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "create", "alpha"]));

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("shipped default agent is unavailable");
    expect(client.postText).not.toHaveBeenCalled();
  });
});

describe("rig grow", () => {
  it.each(["lookup", "new-pod", "existing-pod"] as const)("preserves daemon refusal guidance from %s", async stage => {
    const body = { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const client = {
      get: vi.fn(() => Promise.resolve(stage === "lookup" ? { status: 403, data: body } : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn(() => Promise.resolve({ status: 403, data: body })),
    };
    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "grow", "rig-1", "worker", "--agent-ref", "path:/agents/reviewer", ...(stage === "new-pod" ? ["--new-pod", "review"] : ["--pod", "main"])]));
    expect(logs.join("\n")).toContain(body.what_to_do);
    expect(exitCode).toBe(1);
    expect(client.post).toHaveBeenCalledTimes(stage === "lookup" ? 0 : 1);
  });
  it.each(["lookup", "new-pod", "existing-pod"] as const)("preserves daemon refusal guidance from %s in JSON", async stage => {
    const body = { error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
    const client = {
      get: vi.fn(() => Promise.resolve(stage === "lookup" ? { status: 403, data: body } : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn(() => Promise.resolve({ status: 403, data: body })),
    };
    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { stdout, stderr, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "grow", "rig-1", "worker", "--agent-ref", "path:/agents/reviewer", "--json", ...(stage === "new-pod" ? ["--new-pod", "review"] : ["--pod", "main"])]));
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ ok: false, ...body, ...(stage === "lookup" ? {} : { refusals: [body] }) });
    expect(stderr.join("\n")).toContain(body.what_to_do);
    expect(exitCode).toBe(1);
  });
  it("infers the only pod and adds one launched seat through the existing member ingress", async () => {
    const client = {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn(() => Promise.resolve({
        status: 201,
        data: {
          ok: true,
          result: {
            podNamespace: "main",
            node: { logicalId: "main.worker", status: "launched", sessionName: "main-worker@alpha" },
          },
        },
      })),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "worker", "--cwd", "/work", "--json"]));

    expect(exitCode).toBeUndefined();
    expect(client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/pods/main/members",
      {
        member: {
          id: "worker",
          agent_ref: "path:/opt/openrig/specs/agents/orchestration/orchestrator",
          runtime: "claude-code",
          profile: "default",
          cwd: "/work",
        },
        rigRoot: "/work",
      },
      { timeoutMs: 120_000 },
    );
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      ok: true,
      rigName: "alpha",
      pod: "main",
      seat: "main.worker",
    });
  });

  it("adds several seats to an existing pod without YAML", async () => {
    const client = {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn<(path: string, body: { member: { id: string } }, opts?: unknown) => Promise<unknown>>((_path, body) => Promise.resolve({
        status: 201,
        data: {
          ok: true,
          result: {
            podNamespace: "main",
            node: {
              logicalId: `main.${body.member.id}`,
              status: "launched",
              sessionName: `main-${body.member.id}@alpha`,
            },
          },
        },
      })),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "worker", "qa", "--pod", "main", "--cwd", "/work", "--json"]));

    expect(exitCode).toBeUndefined();
    expect(client.post).toHaveBeenCalledTimes(2);
    const firstCall = client.post.mock.calls[0];
    expect(firstCall).toBeDefined();
    if (!firstCall) throw new Error("expected first post call");
    expect(firstCall[0]).toBe("/api/rigs/rig-1/pods/main/members");
    expect(firstCall[1]).toMatchObject({ member: { id: "worker" } });
    expect(firstCall[2]).toEqual({ timeoutMs: 120_000 });
    const secondCall = client.post.mock.calls[1];
    expect(secondCall).toBeDefined();
    if (!secondCall) throw new Error("expected second post call");
    expect(secondCall[0]).toBe("/api/rigs/rig-1/pods/main/members");
    expect(secondCall[1]).toMatchObject({ member: { id: "qa" } });
    expect(secondCall[2]).toEqual({ timeoutMs: 120_000 });
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      ok: true,
      pod: "main",
      seats: ["main.worker", "main.qa"],
    });
  });

  it("reports every outcome when existing-pod batch growth partially mutates", async () => {
    const client = {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn((_path: string, body: { member: { id: string } }) => Promise.resolve(body.member.id === "lead"
        ? {
            status: 409,
            data: {
              ok: false,
              message: "Member main.lead already exists. Pick a different member id.",
            },
          }
        : {
            status: 201,
            data: {
              ok: true,
              result: {
                podNamespace: "main",
                node: {
                  logicalId: "main.worker",
                  status: "launched",
                  sessionName: "main-worker@alpha",
                },
              },
            },
          })),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "lead", "worker", "--pod", "main"]));

    const output = logs.join("\n");
    expect(exitCode).toBe(1);
    expect(output).toContain("[FAIL] main.lead");
    expect(output).toContain("already exists");
    expect(output).toContain("[OK] main.worker");
    expect(output).toContain("main-worker@alpha");
  });

  it("adds a new pod with several seats without YAML", async () => {
    const client = {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn<(path: string, body: Record<string, unknown>) => Promise<unknown>>(() => {
        return Promise.resolve({
          status: 201,
          data: {
            ok: true,
            status: "ok",
            podNamespace: "review",
            nodes: [
              { logicalId: "review.reviewer", status: "launched", sessionName: "review-reviewer@alpha" },
              { logicalId: "review.qa", status: "launched", sessionName: "review-qa@alpha" },
            ],
          },
        });
      }),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "reviewer", "qa", "--new-pod", "review", "--cwd", "/work", "--json"]));

    expect(exitCode).toBeUndefined();
    expect(client.post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/expand",
      expect.objectContaining({
        pod: {
          id: "review",
          label: "review",
          members: [
            expect.objectContaining({ id: "reviewer" }),
            expect.objectContaining({ id: "qa" }),
          ],
          edges: [],
        },
        rigRoot: "/work",
      }),
      { timeoutMs: 120_000 },
    );
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      ok: true,
      pod: "review",
      seats: ["review.reviewer", "review.qa"],
    });
  });

  it("preserves node outcomes and retry guidance for partial new-pod growth", async () => {
    const client = {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn(() => Promise.resolve({
        status: 207,
        data: {
          ok: true,
          status: "partial",
          podNamespace: "review",
          nodes: [
            { logicalId: "review.reviewer", status: "launched", sessionName: "review-reviewer@alpha" },
            { logicalId: "review.qa", status: "failed", error: "harness launch failed" },
          ],
          warnings: ["review.qa needs attention"],
          retryTargets: ["review.qa"],
        },
      })),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "reviewer", "qa", "--new-pod", "review"]));

    const output = logs.join("\n");
    expect(exitCode).toBe(1);
    expect(output).toContain("[OK] review.reviewer");
    expect(output).toContain("[FAIL] review.qa");
    expect(output).toContain("harness launch failed");
    expect(output).toContain("review.qa needs attention");
    expect(output).toContain("rig launch rig-1 review.qa");
  });

  it("keeps partial new-pod JSON actionable", async () => {
    const client = {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn(() => Promise.resolve({
        status: 207,
        data: {
          ok: true,
          status: "partial",
          podNamespace: "review",
          nodes: [
            { logicalId: "review.reviewer", status: "launched" },
            { logicalId: "review.qa", status: "failed", error: "harness launch failed" },
          ],
          retryTargets: ["review.qa"],
        },
      })),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "reviewer", "qa", "--new-pod", "review", "--json"]));

    expect(exitCode).toBe(1);
    expect(JSON.parse(logs.join("\n"))).toMatchObject({
      ok: false,
      nodes: [
        { logicalId: "review.reviewer", status: "launched" },
        { logicalId: "review.qa", status: "failed", error: "harness launch failed" },
      ],
      retryTargets: ["review.qa"],
    });
  });

  it("requires --pod when the target is ambiguous", async () => {
    const client = {
      get: vi.fn(() => Promise.resolve({
        status: 200,
        data: [
          { rigName: "alpha", podNamespace: "main" },
          { rigName: "alpha", podNamespace: "review" },
        ],
      })),
      post: vi.fn(),
    };

    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "grow", "rig-1", "worker"]));

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("Choose a pod with --pod");
    expect(client.post).not.toHaveBeenCalled();
  });

  it("registers both public verbs", () => {
    const names = createProgram().commands.map((command) => command.name());
    expect(names).toContain("create");
    expect(names).toContain("grow");
  });
});

describe("rig grow --culture and --agent-ref", () => {
  const ORCHESTRATOR_REF = "path:/opt/openrig/specs/agents/orchestration/orchestrator";

  function growClient(): { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> } {
    return {
      get: vi.fn((path: string) => Promise.resolve(path.includes("specs/library")
        ? { status: 200, data: library }
        : { status: 200, data: [{ rigName: "alpha", podNamespace: "main" }] })),
      post: vi.fn((path: string, body: { member?: { id: string }; pod?: { members: { id: string }[] } }) => {
        if (path.endsWith("/expand")) {
          if (!body.pod) throw new Error("expected pod payload on /expand");
          return Promise.resolve({
            status: 201,
            data: {
              ok: true,
              status: "ok",
              podNamespace: "review",
              nodes: body.pod.members.map((m) => ({ logicalId: `review.${m.id}`, status: "launched" })),
            },
          });
        }
        if (!body.member) throw new Error("expected member payload on member add");
        return Promise.resolve({
          status: 201,
          data: { ok: true, result: { podNamespace: "main", node: { logicalId: `main.${body.member.id}`, status: "launched" } } },
        });
      }),
    };
  }

  function firstPostCall(client: ReturnType<typeof growClient>): unknown[] {
    const call = client.post.mock.calls[0];
    expect(call).toBeDefined();
    if (!call) throw new Error("expected first client.post call");
    return call;
  }

  function run(client: ReturnType<typeof growClient>, ...args: string[]) {
    const program = createProgram({ growDeps: deps(client) });
    program.exitOverride();
    // A commander parse error (an option the command does not know) must surface as a failed run, not as a
    // promise captureLogs never settles.
    return Promise.resolve(captureLogs(async () => {
      try {
        await program.parseAsync(["node", "rig", "grow", "rig-1", ...args]);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    }));
  }

  it("sends --culture as an absolute cultureFile on every seat, resolved from the caller's cwd and not from --cwd", async () => {
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/operator");
    const client = growClient();
    const { exitCode } = await run(client, "worker", "qa", "--pod", "main", "--cwd", "/work", "--culture", "rig/CULTURE.md", "--json");

    expect(exitCode).toBeUndefined();
    expect(client.post).toHaveBeenCalledTimes(2);
    for (const call of client.post.mock.calls) {
      expect(call[1]).toMatchObject({ cultureFile: "/operator/rig/CULTURE.md", rigRoot: "/work" });
    }
    cwdSpy.mockRestore();
  });

  // workspaces-gy8r: every seat grown into an existing pod carries the task; a new pod (expand) carries none, so --task is refused there.
  it("sends --task on every seat's add, as typed", async () => {
    const client = growClient();
    const { exitCode } = await run(client, "worker", "qa", "--pod", "main", "--cwd", "/work", "--task", "workspaces-gy8r", "--json");
    expect(exitCode).toBeUndefined();
    expect(client.post).toHaveBeenCalledTimes(2);
    for (const call of client.post.mock.calls) expect(call[1]).toMatchObject({ task: "workspaces-gy8r" });
  });

  // workspaces-gy8r fix round: a new pod goes through /expand, which now admits every new seat for the one task, so --task rides the body.
  it("with --new-pod, --task rides the one expand request for every new seat", async () => {
    const client = growClient();
    await run(client, "worker", "qa", "--new-pod", "review", "--cwd", "/work", "--task", "workspaces-gy8r", "--json");
    expect(client.post).toHaveBeenCalledTimes(1);
    const call = firstPostCall(client);
    expect(call[0]).toMatch(/\/expand$/);
    expect(call[1]).toMatchObject({ task: "workspaces-gy8r" });
  });

  it("with --new-pod and no --task, the expand request carries no task key (the daemon refuses it task_required)", async () => {
    const client = growClient();
    await run(client, "worker", "--new-pod", "review", "--cwd", "/work", "--json");
    expect(firstPostCall(client)[1]).not.toHaveProperty("task");
  });

  it("sends an absolute --culture as typed", async () => {
    const client = growClient();
    await run(client, "worker", "--culture", "/rigs/mine/CULTURE.md", "--cwd", "/work", "--json");

    expect(firstPostCall(client)[1]).toMatchObject({ cultureFile: "/rigs/mine/CULTURE.md" });
  });

  it("sends an empty --culture as typed, so the daemon refuses it rather than treating it as the cwd", async () => {
    const client = growClient();
    await run(client, "worker", "--culture", "", "--cwd", "/work", "--json");

    expect(firstPostCall(client)[1]).toHaveProperty("cultureFile", "");
  });

  it("without --culture the request carries no cultureFile key and the seat keeps the orchestrator agent", async () => {
    const client = growClient();
    await run(client, "worker", "--cwd", "/work", "--json");

    const body = firstPostCall(client)[1];
    expect(body).not.toHaveProperty("cultureFile");
    expect(body).toMatchObject({ member: { agent_ref: ORCHESTRATOR_REF } });
  });

  it("--culture alone changes nothing about the agent the seat gets", async () => {
    const client = growClient();
    await run(client, "worker", "--cwd", "/work", "--culture", "/rigs/mine/CULTURE.md", "--json");

    expect(firstPostCall(client)[1]).toMatchObject({ member: { agent_ref: ORCHESTRATOR_REF } });
  });

  it("--agent-ref replaces the default agent for every seat and skips the library lookup", async () => {
    const client = growClient();
    const { logs } = await run(client, "worker", "qa", "--pod", "main", "--cwd", "/work", "--agent-ref", "path:/agents/reviewer", "--json");

    for (const call of client.post.mock.calls) {
      expect((call[1] as { member: { agent_ref: string } }).member.agent_ref).toBe("path:/agents/reviewer");
    }
    expect(client.get).not.toHaveBeenCalledWith(expect.stringContaining("specs/library"));
    expect((JSON.parse(logs.join("\n")) as { source: string }).source).toBe("path:/agents/reviewer");
  });

  it("refuses an empty --agent-ref before any call", async () => {
    const client = growClient();
    const { logs, exitCode } = await run(client, "worker", "--agent-ref", " ", "--cwd", "/work");

    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("--agent-ref");
    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
  });

  it("refuses --culture with --new-pod before any call, because the expand route carries no culture file", async () => {
    const client = growClient();
    const { logs, exitCode } = await run(client, "reviewer", "--new-pod", "review", "--cwd", "/work", "--culture", "/rigs/mine/CULTURE.md");

    expect(exitCode).toBe(1);
    const text = logs.join("\n");
    expect(text).toContain("--culture is not supported with --new-pod");
    expect(text).toContain("rig grow --pod <pod> --culture");
    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
  });

  it("refuses an empty --culture with --new-pod too", async () => {
    const client = growClient();
    const { exitCode } = await run(client, "reviewer", "--new-pod", "review", "--culture", "");

    expect(exitCode).toBe(1);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("--agent-ref works with --new-pod and rides each member of the expand body", async () => {
    const client = growClient();
    const { exitCode } = await run(client, "reviewer", "qa", "--new-pod", "review", "--cwd", "/work", "--agent-ref", "path:/agents/reviewer", "--json");

    expect(exitCode).toBeUndefined();
    const call = firstPostCall(client);
    expect(call[1]).toMatchObject({
      pod: {
        members: [
          expect.objectContaining({ agent_ref: "path:/agents/reviewer" }),
          expect.objectContaining({ agent_ref: "path:/agents/reviewer" }),
        ],
      },
    });
    expect(call[1]).not.toHaveProperty("cultureFile");
  });
});

describe("rig spec show", () => {
  it("prints a reusable template without adding an MCP surface", async () => {
    const yaml = `version: "0.2"\nname: alpha\npods:\n  - id: main\n    label: Main\n    members:\n      - id: lead\n        agent_ref: path:/opt/agent\n        profile: default\n        runtime: codex\n        cwd: /work\n        session_source:\n          mode: fork\n          ref:\n            kind: native_id\n            value: old\n        starter_ref:\n          name: old\n    edges: []\nedges: []\n`;
    const client = {
      getText: vi.fn(() => Promise.resolve({ status: 200, data: yaml })),
    };
    const rigDeps: RigDeps = {
      ...deps(client),
      readFile: vi.fn(),
      readCultureFile: vi.fn(),
    };
    const program = createProgram({ rigDeps });
    program.exitOverride();
    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "spec", "show", "rig-1", "--as-template", "--json"]));

    expect(exitCode).toBeUndefined();
    expect(client.getText).toHaveBeenCalledWith("/api/rigs/rig-1/spec");
    const template = JSON.parse(logs.join("\n")) as { name: string; pods: { members: Record<string, unknown>[] }[] };
    expect(template.name).toBe("REPLACE-ME");
    const firstPod = template.pods[0];
    expect(firstPod).toBeDefined();
    if (!firstPod) throw new Error("expected first pod in template");
    const firstMember = firstPod.members[0];
    expect(firstMember).toBeDefined();
    if (!firstMember) throw new Error("expected first member in template pod");
    expect(firstMember).not.toHaveProperty("session_source");
    expect(firstMember).not.toHaveProperty("starter_ref");
    expect(createProgram().commands.find((command) => command.name() === "spec")?.commands.map((command) => command.name()))
      .toContain("show");
  });
});

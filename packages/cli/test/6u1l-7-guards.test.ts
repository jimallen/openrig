import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { seatCommand, type SeatDeps } from "../src/commands/seat.js";
import { psCommand, type PsDeps } from "../src/commands/ps.js";
import { startCommand, type StartDeps } from "../src/commands/start.js";
import { whoamiCommand, type WhoamiDeps } from "../src/commands/whoami.js";
import { runDoctorChecks, type DoctorDeps } from "../src/commands/doctor.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { ConfigStore } from "../src/config-store.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";

function runningLifecycleDeps(): LifecycleDeps {
  return {
    fetchListenerHealth: () => Promise.resolve({ ok: true }),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ state: "running", status: "running", ready: true }),
    })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (
      p === STATE_FILE
        ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-12-07T00:00:00Z" })
        : null
    )),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 1),
    isProcessAlive: vi.fn(() => true),
  };
}

function captureConsole() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  });
  return {
    stdout,
    stderr,
    restore() {
      logSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe("workspaces-6u1l.7: printSeatError malformed bodies (14 changed cases + element guards)", () => {
  async function runSeatEffort(status: number, body: Record<string, unknown>) {
    const cap = captureConsole();
    const deps: SeatDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: vi.fn(() => Promise.resolve({ status, data: body })),
      }),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(seatCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "seat", "effort", "dev@r1"]);
      return { stdout: cap.stdout, stderr: cap.stderr, exitCode: process.exitCode };
    } finally {
      cap.restore();
    }
  }

  const malformedCases: {
    name: string;
    body: Record<string, unknown>;
    expectedLine: (status: number) => string;
    forbidden: string[];
  }[] = [
    {
      name: "numeric message falls back instead of printing 42",
      body: { message: 42 },
      expectedLine: (s) => `Seat effort failed (HTTP ${String(s)})`,
      forbidden: ["42"],
    },
    {
      name: "object message falls back instead of printing [object Object]",
      body: { message: { a: 1 } },
      expectedLine: (s) => `Seat effort failed (HTTP ${String(s)})`,
      forbidden: ["[object Object]"],
    },
    {
      name: "array error falls back instead of printing x,y",
      body: { error: ["x", "y"] },
      expectedLine: (s) => `Seat effort failed (HTTP ${String(s)})`,
      forbidden: ["x,y"],
    },
    {
      name: "numeric guidance is dropped instead of printing 7",
      body: { error: "e", guidance: 7 },
      expectedLine: () => "e",
      forbidden: ["7"],
    },
    {
      name: "string matches under seat_ambiguous is dropped instead of printing junk",
      body: { error: "ambig", code: "seat_ambiguous", matches: "abc" },
      expectedLine: () => "ambig",
      forbidden: ["undefined@undefined"],
    },
    {
      name: "string clients is dropped instead of printing Attached clients junk",
      body: { error: "busy", clients: "xy" },
      expectedLine: () => "busy",
      forbidden: ["Attached clients:", "viewing"],
    },
    {
      name: "array-like object clients does not throw TypeError",
      body: { error: "busy", clients: { length: 2 } },
      expectedLine: () => "busy",
      forbidden: ["Attached clients:"],
    },
  ];

  it.each(
    malformedCases.flatMap((c) => [400, 500].map((status) => ({ ...c, status }))),
  )("$name (HTTP $status)", async ({ body, expectedLine, forbidden, status }) => {
    const res = await runSeatEffort(status, body);
    expect(res.exitCode).toBe(status === 500 ? 2 : 1);
    expect(res.stderr).toEqual([expectedLine(status)]);
    const joined = res.stderr.join("\n");
    for (const bad of forbidden) {
      expect(joined).not.toContain(bad);
    }
  });

  it("drops malformed elements inside matches array and keeps only valid matches", async () => {
    const res = await runSeatEffort(409, {
      error: "ambiguous",
      code: "seat_ambiguous",
      matches: [
        "bad-string",
        null,
        { logical_id: 123, rig_name: "r1", current_occupant: null },
        { logical_id: "dev.impl", rig_name: "r1", current_occupant: "occ-1" },
      ],
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toEqual(["ambiguous", "  dev.impl@r1 (occ-1)"]);
  });

  it("drops malformed elements inside clients array and omits header when none are valid", async () => {
    const mixed = await runSeatEffort(409, {
      error: "busy",
      clients: [
        "bad-string",
        null,
        { name: 99, session: "s1" },
        { name: "client-a", session: "sess-a" },
      ],
    });
    expect(mixed.exitCode).toBe(1);
    expect(mixed.stderr).toEqual(["busy", "Attached clients:", "  client-a (viewing sess-a)"]);

    const allBad = await runSeatEffort(409, {
      error: "busy",
      clients: ["bad-string", { name: 99, session: "s1" }],
    });
    expect(allBad.exitCode).toBe(1);
    expect(allBad.stderr).toEqual(["busy"]);
  });
});

describe("workspaces-6u1l.7: seat.ts runtime response guards", () => {
  async function runSeat(args: string[], data: unknown, method: "get" | "post" = "get") {
    const cap = captureConsole();
    const deps: SeatDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient(
        method === "post"
          ? { post: vi.fn(() => Promise.resolve({ status: 200, data })) }
          : { get: vi.fn(() => Promise.resolve({ status: 200, data })) },
      ),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(seatCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "seat", ...args]);
      return { stdout: cap.stdout, stderr: cap.stderr, exitCode: process.exitCode };
    } finally {
      cap.restore();
    }
  }

  it("refuses malformed handover --when-idle payload instead of reading undefined renewal", async () => {
    const res = await runSeat(["handover", "dev@r1", "--when-idle", "--reason", "wall"], { ok: true }, "post");
    expect(res.exitCode).toBe(2);
    expect(res.stdout).toEqual([]);
    expect(res.stderr.join("\n")).toMatch(/unexpected|invalid/i);
  });

  it("refuses malformed seat queued 200 payload instead of printing undefined (N1 + empty + null fields)", async () => {
    for (const badBody of [
      "not-a-record",
      {},
      { seat: null, knownSeat: true, total: 0, items: [] },
      { seat: "dev@r1", knownSeat: true, total: 0, items: null },
      { seat: "dev@r1", knownSeat: true, total: 1, items: [{ id: 123 }] },
    ]) {
      const res = await runSeat(["queued", "dev@r1"], badBody);
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toEqual([]);
      expect(res.stderr).toEqual(["Unexpected seat queued response from daemon."]);
    }
  });

  it("refuses malformed seat unrepresented 200 payload instead of throwing (N2 + string + empty + null seats)", async () => {
    for (const badBody of [
      "not-a-record",
      {},
      { seats: null },
      { seats: [{ rigName: 42 }] },
    ]) {
      const res = await runSeat(["unrepresented"], badBody);
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toEqual([]);
      expect(res.stderr).toEqual(["Unexpected seat representation response from daemon."]);
    }
  });

  it("refuses malformed seat unplaced 200 payload instead of throwing (N3 + string + empty + null seats)", async () => {
    for (const badBody of [
      "not-a-record",
      {},
      { seats: null },
      { seats: [{ rigName: "r1", logicalId: "a.b", sessionName: "a@r1", state: "bogus" }] },
    ]) {
      const res = await runSeat(["unplaced"], badBody);
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toEqual([]);
      expect(res.stderr).toEqual(["Unexpected seat placement response from daemon."]);
    }
  });
});

describe("workspaces-6u1l.7: doctor.ts spec topology runtime guard", () => {
  function doctorDeps(specYaml: string): DoctorDeps {
    const baseConfig = new ConfigStore().resolve();
    const configStoreStub: Pick<ConfigStore, "resolve"> = {
      resolve: () => ({
        ...baseConfig,
        db: { path: "/tmp/openrig/openrig.sqlite" },
        transcripts: { ...baseConfig.transcripts, path: "/tmp/openrig/transcripts" },
        daemon: { ...baseConfig.daemon, host: "127.0.0.1", port: 7433 },
      }),
    };
    return {
      readSeatProcesses: () => [],
      exists: () => true,
      baseDir: "/tmp",
      readFile: () => specYaml,
      exec: () => "hc 0.1.16",
      readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
      checkPort: () => Promise.resolve(true),
      configStore: configStoreStub,
      mkdirp: () => { /* noop */ },
      checkWritable: () => { /* noop */ },
      specPath: "/specs/rig.yaml",
      fetchLiveLogicalIds: () => Promise.resolve(["orch.lead"]),
    };
  }

  it("fails spec_live_conformance when pods or members have malformed shapes", async () => {
    for (const yaml of [
      "name: r1\npods:\n  - 42\n",
      "name: r1\npods:\n  - id: 123\n    members: []\n",
      "name: r1\npods:\n  - id: orch\n    members: not-an-array\n",
      "name: r1\npods:\n  - id: orch\n    members:\n      - id: 999\n",
    ]) {
      const { checks, asyncChecks } = runDoctorChecks(doctorDeps(yaml));
      const all = [...checks, ...(await Promise.all(asyncChecks))];
      const check = all.find((c) => c.name === "spec_live_conformance");
      expect(check?.status).toBe("fail");
    }
  });
});

describe("workspaces-6u1l.7: whoami.ts runtime guard", () => {
  it("refuses malformed 200 whoami payload in human mode instead of crashing", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev@r1");
    const cap = captureConsole();
    const deps: WhoamiDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: vi.fn(() => Promise.resolve({ status: 200, data: { resolvedBy: "env" } })),
      }),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "whoami"]);
      expect(process.exitCode).toBe(1);
      expect(cap.stdout).toEqual([]);
      expect(cap.stderr.join("\n")).toMatch(/unexpected|invalid/i);
    } finally {
      cap.restore();
    }
  });
});

describe("workspaces-6u1l.7: ps.ts G1, G5, element narrowing, and rigName ?? name fallback", () => {
  it("G1 behaviour pin: does not emit a blank error line when daemon returns empty error string", async () => {
    const cap = captureConsole();
    const deps: PsDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: vi.fn(() => Promise.resolve({ status: 500, data: { error: "" } })),
      }),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(psCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "ps"]);
      expect(process.exitCode).toBe(2);
      expect(cap.stderr).toEqual([
        "Failed to fetch rig list from daemon (HTTP 500). Check daemon status with: rig status",
      ]);
    } finally {
      cap.restore();
    }
  });

  it("G5 pin + element guard: fan-out narrows non-array bodies to [] and drops malformed rig entries", async () => {
    const cap = captureConsole();
    const deps: PsDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      hostRegistryLoader: () => ({
        ok: true,
        registry: {
          hosts: [
            { id: "h1", transport: "http", url: "http://h1.invalid:7433" },
            { id: "h2", transport: "http", url: "http://h2.invalid:7433" },
          ],
        },
      }),
      clientFactory: (url: string) => asDaemonClient({
        get: vi.fn(() => {
          if (url.includes("h1")) return Promise.resolve({ status: 200, data: { notAnArray: true } });
          return Promise.resolve({
            status: 200,
            data: [
              null,
              "junk",
              { rigId: 123 },
              { rigId: "r1", name: "alpha", status: "running", nodeCount: 1, runningCount: 1, uptime: null, latestSnapshot: null },
            ],
          });
        }),
      }),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(psCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "ps", "--all-hosts", "--json"]);
      expect(process.exitCode).toBeUndefined();
      const parsed: unknown = JSON.parse(cap.stdout.join("\n"));
      expect(parsed).toMatchObject({
        items: [{ rigId: "r1", name: "alpha", hostId: "h2" }],
      });
    } finally {
      cap.restore();
    }
  });

  it("N7 pin: ps -A --nodes --rig uses rigName ?? name (empty string rigName does not fall back to row.name, matching base)", async () => {
    const cap = captureConsole();
    const deps: PsDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      hostRegistryLoader: () => ({
        ok: true,
        registry: {
          hosts: [
            { id: "h1", transport: "http", url: "http://h1.invalid:7433" },
          ],
        },
      }),
      clientFactory: () => asDaemonClient({
        get: vi.fn((p: string) => {
          if (p.startsWith("/api/ps")) {
            return Promise.resolve({
              status: 200,
              data: [{ rigId: "r1", name: "", status: "running", nodeCount: 1, runningCount: 1, uptime: null, latestSnapshot: null }],
            });
          }
          return Promise.resolve({
            status: 200,
            data: [
              {
                rigId: "r1",
                name: "alpha",
                logicalId: "dev.impl",
                podId: "dev",
                canonicalSessionName: "dev-impl@alpha",
                nodeKind: "agent",
                runtime: "codex",
                model: null,
                sessionStatus: "running",
                startupStatus: "ready",
                restoreOutcome: "restored",
                tmuxAttachCommand: null,
                resumeCommand: null,
                latestError: null,
              },
            ],
          });
        }),
      }),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(psCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "ps", "--all-hosts", "--nodes", "-A", "--rig", "alpha", "--full", "--json"]);
      expect(process.exitCode).toBeUndefined();
      const parsed: unknown = JSON.parse(cap.stdout.join("\n"));
      expect(parsed).toMatchObject({
        items: [],
      });
    } finally {
      cap.restore();
    }
  });
});

describe("workspaces-6u1l.7: start.ts G4 plan-preview guard", () => {
  async function runStartWithPlanResponse(planBody: Record<string, unknown>) {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ ok: true, kernel_state: "ready" }))));
    const cap = captureConsole();
    const deps: StartDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        get: vi.fn((p: string) => {
          if (p === "/api/rigs/summary") {
            return Promise.resolve({
              status: 200,
              data: [{ id: "r1", name: "alpha", lifecycleState: "stopped", nodeCount: 1 }],
            });
          }
          return Promise.resolve({ status: 200, data: {} });
        }),
        post: vi.fn(() => Promise.resolve({ status: 200, data: planBody })),
      }),
    };
    const program = new Command();
    program.exitOverride();
    program.addCommand(startCommand(deps));
    try {
      await program.parseAsync(["node", "rig", "start", "--last", "--json"]);
      return { stdout: cap.stdout, stderr: cap.stderr, exitCode: process.exitCode };
    } finally {
      cap.restore();
    }
  }

  it("G4 pin: rejects HTTP 200 without status='plan' as a preview error instead of a candidate", async () => {
    const res = await runStartWithPlanResponse({
      status: "not_a_plan",
      mode: "restore",
      rigId: "r1",
      rigName: "alpha",
      snapshot: null,
      wouldCaptureCurrentState: false,
      nodes: [],
      mutated: false,
      error: "wrong_mode",
    });
    expect(res.exitCode).toBe(1);
    const parsed: unknown = JSON.parse(res.stdout.join("\n"));
    expect(parsed).toMatchObject({
      status: "started_with_errors",
      candidates: [],
      previewErrors: [{ rigId: "r1", rigName: "alpha", message: "wrong_mode" }],
    });
  });

  it("rejects HTTP 200 with status='plan' when required preview fields are missing", async () => {
    const res = await runStartWithPlanResponse({ status: "plan", mode: "restore", snapshot: null });
    expect(res.exitCode).toBe(1);
    const parsed: unknown = JSON.parse(res.stdout.join("\n"));
    expect(parsed).toMatchObject({
      status: "started_with_errors",
      candidates: [],
    });
  });

  it("G4c pin: rejects HTTP 200 plan preview when snapshot.createdAt is missing or non-string", async () => {
    const res = await runStartWithPlanResponse({
      status: "plan",
      mode: "restore",
      rigId: "r1",
      rigName: "alpha",
      snapshot: { id: "snap-1", kind: "manual", createdAt: 12345 },
      wouldCaptureCurrentState: false,
      nodes: [],
      mutated: false,
    });
    expect(res.exitCode).toBe(1);
    const parsed: unknown = JSON.parse(res.stdout.join("\n"));
    expect(parsed).toMatchObject({
      status: "started_with_errors",
      candidates: [],
      previewErrors: [{ rigId: "r1", rigName: "alpha" }],
    });
  });
});

describe("workspaces-6u1l.7: mock-daemon-client.ts G6 and runtime response validation", () => {
  it("G6 pin: throws TypeError on every unstubbed verb instead of returning undefined", async () => {
    const client = asDaemonClient({
      get: vi.fn(() => Promise.resolve({ status: 200, data: {} })),
    });
    expect(() => client.homeFetch()).toThrow(/client\.homeFetch is not a function/);
    await expect(async () => client.post("/x")).rejects.toThrow(/client\.post is not a function/);
    await expect(async () => client.getText("/x")).rejects.toThrow(/client\.getText is not a function/);
    await expect(async () => client.postText("/x", "")).rejects.toThrow(/client\.postText is not a function/);
    await expect(async () => client.postExpectText("/x")).rejects.toThrow(/client\.postExpectText is not a function/);
    await expect(async () => client.delete("/x")).rejects.toThrow(/client\.delete is not a function/);
    await expect(async () => client.put("/x")).rejects.toThrow(/client\.put is not a function/);
  });

  it("refuses malformed stub return values at runtime instead of returning unchecked shapes", async () => {
    const badGet = asDaemonClient({
      get: vi.fn(() => Promise.resolve("not-a-response")),
    });
    await expect(badGet.get("/x")).rejects.toThrow(TypeError);

    const badText = asDaemonClient({
      getText: vi.fn(() => Promise.resolve({ status: 200, data: 123 })),
    });
    await expect(badText.getText("/x")).rejects.toThrow(TypeError);
  });

  it("preserves non-index own properties attached to stubbed arrays (e.g. 307 guided redirect metadata)", async () => {
    const guidedArray = Object.assign([{ id: 1 }], { what_to_do: "Use the peer daemon URL." });
    const client = asDaemonClient({
      get: vi.fn(() => Promise.resolve({ status: 307, data: guidedArray })),
    });
    const res = await client.get<{ id: number }[] & { what_to_do?: string }>("/api/queue/q1/transitions");
    expect(res.status).toBe(307);
    expect(Array.isArray(res.data)).toBe(true);
    expect(res.data[0]).toEqual({ id: 1 });
    expect(res.data.what_to_do).toBe("Use the peer daemon URL.");
  });
});

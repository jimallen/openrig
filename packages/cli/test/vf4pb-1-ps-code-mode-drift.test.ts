// workspaces-vf4pb.1: CLI `rig ps --nodes` loud Code Mode drift projection (both JSON and human output).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { compactNodeProjection, psCommand } from "../src/commands/ps.js";
import { seatCommand } from "../src/commands/seat.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";

beforeEach(() => {
  vi.stubEnv("OPENRIG_PORT", "7433");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function mockLifecycleDeps(): LifecycleDeps {
  return {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) =>
      p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-12-19T00:00:00Z" }) : null,
    ),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

describe("workspaces-vf4pb.1: rig ps --nodes surfaces code_mode drift loudly", () => {
  const baseNode = {
    rigId: "rig-1",
    rigName: "openrig",
    nodeId: "node-1",
    logicalId: "verify.qa2",
    podId: "pod-1",
    canonicalSessionName: "verify-qa2@openrig",
    nodeKind: "agent" as const,
    runtime: "codex",
    model: "gpt-5.4",
    sessionStatus: "running",
    startupStatus: "ready" as const,
    restoreOutcome: "n-a",
    oriented: "yes",
    lifecycleState: "running" as const,
    tmuxAttachCommand: null,
    resumeCommand: null,
    latestError: null,
    hasAssignedWork: false,
    assignedWorkCount: 0,
    pendingWorkCount: 0,
    resumeType: "codex_thread",
    resumeToken: "tok-1",
    startupCompletedAt: "2026-12-19T12:00:00Z",
    seatCredentialReady: true,
  };

  it("includes codeModeDrift in compactNodeProjection JSON", () => {
    const projected = compactNodeProjection([
      {
        ...baseNode,
        codeModeDrift: {
          state: "drifted",
          declared: true,
          launched: false,
          declarationSource: "default",
          reason: "Code Mode drift: seat expects Code Mode ON (default), but live session launched WITHOUT Code Mode",
        },
      },
      {
        ...baseNode,
        logicalId: "build.ok",
        canonicalSessionName: "build-ok@openrig",
        codeModeDrift: {
          state: "aligned",
          declared: true,
          launched: true,
          declarationSource: "default",
        },
      },
    ]);
    expect(projected[0]?.["codeModeDrift"]).toEqual({
      state: "drifted",
      declared: true,
      launched: false,
      declarationSource: "default",
      reason: "Code Mode drift: seat expects Code Mode ON (default), but live session launched WITHOUT Code Mode",
    });
    expect(projected[1]?.["codeModeDrift"]).toEqual({
      state: "aligned",
      declared: true,
      launched: true,
      declarationSource: "default",
    });
  });

  it("prints loud Code Mode DRIFT line and table note in `rig ps --nodes` human output, and stays silent for aligned seats", async () => {
    const nodes = [
      {
        ...baseNode,
        codeModeDrift: {
          state: "drifted" as const,
          declared: true,
          launched: false,
          declarationSource: "default" as const,
          reason: "Code Mode drift: seat expects Code Mode ON (default), but live session launched WITHOUT Code Mode",
        },
      },
      {
        ...baseNode,
        nodeId: "node-2",
        logicalId: "build.ok",
        canonicalSessionName: "build-ok@openrig",
        codeModeDrift: {
          state: "aligned" as const,
          declared: true,
          launched: true,
          declarationSource: "default" as const,
        },
      },
    ];
    const client = asDaemonClient({
      get: vi.fn((path: string) => {
        if (path === "/api/ps" || path.startsWith("/api/ps?")) {
          return Promise.resolve({
            status: 200,
            data: [{ rigId: "rig-1", rigName: "openrig", status: "active" }],
          });
        }
        if (path.startsWith("/api/rigs/rig-1/nodes")) {
          return Promise.resolve({ status: 200, data: nodes });
        }
        return Promise.resolve({ status: 200, data: [] });
      }),
    });
    const program = new Command();
    program.addCommand(
      psCommand({
        lifecycleDeps: mockLifecycleDeps(),
        clientFactory: () => client,
      }),
    );

    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      await program.parseAsync(["node", "rig", "ps", "--nodes", "-A"]);
    } finally {
      spy.mockRestore();
    }
    const output = lines.join("\n");
    expect(output).toContain("code_mode DRIFT");
    expect(output).toContain("Code Mode DRIFT (verify-qa2@openrig): declared=on (default), launched=off");
    expect(output).toContain("rig seat launch verify-qa2@openrig --fresh --stop");
    expect(output).not.toContain("Code Mode DRIFT (build-ok@openrig)");
  });

  it("DDD-r2 F003: `rig seat apply-spec` decodes tri-state code_mode diffs honestly (default -> false, true -> false, no change (false))", async () => {
    const client = asDaemonClient({
      post: vi.fn(() =>
        Promise.resolve({
          status: 200,
          data: {
            ok: true,
            dryRun: true,
            written: false,
            seat: { logicalId: "dev.cl", rigName: "openrig" },
            declaredIn: "/spec/rig.yaml",
            specSource: "recorded",
            fields: [
              { field: "remote_control", retained: [], spec: [], changed: false },
              { field: "code_mode", retained: [], spec: ["false"], changed: true },
            ],
            identity: [],
            effect: "Dry run: nothing was written.",
          },
        }),
      ),
    });
    const program = new Command();
    program.addCommand(
      seatCommand({
        lifecycleDeps: mockLifecycleDeps(),
        clientFactory: () => client,
      }),
    );

    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      await program.parseAsync(["node", "rig", "seat", "apply-spec", "dev-cl@openrig"]);
    } finally {
      spy.mockRestore();
    }
    const output = lines.join("\n");
    expect(output).toContain("code_mode: default -> false");
    expect(output).not.toContain("code_mode: false -> true");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { createProgram } from "../src/index.js";
import type { StatusDeps } from "../src/commands/status.js";
import { resolveContextRef } from "../src/context-resolve.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => undefined }));
vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 1 })),
    getDaemonUrl: vi.fn(() => "http://127.0.0.1:1"), fetchSelfHostId: vi.fn(() => Promise.resolve(undefined)) };
});

const hint = "Follow the context refusal recovery instructions.";
const refusal = { error: "outside_tailnet", message: "Peer trust denied the lookup.", what_to_do: hint };
const refPath = "/api/context-packs/library/by-ref/pieces?ref=packs%2Fbrief";
type Action = "send" | "broadcast" | "queue";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function fixture(status = 403, data: unknown = refusal) {
  const calls: string[] = [];
  const client = asDaemonClient({
    get: (path: string) => { calls.push(`GET ${path}`); return Promise.resolve({ status, data }); },
    post: (path: string) => { calls.push(`POST ${path}`); return Promise.resolve({ status: 200, data: {} }); },
  });
  const deps: StatusDeps = { lifecycleDeps: asLifecycleDeps({}), clientFactory: () => client };
  return { client, calls, deps };
}

const args: Record<Action, string[]> = {
  send: ["send", "target@rig", "--context", "packs/brief"],
  broadcast: ["broadcast", "--rig", "rig", "--context", "packs/brief"],
  queue: ["queue", "create", "--destination", "target@rig", "--body-context", "packs/brief", "--summary", "test"],
};

describe("context lookup refusal reaches its delivery commands", () => {
  it("keeps the existing status-only error when no guidance exists", async () => {
    await expect(resolveContextRef(fixture(503, {}).client, "packs/brief"))
      .rejects.toThrow("Daemon returned HTTP 503 resolving context ref 'packs/brief'.");
  });
  it.each(["send", "broadcast", "queue"] as const)("%s --json keeps the status-only error when guidance is absent", async (action) => {
    vi.stubEnv("OPENRIG_HOME", fileURLToPath(new URL("../.yrq3-private-home", import.meta.url)));
    vi.stubEnv("OPENRIG_HOST_SELECTED", "local");
    vi.stubEnv("OPENRIG_SESSION_NAME", "fixture@rig");
    const { deps, calls } = fixture(503, { error: "offline" });
    const stdout: string[] = [], stderr: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...x: unknown[]) => { stdout.push(x.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => { stderr.push(x.join(" ")); });
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    try {
      const program = createProgram({ sendDeps: deps, broadcastDeps: deps, queueDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", ...args[action], "--json"]);
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain("Daemon returned HTTP 503 resolving context ref 'packs/brief'.");
      expect(process.exitCode).toBe(1);
      expect(calls).toContain(`GET ${refPath}`);
      expect(calls.some((call) => call.startsWith("POST "))).toBe(false);
    } finally { process.exitCode = previousExit; }
  });
  it("still resolves the full content on success", async () => {
    await expect(resolveContextRef(fixture(200, { text: "whole", bytes: 5 }).client, "packs/brief"))
      .resolves.toEqual({ ref: "packs/brief", text: "whole", bytes: 5 });
  });
  it.each((["send", "broadcast", "queue"] as const).flatMap((action) => [false, true].map((json) => ({ action, json }))))("$action with json=$json reports guidance and sends nothing", async ({ action, json }) => {
    vi.stubEnv("OPENRIG_HOME", fileURLToPath(new URL("../.yrq3-private-home", import.meta.url)));
    vi.stubEnv("OPENRIG_HOST_SELECTED", "local");
    vi.stubEnv("OPENRIG_SESSION_NAME", "fixture@rig");
    const { deps, calls } = fixture();
    const stdout: string[] = [], stderr: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...x: unknown[]) => { stdout.push(x.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => { stderr.push(x.join(" ")); });
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    try {
      const program = createProgram({ sendDeps: deps, broadcastDeps: deps, queueDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", ...args[action], ...(json ? ["--json"] : [])]);
      expect(calls).toContain(`GET ${refPath}`);
      expect(calls.some((call) => call.startsWith("POST "))).toBe(false);
      expect(process.exitCode).toBe(1);
      if (json) expect(JSON.parse(stdout.join("\n"))).toMatchObject(refusal);
      else expect(stderr.join("\n")).toContain(hint);
    } finally { process.exitCode = previousExit; }
  });
});

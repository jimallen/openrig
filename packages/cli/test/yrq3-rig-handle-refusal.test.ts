import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { fileURLToPath } from "node:url";
import type { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { addMemberCommand } from "../src/commands/add.js";
import { downCommand } from "../src/commands/down.js";
import { edgeCommand } from "../src/commands/edge.js";
import { specSourceCommand } from "../src/commands/spec-source.js";
import { resolveRigHandle } from "../src/rig-handle.js";

const hint = "Use the distinctive peer-trust recovery route.";
const refusal = { error: "outside_tailnet", message: "Peer trust refused the request.", what_to_do: hint };
const fragment = fileURLToPath(new URL("../../../package.json", import.meta.url));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function fixture(body: Record<string, unknown> = refusal, status = 403) {
  const calls: string[] = [];
  const lifecycleDeps: LifecycleDeps = {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected health probe")),
    spawn: () => { throw new Error("must not spawn a daemon"); },
    fetch: () => Promise.resolve({ ok: true }), kill: () => true,
    readFile: (path) => path === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "test.sqlite", startedAt: "2026-01-01T00:00:00Z" }) : null,
    writeFile: () => {}, removeFile: () => {}, exists: (path) => path === STATE_FILE,
    mkdirp: () => {}, openForAppend: () => 3, isProcessAlive: () => true,
  };
  const answer = (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    return path.startsWith("/api/rigs/summary")
      ? { status, data: body }
      : { status: 200, data: { ok: true, created: true, edges: [], rigName: "test", changed: false,
        result: { node: { status: "launched", logicalId: "pod.member" } }, errors: [], sessionsKilled: 0, deleted: false, alreadyStopped: false } };
  };
  const client = { get: (path: string) => Promise.resolve(answer("GET", path)),
    post: (path: string) => Promise.resolve(answer("POST", path)) } as unknown as DaemonClient;
  const deps: StatusDeps = { lifecycleDeps, clientFactory: () => client };
  return { calls, deps };
}

const actions = [
  ["add", (deps: StatusDeps) => addMemberCommand(deps), ["add", "test", "pod", fragment]],
  ["down", (deps: StatusDeps) => downCommand(deps), ["down", "test"]],
  ["edge add", (deps: StatusDeps) => edgeCommand(deps), ["edge", "add", "test", "a.a", "b.b", "--kind", "delegates_to"]],
  ["edge list", (deps: StatusDeps) => edgeCommand(deps), ["edge", "list", "test"]],
  ["spec-source show", (deps: StatusDeps) => specSourceCommand(deps), ["spec-source", "show", "test"]],
  ["spec-source set", (deps: StatusDeps) => specSourceCommand(deps), ["spec-source", "set", "test", "/unused/rig.yaml"]],
] as const;

describe("a rig handle lookup preserves a peer-trust refusal", () => {
  it.each([404, 500])("keeps exact-id fallback for an ordinary HTTP %i", async (status) => {
    const client = { get: () => Promise.resolve({ status, data: { error: "unavailable" } }) } as unknown as DaemonClient;
    await expect(resolveRigHandle(client, "id")).resolves.toEqual({ kind: "passthrough", handle: "id" });
  });
  it("still refuses outside_tailnet even when no guidance accompanies it", async () => {
    const body = { error: "outside_tailnet" };
    const client = { get: () => Promise.resolve({ status: 403, data: body }) } as unknown as DaemonClient;
    await expect(resolveRigHandle(client, "id")).resolves.toEqual({ kind: "refused", status: 403, body });
  });
  it("falls back when guidance is blank and the error is not outside_tailnet", async () => {
    const client = { get: () => Promise.resolve({ status: 403, data: { error: "policy_denied", what_to_do: "  " } }) } as unknown as DaemonClient;
    await expect(resolveRigHandle(client, "id")).resolves.toEqual({ kind: "passthrough", handle: "id" });
  });
  it("keeps exact-id fallback when the summary cannot be fetched", async () => {
    const client = { get: () => Promise.reject(new Error("unavailable")) } as unknown as DaemonClient;
    await expect(resolveRigHandle(client, "id")).resolves.toEqual({ kind: "passthrough", handle: "id" });
  });
  it("still resolves an exact id when the summary succeeds", async () => {
    const client = { get: () => Promise.resolve({ status: 200, data: [{ id: "id", name: "name" }] }) } as unknown as DaemonClient;
    await expect(resolveRigHandle(client, "id")).resolves.toEqual({ kind: "resolved", id: "id", byName: false });
  });
  it.each(
    actions.flatMap(([label, make, args]) => [false, true].flatMap((json) => [200, 201, 403, 429].map((status) => ({ label, make, args, json, status })))),
  )("$label with json=$json stops on a structured policy refusal at HTTP $status", async ({ label, make, args, json, status }) => {
      vi.stubEnv("OPENRIG_HOST_SELECTED", "local");
      const body = { error: "policy_denied", message: "Policy refused this action.", what_to_do: hint };
      const { calls, deps } = fixture(body, status);
      const output: string[] = [];
      const stdout: string[] = [], stderr: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { const line = values.join(" "); output.push(line); stdout.push(line); });
      vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { const line = values.join(" "); output.push(line); stderr.push(line); });
      const previousExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.exitOverride();
        program.addCommand(make(deps));
        await program.parseAsync(["node", "rig", ...args, ...(json ? ["--json"] : [])]);
        expect(output.join("\n")).toContain(hint);
        expect(Number(process.exitCode)).toBeGreaterThan(0);
        expect(calls).toEqual(["GET /api/rigs/summary?includeArchived=true"]);
        if (json) {
          const updated = label === "down" || label === "spec-source show" || label === "spec-source set" || ((status < 200 || status >= 300) && (label === "add" || label === "edge add" || label === "edge list"));
          expect(JSON.parse(stdout.join("\n"))).toEqual(updated ? { ...body, ok: false } : body);
          expect(stderr).toEqual(updated ? [`what to do: ${hint}`] : []);
        }
      } finally { process.exitCode = previousExit; }
    });
  it.each(actions.flatMap(([label, make, args]) => [false, true].map((json) => ({ label, make, args, json }))))("$label with json=$json reports the hint and stops the downstream action", async ({ label, make, args, json }) => {
      vi.stubEnv("OPENRIG_HOST_SELECTED", "local");
      const { calls, deps } = fixture();
      const output: string[] = [];
      const stdout: string[] = [], stderr: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { const line = args.join(" "); output.push(line); stdout.push(line); });
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { const line = args.join(" "); output.push(line); stderr.push(line); });
      const previousExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.exitOverride();
        program.addCommand(make(deps));
        await program.parseAsync(["node", "rig", ...args, ...(json ? ["--json"] : [])]);
        expect(output.join("\n")).toContain(hint);
        expect(process.exitCode).not.toBeUndefined();
        expect(calls).toEqual(["GET /api/rigs/summary?includeArchived=true"]);
        if (json) {
          const updated = label === "add" || label === "down" || label === "edge add" || label === "edge list" || label === "spec-source show" || label === "spec-source set";
          expect(JSON.parse(stdout.join("\n"))).toMatchObject({ error: "outside_tailnet", what_to_do: hint, ...(updated ? { ok: false } : {}) });
          expect(stderr).toEqual(updated ? [`what to do: ${hint}`] : []);
        }
      } finally { process.exitCode = previousExit; }
    });
});

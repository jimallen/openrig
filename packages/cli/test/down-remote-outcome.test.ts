import { serve } from "@hono/node-server";
import { Hono, type ContextVariableMap } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { stubOf } from "../../daemon/test/helpers/tmux-stub.js";
import { Command } from "commander";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { downCommand } from "../src/commands/down.js";
import type { StatusDeps } from "../src/commands/status.js";
import type { RemoteHostDeps } from "../src/remote-host-ops.js";
import { downRoutes } from "../../daemon/src/routes/down.js";
import { rigId } from "../../daemon/src/domain/rig-id.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe("remote down operation outcomes", () => {
  let server: ReturnType<typeof serve>;
  let url: string;
  let outcome = {};
  let noticeAtTeardown = "";
  let refuseDown = false;

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("teardownOrchestrator", stubOf<ContextVariableMap["teardownOrchestrator"]>({ teardown: () => { noticeAtTeardown = String(vi.mocked(console.error).mock.calls.at(-1)?.[0] ?? ""); return Promise.resolve(outcome as Awaited<ReturnType<ContextVariableMap["teardownOrchestrator"]["teardown"]>>); } }));
      c.set("rigRepo", stubOf<ContextVariableMap["rigRepo"]>({
        getRig: () => stubOf<NonNullable<ReturnType<ContextVariableMap["rigRepo"]["getRig"]>>>({ rig: stubOf<NonNullable<ReturnType<ContextVariableMap["rigRepo"]["getRig"]>>["rig"]>({ name: "owned-rig" }) }),
        findRigsByName: () => [stubOf<ReturnType<ContextVariableMap["rigRepo"]["findRigsByName"]>[number]>({ id: rigId("owned-rig-id") })],
      }));
      await next();
      return undefined;
    });
    app.get("/api/ps", c => c.json([{ rigId: "owned-rig-id", name: "owned-rig" }]));
    app.get("/api/rigs/owned-rig-id/nodes", c => c.json([
      { logicalId: "lead", canonicalSessionName: "lead@owned-rig", nodeKind: "agent", sessionStatus: "running", activityState: { display: "working" } },
    ]));
    app.use("/api/down", async (c, next) => {
      if (refuseDown) return c.json({ error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" }, 403);
      await next();
      return undefined;
    });
    app.route("/api/down", downRoutes);
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
    url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => { if (error) reject(error); else resolve(); }));
  });

  it("prints daemon guidance when remote down is refused", async () => {
    refuseDown = true;
    const deps: StatusDeps & Pick<RemoteHostDeps, "hostRegistryLoader"> = {
      lifecycleDeps: asLifecycleDeps({ readFile: () => null }),
      clientFactory: baseUrl => new DaemonClient(baseUrl),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "owned-host", transport: "http", url }] } }),
    };
    const command = new Command();
    command.exitOverride();
    command.addCommand(downCommand(deps));
    const originalExit = process.exitCode;
    process.exitCode = undefined;
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    try {
      await command.parseAsync(["down", "owned-rig", "--host", "owned-host"], { from: "user" });
      expect(error.mock.calls.flat().join("\n")).toContain("Connect to the trusted tailnet first");
      expect(process.exitCode).toBe(1);
    } finally {
      refuseDown = false;
      process.exitCode = originalExit;
      error.mockRestore();
    }
  });

  it("preserves daemon guidance in remote down JSON", async () => {
    refuseDown = true;
    const deps: StatusDeps & Pick<RemoteHostDeps, "hostRegistryLoader"> = {
      lifecycleDeps: asLifecycleDeps({ readFile: () => null }),
      clientFactory: baseUrl => new DaemonClient(baseUrl),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "owned-host", transport: "http", url }] } }),
    };
    const command = new Command();
    command.exitOverride();
    command.addCommand(downCommand(deps));
    const originalExit = process.exitCode;
    process.exitCode = undefined;
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    try {
      await command.parseAsync(["down", "owned-rig", "--host", "owned-host", "--json"], { from: "user" });
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ ok: false, what_to_do: "Connect to the trusted tailnet first" });
      expect(error).toHaveBeenCalledWith("what to do: Connect to the trusted tailnet first");
      expect(process.exitCode).toBe(1);
    } finally {
      refuseDown = false;
      process.exitCode = originalExit;
      log.mockRestore();
      error.mockRestore();
    }
  });

  for (const json of [false, true]) {
    for (const testCase of [
      { label: "clean stop", errors: [], alreadyStopped: false, deleted: false, expected: undefined },
      { label: "snapshot failure", errors: ["Snapshot failed: disk full"], alreadyStopped: false, deleted: false, expected: 2 },
      { label: "failed session kill", errors: ["Kill failed for session 'owned-rig-agent': timeout"], alreadyStopped: false, deleted: false, expected: 2 },
      { label: "already stopped", errors: [], alreadyStopped: true, deleted: false, expected: undefined },
      { label: "already stopped and deleted", errors: [], alreadyStopped: true, deleted: true, expected: undefined },
    ]) {
      it(`${testCase.label} reports the operation exit code (${json ? "JSON" : "human"})`, async () => {
        outcome = {
          rigId: "owned-rig-id", sessionsKilled: 0, snapshotId: null,
          deleteBlocked: false, errors: testCase.errors,
          alreadyStopped: testCase.alreadyStopped, deleted: testCase.deleted,
        };
        const deps: StatusDeps & Pick<RemoteHostDeps, "hostRegistryLoader"> = {
          lifecycleDeps: asLifecycleDeps({ readFile: () => null }),
          clientFactory: baseUrl => new DaemonClient(baseUrl),
          hostRegistryLoader: () => ({
            ok: true,
            registry: { hosts: [{ id: "owned-host", transport: "http", url }] },
          }),
        };
        const command = new Command();
        command.exitOverride();
        command.addCommand(downCommand(deps));
        const originalExit = process.exitCode;
        process.exitCode = undefined;
        const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
        const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
        try {
          await command.parseAsync(["down", "owned-rig", "--host", "owned-host", ...(json ? ["--json"] : [])], { from: "user" });
          expect(process.exitCode).toBe(testCase.expected);
          const printed = JSON.parse(String(log.mock.calls[0]?.[0])) as { ok?: boolean; data?: { errors?: unknown }; errors?: unknown };
          // Preserve the remote wrapper contract; transport success still means
          // the HTTP request succeeded, even when teardown reports partial work.
          expect(json ? printed.data?.errors : printed.errors).toEqual(testCase.errors);
          if (json) expect(printed.ok).toBe(true);
          expect(noticeAtTeardown).toBe(json ? "" : "Before stopping owned-rig-id: recorded agent sessions: lead@owned-rig (activity: working).");
        } finally {
          process.exitCode = originalExit;
          log.mockRestore();
          error.mockRestore();
        }
      });
    }
  }
});

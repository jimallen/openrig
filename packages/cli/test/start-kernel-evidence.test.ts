import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startCommand } from "../src/commands/start.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { must } from "./helpers/must.js";

// workspaces-2ngyr: keep the real waiter, DaemonClient.homeFetch(), and HTTP path, while driving the polling deadline
// with a deterministic virtual clock (3 polls before deadline, 0 ms sleep) and a separate per-request abort bound so
// host CPU load never aborts the first /api/kernel/status probe while a genuinely hung endpoint still fails fast.
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
let activeRequestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
vi.mock("../src/daemon-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/daemon-lifecycle.js")>();
  return {
    ...actual,
    waitForKernelReady: (url: string) => {
      let virtualNow = 0;
      return actual.waitForKernelReady(url, 30, 10, {
        now: () => virtualNow,
        sleep: (ms: number) => { virtualNow += ms; return Promise.resolve(); },
        requestTimeoutMs: activeRequestTimeoutMs,
      });
    },
  };
});
const servers: http.Server[] = [];
const timers: ReturnType<typeof setTimeout>[] = [];
afterEach(async () => {
  for (const timer of timers.splice(0)) clearTimeout(timer);
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => { resolve(); })); }
  activeRequestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  vi.restoreAllMocks(); resetFetchAllowlist(); process.exitCode = 0;
});
interface RunOptions {
  readonly kernelDelayMs?: number;
  readonly hangKernel?: boolean;
  readonly requestTimeoutMs?: number;
}
async function run(
  kernelState?: string,
  httpStatus = 200,
  summaryStatus = 200,
  kernelDetail = "fixture detail",
  kernelBody?: unknown,
  json = false,
  opts?: RunOptions,
) {
  activeRequestTimeoutMs = opts?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const received: string[] = [];
  const server = http.createServer((request, response) => {
    received.push(must(request.url, "request.url"));
    const kernel = request.url === "/api/kernel/status";
    if (kernel && opts?.hangKernel) return;
    const write = () => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(kernel ? httpStatus : request.url === "/api/rigs/summary" ? summaryStatus : 200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(kernel ? (kernelBody ?? { kernel_state: kernelState, detail: kernelDetail }) : request.url === "/api/rigs/summary" ? (summaryStatus === 200 ? [] : [{ id: "restorable-rig", name: "work", nodeCount: 1, lifecycleState: "recoverable" }]) : { ok: true }));
    };
    if (kernel && opts?.kernelDelayMs && opts.kernelDelayMs > 0) {
      timers.push(setTimeout(write, opts.kernelDelayMs));
    } else {
      write();
    }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); }); servers.push(server);
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${String(port)}`; allowFetchTarget(url);
  const lifecycleDeps: LifecycleDeps = { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: () => { throw new Error("must not spawn"); }, fetch: async (target) => fetch(target),
    kill: () => { throw new Error("must not signal"); }, exists: (file) => file === STATE_FILE,
    readFile: (file) => file === STATE_FILE ? JSON.stringify({ pid: process.pid, port, host: "127.0.0.1", db: ":memory:", startedAt: new Date().toISOString() }) : null,
    writeFile: () => { throw new Error("must not write"); }, removeFile: () => { throw new Error("must not remove"); },
    mkdirp: () => { throw new Error("must not mkdir"); }, openForAppend: () => { throw new Error("must not open"); }, isProcessAlive: () => true,
  };
  const errors: string[] = [];
  const logs: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
  vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
  await startCommand({ lifecycleDeps, clientFactory: (base) => new DaemonClient(base) }).parseAsync(["--all", ...(json ? ["--json"] : [])], { from: "user" });
  return { errors: errors.join("\n"), logs: logs.join("\n"), received, exitCode: process.exitCode ?? 0 };
}
describe("rig start kernel wait evidence", () => {
  it.each([false, true])("preserves a kernel refusal hint when json=%s", async (json) => {
    const refusal = { error: "outside_tailnet", message: "Denied", what_to_do: "Resolve kernel peer trust." };
    const result = await run(undefined, 403, 200, "unused", refusal, json);
    expect(result.received).toContain("/api/kernel/status");
    expect(result.received).not.toContain("/api/rigs/summary");
    expect(result.exitCode).toBe(1);
    if (json) expect(JSON.parse(result.logs)).toMatchObject(refusal);
    else expect(result.errors).toContain(refusal.what_to_do);
  });
  it.each([false, true])("workspaces-2ngyr: preserves a kernel refusal hint when /api/kernel/status is delayed 150ms (exceeding old 100ms budget) with json=%s", async (json) => {
    const refusal = { error: "outside_tailnet", message: "Denied", what_to_do: "Resolve kernel peer trust." };
    const result = await run(undefined, 403, 200, "unused", refusal, json, { kernelDelayMs: 150 });
    expect(result.received).toContain("/api/kernel/status");
    expect(result.received).not.toContain("/api/rigs/summary");
    expect(result.exitCode).toBe(1);
    if (json) expect(JSON.parse(result.logs)).toMatchObject(refusal);
    else expect(result.errors).toContain(refusal.what_to_do);
  });
  it("workspaces-2ngyr negative control: a genuinely hung /api/kernel/status still aborts at requestTimeoutMs and reports deadline state=unknown", async () => {
    const result = await run(undefined, 200, 200, "unused", undefined, false, { hangKernel: true, requestTimeoutMs: 40 });
    expect(result.received).toContain("/api/kernel/status");
    expect(result.received).not.toContain("/api/rigs/summary");
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("Kernel did not report ready before the deadline");
    expect(result.errors).toContain("state=unknown");
  });
  it.each([undefined, "booting"])("reports deadline evidence without asserting a kernel failure: %s", async (state) => {
    const result = await run(state);
    expect(result.errors).toContain("Kernel did not report ready before the deadline");
    expect(result.errors).toContain(`state=${state ?? "unknown"}`);
    expect(result.errors).not.toContain("Kernel failed to start");
    expect(result.exitCode).toBe(1);
    expect(result.received).not.toContain("/api/rigs/summary");
  });
  it("reports an unsuccessful status read as unknown, without a terminal failure claim", async () => {
    const result = await run(undefined, 503);
    expect(result.errors).toContain("Kernel did not report ready before the deadline");
    expect(result.errors).toContain("state=unknown");
    expect(result.errors).not.toContain("Kernel failed to start");
    expect(result.exitCode).toBe(1); expect(result.received).not.toContain("/api/rigs/summary");
  });
  it.each(["auth_blocked", "spec_missing", "bootstrap_failed", "degraded"])("retains an actually reported terminal failure: %s", async (state) => {
    const result = await run(state);
    expect(result.errors).toContain(`Kernel failed to start: state=${state}, detail=fixture detail`);
    expect(result.exitCode).toBe(1); expect(result.received).not.toContain("/api/rigs/summary");
  });
  it.each(["skipped", "ready", "partial_ready"])("retains restore discovery for %s", async (state) => {
    const result = await run(state);
    expect(result.errors).toBe(""); expect(result.exitCode).toBe(0);
    expect(result.received).toContain("/api/rigs/summary");
  });
  it("names an already-managed kernel and how to bring it back, instead of blaming --no-kernel", async () => {
    const result = await run("skipped", 200, 200, "kernel rig already managed");
    expect(result.logs).not.toContain("--no-kernel or test mode");
    expect(result.logs).toContain("kernel rig already managed");
    expect(result.logs).toContain("rig up kernel --existing");
    expect(result.errors).toBe(""); expect(result.exitCode).toBe(0);
    expect(result.received).toContain("/api/rigs/summary");
  });
  it("keeps the opt-out explanation when the kernel was skipped on purpose", async () => {
    const result = await run("skipped", 200, 200, "OPENRIG_NO_KERNEL=1");
    expect(result.logs).toContain("Kernel auto-boot skipped (--no-kernel or test mode)");
    expect(result.logs).not.toContain("rig up kernel --existing");
  });
});

it.each([401, 503])("does not report successful empty restore discovery after HTTP %s", async (status) => {
  const result = await run("ready", 200, status);
  expect(result.exitCode).toBe(1);
  expect(result.errors).toContain(`HTTP ${String(status)}`);
  expect(result.received).toContain("/api/rigs/summary");
  expect(result.received).not.toContain("/api/rigs/restorable-rig/up");
  expect(result.received.filter((path) => path.endsWith("/up"))).toEqual([]);
});

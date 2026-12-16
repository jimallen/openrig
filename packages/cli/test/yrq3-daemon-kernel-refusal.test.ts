import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { daemonCommand } from "../src/commands/daemon.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

const fixture = vi.hoisted(() => ({ port: 0 }));
vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => undefined }));
vi.mock("../src/daemon-lifecycle.js", async (original) => {
  const actual = await original<typeof import("../src/daemon-lifecycle.js")>();
  return { ...actual, startDaemon: vi.fn(() => Promise.resolve({ pid: 1, port: fixture.port, host: "127.0.0.1" })) };
});
vi.mock("../src/system-preflight.js", () => ({ SystemPreflight: class { run() { return Promise.resolve({ ready: true, checks: [] }); } }, quietPreflightExec: () => Promise.resolve("") }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetFetchAllowlist(); process.exitCode = undefined; });

it("reports the kernel refusal from daemon start's readiness wait", async () => {
  const received: string[] = [];
  const server = http.createServer((request, response) => {
    received.push(request.url ?? "");
    response.writeHead(403, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "outside_tailnet", message: "Denied", what_to_do: "Resolve kernel peer trust." }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fixture.port = (server.address() as { port: number }).port;
  allowFetchTarget(`http://127.0.0.1:${String(fixture.port)}`);
  vi.stubEnv("OPENRIG_SESSION_NAME", "");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
  vi.stubEnv("OPENRIG_HC_NO_START_CORE", "1");
  const errors: string[] = [];
  vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => { errors.push(x.join(" ")); });
  try {
    await daemonCommand(asLifecycleDeps({})).parseAsync(["start", "--wait-for-kernel", "--wait-for-kernel-ms", "150"], { from: "user" });
    expect(received).toContain("/api/kernel/status");
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Resolve kernel peer trust.");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }
});

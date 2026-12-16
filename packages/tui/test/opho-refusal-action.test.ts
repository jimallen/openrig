import { expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { driveRestoreLifecycle } from "../src/crash-cart/restore-lifecycle.js";

it("stops a restore action at a guided refusal without another poll", async () => {
  const routes: string[] = [];
  const report = vi.fn();
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (url, init) => {
    routes.push(new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname);
    if (init?.method === "POST") return Promise.resolve(Response.json({ fleetAttemptId: "attempt", status: "running" }));
    return Promise.resolve(Response.json({ error: "outside_tailnet", what_to_do: "Connect first." }, { status: 403 }));
  } }).forAction();
  await expect(driveRestoreLifecycle({ client, onFrame: () => { /* noop */ }, isCancelRequested: () => false,
    sleep: async () => { /* noop */ }, maxPolls: 3, maxConsecutiveErrors: 2 })).rejects.toThrow("Connect first.");
  expect(routes).toEqual(["/api/crash-cart/restore-fleet", "/api/crash-cart/restore-fleet/attempt"]);
  expect(report).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action" }));
});

it("stops a restore action at a guided cancel refusal without polling", async () => {
  const routes: string[] = [];
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: (url) => {
    routes.push(new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname);
    return Promise.resolve(Response.json({ error: "outside_tailnet", what_to_do: "Connect first." }, { status: 403 }));
  } }).forAction();
  await expect(driveRestoreLifecycle({ client, attemptId: "attempt", onFrame: () => { /* noop */ }, isCancelRequested: () => true,
    sleep: async () => { /* noop */ }, maxPolls: 2, maxConsecutiveErrors: 1 })).rejects.toThrow("Connect first.");
  expect(routes).toEqual(["/api/crash-cart/restore-fleet/attempt/cancel"]);
});

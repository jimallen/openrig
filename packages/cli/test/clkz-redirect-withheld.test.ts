// workspaces-clkz, carried to the seat credential by workspaces-06u5: a credential-bearing request whose daemon redirects it to a
// different origin is not re-sent with the credential; the client records why (cross-origin-redirect) on the refusal it returns, and
// the refusal hint says so. Since workspaces-06u5 the only credential the client adds is the seat credential (the terminal token, and
// its not-eligible-destination annotation, are gone), and the refusal a withheld seat credential gets is 403 seat_credential_required.
// The peer-trust gate's 403 outside_tailnet is not caused by the credential, so it is never annotated.
import { expect, it, vi } from "vitest";
import http from "node:http";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { DaemonClient } from "../src/client.js";
import { printRefusalHint } from "../src/daemon-refusal.js";
import { contextCommand } from "../src/commands/context.js";
import { Command } from "commander";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

async function redirectedTo(refusal: { error: string }, status = 403): Promise<{ data: Record<string, unknown>; targetCredential: string | string[] | undefined }> {
  let targetCredential: string | string[] | undefined;
  const target = http.createServer((req, res) => { targetCredential = req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()]; res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(refusal)); });
  await new Promise<void>((resolve, reject) => target.once("error", reject).listen(0, "127.0.0.1", resolve));
  const targetAddress = target.address();
  if (!targetAddress || typeof targetAddress === "string") throw new Error("Expected TCP listener");
  const targetUrl = `http://127.0.0.1:${String(targetAddress.port)}`;
  const origin = http.createServer((_req, res) => { res.writeHead(307, { location: `${targetUrl}/write` }); res.end(); });
  await new Promise<void>((resolve, reject) => origin.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = origin.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-clkz-redirect-seat-credential");
    allowFetchTarget(targetUrl);
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, { connectionOwnership: { ownedByCurrentUser: () => true }, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
    const response = await client.post<Record<string, unknown>>("/write", {});
    return { data: response.data, targetCredential };
  } finally {
    vi.unstubAllEnvs(); resetFetchAllowlist();
    await Promise.all([new Promise<void>((resolve) => origin.close(() => { resolve(); })), new Promise<void>((resolve) => target.close(() => { resolve(); }))]);
  }
}

it("records withholding when a home request with the seat credential redirects to a different origin that refuses it for want of one", async () => {
  const { data, targetCredential } = await redirectedTo({ error: "seat_credential_required" });
  expect(targetCredential).toBeUndefined();
  expect(data).toEqual({ error: "seat_credential_required", withheld_reason: "cross-origin-redirect" });
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  try {
    printRefusalHint(data);
    expect(diagnostic).toHaveBeenCalledWith("The credential was not sent after a redirect to a different origin.");
  } finally { diagnostic.mockRestore(); }
});

it("does not annotate the peer-trust gate's outside_tailnet refusal: no credential would have changed it", async () => {
  const { data, targetCredential } = await redirectedTo({ error: "outside_tailnet" });
  expect(targetCredential).toBeUndefined();
  expect(data).toEqual({ error: "outside_tailnet" });
});

it("reports a real cross-origin withheld credential response at HTTP 401 through context", async () => {
  const { data, targetCredential } = await redirectedTo({ error: "seat_credential_required" }, 401);
  expect(targetCredential).toBeUndefined();
  expect(data).toEqual({ error: "seat_credential_required", withheld_reason: "cross-origin-redirect" });
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (path: string) => path === STATE_FILE,
      readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 401, data }) }),
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(contextCommand(deps));
    await program.parseAsync(["node", "rig", "context", "list", "--json"]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      ok: false,
      error: "seat_credential_required",
      withheld_reason: "cross-origin-redirect",
    });
    expect(error.mock.calls.flat().join("\n")).toContain("The credential was not sent after a redirect to a different origin.");
    expect(process.exitCode).toBe(1);
  } finally { error.mockRestore(); log.mockRestore(); process.exitCode = previousExit; }
});

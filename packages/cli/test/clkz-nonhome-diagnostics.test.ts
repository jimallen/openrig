import { expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { printRefusalHint } from "../src/daemon-refusal.js";
import { daemonHostRows } from "../src/host-readiness.js";
import { fetchProtectedDoctorHostRows } from "../src/commands/doctor.js";
import http from "node:http";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

it("keeps a non-home 401 intact and adds a client withholding fact for JSON and human diagnostics", async () => {
  const fetchImpl: typeof fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "unauthorized", message: "server says no" }), { status: 401 }));
  const client = new DaemonClient("http://203.0.113.4:7433", { fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  const response = await client.post<Record<string, unknown>>("/write", {});
  expect(response.data).toEqual({ error: "unauthorized", message: "server says no", withheld_reason: "not-eligible-destination" });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    printRefusalHint(response.data);
    expect(error).toHaveBeenCalledWith("The home token was not sent because that target is not the home daemon.");
  } finally { error.mockRestore(); }
});

it("doctor annotates the actual non-home target even when it responds successfully", async () => {
  const server = http.createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end('{"rows":[]}'); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    allowFetchTarget(`http://localhost.:${address.port}`);
    const result = await fetchProtectedDoctorHostRows(`http://localhost.:${address.port}`, { seatShell: false, runtimes: null });
    expect(result).toMatchObject({ status: 200, withheldReason: "not-eligible-destination" });
    expect(daemonHostRows(result, false)[0]?.message).toContain("not-eligible-destination");
  } finally { resetFetchAllowlist(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

it("doctor reports a non-home target's token withholding reason", () => {
  const response = { status: 401, rows: null, withheldReason: "not-eligible-destination" };
  expect(daemonHostRows(response, false)[0]?.message).toContain("not-eligible-destination");
  expect(daemonHostRows({ status: 200, rows: [], withheldReason: "not-eligible-destination" }, false)[0]?.message).toContain("not-eligible-destination");
  expect(daemonHostRows({ status: 0, rows: null, withheldReason: "not-eligible-destination" }, false)[0]?.message).toContain("not-eligible-destination");
});

it("records withholding when a home request redirects to a different origin that returns 401", async () => {
  let targetAuthorization: string | undefined;
  const target = http.createServer((req, res) => { targetAuthorization = req.headers.authorization; res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"unauthorized"}'); });
  await new Promise<void>((resolve, reject) => target.once("error", reject).listen(0, "127.0.0.1", resolve));
  const targetAddress = target.address();
  if (!targetAddress || typeof targetAddress === "string") throw new Error("Expected TCP listener");
  const targetUrl = `http://127.0.0.1:${targetAddress.port}`;
  const origin = http.createServer((_req, res) => { res.writeHead(307, { location: `${targetUrl}/write` }); res.end(); });
  await new Promise<void>((resolve, reject) => origin.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = origin.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-clkz-redirect");
    allowFetchTarget(targetUrl);
    const client = new DaemonClient(`http://127.0.0.1:${address.port}`, { connectionOwnership: { ownedByCurrentUser: () => true }, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
    const response = await client.post<Record<string, unknown>>("/write", {});
    expect(targetAuthorization).toBeUndefined();
    expect(response.data).toEqual({ error: "unauthorized", withheld_reason: "cross-origin-redirect" });
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      printRefusalHint(response.data);
      expect(diagnostic).toHaveBeenCalledWith("The home token was not sent after a redirect to a different origin.");
    } finally { diagnostic.mockRestore(); }
  } finally {
    vi.unstubAllEnvs(); resetFetchAllowlist();
    await Promise.all([new Promise<void>((resolve) => origin.close(() => resolve())), new Promise<void>((resolve) => target.close(() => resolve()))]);
  }
});

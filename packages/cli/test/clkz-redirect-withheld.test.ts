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
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

async function redirectedTo(refusal: { error: string }): Promise<{ data: Record<string, unknown>; targetCredential: string | string[] | undefined }> {
  let targetCredential: string | string[] | undefined;
  const target = http.createServer((req, res) => { targetCredential = req.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()]; res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify(refusal)); });
  await new Promise<void>((resolve, reject) => target.once("error", reject).listen(0, "127.0.0.1", resolve));
  const targetAddress = target.address();
  if (!targetAddress || typeof targetAddress === "string") throw new Error("Expected TCP listener");
  const targetUrl = `http://127.0.0.1:${targetAddress.port}`;
  const origin = http.createServer((_req, res) => { res.writeHead(307, { location: `${targetUrl}/write` }); res.end(); });
  await new Promise<void>((resolve, reject) => origin.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = origin.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-clkz-redirect-seat-credential");
    allowFetchTarget(targetUrl);
    const client = new DaemonClient(`http://127.0.0.1:${address.port}`, { connectionOwnership: { ownedByCurrentUser: () => true }, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
    const response = await client.post<Record<string, unknown>>("/write", {});
    return { data: response.data, targetCredential };
  } finally {
    vi.unstubAllEnvs(); resetFetchAllowlist();
    await Promise.all([new Promise<void>((resolve) => origin.close(() => resolve())), new Promise<void>((resolve) => target.close(() => resolve()))]);
  }
}

it("records withholding when a home request with the seat credential redirects to a different origin that refuses it for want of one", async () => {
  const { data, targetCredential } = await redirectedTo({ error: "seat_credential_required" });
  expect(targetCredential).toBeUndefined();
  expect(data).toEqual({ error: "seat_credential_required", withheld_reason: "cross-origin-redirect" });
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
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

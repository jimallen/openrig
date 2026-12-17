import http from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { localConnectionLocality, localConnectionOwnership } from "../src/adapters/connection-ownership.js";
import { remoteRawRequest } from "../src/adapters/remote-daemon-http.js";
import { must } from "./helpers/must.js";

afterEach(() => vi.restoreAllMocks());
async function listener() {
  const requests: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { requests.push(req.headers.authorization); res.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  return { url: `http://127.0.0.1:${String(address.port)}`, requests, close: () => new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })) };
}

// workspaces-06u5: no bearer goes out any more, so a host request carries no credential, and the ownership check
// (verified-credential-fetch: credentialFetch checks the peer only for a request with Authorization or the seat credential) no
// longer runs on this path. This row pins that measured behaviour: the request reaches a local listener of unproved ownership,
// with no Authorization. Whether the refusal must still apply without a credential is named for the security review.
it("remoteRawRequest carries no credential, so a local listener of unproved ownership is reached with no Authorization and no ownership check", async () => {
  const peer = await listener();
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  const host = { id: "fixture", transport: "http" as const, url: peer.url };
  const opts = { timeoutMs: 1000 };
  try {
    expect(await remoteRawRequest(host, "/probe", opts)).toMatchObject({ ok: true });
    expect(peer.requests).toEqual([undefined]);
    expect(ownership).not.toHaveBeenCalled();
  } finally { await peer.close(); }
});





const ownIpv4 = Object.values(networkInterfaces()).flatMap(entries => entries ?? []).filter(entry => !entry.internal && entry.family === "IPv4");
it.runIf(ownIpv4.length > 0)("classifies an address on this machine's non-loopback IPv4 interface as local", () => {
  const addresses = ownIpv4;
  expect(addresses.length, "positive control: a non-loopback IPv4 interface exists").toBeGreaterThan(0);
  const address = must(addresses[0]).address;
  expect(localConnectionLocality.isLocal({ local: { address: "127.0.0.1", port: 1000 }, peer: { address, port: 2000 } })).toBe(true);
  expect(localConnectionLocality.isLocal({ local: { address: "127.0.0.1", port: 1000 }, peer: { address: "198.51.100.7", port: 2000 } })).toBe(false);
});

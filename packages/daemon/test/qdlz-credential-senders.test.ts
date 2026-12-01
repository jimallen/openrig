import http from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { localConnectionLocality, localConnectionOwnership } from "../src/adapters/connection-ownership.js";
import { remoteRawRequest } from "../src/adapters/remote-daemon-http.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";

afterEach(() => vi.restoreAllMocks());
async function listener() {
  const requests: Array<string | undefined> = [];
  const server = http.createServer((req, res) => { requests.push(req.headers.authorization); res.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

it("remoteRawRequest withholds the bearer from a local unowned listener", async () => {
  const peer = await listener();
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  const host = { id: "fixture", transport: "http" as const, url: peer.url, bearer_env: "TOKEN" };
  const opts = { credentialFiles: NO_CREDENTIAL_FILES, env: { TOKEN: "synthetic-token" }, timeoutMs: 1000 };
  try {
    const refused = await remoteRawRequest(host, "/probe", opts);
    expect(peer.requests).toEqual([]);
    expect(refused).toMatchObject({ ok: false, kind: "network" });
    expect(ownership).toHaveBeenCalled();
    ownership.mockReturnValue(true);
    expect(await remoteRawRequest(host, "/probe", opts)).toMatchObject({ ok: true });
    expect(peer.requests).toEqual(["Bearer synthetic-token"]);
  } finally { await peer.close(); }
});





const ownIpv4 = Object.values(networkInterfaces()).flatMap(entries => entries ?? []).filter(entry => !entry.internal && entry.family === "IPv4");
it.runIf(ownIpv4.length > 0)("classifies an address on this machine's non-loopback IPv4 interface as local", () => {
  const addresses = ownIpv4;
  expect(addresses.length, "positive control: a non-loopback IPv4 interface exists").toBeGreaterThan(0);
  const address = addresses[0]!.address;
  expect(localConnectionLocality.isLocal({ local: { address: "127.0.0.1", port: 1000 }, peer: { address, port: 2000 } })).toBe(true);
  expect(localConnectionLocality.isLocal({ local: { address: "127.0.0.1", port: 1000 }, peer: { address: "198.51.100.7", port: 2000 } })).toBe(false);
});

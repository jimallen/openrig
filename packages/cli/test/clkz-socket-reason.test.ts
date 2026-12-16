import http from "node:http";
import { expect, it, vi } from "vitest";

vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return { ...net, connect: (...args: Parameters<typeof net.connect>) => {
    const socket = net.connect(...args);
    Object.defineProperty(socket, "localAddress", { value: undefined, configurable: true });
    return socket;
  } };
});

it("names missing socket coordinates and sends no request", async () => {
  const { verifiedHomeFetch } = await import("../src/verified-home-fetch.js");
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true });
    await expect(guarded(`http://127.0.0.1:${String(address.port)}/write`, { method: "POST", headers: { Authorization: "Bearer synthetic" } })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "socket-coordinates-missing" });
    expect(requests).toBe(0);
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })); }
});

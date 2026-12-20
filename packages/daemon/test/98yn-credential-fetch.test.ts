import http from "node:http";
import type { NetConnectOpts, Socket } from "node:net";
import { expect, it, vi } from "vitest";

const netOverride: { remoteAddress: string | null; connectCalls: number } = vi.hoisted(() => ({ remoteAddress: null, connectCalls: 0 }));
vi.mock("node:net", async () => {
  const actual = await vi.importActual<typeof import("node:net")>("node:net");
  function connect(options: NetConnectOpts, connectionListener?: () => void): Socket;
  function connect(port: number, host?: string, connectionListener?: () => void): Socket;
  function connect(path: string, connectionListener?: () => void): Socket;
  function connect(first: NetConnectOpts | number | string, second?: string | (() => void), third?: () => void): Socket {
    netOverride.connectCalls += 1;
    const socket = typeof first === "number"
      ? typeof second === "string"
        ? actual.connect(first, second, third)
        : actual.connect(first, undefined, second)
      : typeof first === "string"
        ? actual.connect(first, typeof second === "function" ? second : undefined)
        : actual.connect(first, typeof second === "function" ? second : undefined);
    if (netOverride.remoteAddress !== null) {
      Object.defineProperty(socket, "remoteAddress", { value: netOverride.remoteAddress, configurable: true });
    }
    return socket;
  }
  return { ...actual, connect, default: { ...actual, connect } };
});

import { localConnectionOwnership } from "../src/adapters/connection-ownership.js";
import { safeCredentialFetch, verifiedHomeFetch } from "../src/adapters/verified-credential-fetch.js";

it("does not inspect a loopback socket even when carrying a credential", async () => {
  const received: (string | undefined)[] = [];
  const server = http.createServer((request, response) => { received.push(request.headers.authorization); response.end("ok"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const inspect = vi.fn(() => false);
    const response = await verifiedHomeFetch(fetch, { ownedByCurrentUser: inspect })(`http://127.0.0.1:${String(address.port)}/`, { method: "POST", headers: { authorization: "Bearer synthetic" }, body: "x" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(received).toEqual(["Bearer synthetic"]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
});

it("CLI opt-in skips local inspection while the default still refuses an unverified socket", async () => {
  const received: string[] = [];
  const server = http.createServer((request, response) => { received.push(request.headers.authorization ?? ""); response.end("ok"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const inspect = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const url = `http://127.0.0.1:${String(address.port)}/`;
    const options = { method: "POST", headers: { authorization: "Bearer synthetic" }, body: "x" };
    await expect(safeCredentialFetch()(url, options)).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(inspect).toHaveBeenCalled();
    inspect.mockClear();
    const response = await safeCredentialFetch(fetch, undefined, { trustLoopback: true })(url, options);
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(received).toEqual(["Bearer synthetic"]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
});

it("keeps ownership checks for a non-loopback hostname even if it resolves to loopback", async () => {
  const received: string[] = [];
  const server = http.createServer((_request, response) => { received.push("request"); response.end("ok"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const inspect = vi.fn(() => false);
    await expect(verifiedHomeFetch(fetch, { ownedByCurrentUser: inspect })(`http://localhost.:${String(address.port)}/`, {
      method: "POST", headers: { authorization: "Bearer synthetic" }, body: "x",
    })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(inspect).toHaveBeenCalled();
    expect(received).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
});

it("keeps ownership checks for a loopback hostname when the connected peer address is non-loopback", async () => {
  const received: string[] = [];
  const server = http.createServer((_request, response) => { received.push("request"); response.end("ok"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  netOverride.remoteAddress = "192.0.2.1";
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const seenPeers: string[] = [];
    const inspect = vi.fn((connection: { peer: { address: string } }) => { seenPeers.push(connection.peer.address); return false; });
    await expect(verifiedHomeFetch(fetch, { ownedByCurrentUser: inspect })(`http://127.0.0.1:${String(address.port)}/`, {
      method: "POST", headers: { authorization: "Bearer synthetic" }, body: "x",
    })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(inspect).toHaveBeenCalled();
    expect(seenPeers).toEqual(["192.0.2.1"]);
    expect(received).toEqual([]);
  } finally {
    netOverride.remoteAddress = null;
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
});

it("refuses non-http/https protocols before opening a socket (workspaces-39r49 L729(1) M1)", async () => {
  const inspect = vi.fn(() => true);
  netOverride.connectCalls = 0;
  try {
    await expect(verifiedHomeFetch(fetch, { ownedByCurrentUser: inspect })("ftp://127.0.0.1:1/secret", {
      method: "POST", headers: { authorization: "Bearer synthetic" }, body: "x",
    })).rejects.toThrow(new TypeError("Unsupported protocol"));
    expect(netOverride.connectCalls).toBe(0);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    netOverride.connectCalls = 0;
  }
});

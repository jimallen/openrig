import http from "node:http";
import { expect, it, vi } from "vitest";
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
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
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
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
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
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

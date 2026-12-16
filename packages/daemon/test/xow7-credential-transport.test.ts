import http from "node:http";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { dominantReason, safeCredentialFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { localConnectionOwnership } from "../src/adapters/connection-ownership.js";
import { remoteJsonRequest } from "../src/adapters/remote-daemon-http.js";

it("checks the resolved local peer even for an explicit remote-style target", async () => {
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end("ok"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const url = `http://localhost.:${String(address.port)}`;
    const headers = { authorization: "Bearer synthetic-host-token" };
    let own = false;
    const fetchProtected = verifiedLocalFetch(fetch, { ownedByCurrentUser: () => own });
    await expect(fetchProtected(url, { headers })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    own = true;
    await (await fetchProtected(url, { headers })).text();
    expect(seen).toEqual(["Bearer synthetic-host-token"]);
    // A true-remote classification retains the configured bearer without claiming local ownership.
    own = false;
    const remote = verifiedLocalFetch(fetch, { ownedByCurrentUser: () => own }, { isLocal: () => false });
    await (await remote(url, { headers })).text();
    expect(seen).toEqual(["Bearer synthetic-host-token", "Bearer synthetic-host-token"]);
    const unknown = verifiedLocalFetch(fetch, { ownedByCurrentUser: () => true }, { isLocal: () => { throw new Error("unavailable"); } });
    await expect(unknown(url, { headers })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    const throwing = verifiedLocalFetch(fetch, { ownedByCurrentUser: () => { throw new Error("ownership adapter failed"); } }, { isLocal: () => true });
    await expect(throwing(url, { method: "POST", headers })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
    expect(seen).toHaveLength(2);
  } finally {
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
});



it("refuses an opaque injected transport even when a protector lacks an ownership port", async () => {
  const opaque = vi.fn<typeof fetch>();
  const incomplete = { ownership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };
  Reflect.deleteProperty(incomplete, "ownership");
  const protect = safeCredentialFetch(opaque, incomplete);
  await expect(protect("http://127.0.0.1:1", { headers: { authorization: "Bearer synthetic-token" } }))
    .rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
  expect(opaque).not.toHaveBeenCalled();
});

// workspaces-06u5: the host client carries no credential, so the ownership refusal (which guards a credential) no longer runs on
// it; this row pins that measured behaviour, named for the security review (see qdlz-credential-senders).
it("the daemon's configured host client carries no credential, so a local socket of unproved ownership is reached", async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.end("{}"); });
  await new Promise<void>((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const result = await remoteJsonRequest({ id: "alias", transport: "http", url: `http://127.0.0.1:${String(address.port)}` }, "/probe", {
      method: "GET", timeoutMs: 1000,
    });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(requests).toBe(1);
    expect(ownership).not.toHaveBeenCalled();
  } finally {
    ownership.mockRestore();
    await new Promise<void>((resolveClose, reject) => { server.close((error) => { if (error) reject(error); else resolveClose(); }); });
  }
});

it("retains fetch response decompression for an explicitly configured remote", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" });
    res.end(gzipSync('{"ok":true}'));
  });
  await new Promise<void>((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const remote = verifiedLocalFetch(fetch, { ownedByCurrentUser: () => false }, { isLocal: () => false });
    const response = await remote(`http://127.0.0.1:${String(address.port)}`, { headers: { authorization: "Bearer synthetic-token" } });
    expect(await response.json()).toEqual({ ok: true });
  } finally {
    await new Promise<void>((resolveClose, reject) => { server.close((error) => { if (error) reject(error); else resolveClose(); }); });
  }
});

it("does not claim that a redirected request was never sent when the next connection is refused", async () => {
  let count = 0;
  const server = http.createServer((_req, res) => {
    count++;
    res.writeHead(307, { location: "/next" });
    res.end();
  });
  await new Promise<void>((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    let checks = 0;
    const protectedFetch = verifiedLocalFetch(fetch, { ownedByCurrentUser: () => ++checks === 1 });
    await expect(protectedFetch(`http://127.0.0.1:${String(address.port)}/first`, {
      method: "POST", headers: { authorization: "Bearer synthetic-hook-token" }, body: "{}",
    })).rejects.not.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(count).toBe(1);
    expect(checks).toBe(2);
  } finally {
    await new Promise<void>((resolveClose, reject) => { server.close((error) => { if (error) reject(error); else resolveClose(); }); });
  }
});

// workspaces-06u5 (D3): the activity hook token is deleted, so the relay sends no Authorization (a leftover variable is ignored); it still
// sends only through its packaged guard, and a copy whose guard is missing sends nothing.
it("the managed hook copy sends with its packaged guard and fails closed if that guard is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xow7-hook-"));
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end("{}"); });
  await new Promise<void>((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
  try {
    const assets = resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts");
    const relay = join(dir, "activity-relay.cjs");
    const helper = join(dir, "credential-transport.mjs");
    await copyFile(join(assets, "activity-relay.cjs"), relay);
    await copyFile(join(assets, "credential-transport.mjs"), helper);
    expect(await readFile(helper)).toEqual(await readFile(join(assets, "credential-transport.mjs")));
    const requireFile = createRequire(import.meta.url);
    const hook = requireFile(relay) as { postHookPayload: (payload: object, env: NodeJS.ProcessEnv) => Promise<void> };
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const env = { OPENRIG_URL: `http://127.0.0.1:${String(address.port)}`, OPENRIG_ACTIVITY_HOOK_TOKEN: "synthetic-hook-leftover" };
    await hook.postHookPayload({ eventFamily: "test" }, env);
    expect(seen).toEqual([undefined]);
    const missingDir = await mkdtemp(join(dir, "missing-"));
    const missingRelay = join(missingDir, "activity-relay.cjs");
    await copyFile(relay, missingRelay);
    const missingHook = requireFile(missingRelay) as typeof hook;
    await missingHook.postHookPayload({ eventFamily: "test" }, env);
    expect(seen).toEqual([undefined]);
  } finally {
    await new Promise<void>((resolveClose, reject) => { server.close((error) => { if (error) reject(error); else resolveClose(); }); });
    await rm(dir, { recursive: true, force: true });
  }
});

it("dominantReason ignores explicit undefined count properties instead of turning Math.max into NaN (oi4t.23.83 F11)", () => {
  const counts: Record<string, number | undefined> = { "inspection-timeout": 2 };
  Object.defineProperty(counts, "no-matching-socket", { value: undefined, enumerable: true });
  expect(dominantReason(counts, "ambiguous-socket")).toBe("inspection-timeout");
});

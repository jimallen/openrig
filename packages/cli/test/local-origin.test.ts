import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalOrigin } from "../src/local-origin.js";
import { DaemonClient, remoteDaemonClient } from "../src/client.js";
import { resolveOriginSelfHostId } from "../src/daemon-lifecycle.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

let home: string;
let dbPath: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "openrig-qa-origin-"));
  dbPath = join(home, "source.sqlite");
  vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_DB", dbPath);
  vi.stubEnv("RIGGED_DB", ""); vi.stubEnv("OPENRIG_URL", "http://forwarded-endpoint:7433");
  vi.stubEnv("RIGGED_URL", ""); vi.stubEnv("OPENRIG_SESSION_NAME", "rig-admin@ops");
  vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(home, {recursive: true, force: true}); });
function seed(id: string, file = dbPath) {
  const db = new Database(file);
  db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT, minted_at TEXT, reconciled_at TEXT)");
  db.prepare("INSERT INTO self_host_identity VALUES (1, ?, '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')").run(id); db.close();
}
function client(targetId?: string) {
  const requests: {url: string; headers: Record<string,string>}[] = [];
  const factory = (url: string) => new DaemonClient(url, { fetchImpl: ((input, init) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({url: reqUrl, headers: Object.fromEntries(new Headers(init?.headers).entries())});
    return Promise.resolve(new Response(JSON.stringify(reqUrl.endsWith("/healthz") ? {selfHostId: targetId} : {ok:true})));
  }) });
  return {requests, factory};
}
describe("local durable origin", () => {
  it("does not create a missing database or infer the remote identity", async () => {
    expect(readLocalOrigin()).toBeUndefined(); expect(existsSync(dbPath)).toBe(false);
    const fetch = vi.fn(() => Promise.resolve(({ok:true,json:()=>Promise.resolve({selfHostId:"wrong-destination"})})));
    expect(await resolveOriginSelfHostId(asLifecycleDeps({ fetch }))).toBeUndefined(); expect(fetch).not.toHaveBeenCalled();
  });
  it("reads the minted id despite a different configured display name", () => {
    seed("host-a1b2c3d4"); writeFileSync(join(home,"config.json"),JSON.stringify({host:{name:"new-display-name"}}));
    expect(readLocalOrigin()).toBe("host-a1b2c3d4");
  });
  it("keeps explicit DB configuration above the previous launch record", () => {
    seed("configured-origin"); const previous=join(home,"old.sqlite"); seed("old-origin",previous);
    writeFileSync(join(home,"daemon.json"),JSON.stringify({db:previous})); expect(readLocalOrigin()).toBe("configured-origin");
  });
  it("retains an explicit --db from the last launch when no DB override exists", () => {
    seed("launch-origin"); vi.stubEnv("OPENRIG_DB","");
    writeFileSync(join(home,"daemon.json"),JSON.stringify({db:dbPath})); expect(readLocalOrigin()).toBe("launch-origin");
  });
  it("honors a file-configured DB", () => {
    seed("file-origin"); vi.stubEnv("OPENRIG_DB","");
    writeFileSync(join(home,"config.json"),JSON.stringify({db:{path:dbPath}})); expect(readLocalOrigin()).toBe("file-origin");
  });
  it.each(["", "local", "localhost", "has@separator"])("does not promote invalid identity %s", id => {
    seed(id); expect(readLocalOrigin()).toBeUndefined();
  });
  it("unreadable schema stays unknown", () => { writeFileSync(dbPath,"not sqlite"); expect(readLocalOrigin()).toBeUndefined(); });
});
describe("direct endpoint attribution", () => {
  it.each(["parent-origin", undefined])("carries origin when target %s is remote or unproved", async target => {
    seed("vm-origin"); const {factory,requests}=client(target); const c=factory("http://127.0.0.1:12345");
    await c.post("/write",{}); await c.post("/again",{});
    expect(requests.filter(r=>r.url.endsWith("/healthz"))).toHaveLength(1);
    expect(requests.at(-1)?.headers["x-openrig-session"]).toBe("rig-admin@ops@vm-origin");
  });
  it("does not send a token on the loopback locality health probe", async () => {
    seed("vm-origin");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "fixture-origin-token");
    const requests: { url: string; authorization: string | null }[] = [];
    const fetchImpl: typeof fetch = (url, init) => {
      const address = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      requests.push({ url: address, authorization: new Headers(init?.headers).get("authorization") });
      return Promise.resolve(new Response(JSON.stringify(address.endsWith("/healthz") ? { selfHostId: "vm-origin" } : { ok: true })));
    };
    const options = { fetchImpl, connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };
    await new DaemonClient("http://127.0.0.1:12345", options).post("/write", {});
    expect(requests[0]?.authorization).toBeNull();
    requests.length = 0;
    await new DaemonClient("http://foreign.example:12345", options).post("/write", {});
    expect(requests.every((request) => request.authorization === null)).toBe(true);
  });

  it("proven-local direct endpoint preserves bare addressing", async () => {
    seed("vm-origin"); const {factory,requests}=client("vm-origin"); await factory("http://alias:7433").post("/write",{});
    expect(requests.at(-1)?.headers["x-openrig-session"]).toBe("rig-admin@ops");
  });
  it("unknown origin delivers a durable uncertainty marker and diagnostic", async () => {
    const {factory,requests}=client("parent-origin"); await factory("http://parent:7433").post("/write",{});
    expect(requests.at(-1)?.headers).toMatchObject({"x-openrig-session":"rig-admin@ops","x-openrig-origin-unknown":"true"});
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Origin instance unknown"));
  });
  it("ordinary default local requests do not need an origin read/probe", async () => {
    vi.stubEnv("OPENRIG_URL",""); const {factory,requests}=client(); await factory("http://localhost:7433").post("/write",{});
    expect(requests).toHaveLength(1); expect(requests[0]?.headers).toMatchObject({"x-openrig-session":"rig-admin@ops"});
  });
  it("already-qualified sender survives unavailable local evidence", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME","rig-admin@ops@upstream"); const {factory,requests}=client(); await factory("http://parent:7433").post("/write",{});
    expect(requests).toHaveLength(1); expect(requests[0]?.headers["x-openrig-session"]).toBe("rig-admin@ops@upstream");
  });
  it("registered remote construction uses local durable fallback, never its target", async () => {
    seed("vm-origin"); const {factory,requests}=client("parent-origin"); await remoteDaemonClient(factory,"http://parent:7433").post("/write",{});
    expect(requests).toHaveLength(1); expect(requests[0]?.headers["x-openrig-session"]).toBe("rig-admin@ops@vm-origin");
  });
});

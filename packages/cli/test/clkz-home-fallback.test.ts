import { missingTokenForRefusal } from "../src/daemon-refusal.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ passwdHome: "" }));
vi.mock("node:os", async (importOriginal) => ({ ...await importOriginal<typeof import("node:os")>(), homedir: () => state.passwdHome }));
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

it("reads the passwd home token when HOME and OPENRIG_HOME are absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clkz-passwd-")); dirs.push(dir); state.passwdHome = dir;
  mkdirSync(join(dir, ".openrig")); writeFileSync(join(dir, ".openrig", "terminal-token"), "synthetic-passwd-token", { mode: 0o600 });
  vi.stubEnv("HOME", undefined); vi.stubEnv("OPENRIG_HOME", undefined); vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", undefined);
  const { DaemonClient } = await import("../src/client.js");
  let authorization: string | null = null;
  const fetchImpl: typeof fetch = (_input, init) => { authorization = new Headers(init?.headers).get("authorization"); return Promise.resolve(new Response("{}")); };
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null }, connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport) => transport });
  await client.post("/write", {});
  expect(authorization).toBe("Bearer synthetic-passwd-token");
});

it("names the passwd home source if its token is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clkz-passwd-")); dirs.push(dir); state.passwdHome = dir;
  vi.stubEnv("HOME", undefined); vi.stubEnv("OPENRIG_HOME", undefined); vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", undefined);
  const { DaemonClient } = await import("../src/client.js");
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 401 })));
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  const response = await client.post("/write", {});
  expect(missingTokenForRefusal(response.data as object)).toEqual({ source: "passwd-home", tokenPath: join(dir, ".openrig", "terminal-token") });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

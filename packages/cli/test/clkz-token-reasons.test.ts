import { missingTokenForRefusal } from "../src/daemon-refusal.js";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "clkz-token-")); dirs.push(dir); return dir; };

it.each(["OPENRIG_HOME", "HOME"] as const)("names the %s source when its token file is missing", async (source) => {
  const dir = scratch();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
  vi.stubEnv("HOME", dir);
  vi.stubEnv("OPENRIG_HOME", source === "OPENRIG_HOME" ? dir : undefined);
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 401 })));
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl: transport, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  const response = await client.post("/write", {});
  expect(missingTokenForRefusal(response.data as object)).toEqual({ source, tokenPath: join(dir, ...(source === "HOME" ? [".openrig", "terminal-token"] : ["terminal-token"])) });
  expect(transport).toHaveBeenCalledOnce();
});

it("names an unsafe token file as unreadable and sends no write", async () => {
  const dir = scratch();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", ""); vi.stubEnv("OPENRIG_HOME", dir);
  symlinkSync("missing", join(dir, "terminal-token"));
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = new DaemonClient("http://100.64.7.8:7433", { fetchImpl: transport, homeAddresses: { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 } });
  await expect(client.post("/write", {})).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "token-file-unreadable", source: "OPENRIG_HOME" });
  expect(transport).not.toHaveBeenCalled();
});

it("does not call an empty file missing or send a write", async () => {
  const dir = scratch();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", ""); vi.stubEnv("OPENRIG_HOME", dir);
  writeFileSync(join(dir, "terminal-token"), "", { mode: 0o600 });
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = new DaemonClient("http://100.64.7.8:7433", { fetchImpl: transport, homeAddresses: { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 } });
  await expect(client.post("/write", {})).rejects.toMatchObject({ reason: "token-file-empty", source: "OPENRIG_HOME" });
  expect(transport).not.toHaveBeenCalled();
});

it("sends no home bearer to an ineligible destination, allowing the server to decide", async () => {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-clkz-secret");
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = new DaemonClient("http://203.0.113.4:7433", { fetchImpl: transport, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  await expect(client.post("/write", {})).resolves.toMatchObject({ status: 200 });
  expect(transport).toHaveBeenCalledOnce();
  expect(new Headers(transport.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
});

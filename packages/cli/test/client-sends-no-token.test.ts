// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the daemon trusts the socket address, so the CLI's DaemonClient
// sends no terminal token on any request, whatever a leftover token env or token file holds, to an address this home's daemon serves or
// to any other. It replaces the home-token rule's tests (client-write-token, clkz-token-reasons, clkz-home-fallback, the
// terminalAuthHeaders rows of credential-file-reads): each token-file state they named is a row here, and none sends a token.
// The seat credential (workspaces-8en0) is the one credential the client still adds; its destination rule is client-seat-credential's.
// These tests inject an in-memory transport; its protector is a fake, never a network boundary.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { must } from "./helpers/must.js";

const LEFTOVER = "synthetic-06u5-leftover-terminal-token";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
const SERVED = ["http://100.64.7.8:7444", "http://192.0.2.4:7444"];
const FOREIGN = ["http://203.0.113.9:7444", "http://100.64.9.9:7444"];
const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

type TokenState = "env" | "file-0600" | "file-0644" | "file-link" | "file-empty" | "file-missing";
const STATES: TokenState[] = ["env", "file-0600", "file-0644", "file-link", "file-empty", "file-missing"];

/** A home whose token env or token file is in the given state (the env is cleared unless the state is "env"). */
function homeIn(state: TokenState): void {
  const dir = mkdtempSync(join(tmpdir(), "06u5-no-token-")); dirs.push(dir);
  vi.stubEnv("OPENRIG_HOME", dir);
  vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", "");
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", state === "env" ? LEFTOVER : "");
  const tokenPath = join(dir, "terminal-token");
  if (state === "file-0600") writeFileSync(tokenPath, LEFTOVER, { mode: 0o600 });
  if (state === "file-0644") writeFileSync(tokenPath, LEFTOVER, { mode: 0o644 });
  if (state === "file-empty") writeFileSync(tokenPath, "", { mode: 0o600 });
  if (state === "file-link") { writeFileSync(join(dir, "elsewhere"), LEFTOVER, { mode: 0o600 }); symlinkSync(join(dir, "elsewhere"), tokenPath); }
}

function recordingClient(url: string) {
  const seen: { method: string; authorization: string | null }[] = [];
  const fetchImpl: typeof fetch = (_input, init) => {
    seen.push({ method: (init?.method ?? "GET").toUpperCase(), authorization: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  };
  return { seen, client: new DaemonClient(url, { ...fakeProtection, fetchImpl, homeAddresses: HOME }) };
}

describe("workspaces-06u5: DaemonClient sends no terminal token", () => {
  for (const state of STATES) {
    it.each([...SERVED, ...FOREIGN])(`a home whose token is ${state}: every verb to %s goes out with no Authorization`, async (url) => {
      homeIn(state);
      const { seen, client } = recordingClient(url);
      await client.get("/api/rigs");
      await client.post("/api/write", {});
      await client.put("/api/write", {});
      await client.delete("/api/write");
      expect(seen.map((r) => r.method)).toEqual(["GET", "POST", "PUT", "DELETE"]);
      expect(seen.filter((r) => r.authorization !== null)).toEqual([]);
    });
  }

  it.each(SERVED)("homeFetch to %s, with a 0600 leftover token file and the token env set, sends no Authorization", async (url) => {
    homeIn("file-0600");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", LEFTOVER);
    const { seen, client } = recordingClient(url);
    const send = client.homeFetch();
    await send(`${url}/healthz`);
    await send(`${url}/api/write`, { method: "POST", body: "{}" });
    expect(seen).toEqual([{ method: "GET", authorization: null }, { method: "POST", authorization: null }]);
  });

  it("a write is sent whatever the token file holds (a refused or empty file no longer stops it)", async () => {
    for (const state of ["file-0644", "file-link", "file-empty"] as const) {
      homeIn(state);
      const { seen, client } = recordingClient(must(SERVED[0], "first served URL"));
      await expect(client.post("/api/write", {})).resolves.toMatchObject({ status: 200 });
      expect(seen).toEqual([{ method: "POST", authorization: null }]);
    }
  });

  it("CONTROL: a caller's own Authorization is passed through unchanged (the client adds none, and removes none)", async () => {
    homeIn("file-missing");
    const { seen, client } = recordingClient(must(FOREIGN[0], "first foreign URL"));
    await client.get("/api/rigs", { headers: { Authorization: "Bearer caller-own" } });
    expect(seen).toEqual([{ method: "GET", authorization: "Bearer caller-own" }]);
  });
});

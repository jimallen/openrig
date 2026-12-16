import http from "node:http";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { runProgram } from "../src/cli-error.js";
import { fetchProtectedDoctorHostRows } from "../src/commands/doctor.js";
import { SEAT_CREDENTIAL_ENV } from "@openrig/daemon/seat-credential";
import { must } from "./helpers/must.js";
// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the home terminal token is gone; the credential these rows guard
// is the seat's launch credential, the one credential DaemonClient adds. The refusal rule is unchanged.

afterEach(() => vi.unstubAllEnvs());

it.each([true, false])("exposes the inspection reason in the CLI error (json=%s)", async (json) => {
  let requests = 0;
  const server = http.createServer((_request, response) => { requests++; response.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-secret");
    const ownership = { ownedByCurrentUser: () => false, inspect: () => ({ ok: false as const, reason: "inspection-timeout" as const }) };
    const client = new DaemonClient(`http://localhost.:${String(address.port)}`, { homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: address.port }, connectionOwnership: ownership });
    const program = new Command().option("--json").action(async () => { await client.post("/write", {}); });
    const out: string[] = [], err: string[] = [];
    const rc = await runProgram(program, ["node", "rig", ...(json ? ["--json"] : [])], { out: (s) => out.push(s), err: (s) => err.push(s), exit: () => { /* noop */ } });
    expect(rc).toBe(1); expect(requests).toBe(0);
    if (json) {
      const parsed = JSON.parse(must(out[0], "json stdout")) as { error: { code: string; reason: string } };
      expect(parsed.error).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-timeout" });
    } else expect(err.join(" ")).toContain("inspection-timeout");
    expect([...out, ...err].join(" ")).not.toContain("synthetic-secret");
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })); }
});

it("doctor probe reaches loopback without inspecting ownership", async () => {
  const server = http.createServer((_request, response) => response.end("{}"));
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-secret");
    const ownership = { ownedByCurrentUser: () => false, inspect: () => ({ ok: false as const, reason: "inspection-stderr" as const }) };
    const result = await fetchProtectedDoctorHostRows(`http://127.0.0.1:${String(address.port)}`, { seatShell: false, runtimes: null }, ownership);
    expect(result?.status).toBe(200);
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })); }
});

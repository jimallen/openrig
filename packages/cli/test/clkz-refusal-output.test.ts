import http from "node:http";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { runProgram } from "../src/cli-error.js";
import { fetchProtectedDoctorHostRows } from "../src/commands/doctor.js";

afterEach(() => vi.unstubAllEnvs());

it.each([true, false])("exposes the inspection reason in the CLI error (json=%s)", async (json) => {
  let requests = 0;
  const server = http.createServer((_request, response) => { requests++; response.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-secret");
    const ownership = { ownedByCurrentUser: () => false, inspect: () => ({ ok: false as const, reason: "inspection-timeout" as const }) };
    const client = new DaemonClient(`http://127.0.0.1:${address.port}`, { homeAddresses: { tailnetAddress: null, recordedHost: null, port: null }, connectionOwnership: ownership });
    const program = new Command().option("--json").action(async () => { await client.post("/write", {}); });
    const out: string[] = [], err: string[] = [];
    const rc = await runProgram(program, ["node", "rig", ...(json ? ["--json"] : [])], { out: (s) => out.push(s), err: (s) => err.push(s), exit: () => {} });
    expect(rc).toBe(1); expect(requests).toBe(0);
    if (json) {
      const parsed = JSON.parse(out[0]!) as { error: { code: string; reason: string } };
      expect(parsed.error).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-timeout" });
    } else expect(err.join(" ")).toContain("inspection-timeout");
    expect([...out, ...err].join(" ")).not.toContain("synthetic-secret");
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

it("preserves the inspection reason through the doctor probe", async () => {
  const server = http.createServer((_request, response) => response.end("{}"));
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-secret");
    const ownership = { ownedByCurrentUser: () => false, inspect: () => ({ ok: false as const, reason: "inspection-stderr" as const }) };
    await expect(fetchProtectedDoctorHostRows(`http://127.0.0.1:${address.port}`, { seatShell: false, runtimes: null }, ownership)).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-stderr" });
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

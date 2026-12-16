import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { Command } from "commander";
import { runProgram } from "../src/cli-error.js";
import { verifiedHomeFetch } from "../src/verified-home-fetch.js";
import { must } from "./helpers/must.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";

// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the home terminal token is gone; the credential these refusals
// guard is the seat's launch credential, the one credential DaemonClient adds. The refusal and its wording are unchanged.

afterEach(() => vi.unstubAllEnvs());

it("explains when peer ownership cannot be proved before a write", async () => {
  const seen: (string | string[] | undefined)[] = [];
  const server = http.createServer((request, response) => {
    seen.push(request.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()]);
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "unauthorized", message: "Write refused: missing Authorization header" }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-lwx3-token");
    const client = new DaemonClient(`http://localhost.:${String(address.port)}`, {
      homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: address.port },
      connectionOwnership: { ownedByCurrentUser: () => false },
    });
    const error: unknown = await client.post("/send", {}).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected a peer refusal");
    expect(error.message).toMatch(/could not verify.*daemon/i);
    expect(seen).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("reports that an earlier redirect reached a server when the next peer cannot be verified", async () => {
  let requests = 0, checks = 0;
  const server = http.createServer((_request, response) => {
    requests++;
    response.writeHead(307, { location: "/again" });
    response.end();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => ++checks === 1 });
    const error: unknown = await guarded(`http://localhost.:${String(address.port)}/start`, {
      method: "POST", headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-lwx3-token" }, body: "{}",
    }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "ERR_CREDENTIAL_REDIRECT_UNKNOWN" });
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected a peer refusal");
    expect(error.message).toContain("An earlier redirect request reached a server; check its outcome before repeating the command.");
    expect(requests).toBe(1);
    checks = 0;
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-lwx3-token");
    const client = new DaemonClient(`http://localhost.:${String(address.port)}`, {
      homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: address.port },
      connectionOwnership: { ownedByCurrentUser: () => ++checks === 1 },
    });
    const clientError: unknown = await client.post("/start", {}).catch((failure: unknown) => failure);
    expect(clientError).toBeInstanceOf(Error);
    if (!(clientError instanceof Error)) throw new Error("Expected redirect refusal");
    expect(clientError.message).toContain("An earlier redirect request reached a server; check its outcome before repeating the command.");
    expect(clientError.message).not.toContain("Cannot connect");
    expect(clientError).toMatchObject({ causeCode: "ERR_CREDENTIAL_REDIRECT_UNKNOWN", writeOutcome: "unknown" });
    expect(requests).toBe(2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it.each([true, false])("reports the refusal through the CLI error path (json=%s)", async (json) => {
  const server = http.createServer((_request, response) => response.end("{}"));
  let requests = 0;
  server.on("request", () => { requests++; });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-lwx3-token");
    const client = new DaemonClient(`http://localhost.:${String(address.port)}`, {
      homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: address.port },
      connectionOwnership: { ownedByCurrentUser: () => false },
    });
    const program = new Command().option("--json").action(async () => { await client.post("/send", {}); });
    const out: string[] = [], err: string[] = [];
    const code = await runProgram(program, ["node", "rig", ...(json ? ["--json"] : [])], {
      out: (line) => out.push(line), err: (line) => err.push(line), exit: () => { /* noop */ },
    });
    expect(code).toBe(1);
    expect(requests).toBe(0);
    const parsed = json ? JSON.parse(must(out[0], "JSON stdout line")) as { error: { code: string; message: string } } : null;
    const message = parsed ? parsed.error.message : err.join(" ");
    if (parsed) expect(parsed.error.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    else expect(err.join(" ")).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    for (const fragment of ["synthetic-lwx3-token", "synthetic-lwx3", "lwx3-token"]) {
      expect(JSON.stringify({ out, err })).not.toContain(fragment);
      expect(message).not.toContain(fragment);
    }
    expect(message).toContain(`http://localhost.:${String(address.port)}`);
    expect(message).toMatch(/could not verify.*daemon.*this user/i);
    expect(message).toContain("credential and request were not sent");
    expect(message).toContain("Check the daemon's ownership");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

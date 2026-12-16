import http from "node:http";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { submitStartupProof } from "../src/commands/startup-proof.js";
import { localConnectionOwnership } from "@openrig/daemon/credential-transport";
import { answersPeerProof } from "./helpers/peer-proof-daemon.js";

afterEach(() => vi.unstubAllEnvs());

it("sends a loopback write with a seat credential despite an unsafe home token and without inspecting the socket", async () => {
  const home = mkdtempSync(join(tmpdir(), "98yn-cli-"));
  const received: { auth?: string | undefined; seat?: string | undefined; body: string }[] = [];
  const server = http.createServer((request, response) => {
    if (answersPeerProof(request, response, `orseat1_${"A".repeat(43)}`)) return; // workspaces-9rjou: this listener is the daemon that minted it
    let body = "";
    request.on("data", (part: Buffer) => { body += part.toString(); });
    request.on("end", () => { received.push({ auth: request.headers.authorization, seat: request.headers["x-openrig-seat-credential"] as string | undefined, body }); response.writeHead(200, { "content-type": "application/json" }).end("{}"); });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    symlinkSync("missing", join(home, "terminal-token"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
    const seat = `orseat1_${"A".repeat(43)}`;
    vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", seat);
    const inspect = vi.fn(() => false);
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, { connectionOwnership: { ownedByCurrentUser: inspect } });
    expect((await client.post("/write", { value: "ok" })).status).toBe(200);
    expect(received).toEqual([{ auth: undefined, seat, body: '{"value":"ok"}' }]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
    rmSync(home, { recursive: true, force: true });
  }
});

// workspaces-06u5 (D3): the activity hook token is deleted, so the proof carries no Authorization, whatever a leftover variable holds.
it("submits a loopback startup proof without inspecting the socket, and with no token", async () => {
  const received: (string | undefined)[] = [];
  const server = http.createServer((request, response) => {
    received.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, oriented: "verified", nodeId: "n", challengeId: "c" }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const inspect = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const result = await submitStartupProof({ challengeId: "c", answer: "a" }, { env: { OPENRIG_URL: `http://127.0.0.1:${String(address.port)}`, OPENRIG_ACTIVITY_HOOK_TOKEN: "synthetic-hook-leftover" } });
    expect(result.oriented).toBe("verified");
    expect(received).toEqual([undefined]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

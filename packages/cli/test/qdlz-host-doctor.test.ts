import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { localConnectionOwnership } from "@openrig/daemon/credential-transport";
import { hostCommand } from "../src/commands/host.js";
import { addHostEntry } from "../src/host-registry.js";

it("host doctor reaches a loopback daemon without inspecting its owner", async () => {
  const home = mkdtempSync(join(tmpdir(), "qdlz-host-"));
  const requests: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { requests.push(req.headers.authorization); res.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("QDLZ_TOKEN", "synthetic-token"); // workspaces-06u5: a token in the environment is never sent
  const output = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  const priorExit = process.exitCode;
  const run = () => { const program = new Command(); program.exitOverride(); program.addCommand(hostCommand()); return program.parseAsync(["node", "rig", "host", "doctor", "peer", "--json"]); };
  try {
    expect(addHostEntry({ id: "peer", transport: "http", url: `http://127.0.0.1:${String(address.port)}` }).ok).toBe(true);
    await run();
    expect(requests).toEqual([undefined, undefined]);
    expect(ownership).not.toHaveBeenCalled();
    ownership.mockReturnValue(true);
    await run();
    expect(requests).toEqual([undefined, undefined, undefined, undefined]);
    expect(ownership).not.toHaveBeenCalled();
  } finally {
    process.exitCode = priorExit;
    output.mockRestore(); ownership.mockRestore(); vi.unstubAllEnvs();
    await new Promise<void>((resolve, reject) => server.close(error => { if (error) reject(error); else resolve(); }));
    rmSync(home, { recursive: true, force: true });
  }
});

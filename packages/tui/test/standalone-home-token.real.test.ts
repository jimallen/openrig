import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { claimTestPort } from "../../daemon/test/helpers/test-ports.js";

it("a directly launched TUI authenticates its reads to the owned daemon", async () => {
  const root = mkdtempSync(join(tmpdir(), "uxth-tui-"));
  let authenticatedReads = 0;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer fixture-tui-token") { response.writeHead(401).end(); return; }
    if (request.method === "GET") authenticatedReads++;
    response.writeHead(200, { "content-type": "application/json" }).end("[]");
  });
  const claimedPort = await claimTestPort();
  await new Promise<void>((done) => server.listen(claimedPort, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const child = spawn(process.execPath, [resolve("dist/main.js"), "--url", `http://127.0.0.1:${port}`, "--socket", join(root, "t.sock")], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, OPENRIG_HOME: root, OPENRIG_TERMINAL_BEARER_TOKEN: "fixture-tui-token", NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.resume(); child.stderr.resume();
  try {
    const bound = waitBound(15000);
    while (authenticatedReads === 0 && child.exitCode === null) {
      if (bound.expired()) throw waitTimedOut("TUI did not issue an authenticated read", bound);
      await new Promise((done) => setTimeout(done, 50));
    }
    expect(authenticatedReads).toBeGreaterThan(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((done) => child.once("exit", () => done()));
      child.stdin.write("q");
      await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 3000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 3000))]);
      }
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    }
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);

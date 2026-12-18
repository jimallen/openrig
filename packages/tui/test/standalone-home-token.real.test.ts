// @gate-subprocess-targets: packages/tui/src/main.ts
import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { claimTestPort } from "../../daemon/test/helpers/test-ports.js";

// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the built TUI, launched directly, reads from its daemon with no
// token; a leftover OPENRIG_TERMINAL_BEARER_TOKEN in its environment is ignored. Replaces the uxth "authenticates its reads" row.
it("a directly launched TUI reads from its daemon with no token, a leftover variable ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "uxth-tui-"));
  let reads = 0;
  const tokened: string[] = [];
  const server = createServer((request, response) => {
    if (request.headers.authorization !== undefined) tokened.push(`${request.method ?? "?"} ${request.url ?? "?"}`);
    if (request.method === "GET") reads++;
    response.writeHead(200, { "content-type": "application/json" }).end("[]");
  });
  const claimedPort = await claimTestPort();
  await new Promise<void>((done) => server.listen(claimedPort, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const child = spawn(process.execPath, [resolve("dist/main.js"), "--url", `http://127.0.0.1:${String(port)}`, "--socket", join(root, "t.sock")], {
    cwd: root,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, OPENRIG_HOME: root, OPENRIG_TERMINAL_BEARER_TOKEN: "fixture-tui-leftover", NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.resume(); child.stderr.resume();
  try {
    const bound = waitBound(15000);
    while (reads === 0 && child.exitCode === null) {
      if (bound.expired()) throw waitTimedOut("TUI did not issue a read", bound);
      await new Promise((done) => setTimeout(done, 50));
    }
    expect(reads).toBeGreaterThan(0);
    expect(tokened).toEqual([]);
  } finally {
    const isRunning = (): boolean => child.exitCode === null && child.signalCode === null;
    if (isRunning()) {
      const exited: Promise<void> = new Promise((done) => child.once("exit", () => { done(); }));
      child.stdin.write("q");
      await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 3000))]);
      if (isRunning()) {
        child.kill("SIGTERM");
        await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 3000))]);
      }
      if (isRunning()) { child.kill("SIGKILL"); await exited; }
    }
    await new Promise<void>((done) => server.close(() => { done(); }));
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);

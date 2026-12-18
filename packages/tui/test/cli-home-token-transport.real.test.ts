// @gate-subprocess-targets: packages/tui/src/main.ts
// workspaces-8m9u review F3 (CoS ruling, 2026-12-02): a TUI pointed by OPENRIG_TUI_CLI_ENTRY at a CLI without the home-token chokepoint
// (DaemonClient.homeFetch, an older CLI) refuses at start, naming the entry and what it lacks. It does not run anonymously and it never
// builds a token itself. Mixed CLI and TUI versions through that override are not a supported mode.
// The real-launch row runs the built TUI (dist/main.js) against a loopback listener: the listener must see no request at all.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { claimTestPort } from "../../daemon/test/helpers/test-ports.js";

describe("workspaces-8m9u F3: a TUI pointed at an older CLI refuses at start", () => {
  it("a directly launched TUI pointed at an older CLI exits at start with the refusal, and its daemon receives no request", async () => {
    const root = mkdtempSync(join(tmpdir(), "8m9u-tui-older-cli-"));
    const entry = join(root, "bin-wrapper.js");
    writeFileSync(join(root, "client.js"), "export class DaemonClient { get() {} }\n");
    writeFileSync(entry, "process.stdout.write(JSON.stringify({ value: null }));\n");
    const requests: string[] = [];
    const server = createServer((request, response) => { requests.push(`${request.method ?? "?"} ${request.url ?? "?"}`); response.writeHead(200, { "content-type": "application/json" }).end("[]"); });
    const claimedPort = await claimTestPort();
    await new Promise<void>((done) => server.listen(claimedPort, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    const child = spawn(process.execPath, [resolve("dist/main.js"), "--url", `http://127.0.0.1:${String(port)}`, "--socket", join(root, "t.sock")], {
      cwd: root,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: root, OPENRIG_HOME: root, OPENRIG_TERMINAL_BEARER_TOKEN: "fixture-8m9u-older-cli", OPENRIG_TUI_CLI_ENTRY: entry, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      const code = await new Promise<number | null>((done) => {
        const timer = setTimeout(() => { done(null); }, 15000);
        child.once("exit", (exitCode) => { clearTimeout(timer); done(exitCode); });
      });
      expect(code).toBe(1);
      expect(stderr).toContain(`the CLI at ${entry} lacks DaemonClient.homeFetch`);
      expect(stderr).not.toContain("fixture-8m9u-older-cli");
      expect(requests).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited: Promise<void> = new Promise((done) => child.once("exit", () => { done(); }));
        child.kill("SIGKILL");
        await exited;
      }
      await new Promise<void>((done) => server.close(() => { done(); }));
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});

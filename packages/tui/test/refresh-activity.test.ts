// S16 measured RED (23 live rigs, 2026-08-26): 167 direct HTTP reads in
// 16 seconds, including a 117-read five-second bin; daemon CPU was 15.5%
// during the TUI window versus 2.125% in the adjacent control. This probe
// drives the production entrypoint so the cadence cannot pass behind a mock.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";

const children: ChildProcessWithoutNullStreams[] = [];
const tempDirs: string[] = [];

function responseFor(route: string): unknown {
  if (route === "/api/scopes?detail=1") return { missions: [] };
  if (route === "/api/review/fleet") return { needsYou: { items: [] }, hosts: [] };
  if (route === "/api/queue/attention-aggregate") return { hosts: [] };
  return [];
}

// workspaces-tg3o: the waits below are for EVENTS (the TUI's first paint, its first read after a keypress), not for a duration. They had a
// wall-clock bound scaled by the load read when each wait began, so a TUI process that took longer than 5 s to start under a full-suite load
// (measured: 5005 ms against a 5000 ms bound at load 19.5 on 20 cores, scale 1) failed a test that claims nothing about start-up time. The event
// either happens (the child exits, or the test's own timeout below ends a real hang) or the wait goes on; the only time this test pins is the idle
// window it measures on purpose.
async function untilEvent(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 20));
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode != null) return;
  child.stdin.write("q");
  await Promise.race([
    new Promise<void>((resolve) => child.once("exit", () => { resolve(); })),
    new Promise<void>((resolve) => setTimeout(() => {
      child.kill("SIGTERM");
      resolve();
    }, 2_000)),
  ]);
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(stop));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("production TUI refresh cadence", () => {
  it("does not restore the five-second read series and still refreshes on operator activity", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(responseFor(req.url ?? "")));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const root = await mkdtemp(path.join(tmpdir(), "openrig-tui-refresh-"));
    tempDirs.push(root);
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const rigStub = path.join(bin, "rig");
    await writeFile(rigStub, `#!/bin/sh
case "$1" in
  crash-cart) printf '%s\\n' '{"state":"up"}' ;;
  config) printf '%s\\n' '{"value":"UTC"}' ;;
  *) exit 1 ;;
esac
`);
    await chmod(rigStub, 0o755);

    const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind TCP");

    // workspaces-o9o.150: vitest 4 no longer ships vite-node; tsx runs the TypeScript entry, as the daemon's child-process tests do.
    const child = spawn(process.execPath, ["--import", "tsx", entry, "--instance", "refresh-policy-test", "--no-color", "--url", `http://127.0.0.1:${String(address.port)}`], {
      env: {
        ...process.env,
        OPENRIG_HOME: root,
        OPENRIG_TUI_SOCKET: path.join(root, "t.sock"),
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

    try {
      // A connected empty catalog enters ordinary work without a startup keypress.
      await untilEvent(() => stdout.includes("no rigs served — proven empty") || child.exitCode != null);
      expect(child.exitCode, stderr).toBeNull();
      expect(stdout).toContain("no rigs served — proven empty");
      // Wait for the initial hydration to finish before taking the idle sample.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const initialReads = requests.length;

      await new Promise((resolve) => setTimeout(resolve, 5_300));
      const idleReads = requests.length;

      child.stdin.write("\x1b[B");
      await untilEvent(() => requests.length > idleReads || child.exitCode != null);
      const activeReads = requests.length;

      expect(idleReads, "an unchanged open TUI must not rebuild the fleet in a five-second series").toBe(initialReads);
      expect(activeReads, "operator input must request fresh data").toBeGreaterThan(idleReads);
    } finally {
      await stop(child);
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  }, 12_000 * MAX_LOAD_SCALE);   // the only bound on the event waits: a real hang ends here, scaled up to MAX_LOAD_SCALE under load (workspaces-tg3o)
});

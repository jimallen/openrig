import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

interface RefusalCase { surface: "startup" | "events" | "hydrate" | "tail" | "concurrent"; status: number; guided: boolean }

/** How long the TUI's start is held back in the slow-start case: past the whole of the 3 s window the exit used to be given from spawn. */
const SLOW_START_MS = 3_500;

/** The start, judged apart from the exit (workspaces-lbirk, as runStartedChild): from spawn until the fixture has answered the refusal.
 *  A tsx start with no cache takes ~0.8 s alone and far longer under a loaded gate; load-scaled, and re-armed while the TUI keeps asking. */
const START_BASE_MS = 10_000;
/** The behaviour under test: once the refusal is answered, the TUI exits within this (load-scaled). A TUI that hangs fails here. */
const EXIT_BASE_MS = 3_000;
/** A case's vitest timeout: the start's bound at the load ceiling (x4, which waitBound requires of its test), and the exit's after it. */
const CASE_TIMEOUT_MS = 60_000;

/** Runs the TUI against a fixture daemon that refuses `surface`, and asserts it exits 1 with the refusal. `startDelayMs` holds the child
 *  back before its entry runs (a preloaded module that waits), as a loaded host does to a tsx start (workspaces-lbirk). */
async function refusalExits({ surface, status, guided }: RefusalCase, startDelayMs = 0): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "opho-tui-"));
  const cli = path.join(root, "rig.mjs");
  await writeFile(cli, "console.log(JSON.stringify({ value: 'UTC', state: 'up' }));\n");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const tracePath = path.join(root, "trace.txt");
  await writeFile(path.join(root, "client.js"), `import { appendFileSync } from "node:fs";\nexport class DaemonClient { constructor(url) { this.baseUrl = url; } homeFetch() { return async (url, init) => { appendFileSync(${JSON.stringify(tracePath)}, "request " + url + "\\n"); const res = await fetch(url, init); appendFileSync(${JSON.stringify(tracePath)}, "response " + url + " " + res.status + "\\n"); return res; }; } }\n`);
  const hint = "Connect this host to the private network before retrying.";
  const requests: string[] = [];
  const afterRefusal: string[] = [];
  const pendingRefusals: ServerResponse[] = [];
  let answeredRefusal = false;
  const hasAnsweredRefusal = (): boolean => answeredRefusal;
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (answeredRefusal) afterRefusal.push(req.url ?? "");
    const refused = surface === "startup" ? req.url === "/api/rigs/summary"
      : surface === "events" ? req.url?.startsWith("/api/events")
      : surface === "hydrate" ? req.url === "/healthz"
      : surface === "tail" ? req.url?.startsWith("/api/stream/list")
      : req.url === "/healthz" || req.url?.startsWith("/api/stream/list");
    if (surface === "concurrent" && refused) {
      pendingRefusals.push(res);
      if (pendingRefusals.length === 2) {
        for (const pending of pendingRefusals) {
          pending.writeHead(status, { "content-type": "application/json" });
          pending.end(JSON.stringify({ error: "outside_tailnet", what_to_do: hint }));
        }
        answeredRefusal = true;
      }
      return;
    }
    res.writeHead(refused ? status : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(refused ? { error: "outside_tailnet", ...(guided ? { what_to_do: hint } : {}) } : []));
    if (refused) answeredRefusal = true;
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture failed to bind");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|AWS_|HC_)/.test(key)));
  Object.assign(env, { TSX_DISABLE_CACHE: "1", TMPDIR: root, TMP: root, TEMP: root, HOME: root, OPENRIG_HOME: root, OPENRIG_TUI_CLI_ENTRY: cli, OPENRIG_TUI_SOCKET: path.join(root, "t.sock"), AWS_EC2_METADATA_DISABLED: "true" });
  const outputPath = path.join(root, "output.txt");
  const outputFd = openSync(outputPath, "a");
  const slowStart = startDelayMs > 0 ? ["--import", `data:text/javascript,await new Promise((resolve) => setTimeout(resolve, ${String(startDelayMs)}));`] : [];
  const child = spawn(process.execPath, [...slowStart, "--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--instance", "opho", "--no-color", "--url", `http://127.0.0.1:${String(address.port)}`], { env, stdio: ["pipe", outputFd, outputFd] });
  const exit: Promise<number | null> = new Promise(resolve => child.once("exit", code => { resolve(code); }));
  let exited: { code: number | null } | undefined;
  void exit.then((code) => { exited = { code }; });
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 25));
  try {
    const start = waitBound(START_BASE_MS);
    while (!hasAnsweredRefusal() && !exited) {
      start.observe(requests.length);
      if (start.expired()) throw waitTimedOut(`opho ${surface} HTTP ${String(status)}: the TUI never reached its refusal`, start, JSON.stringify(requests));
      await tick();
    }
    const stop = waitBound(EXIT_BASE_MS);
    while (!exited) {
      if (stop.expired()) throw waitTimedOut(`opho ${surface} HTTP ${String(status)}: the TUI did not exit after its refusal was answered`, stop, JSON.stringify(requests));
      await tick();
    }
    const code = exited.code;
    expect(answeredRefusal).toBe(true);
    if (surface === "concurrent") expect(pendingRefusals).toHaveLength(2);
    expect(code).toEqual(1);
    const output = await readFile(outputPath, "utf8");
    if (guided) {
      expect(output.split(hint)).toHaveLength(2);
      expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeGreaterThanOrEqual(0);
      expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeLessThan(output.indexOf(hint));
    }
    if (afterRefusal.length) console.log(`requests after server answered: ${JSON.stringify(afterRefusal)}\n${await readFile(tracePath, "utf8")}`);
    if (surface === "startup") expect(output).not.toContain("Daemon connected. Choose what to bring back.");
    expect((await readdir(root)).filter(name => name.startsWith("tsx-"))).toEqual([]);
  } finally {
    child.kill("SIGKILL");
    await exit;
    closeSync(outputFd);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => { resolve(); }));
    await rm(root, { recursive: true, force: true });
  }
}

it.each([
  { surface: "startup", status: 403, guided: true },
  { surface: "startup", status: 200, guided: true },
  { surface: "events", status: 403, guided: true },
  { surface: "hydrate", status: 403, guided: true },
  { surface: "tail", status: 403, guided: true },
  { surface: "concurrent", status: 403, guided: true },
  { surface: "startup", status: 503, guided: false },
] as const)("exits nonzero for $surface HTTP $status (guided=$guided)", (row) => refusalExits(row), CASE_TIMEOUT_MS);

it("a TUI slow to start still reaches its refusal and exits nonzero (workspaces-lbirk)", () =>
  refusalExits({ surface: "startup", status: 403, guided: true }, SLOW_START_MS), CASE_TIMEOUT_MS);

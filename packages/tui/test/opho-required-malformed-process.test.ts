import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

/** How long the TUI's start is held back in the slow-start case: past the whole of the 3 s window the exit used to be given from spawn. */
const SLOW_START_MS = 3_500;

/** The start, judged apart from the exit (workspaces-38qun, matching workspaces-lbirk in opho-refusal-process.test.ts): from spawn until
 *  the fixture has answered the malformed /api/rigs/summary read. Load-scaled, and re-armed while the TUI keeps asking. */
const START_BASE_MS = 10_000;
/** The behaviour under test: once the malformed required read is answered, the TUI exits within this (load-scaled). A TUI that hangs fails here. */
const EXIT_BASE_MS = 3_000;
/** A case's vitest timeout: the start's bound at the load ceiling (x4, which waitBound requires of its test), and the exit's after it. */
const CASE_TIMEOUT_MS = 60_000;

/** Runs the TUI against a fixture daemon that returns malformed JSON for the required /api/rigs/summary read, and asserts it restores
 *  the terminal and exits 1. `startDelayMs` holds back client.js loading before the first read, as a loaded host slows a cold tsx start. */
async function malformedExits(startDelayMs = 0): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "opho-required-"));
  const cli = path.join(root, "rig.mjs");
  await writeFile(cli, "console.log(JSON.stringify({ value: 'UTC', state: 'up' }));\n");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  const delayLine = startDelayMs > 0 ? `await new Promise(resolve => setTimeout(resolve, ${String(startDelayMs)}));\n` : "";
  await writeFile(path.join(root, "client.js"), `${delayLine}export class DaemonClient { constructor(url) { this.baseUrl = url; } homeFetch() { return fetch; } }\n`);
  const requests: string[] = [];
  let answeredMalformed = false;
  const hasAnsweredMalformed = (): boolean => answeredMalformed;
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    const malformed = req.url === "/api/rigs/summary";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(malformed ? "not json" : "[]");
    if (malformed) answeredMalformed = true;
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture failed to bind");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|AWS_|HC_)/.test(key)));
  Object.assign(env, { TSX_DISABLE_CACHE: "1", TMPDIR: root, TMP: root, TEMP: root, HOME: root, OPENRIG_HOME: root, OPENRIG_TUI_CLI_ENTRY: cli, OPENRIG_TUI_SOCKET: path.join(root, "t.sock"), AWS_EC2_METADATA_DISABLED: "true" });
  const outputPath = path.join(root, "output.txt");
  const outputFd = openSync(outputPath, "a");
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--instance", "opho", "--no-color", "--url", `http://127.0.0.1:${String(address.port)}`], { env, stdio: ["pipe", outputFd, outputFd] });
  const exit: Promise<number | null> = new Promise(resolve => child.once("exit", code => { resolve(code); }));
  let exited: { code: number | null } | undefined;
  void exit.then((code) => { exited = { code }; });
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 25));
  try {
    const start = waitBound(START_BASE_MS);
    while (!hasAnsweredMalformed() && !exited) {
      start.observe(requests.length);
      if (start.expired()) throw waitTimedOut("opho required malformed: the TUI never reached /api/rigs/summary", start, JSON.stringify(requests));
      await tick();
    }
    const stop = waitBound(EXIT_BASE_MS);
    while (!exited) {
      if (stop.expired()) throw waitTimedOut("opho required malformed: the TUI did not exit after receiving malformed /api/rigs/summary", stop, JSON.stringify(requests));
      await tick();
    }
    const code = exited.code;
    expect(answeredMalformed).toBe(true);
    expect(requests).toContain("/api/rigs/summary");
    expect(code).toBe(1);
    const output = await readFile(outputPath, "utf8");
    const reason = "Invalid JSON in required daemon read: GET /api/rigs/summary";
    expect(output.split(reason)).toHaveLength(2);
    expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeGreaterThanOrEqual(0);
    expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeLessThan(output.indexOf(reason));
    expect(output).not.toContain("Daemon connected. Choose what to bring back.");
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

it("exits after restoring the terminal when the required rig list is malformed", () => malformedExits(), CASE_TIMEOUT_MS);

it("a TUI slow to start still reaches the malformed required rig list and exits nonzero (workspaces-38qun)", () =>
  malformedExits(SLOW_START_MS), CASE_TIMEOUT_MS);

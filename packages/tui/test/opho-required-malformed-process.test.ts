import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("exits after restoring the terminal when the required rig list is malformed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opho-required-"));
  const cli = path.join(root, "rig.mjs");
  await writeFile(cli, "console.log(JSON.stringify({ value: 'UTC', state: 'up' }));\n");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(path.join(root, "client.js"), 'export class DaemonClient { constructor(url) { this.baseUrl = url; } homeFetch() { return fetch; } }\n');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/api/rigs/summary" ? "not json" : "[]");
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
  try {
    const code = await Promise.race([exit, new Promise<"timed out">(resolve => setTimeout(() => { resolve("timed out"); }, 3000))]);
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
}, 15_000);

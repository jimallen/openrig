import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

it.each(["launch", "config"] as const)("shows a refused %s in the real TUI and stays open", async action => {
  const root = await mkdtemp(path.join(tmpdir(), "opho-action-"));
  const cli = path.join(root, "rig.mjs");
  await writeFile(cli, "console.log(JSON.stringify({ value: 'UTC', state: 'up' }));\n");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(path.join(root, "client.js"), "export class DaemonClient { constructor(url) { this.baseUrl = url; } homeFetch() { return fetch; } }\n");
  const hint = "Connect this host to the private network before retrying.";
  const requests: string[] = [];
  const seat = { nodeId: "n1", logicalId: "operator.agent", runtime: "codex", model: "fixture", revision: "rev1",
    hasHistory: true, intendedAction: "awaiting-decision", freshRequired: true, tokenState: "missing",
    reason: "No native history", observed: { state: "stopped", detail: "No terminal", sessionName: "operator-agent@kernel" } };
  const server = createServer((req, res) => {
    const route = new URL(req.url ?? "/", "http://fixture").pathname;
    requests.push(`${req.method ?? "?"} ${route}`);
    const refused = action === "launch" ? req.method === "POST" && route === "/api/startup/r1/operator.agent" : route === "/api/config";
    const body = refused ? { error: "outside_tailnet", what_to_do: hint }
      : route === "/api/rigs/summary" ? [{ id: "r1", name: "kernel" }]
      : route === "/api/startup/r1" ? { rigId: "r1", rigName: "kernel", seats: [seat] }
      : [];
    res.writeHead(refused ? 403 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture failed to bind");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|AWS_|HC_)/.test(key)));
  Object.assign(env, { TSX_DISABLE_CACHE: "1", TMPDIR: root, TMP: root, TEMP: root, HOME: root, OPENRIG_HOME: root, OPENRIG_TUI_CLI_ENTRY: cli, OPENRIG_TUI_SOCKET: path.join(root, "t.sock"), AWS_EC2_METADATA_DISABLED: "true" });
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--instance", "opho-action", "--no-color", "--url", `http://127.0.0.1:${String(address.port)}`], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  const exit: Promise<number | null> = new Promise(resolve => child.once("exit", code => { resolve(code); }));
  async function until(check: () => boolean): Promise<void> {
    const bound = waitBound(8_000);
    while (!check()) {
      if (child.exitCode !== null || child.signalCode !== null || bound.expired()) throw waitTimedOut(`TUI did not reach expected action: ${errors}\n${output.slice(-3000)}\n${requests.join("\n")}`, bound);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  try {
    await until(() => requests.includes("GET /api/rigs/summary") && output.includes("OpenRig"));
    let readsBefore = 0;
    if (action === "launch") {
      child.stdin.write("S");
      await until(() => requests.filter(route => route === "GET /api/rigs/summary").length >= 2 && output.includes("Choose what to bring back"));
      child.stdin.write("\r");
      await until(() => requests.includes("GET /api/startup/r1") && output.includes("operator.agent"));
      readsBefore = requests.filter(route => route === "GET /api/startup/r1").length;
      child.stdin.write("\r");
      await until(() => requests.includes("POST /api/startup/r1/operator.agent") && output.includes(hint));
    } else {
      await until(() => requests.includes("GET /api/events"));
      child.stdin.write("config\r");
      await until(() => requests.includes("GET /api/config") && output.includes(hint));
    }
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    if (action === "launch") expect(requests.filter(route => route === "GET /api/startup/r1")).toHaveLength(readsBefore);
    expect(output.slice(output.lastIndexOf(hint))).not.toContain("Launch finished");
    expect((await readdir(root)).filter(name => name.startsWith("tsx-"))).toEqual([]);
  } finally {
    child.kill("SIGKILL");
    await exit;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => { resolve(); }));
    await rm(root, { recursive: true, force: true });
  }
}, 30_000 * MAX_LOAD_SCALE);

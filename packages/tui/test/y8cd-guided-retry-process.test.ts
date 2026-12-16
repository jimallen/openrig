import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

it("shows a guided retry in the cockpit and blocks start and restore", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "y8cd-retry-"));
  const cli = path.join(root, "rig.mjs");
  const log = path.join(root, "calls");
  const hint = "Connect before retrying.";
  await writeFile(cli, `import { appendFileSync, readFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nif (args[0] === "crash-cart") { appendFileSync(${JSON.stringify(log)}, "probe\\n"); const n = readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length; console.log(JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: n === 1 ? "timeout" : "guided", failedSignal: "unavailable", ...(n === 1 ? {} : { guidance: { status: 403, error: "denied", whatToDo: ${JSON.stringify(hint)} } }) } })); } else if (args[0] === "config") console.log(JSON.stringify({ value: "UTC" })); else appendFileSync(${JSON.stringify(log)}, "unexpected " + args.join(" ") + "\\n");\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|AWS_|HC_)/.test(key)));
  Object.assign(env, { HOME: root, TMPDIR: root, TMP: root, TEMP: root, TSX_DISABLE_CACHE: "1", OPENRIG_HOME: root, OPENRIG_TUI_CLI_ENTRY: cli, OPENRIG_TUI_SOCKET: path.join(root, "t.sock"), AWS_EC2_METADATA_DISABLED: "true" });
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--demo", "--instance", "y8cd", "--no-color"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  const exit: Promise<number | null> = new Promise(resolve => child.once("exit", code => { resolve(code); }));
  async function until(check: () => boolean): Promise<void> {
    const bound = waitBound(8_000);
    while (!check()) {
      if (child.exitCode !== null || child.signalCode !== null || bound.expired()) throw waitTimedOut(`TUI did not reach retry: ${errors}\n${output.slice(-3000)}`, bound);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  try {
    await until(() => output.includes("cannot verify the daemon"));
    child.stdin.write("r");
    await until(() => output.includes(hint));
    const lastFrame = output.slice(output.lastIndexOf("\x1b[H"));
    expect(lastFrame.split(hint)).toHaveLength(2);
    child.stdin.write("rs\r");
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(child.exitCode).toBeNull();
    expect(await readFile(log, "utf8")).toBe("probe\nprobe\n");
    expect((await readdir(root)).filter(name => name.startsWith("tsx-"))).toEqual([]);
  } finally {
    child.kill("SIGKILL");
    await exit;
    await rm(root, { recursive: true, force: true });
  }
}, 30_000 * MAX_LOAD_SCALE);

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("backspace removes the complete last grapheme from the command line", async () => {
  const root = await mkdtemp(join(tmpdir(), "openrig-grapheme-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|HC_|AWS_)/.test(key)));
  Object.assign(env, { HOME: root, TMPDIR: root, OPENRIG_HOME: root, OPENRIG_TUI_SOCKET: join(root, "tui.sock"), TSX_DISABLE_CACHE: "1" });
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--demo", "--no-color"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", (data) => { output += String(data); });
  child.stderr.on("data", (data) => { errors += String(data); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const until = async (test: () => boolean) => {
    const deadline = Date.now() + 15_000;
    while (!test()) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`TUI did not respond: ${errors} ${output.slice(-1000)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    await until(() => output.includes("cmd ▸"));
    output = "";
    child.stdin.write("ae\u0301\x7f");
    await until(() => /cmd ▸ a(?:e)?▊/.test(output));
    const command = output.match(/cmd ▸ a(?:e)?▊/g)?.at(-1);
    expect(command).toBe("cmd ▸ a▊");
  } finally {
    child.kill("SIGKILL");
    await exited;
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

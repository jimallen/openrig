import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";

/** Starts the demo TUI in its own root, types `keys` once the command line is drawn, and returns the last match of `line` after them. */
async function lineAfterKeys(keys: string, line: RegExp): Promise<string | undefined> {
  const root = await mkdtemp(join(tmpdir(), "openrig-grapheme-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|HC_|AWS_)/.test(key)));
  Object.assign(env, { HOME: root, TMPDIR: root, OPENRIG_HOME: root, OPENRIG_TUI_SOCKET: join(root, "tui.sock"), TSX_DISABLE_CACHE: "1" });
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--demo", "--no-color"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", (data) => { output += String(data); });
  child.stderr.on("data", (data) => { errors += String(data); });
  const exited: Promise<void> = new Promise((resolve) => child.once("exit", () => { resolve(); }));
  const until = async (test: () => boolean) => {
    const bound = waitBound(8_000);
    while (!test()) {
      if (child.exitCode !== null || child.signalCode !== null || bound.expired()) throw waitTimedOut(`TUI did not respond: ${errors}\n${output.slice(-1000)}`, bound);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    await until(() => output.includes("cmd ▸"));
    output = "";
    child.stdin.write(keys);
    await until(() => line.test(output));
    const last = output.match(new RegExp(line.source, "g"))?.at(-1);
    expect((await readdir(root)).filter((name) => name.startsWith("tsx-"))).toEqual([]);
    return last;
  } finally {
    child.kill("SIGKILL");
    await exited;
    await rm(root, { recursive: true, force: true });
  }
}

it("backspace removes the complete last grapheme from the command line", async () => {
  expect(await lineAfterKeys("ae\u0301\x7f", /cmd ▸ a(?:e)?▊/)).toBe("cmd ▸ a▊");
}, 30_000 * MAX_LOAD_SCALE);

// verify-qa2 N1: the palette's search query has its own backspace (main.ts, palette-query), so it gets its own row.
it("backspace removes the complete last grapheme from the palette search", async () => {
  expect(await lineAfterKeys("?ae\u0301\x7f", /help ▸ a(?:e)?▊/)).toBe("help ▸ a▊");
}, 30_000 * MAX_LOAD_SCALE);

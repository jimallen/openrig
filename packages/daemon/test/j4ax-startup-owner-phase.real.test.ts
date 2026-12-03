import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readlinkSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { claimDatabaseOwnership } from "../src/daemon-database-claim.js";

it.skipIf(process.platform !== "linux")("logs the database claim boundary while a private daemon is waiting on the held lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "j4ax-owner-"));
  const home = join(root, "home");
  const instance = join(root, "instance");
  const runtime = join(root, "runtime");
  for (const dir of [home, instance, runtime]) mkdirSync(dir, { mode: 0o700 });
  const dbPath = join(instance, "private.sqlite");
  const ownership = claimDatabaseOwnership(dbPath, { waitMs: 0 });
  if (ownership.kind !== "owned") throw new Error(`private lock not held: ${ownership.kind}`);
  const entry = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
  const child = spawn(process.execPath, [entry], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, OPENRIG_HOME: instance, OPENRIG_DB: dbPath, OPENRIG_BIND_HOST: "127.0.0.1", OPENRIG_PORT: "0", OPENRIG_NO_KERNEL: "1", OPENRIG_HC_NO_START_CORE: "1", XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (!predicate()) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`child exited while waiting for ${what}: ${output}`);
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}: ${output}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  };
  try {
    await waitFor(() => {
      if (!child.pid) return false;
      const dir = `/proc/${child.pid}/fd`;
      if (!existsSync(dir)) return false;
      return readdirSync(dir).some((fd) => { try { return readlinkSync(join(dir, fd)) === `${dbPath}.owner`; } catch { return false; } });
    }, "child to open its private ownership lock");
    await new Promise((done) => setTimeout(done, 100));
    expect(child.exitCode).toBeNull();
    expect(output).toMatch(/\[startup\] \S+ start begin/);
    expect(output).toMatch(/\[startup\] \S+ database ownership claim begin/);
    expect(output).not.toContain("database ownership claim complete");
    ownership.release();
    await waitFor(() => output.includes("database ownership claim complete"), "ownership claim completion");
    expect(output).toMatch(/\[startup\] \S+ database ownership claim complete/);
  } finally {
    ownership.release();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 75_000);

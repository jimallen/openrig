// workspaces-rang review N1 and N2: the real herdr-app CLI adapter's process boundary (node:child_process, no fake exec), over FAKE `herdr-app`
// executables in a tracked temp dir. A run that hangs or floods is ended with its whole process group, and is named for what happened.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHerdrAppCli } from "../src/adapters/herdr-app-cli.js";
import { HerdrAppCommandError, HerdrAppUnavailableError } from "../src/domain/terminal/herdr-app-provider.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { must } from "./helpers/must.js";

const BOUND_MS = 300;
const LAYOUT = JSON.stringify({ spaces: [{ id: "sp1", name: "rig:acme", tabs: [{ id: "tb1", name: "dev", terminals: [{ terminal: "t1", pane: "p1" }] }] }] });

/** A fake `herdr-app` whose body is `script`; `child.pid` in its folder is the pid of any descendant it starts. */
function fakeApp(script: string): { bin: string; childPid: () => number | null } {
  const dir = mkTemp(path.join(os.tmpdir(), "rang-exec-"));
  const bin = path.join(dir, "herdr-app");
  fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const pidFile = path.join(dir, "child.pid");
  return { bin, childPid: () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8").trim()) : null) };
}

/** Linux: gone when /proc has no such pid or holds it only as a zombie. */
function running(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function gone(pid: number, withinMs: number): Promise<boolean> {
  const until = Date.now() + withinMs;
  while (running(pid)) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

const started: number[] = [];
afterEach(() => {
  // Only the descendants these fakes recorded, by their own pid file: a row that failed must not leave its `sleep 30` behind.
  for (const pid of started.splice(0)) if (running(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
});

const DESCENDANT = 'sleep 30 &\necho $! > "$(dirname "$0")/child.pid"';

// The descendant check reads /proc, so it runs on Linux only (NOT RUN elsewhere; Sparky, where the rig runs, is Linux).
describe.runIf(process.platform === "linux")("the herdr-app CLI adapter's process boundary (workspaces-rang review N1, N2)", () => {
  it("ends a hanging app with its descendants, within the bound, and names the timeout", async () => {
    const app = fakeApp(`${DESCENDANT}\nwait`);
    const t0 = Date.now();
    const err = await createHerdrAppCli(app.bin, undefined, BOUND_MS).layout().then(() => null, (e: unknown) => e);
    const elapsed = Date.now() - t0;
    const pid = app.childPid();
    if (pid !== null) started.push(pid);
    expect(err).toBeInstanceOf(HerdrAppUnavailableError);
    expect((err as Error).message).toBe(`herdr-app ls did not answer within ${String(BOUND_MS)} ms`);
    expect(elapsed).toBeLessThan(BOUND_MS + 2000);
    expect(pid).not.toBeNull();
    expect(await gone(must(pid), 2000)).toBe(true);
  });

  it("answers an app that exited 0 while a descendant holds its output, and ends that descendant", async () => {
    const app = fakeApp(`printf '%s' '${LAYOUT}'\n${DESCENDANT}\nexit 0`);
    const layout = await createHerdrAppCli(app.bin, undefined, BOUND_MS).layout();
    const pid = app.childPid();
    if (pid !== null) started.push(pid);
    expect(must(must(layout.spaces[0]).tabs[0]).terminals).toEqual([{ terminal: "t1", pane: "p1" }]);
    expect(pid).not.toBeNull();
    expect(await gone(must(pid), 2000)).toBe(true);
  });

  it("ends an app that writes more than the cap and names the overflow", async () => {
    const app = fakeApp("exec head -c 5000000 /dev/zero");
    const err = await createHerdrAppCli(app.bin, undefined, 5000).layout().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HerdrAppCommandError);
    expect((err as Error).message).toBe("herdr-app ls answered more than 4194304 bytes");
  });

  it("still says not installed, and no window, as before", async () => {
    const missing = path.join(mkTemp(path.join(os.tmpdir(), "rang-exec-")), "herdr-app");
    await expect(createHerdrAppCli(missing, undefined, BOUND_MS).layout()).rejects.toThrow("herdr-app is not installed");
    await expect(createHerdrAppCli(fakeApp("exit 1").bin, undefined, BOUND_MS).layout())
      .rejects.toThrow("the Herdr app is not running (herdr-app ls found no window)");
    expect((await createHerdrAppCli(fakeApp(`printf '%s' '${LAYOUT}'`).bin, undefined, 5000).layout()).unreadableTerminals).toBe(0);
  });
});

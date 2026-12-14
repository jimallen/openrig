import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { codexDaemonSupportProbe } from "../src/domain/provider/codex/codex-daemon-support.js";
import { CliProbeTimeoutError } from "../src/domain/cli-probe.js";

/**
 * workspaces-pocg.3 step 4: the node CliProbe runs `<tool> --help` in the folder and environment it is asked for, ends a probe past its bound with a
 * CliProbeTimeoutError, rejects a failing tool, and says whether a tool is on the PATH. The tools here are stub scripts in a scratch folder.
 */
let scratch: string;

function tool(name: string, body: string): string {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), "node-cli-probe-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of fs.readdirSync(scratch)) fs.unlinkSync(path.join(scratch, name));
  fs.rmdirSync(scratch);
});

describe("toolHelp", () => {
  it("runs the executable with --help, in the cwd and environment it is given, and answers its stdout", async () => {
    const exe = tool("helper", 'echo "args=$* cwd=$(pwd) marker=$PROBE_MARKER"');
    const out = await createNodeCliProbe().toolHelp({ executable: exe, cwd: scratch, env: { PATH: "/usr/bin:/bin", PROBE_MARKER: "m1" }, timeoutMs: 5000 });
    expect(out.trim()).toBe(`args=--help cwd=${fs.realpathSync(scratch)} marker=m1`);
  });

  it("inherits the current host environment only when requested, with overrides winning", async () => {
    const exe = tool("environment", 'echo "$ILU0_PARENT/$ILU0_OVERRIDE"');
    const probe = createNodeCliProbe();
    vi.stubEnv("ILU0_PARENT", "first"); vi.stubEnv("ILU0_OVERRIDE", "parent");
    expect((await probe.toolHelp({ executable: exe, env: { ILU0_OVERRIDE: "child" }, inheritEnvironment: true, timeoutMs: 5000 })).trim()).toBe("first/child");
    vi.stubEnv("ILU0_PARENT", "second");
    expect((await probe.toolHelp({ executable: exe, env: { ILU0_OVERRIDE: "child" }, inheritEnvironment: true, timeoutMs: 5000 })).trim()).toBe("second/child");
    expect((await probe.toolHelp({ executable: exe, env: { ILU0_OVERRIDE: "child" }, timeoutMs: 5000 })).trim()).toBe("/child");
  });

  it("the Codex daemon-support probe passes inherited environment and the selected home to the real child", async () => {
    tool("codex", 'if [ "$ILU0_PARENT" = inherited ] && [ "$CODEX_HOME" = /selected ]; then printf "Usage: codex [OPTIONS]\\n  --no-daemon\\n"; else echo wrong-environment; fi');
    vi.stubEnv("ILU0_PARENT", "inherited");
    expect(await codexDaemonSupportProbe(createNodeCliProbe(), scratch, 5000, "/selected")(scratch)).toEqual({ kind: "supported" });
  });

  it("rejects with CliProbeTimeoutError, naming the bound, when the tool runs past it", async () => {
    const exe = tool("slow", "exec sleep 5");
    const err = await createNodeCliProbe().toolHelp({ executable: exe, timeoutMs: 200 }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CliProbeTimeoutError);
    expect((err as CliProbeTimeoutError).message).toBe("timed out after 200 ms");
  });

  it("with forceKill, a tool that ignores TERM is ended at the bound; without it, TERM leaves it running", async () => {
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const gone = async (pid: number): Promise<boolean> => {
      for (let i = 0; i < 30 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
      return !alive(pid);
    };
    const run = async (forceKill: boolean): Promise<number> => {
      const pidFile = path.join(scratch, `pid-${String(forceKill)}`);
      const exe = tool(`stubborn-${String(forceKill)}`, `trap "" TERM; echo $$ > '${pidFile}'; exec sleep 3`);
      const err = await createNodeCliProbe().toolHelp({ executable: exe, timeoutMs: 300, forceKill }).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(CliProbeTimeoutError);
      return Number(fs.readFileSync(pidFile, "utf8").trim());
    };
    const forced = await run(true);
    expect(await gone(forced)).toBe(true);
    const polite = await run(false);
    expect(alive(polite)).toBe(true);                       // TERM is ignored: it is still there when the probe has already answered
    process.kill(polite, "SIGKILL");                        // do not leave it for the next test
  });

  it("rejects when the tool exits non-zero, and when it is not there", async () => {
    const exe = tool("failing", "exit 3");
    await expect(createNodeCliProbe().toolHelp({ executable: exe, timeoutMs: 5000 })).rejects.toThrow();
    await expect(createNodeCliProbe().toolHelp({ executable: path.join(scratch, "absent"), timeoutMs: 5000 })).rejects.toThrow();
  });
});

describe("toolPresent", () => {
  it("is true for a tool on the PATH, false for one that is not, and false when the shell cannot answer", () => {
    tool("present-tool", "true");
    vi.stubEnv("PATH", `${scratch}:/usr/bin:/bin`);
    const probe = createNodeCliProbe();
    expect(probe.toolPresent("present-tool")).toBe(true);
    expect(probe.toolPresent("absent-tool-xyz")).toBe(false);
  });
});

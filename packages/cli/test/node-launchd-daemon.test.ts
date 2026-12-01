import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const moduleUrl = new URL("../src/node-launchd-daemon.ts", import.meta.url).href;
let root: string;
let fake: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "launchd-probe-")); fake = join(root, "launchctl"); });
afterEach(() => { rmSync(fake, { force: true }); rmdirSync(root); });

function startWithFake(script: string) {
  writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  const program = `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const real = child.execFileSync;
    child.execFileSync = (command, args, options) => real(process.env.FAKE_LAUNCHCTL, args, options);
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: "darwin" });
    const { createNodeLaunchdStartRoute } = await import(${JSON.stringify(moduleUrl)});
    try {
      const result = await createNodeLaunchdStartRoute("/private/openrig-test")({ port: 7433, db: "/private/test.sqlite" });
      if (result !== null) process.exitCode = 3;
    } catch (error) {
      console.error(String(error));
      process.exitCode = 1;
    }
  `;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], {
    cwd: repo, env: { ...process.env, FAKE_LAUNCHCTL: fake }, encoding: "utf8", timeout: 20_000,
  });
}

describe("launchd probe diagnostics", () => {
  it("prints only the detached path when the instance job is absent", () => {
    const result = startWithFake('printf \'Bad request.\\nCould not find service "%s" in domain for user gui: 501\\n\' "${2##*/}" >&2; exit 113');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("Daemon start path: detached\n");
  }, 30_000);

  it("surfaces other launchctl failures rather than treating them as absent", () => {
    const result = startWithFake("echo 'permission denied by launchctl' >&2; exit 77");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot determine whether the launchd job is loaded");
    expect(result.stderr).toContain("permission denied by launchctl");
    expect(result.stderr).not.toContain("Daemon start path: detached");
  }, 30_000);
});

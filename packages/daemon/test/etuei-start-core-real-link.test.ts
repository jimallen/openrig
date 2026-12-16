// workspaces-etuei: the daemon's own core start (startCoreWithCli with no injected resolver) judges the runtime dir as the operating
// system resolves it. A link in a temp dir that points at this account's /run/user/<uid>, with another HOME, is refused before hc runs.
// Needs a real /run/user/<uid>: skipped, naming that condition, on a host without one.
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HcUnavailableError } from "../src/adapters/hc-client.js";
import { startCoreWithCli } from "../src/adapters/hc-core-watch.js";

const hostRuntime = `/run/user/${String(typeof process.getuid === "function" ? process.getuid() : -1)}`;
const hasHostRuntime = process.platform === "linux" && existsSync(hostRuntime);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe.skipIf(!hasHostRuntime)("etuei: core start with the host runtime dir behind a link (needs Linux /run/user/<uid>)", () => {
  it("refuses before hc runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etuei-core-"));
    dirs.push(dir);
    const ran = join(dir, "hc-ran");
    const fakeHc = join(dir, "hc");
    writeFileSync(fakeHc, `#!/bin/sh\ntouch '${ran}'\n`);
    chmodSync(fakeHc, 0o755);
    const link = join(dir, "runtime-link");
    symlinkSync(hostRuntime, link);
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(dir, "home"), XDG_RUNTIME_DIR: link };
    const err = await startCoreWithCli({ env, hcPath: fakeHc, platform: "linux" })().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HcUnavailableError);
    expect(String(err)).toMatch(/it names the host's runtime dir/);
    expect(existsSync(ran), "hc never ran").toBe(false);
  });
});

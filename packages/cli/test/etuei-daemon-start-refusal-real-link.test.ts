// workspaces-etuei: `rig daemon start` (daemonStartRefusal, the one place a daemon is spawned) judges the hc core's runtime dir as the
// operating system resolves it. A link in a temp dir that points at this account's /run/user/<uid> is the host's runtime dir under
// another name; with a HOME that is not the account's it is refused, as /run/user/<uid> itself is. Needs a real /run/user/<uid>:
// skipped, naming that condition, on a host without one (macOS, a container without a user manager).
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { daemonStartRefusal } from "../src/seat-daemon-guard.js";

const hostRuntime = `/run/user/${String(typeof process.getuid === "function" ? process.getuid() : -1)}`;
const hasHostRuntime = process.platform === "linux" && existsSync(hostRuntime);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe.skipIf(!hasHostRuntime)("etuei: daemon start with the host runtime dir behind a link (needs Linux /run/user/<uid>)", () => {
  it("refuses an XDG_RUNTIME_DIR that is a link to the host's runtime dir, with another HOME", () => {
    const dir = mkdtempSync(join(tmpdir(), "etuei-cli-"));
    dirs.push(dir);
    const link = join(dir, "runtime-link");
    symlinkSync(hostRuntime, link);
    const refusal = daemonStartRefusal({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(dir, "home"), XDG_RUNTIME_DIR: link });
    expect(refusal).toMatch(/refusing to start an hc core: it names the host's runtime dir/);
  });

  it("control: a private runtime dir with another HOME is not refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "etuei-cli-"));
    dirs.push(dir);
    expect(daemonStartRefusal({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(dir, "home"), XDG_RUNTIME_DIR: join(dir, "run") })).toBeNull();
  });
});

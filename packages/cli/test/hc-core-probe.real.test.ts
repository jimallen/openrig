// @gate-subprocess-targets: none
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveHcSocket } from "@openrig/daemon/hc";
import { hcCoreListening, hcCoreListeningSync } from "../src/hc-core-probe.js";
import { defaultHcLabels } from "../src/commands/whoami.js";
import { resolveSharedTerminal } from "../src/shared-tui.js";
import { mkHcTestRoot, overlayProcessEnv, privateCoreEnv } from "../../daemon/test/helpers/hc-scratch.js";
import { PrivateCoreGuard } from "../../daemon/test/helpers/private-core-guard.js";
import { must } from "./helpers/must.js";

const HC = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();

/** Security review F6, on a PRIVATE core only (own HOME, XDG paths and HC_SESSION under one temp root, as shared-tui.real.test.ts):
 *  a CLI read of the core must not start one. The control is the unguarded `hc ls`, which does. */
describe.skipIf(!HC)("a CLI read never starts an hc core (private core)", () => {
  const root = mkHcTestRoot("hcprobe-");
  const env = privateCoreEnv(root, "f6");
  // workspaces-djh: reaps this core (serve, hold, terminal programs) if the worker dies before afterAll stops it.
  const guard = new PrivateCoreGuard(env, root, "hc-core-probe.real", HC);
  let overlay: ReturnType<typeof overlayProcessEnv> | undefined;
  let armed = false;
  const socket = () => resolveHcSocket(env);

  beforeAll(() => {
    expect(Object.keys(process.env).filter((key) => key.startsWith("HC_"))).toEqual([]);
    for (const d of ["h", "c", "d", "s", "r"]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    guard.arm();  // before any core can start: hcServerUntilUp, or an hc verb that autostarts one
    armed = true;
    overlay = overlayProcessEnv(env);
  });
  afterAll(() => {
    if (armed) {
      spawnSync(HC, ["server", "stop"], { env, stdio: "ignore" });
      guard.releaseWhenStopped();  // a core not seen stopped keeps its guard, which reaps it when the worker exits
    }
    overlay?.restore();
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of overlay?.saved ?? []) {
      expect(process.env[key]).toBe(value);
      expect(Object.hasOwn(process.env, key)).toBe(value !== undefined);
    }
  });

  it("with no core: the probes say so, shared-tui and whoami refuse, and no core was started", async () => {
    expect(existsSync(socket())).toBe(false);
    expect(await hcCoreListening(env)).toBe(false);
    expect(hcCoreListeningSync(env)).toBe(false);
    await expect(resolveSharedTerminal("operator-human@kernel")).rejects.toThrow(/Cannot list hc terminals/);
    expect(() => defaultHcLabels("t1")).toThrow(/no hc core is listening/);
    expect(existsSync(socket())).toBe(false);
  });

  it("control: the unguarded `hc ls` starts a core in that same env, which is the hazard", () => {
    expect(spawnSync(HC, ["ls", "--json"], { env, encoding: "utf8" }).status).toBe(0);
    expect(existsSync(socket())).toBe(true);
  });

  it("with a core: the probes say so, and the reads work as before", async () => {
    expect(await hcCoreListening(env)).toBe(true);
    expect(hcCoreListeningSync(env)).toBe(true);
    const run = spawnSync(HC, ["run", "--bg", "--name", "kern", "--label", "openrig.seat=operator-human@kernel", "--json", "sh", "-c", "cat"], { env, encoding: "utf8" });
    expect(run.status).toBe(0);
    const address = (JSON.parse(must(run.stdout.trim().split("\n").pop(), "hc run output line")) as { address: string }).address;
    await expect(resolveSharedTerminal("operator-human@kernel")).resolves.toBe(address);
    expect(defaultHcLabels(address)["openrig.seat"]).toBe("operator-human@kernel");
  });

  it("after the core is stopped, and with a socket-path file nothing listens behind, it is not a core", async () => {
    spawnSync(HC, ["server", "stop"], { env, stdio: "ignore" });
    expect(await hcCoreListening(env)).toBe(false);
    expect(hcCoreListeningSync(env)).toBe(false);
    rmSync(socket(), { force: true });
    writeFileSync(socket(), "");  // a leftover that is not a listening socket
    expect(await hcCoreListening(env)).toBe(false);
    expect(hcCoreListeningSync(env)).toBe(false);
  });
});

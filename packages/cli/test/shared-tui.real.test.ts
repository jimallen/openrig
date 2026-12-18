// @gate-subprocess-targets: none
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attachSharedTui, resolveSharedTerminal } from "../src/shared-tui.js";
import { mkHcTestRoot, hcServerUntilUp, overlayProcessEnv, privateCoreEnv } from "../../daemon/test/helpers/hc-scratch.js";
import { PrivateCoreGuard } from "../../daemon/test/helpers/private-core-guard.js";
import { must } from "./helpers/must.js";

const HC = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();

/**
 * A PRIVATE hc core only (own HOME, XDG paths and HC_SESSION under one temp root). The attach itself needs a tty and is
 * not run here: its argv is recorded by a stand-in `hc`, and its behaviour was measured by hand on a private core.
 */
describe.skipIf(!HC)("shared kernel terminal against a private hc core", () => {
  const root = mkHcTestRoot("stui-");
  const env = privateCoreEnv(root, "w6");
  // workspaces-djh: reaps this core (serve, hold, terminal programs) if the worker dies before afterAll stops it.
  const guard = new PrivateCoreGuard(env, root, "shared-tui.real", HC);
  let overlay: ReturnType<typeof overlayProcessEnv> | undefined;
  let terminalOverlay: ReturnType<typeof overlayProcessEnv> | undefined;
  let armed = false;
  let address = "";

  beforeAll(() => {
    expect(Object.keys(process.env).filter((key) => key.startsWith("HC_"))).toEqual([]);
    for (const d of ["h", "c", "d", "s", "r", "bin"]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    guard.arm();  // before any core can start: hcServerUntilUp, or an hc verb that autostarts one
    armed = true;
    hcServerUntilUp(HC, env, "start");
    // The code under test reads the core from process.env, as the real CLI does; point it at the private core only.
    overlay = overlayProcessEnv(env);
    const run = spawnSync(HC, ["run", "--bg", "--name", "kern", "--label", "openrig.seat=operator-human@kernel", "--json", "sh", "-c", "cat"], { env, encoding: "utf8" });
    expect(run.status).toBe(0);
    address = (JSON.parse(must(run.stdout.trim().split("\n").pop(), "hc run JSON output line")) as { address: string }).address;
    spawnSync(HC, ["run", "--bg", "--name", "other", "--label", "openrig.seat=someone@else", "sh", "-c", "cat"], { env });
  });

  afterAll(() => {
    if (armed) {
      spawnSync(HC, ["server", "stop"], { env, stdio: "ignore" });
      guard.releaseWhenStopped();  // a core not seen stopped keeps its guard, which reaps it when the worker exits
    }
    terminalOverlay?.restore();
    overlay?.restore();
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of terminalOverlay?.saved ?? []) {
      expect(process.env[key]).toBe(value);
      expect(Object.hasOwn(process.env, key)).toBe(value !== undefined);
    }
    for (const [key, value] of overlay?.saved ?? []) {
      expect(process.env[key]).toBe(value);
      expect(Object.hasOwn(process.env, key)).toBe(value !== undefined);
    }
  });

  it("finds the live terminal by the seat label, and only that one", async () => {
    expect(await resolveSharedTerminal("operator-human@kernel")).toBe(address);
    await expect(resolveSharedTerminal("nobody@nowhere")).rejects.toThrow("No live hc terminal carries");
  });

  it("spawns `hc attach -- <address>` on its own stdio, with the env unchanged, and returns hc's exit code", async () => {
    const out = join(root, "argv");
    const stub = join(root, "bin", "hc");
    writeFileSync(stub, `#!/bin/sh\nif [ "$1" = ls ]; then exec ${HC} "$@"; fi\nprintf '%s\\n' "$@" > ${out}\nenv | grep -c '^HC_SESSION=' >> ${out}\nenv | grep -c '^HC_TERMINAL_ID=t999$' >> ${out}\nexit 9\n`);
    chmodSync(stub, 0o700);
    terminalOverlay = overlayProcessEnv({ HC_TERMINAL_ID: "t999" }); // a person attaching from inside another hc terminal: hc must still see who they are
    expect(await attachSharedTui("operator-human@kernel", { hc: stub })).toBe(9);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, "utf8").trimEnd().split("\n")).toEqual(["attach", "--", address, "1", "1"]);
  });
});

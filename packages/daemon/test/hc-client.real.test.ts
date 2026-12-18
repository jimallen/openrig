// @gate-subprocess-targets: none
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HcClient, HcError, type HcHello, type HcTerminal, resolveHcSocket } from "../src/adapters/hc-client.js";
import { mkHcTestRoot, hcServerUntilUp } from "./helpers/hc-scratch.js";
import { PrivateCoreGuard } from "./helpers/private-core-guard.js";

const HC = spawnSync("sh", ["-c", "command -v hc"], { encoding: "utf8" }).stdout.trim();

/** A private core only: its own HOME, session and XDG paths, so the host's core is never contacted. */
describe.skipIf(!HC)("HcClient against a private hc core", () => {
  const root = mkHcTestRoot("hcr-");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"], HOME: join(root, "h"), HC_SESSION: `t${String(process.pid)}`,
    XDG_CONFIG_HOME: join(root, "c"), XDG_DATA_HOME: join(root, "d"), XDG_STATE_HOME: join(root, "s"), XDG_RUNTIME_DIR: join(root, "r"),
  };
  // workspaces-wzl: reaps this core if the worker dies before afterAll (o9o.163's owner-death guard, helpers/private-core-guard.ts).
  const guard = new PrivateCoreGuard(env, root, "hc-client.real", HC);
  let client: HcClient;

  beforeAll(() => {
    for (const d of ["h", "c", "d", "s", "r"]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    guard.arm();
    hcServerUntilUp(HC, env, "start");
    client = new HcClient(resolveHcSocket(env, env["HOME"]));
  });

  afterAll(() => {
    spawnSync(HC, ["server", "stop"], { env, stdio: "ignore" });
    guard.releaseWhenStopped(); // a core not seen stopped keeps its guard, which reaps it when the worker ends
    rmSync(root, { recursive: true, force: true });
  });

  it("says hello on the generation this build pins", async () => {
    const hello = await client.hello();
    expect(hello.generation).toBe(1);
    expect(hello.methods).toEqual(expect.arrayContaining(["terminal.run", "terminal.get", "terminal.send", "terminal.read"] satisfies HcHello["methods"]));
  });

  it("runs, reads back and kills a labelled terminal", async () => {
    const run = await client.call<HcTerminal>("terminal.run", {
      argv: ["sh", "-c", "echo marker-$OPENRIG_T; exec sleep 60"], env: { OPENRIG_T: "7" }, name: "s-abc",
      labels: { "openrig.seat": "qa@rig" }, no_parent: true, no_notify: true, outlive_parent: true,
    });
    const got = await client.call<HcTerminal>("terminal.get", { terminal: run.address });
    expect(got).toMatchObject({ name: "s-abc", labels: { "openrig.seat": "qa@rig" }, state: "live" });
    expect(got.pid).toBeGreaterThan(0);
    await expect.poll(async () => JSON.stringify(await client.call("terminal.read", { terminal: "s-abc", lines: 20 }))).toContain("marker-7");
    await client.call("terminal.kill", { terminal: "s-abc" });
    await expect.poll(async () => (await client.call<HcTerminal>("terminal.get", { terminal: "s-abc" })).state).toBe("finished");
  });

  it("refuses a taken name and a missing terminal with hc's own kinds", async () => {
    const argv = ["sleep", "60"];
    await client.call("terminal.run", { argv, name: "s-dup", no_parent: true, no_notify: true, outlive_parent: true });
    const taken = await client.call("terminal.run", { argv, name: "s-dup", no_parent: true, no_notify: true, outlive_parent: true }).catch((e: unknown) => e);
    expect(taken).toBeInstanceOf(HcError);
    expect(taken).toMatchObject({ kind: "name_taken" });
    const missing = await client.call("terminal.get", { terminal: "s-none" }).catch((e: unknown) => e);
    expect(missing).toMatchObject({ kind: "not_found" });
  });
});

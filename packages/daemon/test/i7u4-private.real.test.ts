// @gate-subprocess-targets: packages/daemon/src/index.ts, packages/daemon/test/helpers/lifecycle-ops-daemon.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HC, PrivateCore } from "./hc-private-core.js";
import { runLifecycleOp } from "./helpers/lifecycle-ops-run.js";
import { prepareTrustedHermeticEnv } from "./helpers/trusted-scaffold.js";

describe.skipIf(!HC)("Codex surge applies its current spec on a private daemon", () => {
  const core = new PrivateCore("i7u4");
  const scaffold = prepareTrustedHermeticEnv();
  beforeAll(() => { expect(core.socketPath.startsWith(`${core.root}/`)).toBe(true); expect(core.env["HOME"]?.startsWith(`${core.root}/`)).toBe(true); core.start(); });
  afterAll(() => { core.stop(); scaffold.cleanup(); });
  it("dry runs, then adopts identity and plans a fresh stop launch", async () => {
    const r = await runLifecycleOp(core, "i7u4", { LOD_POLLS: "0", HOME: scaffold.home });
    expect(r.events.filter(e => e.kind === "child-error")).toEqual([]);
    const proof = r.events.find(e => e.kind === "i7u4-proof");
    expect(proof, JSON.stringify(proof)).toMatchObject({ before: { body: { ok: false, code: "startup_source_changed", launchable: false } }, dry: { body: { ok: true, dryRun: true, written: false } }, apply: { body: { ok: true, written: true, surgeOf: "dev.impl" } }, after: { body: { ok: true, launchable: true } }, identity: { agentRef: "local:agents/impl", profile: "default" } });
    expect(proof).toMatchObject({ dryIdentity: { profile: "old" } });
    expect((proof?.["dryIdentity"] as { agentRef: string }).agentRef).toContain("/.agents-release/old/agents/impl");
    expect(proof?.["audit"]).toHaveLength(1);
    expect(r.events.filter(e => e.kind === "terminal.kill" || e.kind === "terminal.run-begin")).toEqual([]);
  }, 120_000);
});

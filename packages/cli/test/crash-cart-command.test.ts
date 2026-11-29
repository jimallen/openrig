import { describe, it, expect, vi } from "vitest";
import { crashCartCommand, type CrashCartEmit } from "../src/commands/crash-cart.js";
import { must } from "./helpers/must.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";

// Crash-cart C3 unit-B — the `rig crash-cart --json` verb (coupling ruling C, 4 rails). It prints ONE
// JSON = emitCrashCartState's verdict (read-only). A fail-closed refusal still prints STRUCTURED JSON
// (never exit-code-only). emit + write are injected → the action is deterministic; the real-dep
// assembly is glue proven by the real daemon-down run.

function run(emit: () => Promise<CrashCartEmit>) {
  const write = vi.fn((_line: string) => {});
  const cmd = crashCartCommand({ emit, write });
  return { write, done: cmd.parseAsync(["--json"], { from: "user" }) };
}

describe("crashCartCommand — prints the emit verdict as ONE JSON", () => {
  it("the built command reads a private daemon-down database through the shipped facts adapter", () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-facts-"));
    try {
      const path = join(home, "openrig.sqlite");
      const db = createDb(path);
      migrate(db, ALL_MIGRATIONS);
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-private', 'private-rig')").run();
      db.prepare("INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'private-host', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z')").run();
      db.close();
      const env = { ...process.env };
      for (const key of Object.keys(env)) if (key.startsWith("OPENRIG_") || key.startsWith("RIGGED_")) delete env[key];
      Object.assign(env, { HOME: home, OPENRIG_HOME: home, OPENRIG_DB: path });
      const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "bin-wrapper.js"), "crash-cart", "--json"], { env, encoding: "utf8", timeout: 15000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      const output = JSON.parse(result.stdout) as { state: string; discovery: { header: { hostId: string }; foundOnHost: Array<{ rigId: string; rigName: string }> } };
      expect(output.state).toBe("down");
      expect(output.discovery.header.hostId).toBe("private-host");
      expect(output.discovery.foundOnHost).toMatchObject([{ rigId: "rig-private", rigName: "private-rig" }]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it("UP → JSON {state:'up'}", async () => {
    const { write, done } = run(async () => ({ state: "up" }));
    await done;
    expect(JSON.parse(must(write.mock.calls[0], "the written line")[0])).toEqual({ state: "up" });
  });

  it("DOWN → JSON with the discovery", async () => {
    const emit: CrashCartEmit = { state: "down", discovery: { header: { lastActivityAt: null, lastBootAt: null, firstBootAt: null, hostId: null, stopReason: null, priorUptimeMs: null }, foundOnHost: [], whereWorkStopped: [] } };
    const { write, done } = run(async () => emit);
    await done;
    expect(JSON.parse(must(write.mock.calls[0], "the written line")[0])).toEqual(emit);
  });

  it("DOWN + refusal → STRUCTURED JSON (refusal note, no discovery); still printed, not exit-code-only", async () => {
    const { write, done } = run(async () => ({ state: "down", refusal: "a daemon answered /healthz — refusing" }));
    await done;
    const out = JSON.parse(must(write.mock.calls[0], "the written line")[0]);
    expect(out.state).toBe("down");
    expect(out.refusal).toContain("refusing");
    expect(out.discovery).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("UNVERIFIED → JSON with the evidence", async () => {
    const { write, done } = run(async () => ({ state: "unverified", evidence: { pidState: "alive", probeResult: "timeout", failedSignal: "healthz timed out" } }));
    await done;
    expect(JSON.parse(must(write.mock.calls[0], "the written line")[0]).evidence.probeResult).toBe("timeout");
  });
});

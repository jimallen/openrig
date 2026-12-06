import { describe, it, expect, vi } from "vitest";
import { crashCartCommand, type CrashCartEmit } from "../src/commands/crash-cart.js";
import { must } from "./helpers/must.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const write = vi.fn<(line: string) => void>(() => {});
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

  it("a guided health response stops recovery with the daemon guidance after one request", async () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-guided-"));
    const previousExit = process.exitCode; process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>();
    const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." }), { status: 403 })));
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:19091"); vi.stubGlobal("fetch", fetch);
    try {
      await crashCartCommand({ write }).parseAsync(["--json"], { from: "user" });
      const output = JSON.parse(must(write.mock.calls[0], "the written line")[0]) as CrashCartEmit;
      expect(output.state).toBe("unverified");
      expect.soft(output.evidence?.probeResult).toBe("guided");
      expect.soft(output.evidence?.guidance).toEqual({ status: 403, error: "outside_tailnet", whatToDo: "Connect to the trusted tailnet." });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); process.exitCode = previousExit; rmSync(home, { recursive: true, force: true }); }
  });

  it("an unguided HTTP error remains unverified and names the status", async () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-status-"));
    const previousExit = process.exitCode; process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>();
    const fetch = vi.fn(() => Promise.resolve(new Response("{}", { status: 500 })));
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:19091"); vi.stubGlobal("fetch", fetch);
    try {
      await crashCartCommand({ write }).parseAsync(["--json"], { from: "user" });
      const output = JSON.parse(must(write.mock.calls[0], "the written line")[0]) as CrashCartEmit;
      expect(output.state).toBe("unverified");
      expect(output.evidence?.probeResult).toBe("not-openrig");
      expect(output.evidence?.failedSignal).toContain("HTTP 500");
      expect(output.evidence?.guidance).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(process.exitCode).toBe(1);
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); process.exitCode = previousExit; rmSync(home, { recursive: true, force: true }); }
  });

  it("a guided answer during the discovery guard refuses the database read", async () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-guarded-"));
    const previousExit = process.exitCode; process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>();
    const fetch = vi.fn().mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))
      .mockResolvedValue(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." }), { status: 403 }));
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:19091"); vi.stubGlobal("fetch", fetch);
    try {
      await crashCartCommand({ write }).parseAsync(["--json"], { from: "user" });
      const output = JSON.parse(must(write.mock.calls[0], "the written line")[0]) as CrashCartEmit;
      expect(output.state).toBe("down");
      expect(output.refusal).toContain("outside_tailnet");
      expect(output.refusal).toContain("Connect to the trusted tailnet.");
      expect(output.discovery).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBe(1);
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); process.exitCode = previousExit; rmSync(home, { recursive: true, force: true }); }
  });

  it("a guided response at the recorded daemon address blocks discovery", async () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-recorded-"));
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: 2147483647, port: 19092, host: "127.0.0.1", db: join(home, "absent.sqlite") }), { mode: 0o600 });
    const previousExit = process.exitCode; process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>(); const calls: string[] = [];
    const fetch = vi.fn((url: string) => {
      calls.push(url);
      if (url.includes(":19091")) return Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
      return Promise.resolve(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." }), { status: 403 }));
    });
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:19091"); vi.stubGlobal("fetch", fetch);
    try {
      await crashCartCommand({ write }).parseAsync(["--json"], { from: "user" });
      const output = JSON.parse(must(write.mock.calls[0], "the written line")[0]) as CrashCartEmit;
      expect(output.state).toBe("down"); expect(output.refusal).toContain("outside_tailnet");
      expect(output.refusal).toContain("Connect to the trusted tailnet."); expect(output.discovery).toBeUndefined();
      expect(calls).toEqual(["http://127.0.0.1:19091/healthz", "http://127.0.0.1:19091/healthz", "http://127.0.0.1:19092/healthz"]);
      expect(process.exitCode).toBe(1);
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); process.exitCode = previousExit; rmSync(home, { recursive: true, force: true }); }
  });

  it("UP → JSON {state:'up'}", async () => {
    const { write, done } = run(() => Promise.resolve({ state: "up" }));
    await done;
    expect(JSON.parse(must(write.mock.calls[0], "the written line")[0])).toEqual({ state: "up" });
  });

  it("DOWN → JSON with the discovery", async () => {
    const emit: CrashCartEmit = { state: "down", discovery: { header: { lastActivityAt: null, lastBootAt: null, firstBootAt: null, hostId: null, stopReason: null, priorUptimeMs: null }, foundOnHost: [], whereWorkStopped: [] } };
    const { write, done } = run(() => Promise.resolve(emit));
    await done;
    expect(JSON.parse(must(write.mock.calls[0], "the written line")[0])).toEqual(emit);
  });

  it("DOWN + refusal → STRUCTURED JSON (refusal note, no discovery); still printed, not exit-code-only", async () => {
    const { write, done } = run(() => Promise.resolve({ state: "down", refusal: "a daemon answered /healthz — refusing" }));
    await done;
    const out = JSON.parse(must(write.mock.calls[0], "the written line")[0]) as { state: string; refusal: string; discovery?: unknown };
    expect(out.state).toBe("down");
    expect(out.refusal).toContain("refusing");
    expect(out.discovery).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("UNVERIFIED → JSON with the evidence", async () => {
    const { write, done } = run(() => Promise.resolve({ state: "unverified", evidence: { pidState: "alive", probeResult: "timeout", failedSignal: "healthz timed out" } }));
    await done;
    expect((JSON.parse(must(write.mock.calls[0], "the written line")[0]) as { evidence: { probeResult: string } }).evidence.probeResult).toBe("timeout");
  });
});

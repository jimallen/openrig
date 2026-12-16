import { describe, it, expect, vi } from "vitest";
import { crashCartCommand, type CrashCartEmit } from "../src/commands/crash-cart.js";
import { must } from "./helpers/must.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";
import { claimTestPort } from "../../daemon/test/helpers/test-ports.js";
import { crashCartActionOpts, probeCrashCart } from "../../tui/src/crash-cart/from-emit.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";

// Crash-cart C3 unit-B — the `rig crash-cart --json` verb (coupling ruling C, 4 rails). It prints ONE
// JSON = emitCrashCartState's verdict (read-only). A fail-closed refusal still prints STRUCTURED JSON
// (never exit-code-only). emit + write are injected → the action is deterministic; the real-dep
// assembly is glue proven by the real daemon-down run.

function run(emit: () => Promise<CrashCartEmit>) {
  const write = vi.fn<(line: string) => void>(() => { /* noop */ });
  const cmd = crashCartCommand({ emit, write });
  return { write, done: cmd.parseAsync(["--json"], { from: "user" }) };
}

describe("crashCartCommand — prints the emit verdict as ONE JSON", () => {
  it("keeps daemon URL userinfo out of JSON evidence and refusal text", async () => {
    const raw = "https://alice:synthetic-secret-e9nvl@host.invalid:7433/healthz";
    const { write, done } = run(() => Promise.resolve({ state: "down", evidence: {
      pidState: "alive", probeResult: "timeout", failedSignal: `healthz timed out at ${raw}`,
    }, refusal: `a daemon answered ${raw}` }));
    await done;
    const line = must(write.mock.calls[0], "the written line")[0];
    expect(line).not.toContain("synthetic-secret-e9nvl");
    expect(line).toContain("host.invalid:7433/healthz");
  });
  it("the built command reads a private daemon-down database through the shipped facts adapter", () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-facts-"));
    try {
      const path = join(home, "openrig.sqlite");
      const db = createDb(path);
      migrate(db, ALL_MIGRATIONS);
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-private', 'private-rig')").run();
      db.prepare("INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, 'private-host', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z')").run();
      db.close();
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENRIG_") && !key.startsWith("RIGGED_")));
      Object.assign(env, { HOME: home, OPENRIG_HOME: home, OPENRIG_DB: path });
      const result = spawnSync(process.execPath, [join(process.cwd(), "dist", "bin-wrapper.js"), "crash-cart", "--json"], { env, encoding: "utf8", timeout: 15000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      const output = JSON.parse(result.stdout) as { state: string; discovery: { header: { hostId: string }; foundOnHost: { rigId: string; rigName: string }[] } };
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

describe("workspaces-ob79.6 — additive ob79 refusal document contract", () => {
  it.each([200, 201, 302, 403, 503])(
    "real built CLI emits additive refusal document + stderr hint + exit 1 on guided HTTP %i /healthz and TUI from-emit parses it",
    async (status) => {
      const daemon = await guidedRefusalDaemon({ responses: { "GET /healthz": { status, body: GUIDED_REFUSAL } } });
      try {
        const result = await daemon.run(["crash-cart"]);
        expect(result.exit).toBe(1);
        expect(daemon.requests).toEqual(["GET /healthz"]);
        const parsed: unknown = JSON.parse(result.stdout);
        expect(parsed).toMatchObject({
          ok: false,
          error: GUIDED_REFUSAL.error,
          what_to_do: GUIDED_REFUSAL.what_to_do,
          state: "unverified",
          evidence: {
            probeResult: "guided",
            guidance: { status, error: GUIDED_REFUSAL.error, whatToDo: GUIDED_REFUSAL.what_to_do },
          },
        });
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);

        // Pin TUI read: from-emit.ts parses the exact stdout document cleanly.
        const tuiOpts = await probeCrashCart(() => Promise.resolve(result.stdout));
        expect(tuiOpts).toMatchObject({
          refusal: { method: "GET", route: "/healthz", status, error: GUIDED_REFUSAL.error, whatToDo: GUIDED_REFUSAL.what_to_do },
        });
        expect(tuiOpts.daemonState).toBeUndefined();
        expect(tuiOpts.crashCart).toBeUndefined();
      } finally {
        await daemon.close();
      }
    },
  );

  it("matches printJsonRefusal fallback error 'daemon_refusal' when guided error is blank", async () => {
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>();
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    try {
      await crashCartCommand({
        emit: () => Promise.resolve({
          state: "unverified",
          evidence: {
            pidState: "alive (pid 7)",
            probeResult: "guided",
            failedSignal: "healthz guided (HTTP 403)",
            guidance: { status: 403, error: "   ", whatToDo: "Connect to the trusted tailnet." },
          },
        }),
        write,
      }).parseAsync(["--json"], { from: "user" });
      expect(write).toHaveBeenCalledTimes(1);
      const line = must(write.mock.calls[0], "written line")[0];
      const parsed: unknown = JSON.parse(line);
      expect(parsed).toMatchObject({
        ok: false,
        error: "daemon_refusal",
        what_to_do: "Connect to the trusted tailnet.",
        state: "unverified",
        evidence: {
          probeResult: "guided",
          guidance: { status: 403, error: "   ", whatToDo: "Connect to the trusted tailnet." },
        },
      });
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(stderr).toHaveBeenCalledWith("what to do: Connect to the trusted tailnet.");
      expect(process.exitCode).toBe(1);
    } finally {
      vi.restoreAllMocks();
      process.exitCode = previousExit;
    }
  });

  it("discovery-guard guided refusal on OPENRIG_URL emits additive refusal document + stderr hint and TUI from-emit parses it", async () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-ob796-guard-"));
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>();
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const fetch = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))
      .mockResolvedValue(new Response(JSON.stringify({ error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet." }), { status: 403 }));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:19091");
    vi.stubGlobal("fetch", fetch);
    try {
      await crashCartCommand({ write }).parseAsync(["--json"], { from: "user" });
      expect(write).toHaveBeenCalledTimes(1);
      const line = must(write.mock.calls[0], "written line")[0];
      const parsed: unknown = JSON.parse(line);
      expect(parsed).toMatchObject({
        ok: false,
        error: "outside_tailnet",
        what_to_do: "Connect to the trusted tailnet.",
        state: "down",
      });
      expect(parsed).toHaveProperty("refusal", expect.stringContaining("outside_tailnet"));
      expect(parsed).toHaveProperty("refusal", expect.stringContaining("Connect to the trusted tailnet."));
      expect(parsed).not.toHaveProperty("discovery");
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(stderr).toHaveBeenCalledWith("what to do: Connect to the trusted tailnet.");
      expect(process.exitCode).toBe(1);

      // Pin TUI read: from-emit.ts parses the exact discovery-guard stdout document without fabricating a cockpit.
      const tuiOpts = await probeCrashCart(() => Promise.resolve(line));
      expect(tuiOpts.daemonState).toBeUndefined();
      expect(tuiOpts.crashCart).toBeUndefined();
      const actionOpts = crashCartActionOpts(tuiOpts);
      expect(actionOpts.unavailable).toContain("outside_tailnet");
      expect(actionOpts.unavailable).toContain("what to do: Connect to the trusted tailnet.");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      process.exitCode = previousExit;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("real built CLI emits additive refusal document + stderr hint on discovery-guard guided refusal at recorded daemon.json address", async () => {
    const deadPort = await claimTestPort();
    const daemon = await guidedRefusalDaemon({ responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } } });
    try {
      const recordedPort = Number(new URL(daemon.url).port);
      writeFileSync(
        join(daemon.home, "daemon.json"),
        JSON.stringify({ pid: 2147483647, port: recordedPort, host: "127.0.0.1", db: join(daemon.home, "absent.sqlite") }),
        { mode: 0o600 },
      );
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key)));
      Object.assign(env, {
        HOME: daemon.home,
        OPENRIG_HOME: daemon.home,
        OPENRIG_URL: `http://127.0.0.1:${String(deadPort)}`,
      });
      const child = spawn(
        process.execPath,
        [join(process.cwd(), "dist", "bin-wrapper.js"), "crash-cart", "--json"],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      const status = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); }, 15_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("close", (code) => { clearTimeout(timer); resolve(code); });
      });
      expect(status).toBe(1);
      const parsed: unknown = JSON.parse(stdout);
      expect(parsed).toMatchObject({
        ok: false,
        error: GUIDED_REFUSAL.error,
        what_to_do: GUIDED_REFUSAL.what_to_do,
        state: "down",
      });
      expect(parsed).toHaveProperty("refusal", expect.stringContaining(GUIDED_REFUSAL.error));
      expect(parsed).toHaveProperty("refusal", expect.stringContaining(GUIDED_REFUSAL.what_to_do));
      expect(parsed).not.toHaveProperty("discovery");
      expect(stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      expect(daemon.requests).toEqual(["GET /healthz"]);

      // Pin TUI read on the real built CLI discovery-guard stdout.
      const tuiOpts = await probeCrashCart(() => Promise.resolve(stdout));
      expect(tuiOpts.daemonState).toBeUndefined();
      expect(tuiOpts.crashCart).toBeUndefined();
      const actionOpts = crashCartActionOpts(tuiOpts);
      expect(actionOpts.unavailable).toContain(GUIDED_REFUSAL.error);
      expect(actionOpts.unavailable).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  });

  it("leaves unguided HTTP 500 and non-guided refusals free of ok/error/what_to_do and stderr hints", async () => {
    const home = mkdtempSync(join(tmpdir(), "crash-cart-ob796-neg-"));
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    const write = vi.fn<(line: string) => void>();
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const fetch = vi.fn(() => Promise.resolve(new Response("{}", { status: 500 })));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:19091");
    vi.stubGlobal("fetch", fetch);
    try {
      await crashCartCommand({ write }).parseAsync(["--json"], { from: "user" });
      const unguided: unknown = JSON.parse(must(write.mock.calls[0], "unguided line")[0]);
      expect(unguided).toMatchObject({ state: "unverified", evidence: { probeResult: "not-openrig" } });
      expect(unguided).not.toHaveProperty("ok");
      expect(unguided).not.toHaveProperty("error");
      expect(unguided).not.toHaveProperty("what_to_do");
      expect(stderr).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);

      const writeRefusal = vi.fn<(line: string) => void>();
      await crashCartCommand({
        emit: () => Promise.resolve({ state: "down", refusal: "a daemon answered /healthz — refusing" }),
        write: writeRefusal,
      }).parseAsync(["--json"], { from: "user" });
      const plainRefusal: unknown = JSON.parse(must(writeRefusal.mock.calls[0], "plain refusal line")[0]);
      expect(plainRefusal).toEqual({ state: "down", refusal: "a daemon answered /healthz — refusing" });
      expect(stderr).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      process.exitCode = previousExit;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

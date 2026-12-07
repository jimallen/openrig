import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildDaemonEnv, resolveBindIntent, verifyRequiredListeners } from "../src/daemon-lifecycle.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";

// OPR.0.5.5.20 — injected routing environment must never silently become daemon bind
// policy. Three seams pinned here: the env-construction passthrough (the incident's
// route B), the config-resolver intent seam (route A: ENV_MAP maps daemon.host ←
// OPENRIG_HOST, so injected env read as source="env"), and the restored listener gate.

describe("S20 — buildDaemonEnv: routing env never crosses into the daemon", () => {
  it("INCIDENT (route B): inherited OPENRIG_HOST/RIGGED_HOST from a managed environment are SCRUBBED when no intent is declared", () => {
    const env = buildDaemonEnv(
      { HOME: "/Users/op", PATH: "/bin", OPENRIG_HOST: "127.0.0.1", RIGGED_HOST: "127.0.0.1" },
      { port: 7433, db: "/tmp/t.db" }, // opts.host undefined = no operator opt-in
    );
    expect(env["OPENRIG_HOST"]).toBeUndefined();  // candidate at base: "127.0.0.1" — the outage
    expect(env["RIGGED_HOST"]).toBeUndefined();
    expect(env["OPENRIG_BIND_HOST"]).toBeUndefined();
    expect(env["HOME"]).toBe("/Users/op"); // ordinary passthrough untouched
  });

  it("declared intent exports the DEDICATED bind env plus a COHERENT routing env (seats route where the daemon binds)", () => {
    const env = buildDaemonEnv(
      { HOME: "/Users/op", OPENRIG_HOST: "10.0.0.9" }, // stale inherited routing is still ignored
      { port: 7433, host: "100.95.124.51", db: "/tmp/t.db" },
    );
    expect(env["OPENRIG_BIND_HOST"]).toBe("100.95.124.51");
    expect(env["OPENRIG_HOST"]).toBe("100.95.124.51"); // the routing half follows the DECLARED intent
  });

  it("an inherited OPENRIG_BIND_HOST passes through — the dedicated surface IS unambiguous operator opt-in", () => {
    const env = buildDaemonEnv(
      { HOME: "/Users/op", OPENRIG_BIND_HOST: "100.95.124.51" },
      { port: 7433, db: "/tmp/t.db" },
    );
    expect(env["OPENRIG_BIND_HOST"]).toBe("100.95.124.51");
  });
});

describe("S20 — resolveBindIntent (route A): the config resolver's env source never creates intent", () => {
  const cfg = { configHost: "127.0.0.1" };

  it("daemon.host resolved from ENV (the ENV_MAP ← OPENRIG_HOST overload) is NOT intent", () => {
    const r = resolveBindIntent({ flagHost: undefined, envBindHost: undefined, configSource: "env", ...cfg });
    expect(r.explicit).toBe(false);
    expect(r.host).toBeUndefined();
  });

  it("the --host flag, a FILE-sourced daemon.host, and OPENRIG_BIND_HOST each create intent", () => {
    expect(resolveBindIntent({ flagHost: "100.1.1.1", envBindHost: undefined, configSource: "default", ...cfg }))
      .toEqual({ explicit: true, host: "100.1.1.1" });
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, configSource: "file", ...cfg }))
      .toEqual({ explicit: true, host: "127.0.0.1" });
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: "100.2.2.2", configSource: "default", ...cfg }))
      .toEqual({ explicit: true, host: "100.2.2.2" });
  });

  it("no dedicated surface at all → no intent (the daemon's default multi-bind governs)", () => {
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, configSource: "default", ...cfg }))
      .toEqual({ explicit: false, host: undefined });
  });
});

describe("S20 — the restored listener gate: adoption fails loudly on a dropped listener", () => {
  // r2 re-review repair: the probe is TRI-STATE — "healthy" | "unhealthy" |
  // "indeterminate". Positive bad-bind evidence (refused connection / explicit
  // unhealthy answer) may kill; a transient probe exception (timeout etc.) is
  // INDETERMINATE and must never be promoted to missing-listener evidence.
  const probeUp = (up: Set<string>) => (url: string) =>
    Promise.resolve([...up].some((h) => url.includes(h)) ? ("healthy" as const) : ("unhealthy" as const));

  it("0.5.3 REGRESSION SHAPE: default mode with tailscale detected but no listener reported → LOUD failure naming the missing listener", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: [], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["127.0.0.1"])),
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/listener/i);
    expect(r.reason).toMatch(/tailscale/i);
  });

  it("default mode, the tailnet listener bound and probed → pass, with no loopback listener required (workspaces-06u5)", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["100.95.124.60"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["100.95.124.60"])),
    });
    expect(r).toEqual({ ok: true, verified: ["100.95.124.60"] });
  });

  it("test mode requires exactly its loopback test listener (workspaces-06u5 D2)", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "test", hosts: ["127.0.0.1"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["127.0.0.1"])),
    });
    expect(r).toEqual({ ok: true, verified: ["127.0.0.1"] });
  });

  it("a REPORTED host whose probe fails is a missing listener — binding evidence beats config echo", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1", "100.95.124.60"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["127.0.0.1"])), // reported but unreachable
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing).toContain("100.95.124.60");
  });

  it("r2 REPAIR: a one-shot probe EXCEPTION is INDETERMINATE — never promoted to missing-listener evidence", async () => {
    let tailAttempts = 0;
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1", "100.64.0.9"], tailscaleDetected: true },
      port: 7433,
      probe: (url) => {
        if (url.includes("100.64.0.9")) {
          tailAttempts++;
          return Promise.resolve("indeterminate"); // the wiring maps a thrown timeout here — provenance preserved
        }
        return Promise.resolve("healthy");
      },
    });
    expect(tailAttempts).toBe(1);
    expect(r.ok).toBe("indeterminate"); // NOT false — no SIGTERM evidence exists
    if (r.ok === "indeterminate") expect(r.reason).toMatch(/indeterminate|could not be checked/i);
  });

  it("explicit mode requires exactly the declared host", async () => {
    const ok = await verifyRequiredListeners({
      bind: { mode: "explicit", hosts: ["100.95.124.51"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["100.95.124.51"])),
    });
    expect(ok.ok).toBe(true);
    const bad = await verifyRequiredListeners({
      bind: { mode: "explicit", hosts: ["100.95.124.51"], tailscaleDetected: false },
      port: 7433,
      probe: probeUp(new Set()),
    });
    expect(bad.ok).toBe(false);
  });
});

// ── r2 re-review repair: the gate at the START level — probe error PROVENANCE ──
// A transient probe exception on a newly started daemon must never SIGTERM it. workspaces-06u5: a refused (or unhealthy) reported
// listener is not final either while the child lives: it may still be binding, so the start keeps polling, and the adoption gate fails
// only at the startup ceiling (180 s, j4ax), with a SIGTERM to its own child only. The clock and the pauses are injected.
import { startDaemon, STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { vi } from "vitest";
import { EventEmitter } from "node:events";


// workspaces-o9o.181: these rows exercise the configured-daemon fallback. The hermetic fixture home is not the default
// home, and a non-default home never falls back to the built-in daemon address, so the port is configured explicitly here.
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "7433"); });
afterEach(() => { vi.unstubAllEnvs(); });

type Behavior = "ok" | "throw-timeout" | "throw-refused";
const REFUSED = (): Error => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });

/** A started child that answers /healthz on `probeHost` and reports `hosts`; the listener `late` behaves as `lateBehavior` says on
 *  each of its probes. `probeHost` non-loopback means the daemon's own endpoint is its tailnet address (the production shape). */
function gateDeps(lateBehavior: (attempt: number) => Behavior, shape: { hosts: string[]; probeHost?: string; late: string } =
  { hosts: ["127.0.0.1", "100.64.0.9"], late: "100.64.0.9" }) {
  let lateAttempts = 0;
  let spawned = false;
  let now = 0;
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
  const exit = (code: number, signal: string | null): void => { child.exitCode = code; child.emit("exit", code, signal); };
  const kill = vi.fn(() => { exit(0, "SIGTERM"); return true; });
  const bindBody = { pid: 4242, bind: { mode: "default", hosts: shape.hosts, tailscaleDetected: true } };
  const deps: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => { spawned = true; return stubChildProcess(child); }),
    fetch: vi.fn((url: string) => {
      if (!spawned) return Promise.reject(new Error("connect ECONNREFUSED (nothing on the port yet)"));
      if (url.includes(shape.late.includes(":") ? `[${shape.late}]` : shape.late)) {
        lateAttempts++;
        const behavior = lateBehavior(lateAttempts);
        if (behavior === "throw-timeout") return Promise.reject(new Error("fetch timeout while probing"));
        if (behavior === "throw-refused") return Promise.reject(REFUSED());
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(bindBody) });
    }),
    kill,
    fetchListenerHealth: (url) => deps.fetch(url),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => child.exitCode === null),
    startupNow: () => now,
    sleep: (ms) => { now += ms; return Promise.resolve(); },
  };
  const probeHost = shape.probeHost;
  if (probeHost !== undefined) {
    deps.ownDaemonEndpoint = ({ port }) => ({ kind: "tailnet", host: probeHost, port, url: `http://${probeHost}:${String(port)}` });
  }
  return { deps, kill, exit, lateAttempts: () => lateAttempts, now: () => now };
}

// The production shape after the cut: the daemon listens on its tailnet addresses only, v4 and v6, and the v6 one binds later.
const TAILNET = { hosts: ["100.64.0.9", "fd7a:115c:a1e0::9"], probeHost: "100.64.0.9", late: "fd7a:115c:a1e0::9" };

describe("S20 r2 repair — startDaemon gate: transient probe failure never kills a healthy daemon", () => {
  it("CONTROL: a one-shot probe TIMEOUT resolves the start WITHOUT SIGTERM (indeterminate, not evidence)", async () => {
    const { deps, kill } = gateDeps((attempt) => (attempt === 1 ? "throw-timeout" : "ok"));
    const state = await startDaemon({ port: 7433, db: "/tmp/t.db" }, deps);
    expect(state.pid).toBe(4242);
    expect(kill).not.toHaveBeenCalled(); // the reviewer's reproduction: candidate killed here
  });
});

describe("workspaces-06u5 — startDaemon gate: a reported listener that refuses early is polled until the ceiling", () => {
  it.each([["the tailnet-only listeners", TAILNET], ["a loopback test listener beside a tailnet one", undefined]] as const)(
    "%s: refused three times, then healthy: the start succeeds and nothing is killed", async (_label, shape) => {
      const { deps, kill, lateAttempts, now } = gateDeps((attempt) => (attempt <= 3 ? "throw-refused" : "ok"), shape);
      const state = await startDaemon({ port: 7433, db: "/tmp/t.db" }, deps);
      expect(state.pid).toBe(4242);
      expect(kill).not.toHaveBeenCalled();
      expect(lateAttempts()).toBe(4);
      expect(now()).toBe(750); // three 250 ms pauses: the start waited for the listener, well inside the ceiling
    });

  it.each([["the tailnet-only listeners", TAILNET], ["a loopback test listener beside a tailnet one", undefined]] as const)(
    "%s: refused until the ceiling: the adoption gate fails at 180 s and only the own child gets one SIGTERM", async (_label, shape) => {
      const { deps, kill, lateAttempts, now } = gateDeps(() => "throw-refused", shape);
      await expect(startDaemon({ port: 7433, db: "/tmp/t.db" }, deps)).rejects.toThrow(/FAILED the listener adoption gate within 180 s/);
      expect(now()).toBe(180_000);
      expect(lateAttempts()).toBeGreaterThan(1);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
      expect(vi.mocked(deps.writeFile).mock.calls.some(([file]) => file === STATE_FILE)).toBe(false);
    });

  it("a child that exits while its listener refuses ends the start at once, before the ceiling, with no SIGTERM", async () => {
    const box: { exit?: (code: number, signal: string | null) => void } = {};
    const { deps, kill, now, exit } = gateDeps((attempt) => {
      if (attempt === 2) box.exit?.(1, null);
      return "throw-refused";
    }, TAILNET);
    box.exit = exit;
    await expect(startDaemon({ port: 7433, db: "/tmp/t.db" }, deps)).rejects.toThrow(/exited before startup completed/);
    expect(now()).toBeLessThan(1_000);
    expect(kill).not.toHaveBeenCalled();
  });

  it("another process on a reported listener still fails at once (identity, not a late bind)", async () => {
    const { deps, kill, now } = gateDeps(() => "ok", TAILNET);
    const fetch = deps.fetch;
    deps.fetch = (url) => url.includes("[fd7a:115c:a1e0::9]")
      ? Promise.resolve({ ok: true, json: () => Promise.resolve<unknown>({ pid: 777, bind: { mode: "default", hosts: TAILNET.hosts, tailscaleDetected: true } }) })
      : fetch(url);
    await expect(startDaemon({ port: 7433, db: "/tmp/t.db" }, deps)).rejects.toThrow(/identity mismatch/);
    expect(now()).toBe(0);
    expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
  });
});

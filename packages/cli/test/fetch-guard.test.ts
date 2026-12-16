// P37 — request-layer hermeticity guard at globalThis.fetch. The permit rule is a
// SHAPE, not a registry: loopback (127.0.0.1 / ::1 / localhost) on an EPHEMERAL high
// port — exactly what server.listen(0) produces — is PERMITTED with zero registration;
// everything else is REFUSED (fail-closed default). allowFetchTarget stays as the
// escape hatch for a fixture that needs a fixed low port.
//
// THREE known-negatives (dev50-planner pins + the machine-boundary arm) — a guard
// proven only refusing is indistinguishable from a blanket denier broken in the safe
// direction: REFUSES the canonical daemon; PERMITS a loopback-ephemeral fixture;
// REFUSES a non-loopback target.
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

// The guard is installed by the shared setup (hermetic-env.setup.ts) for every file.

/** Listen on a free loopback port BELOW the ephemeral range (so it is not permitted by shape), retrying on a taken port. */
async function listenOnLowPort(server: http.Server): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 12000); // 20000-31999, under the guard's 32768 floor
    const bound = await new Promise<boolean>((resolve) => {
      const taken = () => { resolve(false); };
      server.once("error", taken);
      server.listen(port, "127.0.0.1", () => { server.off("error", taken); resolve(true); });
    });
    if (bound) return port;
  }
  throw new Error("no free loopback port below 32768 in 50 tries");
}
describe("fetch guard — allowlist by shape, fail-closed, three-sided", () => {
  afterEach(() => { resetFetchAllowlist(); });

  it("REFUSES the canonical daemon target (:7433, both host forms) — the escape", async () => {
    await expect(fetch("http://localhost:7433/api/queue/x/update")).rejects.toThrow(/FETCH GUARD|daemon/i);
    await expect(fetch("http://127.0.0.1:7433/healthz")).rejects.toThrow(/FETCH GUARD|daemon/i);
  });

  it("PERMITS a loopback-ephemeral fixture BY SHAPE (server.listen(0), no registration)", async () => {
    const server = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${String(port)}/ping`); // NOT registered — permitted by shape
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      server.close();
    }
  });

  it("REFUSES a NON-LOOPBACK target (the machine-boundary arm — hosts.yaml's real remote)", async () => {
    await expect(fetch("http://100.95.124.51:7433/api/x")).rejects.toThrow(/FETCH GUARD|non-loopback/i);
  });

  it("FAILS CLOSED on a loopback WELL-KNOWN/low port (< ephemeral) that is not registered", async () => {
    await expect(fetch("http://127.0.0.1:8080/anything")).rejects.toThrow(/FETCH GUARD/i);
  });

  it("ESCAPE HATCH: allowFetchTarget PERMITS a fixed low-port fixture (the guard delegates to the real fetch)", async () => {
    // The fixture binds its own low (non-ephemeral) port, so the row does not depend on what the host runs: a fixed port
    // (8123) once assumed nothing listened there, and on a host running Home Assistant the request was answered.
    const server = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"fixture":true}'); });
    const port = await listenOnLowPort(server);
    try {
      const origin = `http://127.0.0.1:${String(port)}`;
      await expect(fetch(`${origin}/x`), "control: unregistered, the low port is refused").rejects.toThrow(/FETCH GUARD/);
      allowFetchTarget(origin);
      const res = await fetch(`${origin}/x`); // registered → the real fetch, answered by this fixture
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ fixture: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  });

  it("a registered / loopback-ephemeral fixture does NOT widen the allowlist to the daemon", async () => {
    allowFetchTarget("http://127.0.0.1:8123");
    await expect(fetch("http://localhost:7433/api/x")).rejects.toThrow(/FETCH GUARD|daemon/i);
  });
});

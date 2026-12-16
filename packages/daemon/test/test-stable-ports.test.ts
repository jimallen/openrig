// workspaces-tg3o: the far daemon of cross-host-messages.real died at listen with EADDRINUSE on 127.0.0.1:45315 in a full run (the file passes alone, 12/12).
// 45315 lies in the kernel's own range (sparky: 32768-60999), which the kernel hands to any process's listen on 0 and to a connection's source port; the
// claim files in helpers/test-ports-core.mjs only keep one TEST process off another's number, so a claimed number a child binds a moment later can still be
// taken from outside. A port BELOW the range cannot be handed out that way, so a port a child binds later is taken from there (probeStablePort).
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ports from "./helpers/test-ports.js";

const claimed: number[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const port of claimed.splice(0)) ports.releasePort(port); });

const listenable = (port: number): Promise<boolean> => new Promise((done) => {
  const srv = createServer();
  srv.once("error", () => { done(false); });
  srv.listen(port, "127.0.0.1", () => srv.close(() => { done(true); }));
});

describe("ports a child binds later come from outside the kernel's own range (workspaces-tg3o, d9e8)", () => {
  it("the cause: the OS's own choice is a number inside the range the kernel hands to other processes", async () => {
    const { low, high } = ports.ephemeralRange();
    for (let i = 0; i < 5; i++) {
      const port = await ports.probeFreePort();
      expect(port >= low && port <= high, `${String(port)} is inside the kernel's ${String(low)}-${String(high)}`).toBe(true);
    }
  });

  it("probeStablePort offers a free loopback number outside the kernel's range and at or above the fetch guard's floor, every time", async () => {
    const { low, high } = ports.ephemeralRange();
    for (let i = 0; i < 25; i++) {
      const port = await ports.probeStablePort();
      expect(port < low || port > high, `${String(port)} is outside the kernel's ${String(low)}-${String(high)}`).toBe(true);
      expect(port).toBeGreaterThanOrEqual(ports.FETCH_GUARD_MIN_PORT);
      expect(await listenable(port), `port ${String(port)} is free`).toBe(true);
    }
  });

  // workspaces-d9e8: the first version of the band (20000-32767) was below the P37 fetch guard's floor, so a test daemon started on it was refused by the guard
  // and read as "never became healthy". A claimed port a test fetches from has to pass the guard with no registration.
  it("a request to a server on a claimed default port passes the fetch guard unregistered", async () => {
    const port = await ports.claimTestPort();
    claimed.push(port);
    const srv = createHttpServer((_req, res) => { res.end("ok"); });
    await new Promise<void>((done) => srv.listen(port, "127.0.0.1", () => { done(); }));
    try {
      expect(await (await fetch(`http://127.0.0.1:${String(port)}/`)).text()).toBe("ok");
    } finally {
      await new Promise<void>((done) => srv.close(() => { done(); }));
    }
  });

  it("a number that is taken is skipped: with the first candidate held by another listener, the answer is another free number", async () => {
    const heldPort = await ports.probeStablePort();
    const holder = createServer();
    await new Promise<void>((done) => holder.listen(heldPort, "127.0.0.1", () => { done(); }));
    try {
      const band = ports.stablePortBand();
      const span = band.high - band.low + 1;
      const draws = [(heldPort - band.low + 0.5) / span, 0.5];   // the first draw lands exactly on the held number
      vi.spyOn(Math, "random").mockImplementation(() => draws.shift() ?? 0.5);
      const port = await ports.probeStablePort();
      expect(port).not.toBe(heldPort);
      expect(await listenable(port)).toBe(true);
    } finally {
      await new Promise<void>((done) => holder.close(() => { done(); }));
    }
  });

  // workspaces-d9e8: delivery-review.real died at listen with EADDRINUSE on 127.0.0.1:34749 (also inside the kernel's range) in the tg3o gate: it takes its port
  // through claimTestPortSync, which still asked the OS. The helpers' own default is the stable probe now, so no caller can be handed a number from the range.
  it("claimTestPort() and claimTestPortSync(), asked for nothing in particular, hand out numbers below the kernel's range", async () => {
    const { low, high } = ports.ephemeralRange();
    for (let i = 0; i < 5; i++) {
      const a = await ports.claimTestPort();
      const b = ports.claimTestPortSync();
      claimed.push(a, b);
      for (const port of [a, b]) {
        expect(port < low || port > high, `${String(port)} is outside the kernel's ${String(low)}-${String(high)}`).toBe(true);
        expect(port).toBeGreaterThanOrEqual(ports.FETCH_GUARD_MIN_PORT);
      }
      expect(a).not.toBe(b);
    }
  });

  it("the synchronous probe skips a number that is taken, as the asynchronous one does", async () => {
    const heldPort = await ports.probeStablePort();
    const holder = createServer();
    await new Promise<void>((done) => holder.listen(heldPort, "127.0.0.1", () => { done(); }));
    try {
      const band = ports.stablePortBand();
      const span = band.high - band.low + 1;
      const draws = [(heldPort - band.low + 0.5) / span, 0.5];   // the first draw lands exactly on the held number
      vi.spyOn(Math, "random").mockImplementation(() => draws.shift() ?? 0.5);
      const port = ports.probeStablePortSync();
      expect(port).not.toBe(heldPort);
      expect(await listenable(port)).toBe(true);
    } finally {
      await new Promise<void>((done) => holder.close(() => { done(); }));
    }
  });

  it("a number it offers is claimed through the shared claim files, so two claims are two numbers, and a release frees the number", async () => {
    const a = await ports.claimTestPort({ probe: ports.probeStablePort });
    const b = await ports.claimTestPort({ probe: ports.probeStablePort });
    claimed.push(a, b);
    expect(a).not.toBe(b);
    expect(ports.claimPort(a), "a claim this process already holds is not claimable again").toBe(false);
    ports.releasePort(a);
    claimed.splice(claimed.indexOf(a), 1);
    expect(ports.claimPort(a)).toBe(true);
    claimed.push(a);
  });

  it("the real two-daemon cross-host test takes both of its ports this way", () => {
    const source = readFileSync(resolve(import.meta.dirname, "cross-host-messages.real.test.ts"), "utf8");
    expect(source.match(/claimTestPort\(\{ probe: probeStablePort \}\)/g)?.length ?? 0).toBe(2);
    expect(source).not.toMatch(/getFreeLoopbackPort/);
  });
});

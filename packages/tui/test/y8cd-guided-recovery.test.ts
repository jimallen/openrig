import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { DaemonRefusalError } from "../src/refusal.js";
import { resolveCrashCartKey } from "../src/crash-cart/keys.js";
import { crashCartActionOpts, probeCrashCart } from "../src/crash-cart/from-emit.js";

const hint = "Connect to the network first.";
const guided = JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: "guided", failedSignal: "HTTP 403", guidance: { status: 403, error: "outside_tailnet", whatToDo: hint } } });

describe("guided crash-cart recovery", () => {
  it("reports an ambient recovery refusal and makes no further daemon requests", async () => {
    const reports: unknown[] = [];
    let outstanding: AbortSignal | undefined;
    let finish: (() => void) | undefined;
    const fetchImpl = vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/api/ps") {
        outstanding = init?.signal ?? undefined;
        return new Promise<Response>(resolve => { finish = () => { resolve(Response.json({})); }; });
      }
      return Promise.reject(new Error("connection failed"));
    });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl, refusalSink: { report: refusal => reports.push(refusal) } });
    const pending = client.ps().catch(() => undefined);
    const startDaemon = vi.fn(() => Promise.resolve());
    const controller = new StartupController({ client, home: "/private", probe: () => Promise.resolve(guided), startDaemon, onChange: () => { /* noop */ }, onWork: () => { /* noop */ } });
    await controller.refresh();
    expect(reports).toEqual([{ method: "GET", route: "/healthz", status: 403, error: "outside_tailnet", whatToDo: hint, origin: "ambient", presentation: "session" }]);
    expect(outstanding?.aborted).toBe(true);
    finish?.();
    await pending;
    await expect(client.rigsSummary()).rejects.toBeInstanceOf(DaemonRefusalError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(startDaemon).not.toHaveBeenCalled();
    expect(controller.state.notice).not.toContain("Daemon connected");
  });
  it("keeps an operator retry in place with guidance and blocks recovery keys", async () => {
    const opts = await probeCrashCart(() => Promise.resolve(guided));
    expect(opts.refusal?.whatToDo).toBe(hint);
    const rendered = crashCartActionOpts(opts);
    expect(rendered.unavailable?.split(hint)).toHaveLength(2);
    const snap = emptySnapshot();
    const view = createViewState({ instanceId: "y8cd", getSnapshot: () => snap });
    const screen = renderScreen(view.get(), snap, { cols: 120, rows: 32, ...rendered }).lines.join("\n");
    expect(screen.split(hint)).toHaveLength(2);
    expect(resolveCrashCartKey("r", rendered)).toBeNull();
    expect(resolveCrashCartKey("s", rendered)).toBeNull();
    expect(resolveCrashCartKey("enter", rendered)).toBeNull();
  });
  it("keeps a startup retry refusal in place", async () => {
    const reports: unknown[] = [];
    const fetchImpl = vi.fn(() => Promise.reject(new Error("connection failed")));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl, refusalSink: { report: refusal => reports.push(refusal) } });
    const startDaemon = vi.fn(() => Promise.resolve());
    const onWork = vi.fn();
    const controller = new StartupController({ client, home: "/private", probe: () => Promise.resolve(guided), startDaemon, onChange: () => { /* noop */ }, onWork });
    await controller.key("r");
    expect(reports).toEqual([{ method: "GET", route: "/healthz", status: 403, error: "outside_tailnet", whatToDo: hint, origin: "action", presentation: "session" }]);
    expect(controller.state.open).toBe(true);
    expect(controller.state.notice.split(hint)).toHaveLength(2);
    for (const key of ["r", "s", "enter", "w", "escape", "L", "?"]) await controller.key(key);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(reports).toHaveLength(1);
    expect(controller.state.open).toBe(true);
    expect(controller.state.notice.split(hint)).toHaveLength(2);
    expect(onWork).not.toHaveBeenCalled();
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it("keeps a guided re-probe after a failed start instead of replacing its hint", async () => {
    let probes = 0;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: () => Promise.reject(new Error("connection failed")) });
    const startDaemon = vi.fn(() => Promise.reject(new Error("start failed")));
    const down = JSON.stringify({ state: "down", discovery: { header: { lastActivityAt: null }, foundOnHost: [], whereWorkStopped: [] } });
    const controller = new StartupController({ client, home: "/private", probe: () => Promise.resolve(++probes === 1 ? down : guided), startDaemon, onChange: () => { /* noop */ }, onWork: () => { /* noop */ } });
    await controller.key("r");
    expect(controller.state.page).toBe("down");
    await controller.key("s");
    expect(controller.state.notice).toContain(hint);
    expect(controller.state.notice).not.toContain("start failed");
  });

  it("allows retry when recovery is unconfirmed without guidance", async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error("connection failed")));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl });
    const unguided = JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: "timeout", failedSignal: "unavailable" } });
    const controller = new StartupController({ client, home: "/private", probe: () => Promise.resolve(unguided), startDaemon: async () => { /* noop */ }, onChange: () => { /* noop */ }, onWork: () => { /* noop */ } });
    await controller.key("r");
    await controller.key("r");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(controller.state.recoveryRefused).not.toBe(true);
    expect(resolveCrashCartKey("r", { unavailable: "unconfirmed" })).toBe("retry");
  });

  it.each([200, 503])("blocks retry after guided health status %s", async status => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error("connection failed")));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl });
    const answer = JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: "guided", failedSignal: "unavailable", guidance: { status, error: "denied", whatToDo: hint } } });
    const controller = new StartupController({ client, home: "/private", probe: () => Promise.resolve(answer), startDaemon: async () => { /* noop */ }, onChange: () => { /* noop */ }, onWork: () => { /* noop */ } });
    await controller.key("r");
    await controller.key("r");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(controller.state.notice).toContain(hint);
  });

  it("aborts an outstanding daemon request on an action recovery refusal", async () => {
    let outstanding: AbortSignal | undefined;
    let finish: (() => void) | undefined;
    const fetchImpl = vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/api/ps") {
        outstanding = init?.signal ?? undefined;
        return new Promise<Response>(resolve => { finish = () => { resolve(Response.json({})); }; });
      }
      return Promise.reject(new Error("connection failed"));
    });
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl });
    const pending = client.ps().catch(() => undefined);
    const controller = new StartupController({ client, home: "/private", probe: () => Promise.resolve(guided), startDaemon: async () => { /* noop */ }, onChange: () => { /* noop */ }, onWork: () => { /* noop */ } });
    await controller.key("r");
    expect(outstanding?.aborted).toBe(true);
    finish?.();
    await pending;
    await expect(client.rigsSummary()).rejects.toBeInstanceOf(DaemonRefusalError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(controller.state.open).toBe(true);
  });

});

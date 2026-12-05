import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";

describe("required startup answers", () => {
  it.each([
    { rigName: "kernel", seats: [] },
    { rigId: "r1", seats: [] },
    { rigId: "other", rigName: "kernel", seats: [] },
  ])("rejects an action rig answer with missing or mismatched identity %#", async rig => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(Response.json(new URL(url).pathname === "/api/rigs/summary" ? [{ id: "r1", name: "kernel" }] : rig));
    } });
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe: () => Promise.resolve("{}") });
    await controller.open();
    await controller.key("enter");
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action" }));
    expect(controller.state.page).not.toBe("seats");
    expect(controller.state.notice).toMatch(/invalid/i);
  });
  it.each([{}, { codex: "ready" }, { claudeCode: "ready" }])("rejects incomplete action prerequisites %# without a kernel POST", async prerequisites => {
    const report = vi.fn();
    const calls: string[] = [];
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const route = new URL(url).pathname;
      calls.push(`${init?.method ?? "GET"} ${route}`);
      return Promise.resolve(Response.json(route === "/api/rigs/summary" ? [] : prerequisites));
    } });
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe: () => Promise.resolve("{}") });
    await controller.open(); await controller.key("k"); await controller.key("c");
    expect(calls).toEqual(["GET /api/rigs/summary", "GET /api/startup/prerequisites"]);
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action" }));
    expect(controller.state.page).not.toBe("kernel");
  });
  it("advances action reads with valid rig identity and prerequisites", async () => {
    for (const kernelExists of [true, false]) {
      const report = vi.fn();
      const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const route = new URL(url).pathname;
        return Promise.resolve(Response.json(route === "/api/rigs/summary" ? (kernelExists ? [{ id: "r1", name: "kernel" }] : [])
          : kernelExists ? { rigId: "r1", rigName: "kernel", seats: [] } : { codex: "ready", claudeCode: "ready" }));
      } });
      const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe: () => Promise.resolve("{}") });
      await controller.open(); await controller.key(kernelExists ? "enter" : "k");
      expect(controller.state.page).toBe(kernelExists ? "seats" : "kernel");
      expect(report).not.toHaveBeenCalled();
    }
  });
  it.each(["malformed", "invalid-shape"] as const)("stops without recovery after a %s rig-list answer", async failure => {
    const report = vi.fn();
    const fetchImpl = vi.fn(() => Promise.resolve(failure === "malformed" ? new Response("not json", { status: 200 }) : Response.json({})));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl, refusalSink: { report } });
    const probe = vi.fn(() => Promise.resolve(JSON.stringify({ state: "up" })));
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe });
    await controller.open();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
  });
  it("keeps recovery probing when the daemon does not answer", async () => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: () => Promise.reject(new Error("offline")), refusalSink: { report } });
    const probe = vi.fn(() => Promise.resolve(JSON.stringify({ state: "up" })));
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe });
    await controller.open();
    expect(report).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledOnce();
  });
  it("aborts an outstanding read when a required answer is malformed", async () => {
    let outstanding: AbortSignal | undefined;
    let finish: (() => void) | undefined;
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", fetchImpl: (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/api/ps") {
        outstanding = init?.signal ?? undefined;
        return new Promise<Response>(resolve => { finish = () => resolve(Response.json({})); });
      }
      return Promise.resolve(new Response("not json", { status: 200 }));
    } });
    const pending = client.ps().catch(() => undefined);
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe: () => Promise.resolve("{}") });
    await controller.open();
    const aborted = outstanding?.aborted;
    finish?.();
    await pending;
    expect(aborted).toBe(true);
  });
  it.each(["malformed", "invalid-shape", "non-success"] as const)("stops only the action on a %s startup-state answer", async failure => {
    const report = vi.fn();
    const calls: string[] = [];
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(new URL(url).pathname);
      if (calls.length === 1) return Promise.resolve(Response.json([{ id: "r1", name: "kernel" }]));
      if (new URL(url).pathname === "/api/ps") return Promise.resolve(Response.json([]));
      return Promise.resolve(failure === "malformed" ? new Response("not json", { status: 200 })
        : failure === "non-success" ? Response.json({ error: "busy" }, { status: 503 }) : Response.json({ seats: "invalid" }));
    } });
    const probe = vi.fn(() => Promise.resolve(JSON.stringify({ state: "up" })));
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: async () => {}, onWork: () => {}, onChange: () => {}, probe });
    await controller.open();
    await controller.key("enter");
    expect(calls).toEqual(["/api/rigs/summary", "/api/startup/r1"]);
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action" }));
    expect(probe).not.toHaveBeenCalled();
    await expect(client.ps()).resolves.toEqual([]);
  });
  it.each(["malformed", "invalid-shape", "non-success"] as const)("stops an ambient startup-state read on a %s answer", async failure => {
    const report = vi.fn();
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: () => Promise.resolve(
      failure === "malformed" ? new Response("not json", { status: 200 })
        : failure === "non-success" ? Response.json({ error: "busy" }, { status: 503 }) : Response.json({ seats: "invalid" }),
    ) });
    await expect(client.startupRequest("/r1", undefined, value => !!value && typeof value === "object" && "seats" in value && Array.isArray(value.seats))).rejects.toThrow();
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "ambient" }));
  });
});

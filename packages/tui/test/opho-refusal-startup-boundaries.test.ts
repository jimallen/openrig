import { expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";

it.each(["rig", "prerequisites", "kernel", "terminal", "reread", "failure-reread", "kernel-reread", "terminal-reread", "native-reread"] as const)(
  "stops the %s startup action at a guided refusal", async boundary => {
    const hint = "Connect this host to the private network before retrying.";
    const calls: string[] = [];
    const report = vi.fn();
    let denialAt = -1;
    let rigReads = 0;
    const seat = { nodeId: "n1", logicalId: "operator.agent", runtime: "codex", model: "fixture", revision: "rev1",
      hasHistory: true, intendedAction: "awaiting-decision", freshRequired: true, tokenState: "missing",
      reason: "No native history", observed: { state: boundary === "terminal" || boundary === "terminal-reread" ? "transport_unavailable" : boundary === "native-reread" ? "running" : "stopped", detail: "No terminal", sessionName: "operator-agent@kernel" } };
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: (input, init) => {
      const route = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
      calls.push(`${init?.method ?? "GET"} ${route}`);
      if (route === "/api/startup/r1" && init?.method !== "POST") rigReads++;
      const denied = boundary === "rig" ? route === "/api/startup/r1"
        : boundary === "prerequisites" ? route === "/api/startup/prerequisites"
        : boundary === "kernel" ? route === "/api/startup/kernel"
        : boundary === "terminal" ? route === "/api/startup/terminal"
        : boundary === "kernel-reread" ? route === "/api/startup/r1"
        : route === "/api/startup/r1" && rigReads === 2;
      if (denied) { denialAt = calls.length; return Promise.resolve(Response.json({ error: "outside_tailnet", what_to_do: hint }, { status: 403 })); }
      if (route === "/api/rigs/summary") return Promise.resolve(Response.json(boundary === "kernel" || boundary === "kernel-reread" || boundary === "prerequisites" ? [] : [{ id: "r1", name: "kernel" }]));
      if (route === "/api/startup/r1") return Promise.resolve(Response.json({ rigId: "r1", rigName: "kernel", seats: [seat] }));
      if (route === "/api/startup/prerequisites") return Promise.resolve(Response.json({ codex: "ready", claudeCode: "ready" }));
      if (route === "/api/startup/kernel") return Promise.resolve(Response.json({ rigId: "r1" }));
      if (boundary === "failure-reread" && init?.method === "POST") return Promise.reject(new Error("launch response lost"));
      if (init?.method === "POST") return Promise.resolve(Response.json({ ok: true, message: "Launch finished successfully." }));
      throw new Error(`unexpected fixture request ${route}`);
    } });
    const onWork = vi.fn();
    const controller = new StartupController({ client, home: "/private/instance", startDaemon: () => Promise.resolve(),
      onWork, onNative: () => Promise.resolve(), onChange: () => { /* noop */ }, probe: () => Promise.resolve(JSON.stringify({ state: "up" })) });
    await controller.open();
    if (boundary === "prerequisites" || boundary === "kernel" || boundary === "kernel-reread") {
      await controller.key("k");
      if (boundary === "kernel" || boundary === "kernel-reread") await controller.key("c");
    } else {
      await controller.key("enter");
      if (boundary === "terminal" || boundary === "terminal-reread") await controller.key("t");
      if (boundary === "reread" || boundary === "failure-reread") await controller.key("enter");
      if (boundary === "native-reread") await controller.key("o");
    }
    expect(denialAt).toBeGreaterThan(0);
    expect(calls).toHaveLength(denialAt);
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "action", whatToDo: hint }));
    expect(controller.state.notice).toContain(hint);
    expect(controller.state.notice).not.toContain("Launch finished successfully.");
    expect(onWork).not.toHaveBeenCalled();
  },
);

// workspaces-yl3: with the daemon stopped, the startup screen's "d Diagnostic details" showed only "fetch failed {}": the read's
// error message without its cause, and an absent crash-cart evidence object stringified. Node's fetch rejects a refused
// connection as TypeError("fetch failed") whose cause carries the code and the address (connect ECONNREFUSED 127.0.0.1:<port>);
// that is the rejection built here. The details must name the address read and the error in words, never "{}".
import { expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController, startupLines } from "../src/startup.js";

const TARGET = "http://127.0.0.1:17433";
const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:17433"), { code: "ECONNREFUSED" }) });
const DOWN = JSON.stringify({ state: "down", discovery: { header: { lastActivityAt: null }, foundOnHost: [], whereWorkStopped: [] } });
const UNVERIFIED = JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: "timeout", failedSignal: "700ms recovery probe" } });

async function details(verdict: string): Promise<string[]> {
  const controller = new StartupController({
    client: new DaemonClient({ baseUrl: TARGET, fetchImpl: vi.fn(() => Promise.reject(refused())) }),
    home: "/fixture-home", probe: () => Promise.resolve(verdict), onWork: () => {}, startDaemon: async () => {}, onChange: () => {},
  });
  await controller.refresh();
  await controller.key("d");
  const lines = startupLines(controller.state).map((l) => l.text);
  return lines.slice(lines.findIndex((t) => t.startsWith("Instance:")));
}

it("the daemon is stopped: the details name the address read and the refusal in words, and the crash cart's verdict", async () => {
  const lines = await details(DOWN);
  const text = lines.join("\n");
  expect(lines[0]).toBe("Instance: /fixture-home");
  expect(text).toContain(`GET ${TARGET}/api/rigs/summary: connection refused (connect ECONNREFUSED 127.0.0.1:17433)`);
  expect(text).toContain("Crash cart: the daemon is stopped.");
  expect(text).not.toContain("{}");
  expect(text).not.toMatch(/^fetch failed$/m);
});

it("the daemon cannot be verified: the crash cart's evidence reads in words, not as JSON", async () => {
  const text = (await details(UNVERIFIED)).join("\n");
  expect(text).toContain(`GET ${TARGET}/api/rigs/summary: connection refused`);
  expect(text).toContain("Crash cart: the daemon could not be verified · pid alive · probe timeout · signal 700ms recovery probe");
  expect(text).not.toMatch(/[{}]/);
});

it("the daemon answers and no seat is chosen: the details say none were served, never \"{}\"", async () => {
  const fetchImpl: typeof fetch = () => Promise.resolve(Response.json([{ id: "r1", name: "work" }]));
  const controller = new StartupController({
    client: new DaemonClient({ baseUrl: TARGET, fetchImpl }),
    home: "/fixture-home", probe: () => Promise.resolve(JSON.stringify({ state: "up" })), onWork: () => {}, startDaemon: async () => {}, onChange: () => {},
  });
  await controller.open();
  await controller.key("d");
  const lines = startupLines(controller.state).map((l) => l.text);
  expect(controller.state.page, "precondition: the rig list, no seat chosen").toBe("rigs");
  expect(lines.slice(lines.findIndex((t) => t.startsWith("Instance:")))).toEqual(["Instance: /fixture-home", "No diagnostic details were served."]);
});

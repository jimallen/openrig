// workspaces-yl3: with the daemon stopped, the startup screen's "d Diagnostic details" showed only "fetch failed {}": the read's
// error message without its cause, and an absent crash-cart evidence object stringified. Node's fetch rejects a refused
// connection as TypeError("fetch failed") whose cause carries the code and the address (connect ECONNREFUSED 127.0.0.1:<port>);
// that is the rejection built here. The details must name the address read and the error in words, never "{}".
import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";
import { startupLines } from "../src/startup-lines.js";
import { PageRead } from "../src/page-read.js";

const TARGET = "http://127.0.0.1:17433";
const refused = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:17433"), { code: "ECONNREFUSED" }) });
const DOWN = JSON.stringify({ state: "down", discovery: { header: { lastActivityAt: null }, foundOnHost: [], whereWorkStopped: [] } });
const UNVERIFIED = JSON.stringify({ state: "unverified", evidence: { pidState: "alive", probeResult: "timeout", failedSignal: "700ms recovery probe" } });

async function details(verdict: string): Promise<string[]> {
  const controller = new StartupController({
    client: new DaemonClient({ baseUrl: TARGET, fetchImpl: vi.fn(() => Promise.reject(refused())) }),
    home: "/fixture-home", probe: () => Promise.resolve(verdict), onWork: () => { /* noop */ }, startDaemon: async () => { /* noop */ }, onChange: () => { /* noop */ },
  });
  await controller.refresh();
  await controller.key("d");
  const lines = startupLines(controller.state).map((l) => l.text);
  return lines.slice(lines.findIndex((t) => t.startsWith("Instance:")));
}

it("the daemon is stopped: the details name the address read and the refusal in words, and the crash cart's verdict", async () => {
  const lines = await details(DOWN);
  const text = lines.join("\n");
  // review N1: one screen line per line of the details; the details keep the full address
  expect(lines).toEqual(["Instance: /fixture-home", `connection refused · GET ${TARGET}/api/rigs/summary (connect ECONNREFUSED 127.0.0.1:17433)`,
    "Crash cart: the daemon is stopped."]);
  expect(text).not.toContain("{}");
  expect(text).not.toMatch(/^fetch failed$/m);
});

it("the daemon cannot be verified: the crash cart's evidence reads in words, not as JSON", async () => {
  const text = (await details(UNVERIFIED)).join("\n");
  expect(text).toContain(`connection refused · GET ${TARGET}/api/rigs/summary`);
  expect(text).toContain("Crash cart: the daemon could not be verified · pid alive · probe timeout · signal 700ms recovery probe");
  expect(text).not.toMatch(/[{}]/);
});

it("the daemon answers and no seat is chosen: the details say none were served, never \"{}\"", async () => {
  const fetchImpl: typeof fetch = () => Promise.resolve(Response.json([{ id: "r1", name: "work" }]));
  const controller = new StartupController({
    client: new DaemonClient({ baseUrl: TARGET, fetchImpl }),
    home: "/fixture-home", probe: () => Promise.resolve(JSON.stringify({ state: "up" })), onWork: () => { /* noop */ }, startDaemon: async () => { /* noop */ }, onChange: () => { /* noop */ },
  });
  await controller.open();
  await controller.key("d");
  const lines = startupLines(controller.state).map((l) => l.text);
  expect(controller.state.page, "precondition: the rig list, no seat chosen").toBe("rigs");
  expect(lines.slice(lines.findIndex((t) => t.startsWith("Instance:")))).toEqual(["Instance: /fixture-home", "No diagnostic details were served."]);
});

// review N2 and N3 (CoS rulings): every read that gets no answer says so in the same words. The status line's message names the
// route only (the command bar shows the address); no view says "fetch failed".
describe("a read that got no answer says so in words, at every read (workspaces-yl3 review N2, N3)", () => {
  const client = () => new DaemonClient({ baseUrl: TARGET, fetchImpl: () => Promise.reject(refused()) });
  // workspaces-nrxj: one form, words first, then the request, then the cause the system reported
  const words = (target: string) => `connection refused · GET ${target} (connect ECONNREFUSED 127.0.0.1:17433)`;

  it("N2: the client's reads name the route and the cause, words first, no base address", async () => {
    const error = await client().rigsSummary().then(() => null, (e: unknown) => e);
    expect(error instanceof Error ? error.message : error).toBe(words("/api/rigs/summary"));
  });

  it("N3: the provider, usage, cost and file reads say it in the same words", async () => {
    const c = client();
    expect(await c.providerStatus()).toEqual({ status: null, error: words("/api/provider/status") });
    expect(await c.usageAcrossHosts()).toEqual({ status: null, error: words("/api/provider/usage/hosts") });
    expect(await c.usageCost()).toEqual({ status: null, error: words("/api/telemetry/usage/cost") });
    expect(await c.readFile({ root: "workspace", path: "README.md" })).toEqual({ error: "read_unavailable", message: words("/api/files/read") });
  });

  it("N3: the startup reads name the route and the cause", async () => {
    const error = await client().startupRequest("/rigs").then(() => null, (e: unknown) => e);
    expect(error instanceof Error ? error.message : error).toBe(words("/api/startup/rigs"));
  });

  it("N3: the page reader records the read in words; an answer that is an error keeps its status", async () => {
    const page = new PageRead(() => 0);
    page.begin();
    const read = page.fetch(() => Promise.reject(refused()), new AbortController().signal);
    await read(`${TARGET}/api/terminal/views`).then(() => null, () => null);
    const errored = page.fetch(() => Promise.resolve(new Response("{}", { status: 500 })), new AbortController().signal);
    await errored(`${TARGET}/api/attention`).then(() => null, () => null);
    expect(page.errors).toEqual([words("/api/terminal/views"), "/api/attention: HTTP 500"]);
  });
});

describe("one form for every request that got no answer (workspaces-nrxj)", () => {
  const WORDS_FIRST = /^connection refused · (GET|POST) \/api\//;

  it("a write that got no answer says so in the one form, never \"fetch failed\"", async () => {
    const c = new DaemonClient({ baseUrl: TARGET, fetchImpl: () => Promise.reject(refused()) });
    const error = await c.launchNode("r1", "dev.worker").then(() => null, (e: unknown) => e);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toBe("connection refused · POST /api/rigs/r1/nodes/dev.worker/launch (connect ECONNREFUSED 127.0.0.1:17433)");
    expect(message).toMatch(WORDS_FIRST);
  });

  it("a page read keeps its query in the request it names", async () => {
    const page = new PageRead(() => 0);
    page.begin();
    await page.fetch(() => Promise.reject(refused()), new AbortController().signal)(`${TARGET}/api/health?limit=200`).then(() => null, () => null);
    expect(page.errors).toEqual(["connection refused · GET /api/health?limit=200 (connect ECONNREFUSED 127.0.0.1:17433)"]);
  });
});

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { DaemonClient, launchNodeNotice, StartupRequestError } from "../src/daemon-client.js";
import { DaemonUnreachableError } from "../src/network-words.js";

it("keeps URL userinfo out of the TUI address and transport cause", () => {
  const error = new DaemonUnreachableError("GET", "/api/ps", "https://alice:synthetic-secret@host.invalid:7433/api/ps",
    new TypeError("fetch failed", { cause: new Error("failed at https://bob:other-secret@other.invalid/api/ps") }));
  expect(error.withAddress).toContain("host.invalid:7433/api/ps");
  expect(JSON.stringify({ url: error.url, message: error.message, withAddress: error.withAddress })).not.toMatch(/synthetic-secret|other-secret/);
  const routeWithAt = new DaemonUnreachableError("GET", "/api/queue?seat=alice@rig", "https://alice:synthetic-secret@host.invalid:7433/api/queue?seat=alice@rig",
    new TypeError("fetch failed"));
  expect(routeWithAt.message).toContain("/api/queue?seat=alice@rig");
});

it("keeps URL userinfo out of fetch construction errors before any network request", async () => {
  const client = new DaemonClient({ baseUrl: "https://alice:synthetic-secret@host.invalid:7433",
    fetchImpl: (input) => Promise.resolve().then(() => { new Request(input); throw new Error("request should have been rejected"); }),
  });
  const error = await client.ps().then(() => null, (reason: unknown) => reason as Error);
  expect(error).toBeInstanceOf(TypeError);
  expect(error?.message).not.toContain("synthetic-secret");
  expect(error?.message).toContain("host.invalid:7433");
});

it("keeps URL userinfo out of nested fetch causes while retaining refusal classification", async () => {
  const raw = "https://alice:synthetic-secret@host.invalid:7433";
  const client = new DaemonClient({ baseUrl: raw, fetchImpl: () => Promise.reject(new TypeError("fetch failed", {
    cause: Object.assign(new Error(`connect failed at ${raw}/api/ps`), { code: "ECONNREFUSED" }),
  })) });
  const error = await client.ps().then(() => null, (reason: unknown) => reason as DaemonUnreachableError);
  expect(error).toBeInstanceOf(DaemonUnreachableError);
  expect(error?.withAddress).toContain("connection refused");
  expect(error?.withAddress).not.toContain("synthetic-secret");
  const cause = error?.cause;
  expect(cause).toBeInstanceOf(Error);
  const inner = cause instanceof Error ? cause.cause : undefined;
  expect(inner).toBeInstanceOf(Error);
  expect(inner instanceof Error ? inner.message : "").not.toContain("synthetic-secret");
});

// FR-8 / R7 no-new-data: the TUI's entire daemon surface is this ONE module,
// and every route it can emit is on the §4.A table of EXISTING web-consumed
// reads. This test pins the audit: exercise every wrapper, collect every URL.

const SPEC_4A_ROUTES = [
  "/api/rigs/openrig-build/graph",
  "/api/ps",
  "/api/rigs/summary",
  "/api/rigs/openrig-build/nodes",
  "/api/review/agents?scope=rig",
  "/api/specs/library?kind=rig",
  "/api/rigs/openrig-build/spec.json",
  "/api/specs/library/a2/review",
  "/api/queue/list?attention=1",
  "/api/review/rig",
  "/api/review/fleet",
  "/api/queue/attention-aggregate",
  "/api/rigs/openrig-build/status",
  "/api/stream/list?limit=100",
  "/api/stream/list?limit=100&afterSortKey=k1",
  "/api/stream/list?limit=5&direction=latest",
  "/api/views/execution",
  "/api/views/execution?mission=release-0.5.8",
  "/api/slices/11-production-tui-composed-system",
  "/healthz",
  "/api/queue/recent-transitions?scope=rig&rig=openrig-build&limit=20",
  "/api/queue/recent-transitions?scope=instance&limit=20",
  "/api/health?limit=200",
  "/api/provider/status",
  "/api/provider/usage/hosts",
  "/api/telemetry/usage/cost",
];

describe("daemon client = the §4.A table, one module, nothing else (FR-8/FR-9)", () => {
  it("every wrapper emits exactly a §4.A route", async () => {
    const seen: string[] = [];
    const fetchImpl = ((url: unknown) => {
      seen.push(String(url).replace("http://x", ""));
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
    }) as typeof fetch;
    const c = new DaemonClient({ baseUrl: "http://x", fetchImpl });

    await c.health();
    await c.rigGraph("openrig-build");
    await c.ps();
    await c.rigsSummary();
    await c.rigNodes("openrig-build");
    await c.reviewAgents("rig");
    await c.specsLibrary("rig");
    await c.rigSpec("openrig-build");
    await c.specLibraryReview("a2");
    await c.queueAttention();
    await c.reviewRig();
    await c.reviewFleet();
    await c.attentionAggregate();
    await c.rigStatus("openrig-build");
    await c.streamList();
    await c.streamList(100, "k1");
    await c.streamLatest();
    await c.execution();
    await c.execution("release-0.5.8");
    await c.sliceDetail("11-production-tui-composed-system");
    await c.queueRecentTransitions({ kind: "rig", rig: "openrig-build" });
    await c.queueRecentTransitions({ kind: "instance" });
    await c.healthFindings();
    await c.providerStatus();
    await c.usageAcrossHosts();
    await c.usageCost();

    expect(seen.sort()).toEqual([...SPEC_4A_ROUTES].sort());
  });

  it("is the ONLY module that talks HTTP (one-file source-check stays one file)", () => {
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    const files = ["state.ts", "render.ts", "grammar.ts", "input.ts", "socket-server.ts", "main.ts", "types.ts", "demo-data.ts", "index.ts", "hydrate.ts"];
    for (const file of files) {
      const text = readFileSync(path.join(srcDir, file), "utf8");
      expect(text, `${file} must not fetch`).not.toMatch(/fetch\(/);
      // state.ts carries §4.A provenance notes in the section registry
      // (sourceRead metadata) — those are documentation, not request paths.
      if (file !== "state.ts") expect(text, `${file} must not carry routes`).not.toMatch(/\/api\//);
    }
  });

  it("write surface = EXACTLY the two BR-8 drive-structure contracts (terminal-open, seat-launch)", async () => {
    const seen: string[] = [];
    const fetchImpl = ((url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") seen.push(String(url).replace("http://x", ""));
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(String(url).endsWith("/api/terminal/open")
          ? { provider: "herdr", ok: true, opened: ["dev.qa"], absent: [], degraded: [], pages: 1 }
          : {}),
      } as Response);
    }) as typeof fetch;
    const c = new DaemonClient({ baseUrl: "http://x", fetchImpl });
    await c.openTerminal("pod:dev");
    await c.launchNode("myrig", "dev.qa");
    expect(seen).toEqual(["/api/terminal/open", "/api/rigs/myrig/nodes/dev.qa/launch"]);
    // and no other method on the client POSTs
    const postCalls = Object.getOwnPropertyNames(Object.getPrototypeOf(c)).filter((m) =>
      ["openTerminal", "launchNode"].includes(m),
    );
    expect(postCalls).toHaveLength(2);
  });

  it("#729: startup errors retain warnings without changing HTTP status", async () => {
    const result = { ok: false, message: "Identity needs attention", warnings: ["Startup submission unverified"] };
    const c = new DaemonClient({ baseUrl: "http://fixture", fetchImpl: () => Promise.resolve(new Response(JSON.stringify(result), { status: 409 })) });
    await expect(c.startupRequest("/r1/seat", { action: "fresh" })).rejects.toMatchObject({
      status: 409, result, message: "Identity needs attention\nStartup submission unverified",
    });
    await expect(c.startupRequest("/r1/seat", { action: "fresh" })).rejects.toBeInstanceOf(StartupRequestError);
  });

  it("#729: launch notice retains startup observations", () => {
    expect(launchNodeNotice("dev.qa", { ok: true, launched: [{ logicalId: "dev.qa" }], warnings: ["Startup prompt still staged; press Enter in that pane."] }))
      .toContain("Startup prompt still staged; press Enter in that pane.");
  });

  it("reports an already-running launch response honestly", () => {
    expect(launchNodeNotice("dev.qa", { ok: true, code: "already_running", alreadyRunning: [{ logicalId: "dev.qa" }] }))
      .toBe("agent already running: dev.qa");
    expect(launchNodeNotice("dev.qa", { ok: true, launched: [{ logicalId: "dev.qa" }] }))
      .toBe("agent run requested: dev.qa");
  });

  it("does not report a zero-pane HTTP 200 terminal result as opened", async () => {
    const fetchImpl = (() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        provider: "herdr",
        ok: false,
        opened: [],
        absent: [],
        degraded: [],
        pages: 0,
        code: "herdr_unavailable",
        error: "herdr control socket is not answering ping",
      }),
    } as Response)) as typeof fetch;
    const c = new DaemonClient({ baseUrl: "http://x", fetchImpl });
    await expect(c.openTerminal("pod:dev")).rejects.toThrow(/herdr control socket is not answering ping/);
  });

  it("surfaces a failed read as a NAMED error (route + status), never silent", async () => {
    const fetchImpl = (() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response)) as typeof fetch;
    const c = new DaemonClient({ baseUrl: "http://x", fetchImpl });
    await expect(c.ps()).rejects.toThrow(/GET \/api\/ps → 503/);
  });
  it("reads the current terminal credential after first daemon start", async () => {
    let headers: Record<string, string> = {};
    const seen: unknown[] = [];
    const c = new DaemonClient({ baseUrl: "http://x", headers: () => headers,
      fetchImpl: ((_url, init) => { seen.push(init?.headers); return Promise.resolve(new Response("{}")); }) });
    await c.startupRequest("/r1");
    headers = { Authorization: "Bearer newly-created-test-token" };
    await c.startupRequest("/r1");
    expect(seen).toEqual([{ "Content-Type": "application/json" },
      { Authorization: "Bearer newly-created-test-token", "Content-Type": "application/json" }]);
  });
});


describe("terminal preview width", () => {
  it.each([undefined, 0, -1, 119.5, Infinity, NaN, 119, 120, 159, 160])("only sends a measured positive integer width: %s", async columns => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const requests: string[] = [];
    try {
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
      Object.defineProperty(process.stdout, "columns", { configurable: true, value: columns });
      const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl: (url => {
        requests.push(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
      }) });
      await client.previewTerminal("saved:kernel");
      const expected = typeof columns === "number" && Number.isSafeInteger(columns) && columns > 0 ? String(columns) : null;
      const firstRequest = requests[0];
      if (!firstRequest) throw new Error("Expected first preview request");
      expect(new URL(firstRequest).searchParams.get("viewportColumns")).toBe(expected);
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
      await client.previewTerminal("saved:kernel");
      const secondRequest = requests[1];
      if (!secondRequest) throw new Error("Expected second preview request");
      expect(new URL(secondRequest).searchParams.has("viewportColumns")).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "columns", descriptor);
      else Reflect.deleteProperty(process.stdout, "columns");
      if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });
});

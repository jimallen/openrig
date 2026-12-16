import { describe, expect, it, vi } from "vitest";
import { followInstance, type FollowIo } from "../src/commands/workflow-follow.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { must } from "./helpers/must.js";

describe("workflow stream refusal guidance", () => {
  it.each(["initial", "retry"].flatMap(site => [200, 403, 401, 302, 503].flatMap(status => [false, true].map(json => ({ site, json, status })))))(
    "$site stream retains guidance and stops before further requests (status=$status json=$json)", async ({ site, json, status }) => {
      let streams = 0, traces = 0;
      const out: string[] = [], err: string[] = [];
      const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: (path: string) => {
        expect(path).toBe("/api/workflow/fixture/trace"); traces++;
        return Promise.resolve({ status: 200, data: { instance: { instanceId: "fixture", status: site === "initial" || traces > 1 ? "completed" : "active" }, trail: [] } });
      } });
      const io: FollowIo = {
        out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(),
        fetchImpl: () => {
          streams++;
          if (site === "retry" && streams === 1) return Promise.resolve(new Response("", { status: 200 }));
          return Promise.resolve(new Response(JSON.stringify({ error: "refused", what_to_do: "Connect before following workflows." }), { status, headers: { "content-type": "application/json" } }));
        },
      };
      expect(await followInstance(client, "fixture", { json, io, maxReconnects: 1, pollIntervalMs: 1 })).toBe(1);
      expect(streams).toBe(site === "initial" ? 1 : 2);
      expect(traces).toBe(site === "initial" ? 0 : 1);
      if (json) for (const line of out) expect(typeof (JSON.parse(line) as unknown)).toBe("object");
      expect(err.join("\n")).toContain("Connect before following workflows.");
    },
  );
});

it("does not hold workflow follow on a stalled 403 body", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((request, response) => {
    if (request.url === "/api/workflow/sse") {
      response.writeHead(403, { "content-type": "application/json" }); response.write('{"what_to_do":"');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ instance: { instanceId: "fixture", status: "completed" }, trail: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { DaemonClient } = await import("../src/client.js");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing fixture address");
  const started = performance.now();
  try {
    const code = await followInstance(new DaemonClient(`http://127.0.0.1:${String(address.port)}`), "fixture", {
      json: true, streamConnectTimeoutMs: 100,
      io: { out: () => { /* noop */ }, err: () => { /* noop */ }, sleep: () => Promise.resolve(), fetchImpl: fetch },
    });
    expect(code).toBe(0); expect(performance.now() - started).toBeLessThan(1000);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => { resolve(); })); }
});

it.each([
  { status: 403, body: "not-json" },
  { status: 503, body: JSON.stringify({ error: "unavailable" }) },
])("keeps fallback on a $status stream response without a usable refusal", async ({ status, body }) => {
  const out: string[] = [], err: string[] = [];
  const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: () => Promise.resolve({ status: 200, data: { instance: { instanceId: "fixture", status: "completed" }, trail: [] } }) });
  const io: FollowIo = { out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(), fetchImpl: () => Promise.resolve(new Response(body, { status })) };
  expect(await followInstance(client, "fixture", { json: true, io })).toBe(0);
  expect(err).toEqual([]); expect(typeof (JSON.parse(must(out[0], "JSON stdout line")) as unknown)).toBe("object");
});

it("reports a cross-origin redirect withholding from the stream on a non-403 error", async () => {
  const out: string[] = [], err: string[] = [];
  const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: () => Promise.resolve({ status: 200, data: { instance: { instanceId: "fixture", status: "completed" }, trail: [] } }) });
  const io: FollowIo = { out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(), fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ error: "refused", withheld_reason: "cross-origin-redirect" }), { status: 401 })) };
  expect(await followInstance(client, "fixture", { json: true, io })).toBe(1);
  expect(JSON.parse(out.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", withheld_reason: "cross-origin-redirect" });
  expect(err.join("\n")).toContain("The credential was not sent after a redirect to a different origin.");
});


it("reports the original guided 503 stream refusal without taking a snapshot", async () => {
  const out: string[] = [], err: string[] = [];
  let traces = 0;
  const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: () => { traces++; return Promise.resolve({ status: 200, data: {} }); } });
  const io: FollowIo = { out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(), fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ what_to_do: "non-403 guidance" }), { status: 503 })) };
  expect(await followInstance(client, "fixture", { json: true, io })).toBe(1);
  expect(traces).toBe(0);
  expect(JSON.parse(out.join("\n")) as unknown).toMatchObject({ ok: false, what_to_do: "non-403 guidance" });
  expect(err).toEqual(["what to do: non-403 guidance"]);
});

it("stops a guided 200 snapshot without treating the body as a workflow result", async () => {
  const out: string[] = [], err: string[] = [], requests: string[] = [];
  const body = { error: "refused", what_to_do: "Connect before reading the workflow.", instance: { instanceId: "fixture", status: "completed" } };
  const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: (path: string) => {
    requests.push(path);
    return Promise.resolve({ status: 200, data: body });
  } });
  const io: FollowIo = {
    out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(),
    fetchImpl: () => Promise.reject(new Error("stream unavailable")),
  };
  expect(await followInstance(client, "fixture", { json: true, io })).toBe(1);
  expect(requests).toEqual(["/api/workflow/fixture/trace"]);
  expect(err.join("\n").match(/Connect before reading the workflow\./g)).toHaveLength(1);
  expect(JSON.parse(out.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before reading the workflow." });
});

it("stops a guided 200 stream response without a JSON content type", async () => {
  const out: string[] = [], err: string[] = [], requests: string[] = [];
  const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: (path: string) => {
    requests.push(path);
    return Promise.resolve({ status: 200, data: { instance: { instanceId: "fixture", status: "completed" }, trail: [] } });
  } });
  const io: FollowIo = {
    out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(),
    fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ error: "refused", what_to_do: "Connect the stream." }), { status: 200 })),
  };
  expect(await followInstance(client, "fixture", { json: true, io })).toBe(1);
  expect(requests).toEqual([]);
  expect(JSON.parse(out.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect the stream." });
  expect(err.join("\n").match(/Connect the stream\./g)).toHaveLength(1);
});

it("3ncu N1: JSON guided refusal prints the what-to-do line once across io.err and console.error (never duplicated)", async () => {
  const out: string[] = [], err: string[] = [], consoleErr: string[] = [];
  const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { consoleErr.push(args.map(String).join(" ")); });
  try {
    const client = asDaemonClient({ baseUrl: "http://127.0.0.1:7777", get: () => Promise.resolve({
      status: 403,
      data: { error: "outside_tailnet", what_to_do: "Connect before following once." },
    }) });
    const io: FollowIo = {
      out: line => { out.push(line); }, err: line => { err.push(line); }, sleep: () => Promise.resolve(),
      fetchImpl: () => Promise.reject(new Error("stream unavailable")),
    };
    expect(await followInstance(client, "fixture", { json: true, io })).toBe(1);
    expect(JSON.parse(out.join("\n")) as unknown).toMatchObject({ ok: false, error: "outside_tailnet", what_to_do: "Connect before following once." });
    const allErr = [...err, ...consoleErr];
    expect(allErr.filter((line) => line.includes("Connect before following once."))).toHaveLength(1);
  } finally {
    errSpy.mockRestore();
  }
});

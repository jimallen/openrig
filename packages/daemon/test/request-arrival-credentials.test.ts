import { systemClock } from "../src/adapters/system-clock.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { nodeRequestListener } from "../src/adapters/node-request-arrival.js";
import { RequestPhaseObserver } from "../src/domain/request-phase-observer.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

it.each(["headers", "handle"] as const)("the real Node arrival cannot echo credentials through %s", async (surface) => {
  const observer = new RequestPhaseObserver({ recordDiagnostic: () => true }, nodeMonotonicClock, systemClock);
  let echoed = "observer was not called";
  vi.spyOn(observer, "observeArrival").mockImplementation((arrival) => {
    const handle = arrival.handle as { rawHeaders?: unknown; headers?: unknown; headersDistinct?: unknown };
    echoed = JSON.stringify({ diagnostic: arrival.headers.filter(([name]) => name.toLowerCase() === "x-openrig-diagnostic-attempt"), ...(surface === "headers" ? { headers: arrival.headers } : { rawHeaders: handle.rawHeaders, raw: handle.headers, distinct: handle.headersDistinct }) });
  });
  const server = createServer();
  server.on("request", nodeRequestListener(observer));
  server.on("request", (_req, res) => { res.end(echoed); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no private TCP listener");
    const response = await fetch(`http://127.0.0.1:${String(address.port)}/api/rigs`, { headers: {
      Authorization: "Bearer w0hm-auth-canary", Cookie: "sid=w0hm-cookie-canary", "X-Api-Key": "w0hm-key-canary",
      "X-OpenRig-Diagnostic-Attempt": "11111111-1111-4111-8111-111111111111",
    } });
    const body = await response.text();
    expect(body).toContain("11111111-1111-4111-8111-111111111111");
    expect(body).not.toContain("w0hm-auth-canary");
    expect(body).not.toContain("w0hm-cookie-canary");
    expect(body).not.toContain("w0hm-key-canary");
  } finally {
    observer.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    vi.restoreAllMocks();
  }
});

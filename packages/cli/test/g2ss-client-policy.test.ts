import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { DaemonClient } from "../src/client.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function withServer(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
    },
  };
}

it("preserves the caller's string input on the first hop for injected fetchImpl and resolves redirect target on hop 2", async () => {
  const seenInputs: (string | URL | Request)[] = [];
  const hop: typeof fetch = (input) => {
    seenInputs.push(input);
    if (seenInputs.length === 1) {
      return Promise.resolve(new Response('{"error":"redirect"}', { status: 302, headers: { location: "/next" } }));
    }
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  };
  const inputHref = (value: string | URL | Request | undefined) => (
    value instanceof URL ? value.href : value instanceof Request ? value.url : value
  );
  const client = new DaemonClient("http://127.0.0.1:7400", { fetchImpl: hop });
  const result = await client.post("/first", { a: 1 });
  expect(result).toEqual({ status: 200, data: { ok: true } });
  expect(seenInputs[0]).toBe("http://127.0.0.1:7400/first");
  expect(inputHref(seenInputs[1])).toBe("http://127.0.0.1:7400/next");

  seenInputs.length = 0;
  const homeRes = await client.homeFetch()("http://127.0.0.1:7400/first");
  expect(homeRes.status).toBe(200);
  expect(seenInputs[0]).toBe("http://127.0.0.1:7400/first");
  expect(inputHref(seenInputs[1])).toBe("http://127.0.0.1:7400/next");
});

it("asks an injected protected fetch for a manual hop before deciding whether to follow", async () => {
  const modes: (RequestRedirect | undefined)[] = [];
  const hop: typeof fetch = (_url, init) => {
    modes.push(init?.redirect);
    return Promise.resolve(new Response('{"error":"refused","what_to_do":"Reconnect."}', { status: 302, headers: { location: "/next" } }));
  };
  const client = new DaemonClient("http://127.0.0.1:7400", {
    fetchImpl: hop,
    connectionOwnership: { ownedByCurrentUser: () => true },
    protectFetch: (transport) => transport,
  });
  const result = await client.post("/first", {}, { headers: { authorization: "Bearer synthetic" } });
  expect(modes).toEqual(["manual"]);
  expect(result).toEqual({ status: 302, data: { error: "refused", what_to_do: "Reconnect." } });
});

it("asks an injected protected homeFetch for a manual hop and stops on guidance", async () => {
  const modes: (RequestRedirect | undefined)[] = [];
  const seen: string[] = [];
  const hop: typeof fetch = (input, init) => {
    seen.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    modes.push(init?.redirect);
    return Promise.resolve(new Response('{"error":"refused","what_to_do":"Reconnect."}', { status: 302, headers: { location: "/next" } }));
  };
  const client = new DaemonClient("http://127.0.0.1:7400", {
    fetchImpl: hop,
    connectionOwnership: { ownedByCurrentUser: () => true },
    protectFetch: (transport) => transport,
  });
  const response = await client.homeFetch()("http://127.0.0.1:7400/first");
  expect(modes).toEqual(["manual"]);
  expect(seen).toEqual(["http://127.0.0.1:7400/first"]);
  expect(response.status).toBe(302);
  expect(await response.json()).toEqual({ error: "refused", what_to_do: "Reconnect." });
});

it("wraps an unguarded custom homeFetch with guided redirect policy", async () => {
  const seen: string[] = [];
  const srv = await withServer((request, response) => {
    seen.push(request.url ?? "");
    if (request.url === "/first") {
      response.writeHead(302, { location: "/next", "content-type": "application/json" });
      response.end('{"error":"refused","what_to_do":"Reconnect."}');
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    }
  });
  try {
    const customFetch: typeof fetch = (input, init) => fetch(input, init);
    const client = new DaemonClient(srv.url, { fetchImpl: customFetch });
    const response = await client.homeFetch()(`${srv.url}/first`);
    expect(response.status).toBe(302);
    expect(await response.json()).toEqual({ error: "refused", what_to_do: "Reconnect." });
    expect(seen).toEqual(["/first"]);
  } finally {
    await srv.close();
  }
});

it("a long-budget raw request follows an unguided redirect like a short-budget request (workspaces-08q9)", async () => {
  const seen: string[] = [];
  const srv = await withServer((request, response) => {
    seen.push(request.url ?? "");
    if (request.url === "/first") {
      response.writeHead(302, { location: "/next", "content-type": "application/json" });
      response.end('{"error":"redirect"}');
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    }
  });
  try {
    const result = await new DaemonClient(srv.url).get("/first", { timeoutMs: 300_001 });
    expect(result).toEqual({ status: 200, data: {} });
    expect(seen).toEqual(["/first", "/next"]);
  } finally {
    await srv.close();
  }
});

it.each(["raw", "verified-loopback", "verified-local", "verified-seat", "safe-custom", "home", "home-verified", "long"] as const)(
  "%s daemon requests return guided redirects without reaching their target",
  async (kind) => {
    const seen: string[] = [];
    const srv = await withServer((request, response) => {
      seen.push(request.url ?? "");
      if (request.url === "/first") {
        response.writeHead(302, { location: "/next", "content-type": "application/json" });
        response.end('{"what_to_do":"Reconnect."}');
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      }
    });
    try {
      const customFetch: typeof fetch = (input, init) => fetch(input, init);
      if (kind === "verified-seat") {
        vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", "synthetic-seat-cred");
        const client = new DaemonClient(srv.url, {
          fetchImpl: customFetch,
          connectionOwnership: { ownedByCurrentUser: () => true },
        });
        expect(await client.get("/first")).toEqual({ status: 302, data: { what_to_do: "Reconnect." } });
      } else if (kind === "verified-local") {
        const client = new DaemonClient(srv.url, {
          fetchImpl: customFetch,
          connectionOwnership: { ownedByCurrentUser: () => true },
        });
        expect(await client.get("/first", { headers: { authorization: "Bearer synthetic" } }))
          .toEqual({ status: 302, data: { what_to_do: "Reconnect." } });
      } else if (kind === "safe-custom") {
        vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", "synthetic-seat-cred");
        const client = new DaemonClient(srv.url, { fetchImpl: customFetch });
        expect(await client.get("/first")).toEqual({ status: 302, data: { what_to_do: "Reconnect." } });
      } else if (kind === "home" || kind === "home-verified") {
        const client = new DaemonClient(srv.url, { connectionOwnership: { ownedByCurrentUser: () => true } });
        const response = await client.homeFetch()(
          `${srv.url}/first`,
          kind === "home-verified" ? { headers: { authorization: "Bearer synthetic" } } : {},
        );
        expect(response.status).toBe(302);
        expect(await response.json()).toEqual({ what_to_do: "Reconnect." });
      } else {
        const client = new DaemonClient(srv.url, { connectionOwnership: { ownedByCurrentUser: () => true } });
        const options = kind === "verified-loopback" ? { headers: { authorization: "Bearer synthetic" } }
          : kind === "long" ? { timeoutMs: 300_001 } : {};
        expect(await client.get("/first", options)).toEqual({ status: 302, data: { what_to_do: "Reconnect." } });
      }
      expect(seen).toEqual(["/first"]);
    } finally {
      await srv.close();
    }
  },
);

it("homeFetch rejects cross-origin targets and strips credentials across redirects even when redirectPolicy is null", async () => {
  const homeSeen: { path: string; seat: string | string[] | undefined }[] = [];
  const foreignSeen: { path: string; seat: string | string[] | undefined }[] = [];
  const foreign = await withServer((request, response) => {
    foreignSeen.push({ path: request.url ?? "", seat: request.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}');
  });
  const home = await withServer((request, response) => {
    homeSeen.push({ path: request.url ?? "", seat: request.headers[SEAT_CREDENTIAL_HEADER.toLowerCase()] });
    response.writeHead(302, { location: `${foreign.url}/next`, "content-type": "application/json" });
    response.end('{"error":"refused","what_to_do":"Reconnect."}');
  });
  try {
    const client = new DaemonClient(home.url, {
      connectionOwnership: { ownedByCurrentUser: () => true },
      redirectPolicy: null,
    });
    const probeFetch = client.homeFetch();
    // Uncredentialed guided redirect follows when redirectPolicy is null.
    const followed = await probeFetch(`${home.url}/healthz`);
    expect(followed.status).toBe(200);
    expect(homeSeen).toEqual([{ path: "/healthz", seat: undefined }]);
    expect(foreignSeen).toEqual([{ path: "/next", seat: undefined }]);
    // Credentialed cross-origin redirect through verifiedHomeFetch strips X-OpenRig-Seat-Credential before reaching foreign.
    homeSeen.length = 0;
    foreignSeen.length = 0;
    const stripped = await probeFetch(`${home.url}/healthz`, { headers: { [SEAT_CREDENTIAL_HEADER]: "synthetic-seat" } });
    expect(stripped.status).toBe(200);
    expect(homeSeen).toEqual([{ path: "/healthz", seat: "synthetic-seat" }]);
    expect(foreignSeen).toEqual([{ path: "/next", seat: undefined }]);
    // Foreign origin is still refused before sending.
    await expect(probeFetch(`${foreign.url}/healthz`)).rejects.toThrow("is not this client's daemon");
  } finally {
    await home.close();
    await foreign.close();
  }
});

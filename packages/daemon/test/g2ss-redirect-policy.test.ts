import { createServer, type Server } from "node:http";
import { expect, it } from "vitest";
import { guidedRedirectPolicy, redirectPolicyFetch, responseWithheldReason, safeCredentialFetch, verifiedHomeFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { carriesGuidance } from "../src/domain/refusal-guidance.js";
import { must } from "./helpers/must.js";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  return `http://127.0.0.1:${String(address.port)}`;
}
// Keep the recorded text explicit if Node supplies no method or URL.
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => {
    if (error) reject(error);
    else resolve();
  }));
}

it.each(["raw", "verified"] as const)("%s transport returns a guided 302 without following", async (kind) => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method ?? "undefined"} ${request.url ?? "undefined"}`);
    if (request.url === "/first") { response.writeHead(302, { location: "/next" }); response.end('{"what_to_do":"Connect first."}'); }
    else response.end("{}");
  });
  const url = await listen(server);
  try {
    const transport = kind === "raw" ? redirectPolicyFetch(fetch, guidedRedirectPolicy)
      : verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true }, guidedRedirectPolicy);
    const response = await transport(`${url}/first`, { method: "POST", headers: kind === "verified" ? { authorization: "Bearer synthetic" } : {}, body: "{}" });
    expect(seen).toEqual(["POST /first"]);
    expect(response.status).toBe(302);
    expect(await response.json()).toEqual({ what_to_do: "Connect first." });
  } finally { await close(server); }
});

it("inspects a subsequent redirect after credentials are stripped across origins", async () => {
  const seen: string[] = [];
  const second = createServer((request, response) => {
    seen.push(`${request.method ?? "undefined"} ${request.url ?? "undefined"} ${request.headers.authorization ?? "none"}`);
    if (request.url === "/second") { response.writeHead(302, { location: "/third" }); response.end('{"what_to_do":"Reconnect."}'); }
    else response.end("{}");
  });
  const secondUrl = await listen(second);
  const first = createServer((_request, response) => { response.writeHead(302, { location: `${secondUrl}/second` }); response.end("{}"); });
  const firstUrl = await listen(first);
  try {
    const response = await verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true }, guidedRedirectPolicy)(`${firstUrl}/first`, { headers: { authorization: "Bearer synthetic" } });
    expect(seen).toEqual(["GET /second none"]);
    expect(response.status).toBe(302);
    expect(await response.json()).toEqual({ what_to_do: "Reconnect." });
  } finally { await close(first); await close(second); }
});

it("does not run the policy in manual or error mode", async () => {
  let calls = 0;
  const hop: typeof fetch = () => Promise.resolve(new Response('{"what_to_do":"Reconnect."}', { status: 302, headers: { location: "/next" } }));
  const transport = redirectPolicyFetch(hop, { stopAt: () => { calls++; return Promise.resolve(true); } });
  expect((await transport("http://example.test/", { redirect: "manual" })).status).toBe(302);
  await expect(transport("http://example.test/", { redirect: "error" })).rejects.toThrow();
  expect(calls).toBe(0);
});

it("only accepts non-empty string guidance", () => {
  for (const body of [null, {}, { what_to_do: "" }, { what_to_do: "  " }, { what_to_do: 4 }]) expect(carriesGuidance(body)).toBe(false);
  expect(carriesGuidance({ what_to_do: "Connect first." })).toBe(true);
});

it("does not classify a body beyond the bounded inspection limit as guidance", async () => {
  const body = JSON.stringify({ padding: "x".repeat(65_536), what_to_do: "Connect first." });
  expect(await guidedRedirectPolicy.stopAt(new Response(body, { status: 302 }))).toBe(false);
  expect(await guidedRedirectPolicy.stopAt(new Response("not json", { status: 302 }))).toBe(false);
  const unreadable: ReadableStream<Uint8Array> = new ReadableStream({ start(controller) { controller.error(new Error("unreadable")); } });
  expect(await guidedRedirectPolicy.stopAt(new Response(unreadable, { status: 302 }))).toBe(false);
  const locked = new Response("{}", { status: 302 });
  const lock = must(locked.body).getReader();
  expect(await guidedRedirectPolicy.stopAt(locked)).toBe(false);
  lock.releaseLock();
});

it.each([301, 302, 303, 307, 308])("follows an unguided %i response with the normal method", async (status) => {
  const seen: string[] = [];
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method ?? "undefined"} ${request.url ?? "undefined"}`);
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      bodies.push(body);
      if (request.url === "/first") { response.writeHead(status, { location: "/next" }); response.end('{"what_to_do":"  "}'); }
      else response.end("{}");
    });
  });
  const url = await listen(server);
  try {
    const result = await redirectPolicyFetch(fetch, guidedRedirectPolicy)(`${url}/first`, { method: "POST", body: "body" });
    expect(result.status).toBe(200);
    expect(seen).toEqual(["POST /first", `${status === 307 || status === 308 ? "POST" : "GET"} /next`]);
    expect(bodies).toEqual(["body", status === 307 || status === 308 ? "body" : ""]);
    await result.text();
  } finally { await close(server); }
});

it.each(["local", "safe-global", "safe-injected"] as const)("%s builder passes the redirect policy to its transport", async (kind) => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "undefined"} ${request.url ?? "undefined"}`);
    if (request.url === "/first") { response.writeHead(302, { location: "/next" }); response.end('{"what_to_do":"Reconnect."}'); }
    else response.end("{}");
  });
  const url = await listen(server);
  try {
    const ownership = { ownedByCurrentUser: () => true };
    const transport = kind === "local" ? verifiedLocalFetch(fetch, ownership, { isLocal: () => true }, false, guidedRedirectPolicy)
      : kind === "safe-global" ? safeCredentialFetch(fetch, undefined, { trustLoopback: true, redirectPolicy: guidedRedirectPolicy })
      : safeCredentialFetch(fetch, { ownership, protectFetch: (hop) => hop }, { redirectPolicy: guidedRedirectPolicy });
    const response = await transport(`${url}/first`, { headers: { authorization: "Bearer synthetic" } });
    expect(requests).toEqual(["GET /first"]);
    expect(response.status).toBe(302);
    expect(await response.json()).toEqual({ what_to_do: "Reconnect." });
  } finally { await close(server); }
});

it("retains the caller's first-hop header representation for an injected transport", async () => {
  const seen: RequestInit["headers"][] = [];
  const transport: typeof fetch = (_url, init) => {
    seen.push(init?.headers);
    return Promise.resolve(new Response("{}"));
  };
  await redirectPolicyFetch(transport, guidedRedirectPolicy)("http://example.test/", { headers: { "X-OpenRig-Session": "seat@rig" } });
  expect(seen).toEqual([{ "X-OpenRig-Session": "seat@rig" }]);
});

it("strips a caller's credential before an injected transport follows a cross-origin redirect", async () => {
  const seen: (string | null)[] = [];
  const transport: typeof fetch = (input, init) => {
    seen.push(new Headers(init?.headers).get("authorization"));
    const url = input instanceof Request ? input.url : String(input);
    return Promise.resolve(url.startsWith("http://first.test/")
      ? new Response("{}", { status: 302, headers: { location: "http://second.test/next" } })
      : new Response("{}"));
  };
  await redirectPolicyFetch(transport, guidedRedirectPolicy)("http://first.test/", { headers: { Authorization: "Bearer synthetic" } });
  expect(seen).toEqual(["Bearer synthetic", null]);
});

it("returns a non-redirect injected stream without reading absent headers", async () => {
  const body: ReadableStream<Uint8Array> = new ReadableStream({ start(controller) { controller.close(); } });
  const stream = new Response(body);
  Object.defineProperty(stream, "headers", { get() { throw new Error("headers were read"); } });
  const transport: typeof fetch = () => Promise.resolve(stream);
  let calls = 0;
  const response = await redirectPolicyFetch(transport, { stopAt: () => { calls++; return Promise.resolve(true); } })("http://example.test/stream");
  expect(response).toBe(stream);
  expect(calls).toBe(0);
});

it("retains the no-policy invalid URL error from the verified builder", async () => {
  await expect(verifiedHomeFetch()("not a url")).rejects.toMatchObject({ name: "TypeError", message: "Invalid URL", code: "ERR_INVALID_URL" });
});

it("never silently drops the body of a Request under a redirect policy", async () => {
  let calls = 0;
  const transport: typeof fetch = () => { calls++; return Promise.resolve(new Response("{}")); };
  const request = new Request("http://example.test/", { method: "POST", body: "preserve me" });
  await expect(redirectPolicyFetch(transport, guidedRedirectPolicy)(request)).rejects.toThrow("A protected Request body must be supplied explicitly");
  expect(calls).toBe(0);
});

it("retains the withheld reason after a cross-origin redirect under policy", async () => {
  const second = createServer((_request, response) => { response.writeHead(401); response.end("{}"); });
  const secondUrl = await listen(second);
  const first = createServer((_request, response) => { response.writeHead(302, { location: `${secondUrl}/next` }); response.end("{}"); });
  const firstUrl = await listen(first);
  try {
    const response = await verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true }, guidedRedirectPolicy)(firstUrl, { headers: { authorization: "Bearer synthetic" } });
    expect(response.status).toBe(401);
    expect(responseWithheldReason(response)).toBe("cross-origin-redirect");
    await response.text();
  } finally { await close(first); await close(second); }
});

it.each(["verified", "safe-custom"] as const)("%s uncredentialed transport applies the redirect policy", async (kind) => {
  const seen: string[] = [];
  const transport: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push(url);
    if (init?.redirect !== "manual") {
      seen.push(new URL("/next", url).toString());
      return Promise.resolve(new Response("followed"));
    }
    return Promise.resolve(new Response('{"what_to_do":"Reconnect."}', { status: 302, headers: { location: "/next" } }));
  };
  const fetchPolicy = kind === "verified" ? verifiedHomeFetch(transport, { ownedByCurrentUser: () => true }, guidedRedirectPolicy)
    : safeCredentialFetch(transport, undefined, { redirectPolicy: guidedRedirectPolicy });
  const result = await fetchPolicy("http://example.test/first");
  expect(result.status).toBe(302);
  expect(await result.json()).toEqual({ what_to_do: "Reconnect." });
  expect(seen).toEqual(["http://example.test/first"]);
});

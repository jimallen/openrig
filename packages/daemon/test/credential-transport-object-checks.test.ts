// workspaces-oi4t.23.519.20: the checks that replaced the casts in the credential transport. Each reads a field of a value the daemon does not control:
// a spawn error, a refusal body, a transport failure. A value without the field, or not an object at all, must never pass as one that has it.
// Fixtures only: every credential here is made up.
import { createServer, type RequestListener } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkedLsofOutput } from "../src/adapters/connection-ownership.js";
import { redirectPolicyFetch, responseWithheldReason, verifiedHomeFetch } from "../src/adapters/verified-credential-fetch.js";
import { carriesGuidance } from "../src/domain/refusal-guidance.js";

/** An object that gets the field from its prototype, as a class getter gives it. */
function inheriting(fields: Record<string, unknown>): object {
  const value = {};
  Object.setPrototypeOf(value, fields);
  return value;
}

describe("the code of a failed lsof run", () => {
  const run = (error: Error): string => checkedLsofOutput({ error, status: null, stderr: "", stdout: "" });

  it("names a timeout only when the error carries ETIMEDOUT", () => {
    expect(() => run(Object.assign(new Error("slow"), { code: "ETIMEDOUT" }))).toThrow(/^inspection-timeout$/);
    class SlowError extends Error {}
    Object.defineProperty(SlowError.prototype, "code", { value: "ETIMEDOUT" });
    expect(() => run(new SlowError("slow"))).toThrow(/^inspection-timeout$/);
  });

  it.each([
    ["no code", new Error("ETIMEDOUT")],
    ["another code", Object.assign(new Error("missing"), { code: "ENOENT" })],
    ["an undefined code", Object.assign(new Error("odd"), { code: undefined })],
  ])("calls an error with %s a failed start, and never returns output", (_name, error) => {
    expect(() => run(error)).toThrow(/^inspection-spawn-failed$/);
  });
});

describe("the guidance of a refusal body", () => {
  it.each([
    ["its own", { what_to_do: "Connect first." }],
    ["inherited", inheriting({ what_to_do: "Connect first." })],
  ])("finds %s guidance", (_name, body) => { expect(carriesGuidance(body)).toBe(true); });

  it.each([
    ["nothing", null], ["no body", undefined], ["text", "what_to_do"], ["a number", 4], ["a list", ["what_to_do"]],
    ["no such field", { error: "x" }], ["a blank", { what_to_do: " " }], ["a non-string", { what_to_do: { text: "x" } }],
  ])("finds none in %s", (_name, body) => { expect(carriesGuidance(body)).toBe(false); });
});

async function serving<T>(answer: RequestListener, use: (origin: string) => Promise<T>): Promise<T> {
  const server = createServer(answer);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
    return await use(`http://127.0.0.1:${String(address.port)}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  }
}

describe("the refusal of a request whose credential was withheld", () => {
  // The first server redirects to another origin, which costs the request its credential; the second refuses it.
  const refusal = (body: string, status = 403): Promise<Response> => serving((request, response) => {
    response.writeHead(request.headers.authorization === undefined ? status : 500);
    response.end(body);
  }, (second) => serving((_request, response) => {
    response.writeHead(302, { location: `${second}/next` });
    response.end();
  }, async (first) => {
    const response = await verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true })(first, { headers: { authorization: "Bearer synthetic" } });
    expect(response.status).toBe(status);
    return response;
  }));

  it("is recognised by its error code, and the caller can still read it", async () => {
    const response = await refusal(JSON.stringify({ error: "seat_credential_required" }));
    expect(responseWithheldReason(response)).toBe("cross-origin-redirect");
    expect(await response.json()).toEqual({ error: "seat_credential_required" });
  });

  it.each([
    ["another refusal", JSON.stringify({ error: "outside_tailnet" })], ["no error field", "{}"], ["null", "null"],
    ["text", JSON.stringify("seat_credential_required")], ["a list", JSON.stringify(["seat_credential_required"])], ["no JSON", "refused"],
    ["a nested error", JSON.stringify({ error: { error: "seat_credential_required" } })],
  ])("is not claimed for %s", async (_name, body) => {
    expect(responseWithheldReason(await refusal(body))).toBeUndefined();
  });

  it("is not claimed for the same body with another status", async () => {
    expect(responseWithheldReason(await refusal(JSON.stringify({ error: "seat_credential_required" }), 400))).toBeUndefined();
  });
});

describe("a failure after a redirect", () => {
  const failure = (thrown: unknown): Promise<unknown> => {
    const transport: typeof fetch = (input) => {
      if ((input instanceof Request ? input.url : String(input)) !== "http://first.test/") throw thrown;
      return Promise.resolve(new Response("{}", { status: 302, headers: { location: "/next" } }));
    };
    return redirectPolicyFetch(transport, { stopAt: () => Promise.resolve(false) })("http://first.test/").then(() => "answered", (error: unknown) => error);
  };

  it.each([
    ["its own", Object.assign(new Error("unproved"), { code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" })],
    ["an inherited", inheriting({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" })],
  ])("says the outcome is unknown when the peer was not proved, by %s code", async (_name, thrown) => {
    const error = await failure(thrown);
    expect(error).toMatchObject({ code: "ERR_CREDENTIAL_REDIRECT_UNKNOWN" });
    expect(error instanceof Error && error.cause === thrown).toBe(true);
  });

  it.each([
    ["an error with no code", new Error("ERR_CREDENTIAL_OWNER_UNVERIFIED")],
    ["an error with another code", Object.assign(new Error("reset"), { code: "ECONNRESET" })],
    ["text", "ERR_CREDENTIAL_OWNER_UNVERIFIED"], ["null", null], ["nothing", undefined],
  ])("passes %s on unchanged", async (_name, thrown) => {
    expect(await failure(thrown)).toBe(thrown);
  });
});

describe("the body of a response read on a protected connection", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const request = (origin: string, method = "GET"): Promise<Response> =>
    verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true })(origin, { method, headers: { authorization: "Bearer synthetic" } });
  const plain: RequestListener = (_request, response) => { response.end("the body"); };
  const zipped: RequestListener = (_request, response) => { response.writeHead(200, { "content-encoding": "gzip" }); response.end(gzipSync("the body")); };
  const none: RequestListener = (_request, response) => { response.writeHead(204); response.end(); };

  it.each([["plain", plain], ["gzip", zipped]] as const)("reaches the caller (%s)", async (_name, answer) => {
    expect(await serving(answer, async (origin) => (await request(origin)).text())).toBe("the body");
  });

  it("is null when the status has none", async () => {
    expect(await serving(none, async (origin) => (await request(origin)).body)).toBeNull();
  });

  // Deliberate change: the cast let any object through as a body. Nothing in OpenRig replaces the global class, so only a foreign one gets here.
  it("is refused, and no response is returned, when it is not a web stream of this runtime", async () => {
    vi.stubGlobal("ReadableStream", Blob);
    const outcome: unknown = await serving(plain, (origin) => request(origin).then(() => "answered", (error: unknown) => error));
    expect(outcome).toBeInstanceOf(TypeError);
    expect(outcome).toMatchObject({ message: "fetch failed", cause: { message: "The response body is not a web stream" } });
  });

  it("needs no stream class when there is no body", async () => {
    vi.stubGlobal("ReadableStream", Blob);
    expect(await serving(none, async (origin) => (await request(origin)).status)).toBe(204);
  });
});

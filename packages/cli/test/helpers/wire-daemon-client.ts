// workspaces-1tob: DaemonClient attaches this home's terminal token itself, on every request to an address this home's daemon serves,
// so a test that wants to know whether a verb sent the token reads what left a REAL client, not the options a fake was called with.
import { DaemonClient } from "../../src/client.js";

/** Test-only in-memory transport; no real socket is involved. */
export const fakeTransportProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };

/** One request as it left the client: its method, path (query aside), parsed JSON body, query string, and Authorization header. */
export interface WireRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
  authorization: string | null;
}

export type WireResponder = (request: WireRequest) => { status: number; data: unknown } | Promise<{ status: number; data: unknown }>;

/** A real DaemonClient at `url` whose transport records each request and answers with `respond`. This home's daemon is taken to
 *  serve loopback only (no tailnet address, no recorded host), so a loopback `url` gets the home token and any other host does not. */
export function wireDaemonClient(url: string, respond: WireResponder): { client: DaemonClient; seen: WireRequest[] } {
  const seen: WireRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(href);
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const request: WireRequest = {
      method: init?.method ?? "GET",
      path: parsed.pathname,
      query: parsed.search,
      body: raw === undefined ? undefined : JSON.parse(raw) as unknown,
      authorization: new Headers(init?.headers).get("authorization"),
    };
    seen.push(request);
    const answer = await respond(request);
    return new Response(JSON.stringify(answer.data), { status: answer.status, headers: { "content-type": "application/json" } });
  };
  return { client: new DaemonClient(url, { ...fakeTransportProtection, fetchImpl, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } }), seen };
}

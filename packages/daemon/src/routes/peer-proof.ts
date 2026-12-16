// workspaces-9rjou (ue6n option B): the daemon's side of the peer proof (domain/seat-identity/peer-proof.ts). A seat's CLI asks it, on the
// connection it will send its seat credential on, to answer a fresh nonce under the key of a credential this daemon minted; the answer binds
// both ends of that connection as this listener sees them. No credential is presented or needed: the request names the key by its digest.
import type { Context, Hono } from "hono";
import { decodePeerProofHttpRequest, encodePeerProofHttpReply } from "../adapters/peer-proof-http.js";
import { createRouteApp } from "../middleware/json-body-error.js";
import { answerPeerProof, type ConnectionEnds } from "../domain/seat-identity/peer-proof.js";

/** The connection this request arrived on, or null for an in-process call or a socket whose ends cannot be read. */
function connectionEndsOf(c: Context): ConnectionEnds | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown; remotePort?: unknown; localAddress?: unknown; localPort?: unknown } } } | undefined;
  try {
    const socket = env?.incoming?.socket;
    if (!socket) return null;
    const { remoteAddress, remotePort, localAddress, localPort } = socket;
    if (typeof remoteAddress !== "string" || typeof localAddress !== "string" || typeof remotePort !== "number" || typeof localPort !== "number") return null;
    return { client: { address: remoteAddress, port: remotePort }, server: { address: localAddress, port: localPort } };
  } catch {
    return null;
  }
}

export function peerProofRoutes(): Hono {
  const router = createRouteApp();
  router.post("/", async (c) => {
    const request: unknown = await c.req.json().catch(() => null);
    const seatCredentials = c.get("seatCredentials");
    const outcome = answerPeerProof(
      decodePeerProofHttpRequest(request),
      connectionEndsOf(c),
      (name) => seatCredentials?.proofKeyNamed(name) ?? null,
    );
    const reply = encodePeerProofHttpReply(outcome);
    return c.json(reply.body, reply.status);
  });
  return router;
}

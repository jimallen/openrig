// workspaces-pocg.16: how a sender's identity was established, a domain concept (the queue, the stream, the message pump and the classifier all record it), declared
// here and not in routes/require-sender-identity.ts, which is the HTTP layer that derives it from a request. The routes import this; nothing in the domain or an
// adapter imports the routes (layering-routes-census.test.ts).
//
//  transport:v1      the daemon read the sender off the connection (the session header it set itself)
//  relay:v1          the identity was carried through a relay hop
//  claimed:v1        the sender said who it was in the body; nothing proved it
//  origin-unknown:v1 no sender could be established

export const IDENTITY_PROVENANCES = ["transport:v1", "relay:v1", "claimed:v1", "origin-unknown:v1"] as const;
export type IdentityProvenance = (typeof IDENTITY_PROVENANCES)[number];

export function isIdentityProvenance(value: unknown): value is IdentityProvenance {
  return typeof value === "string" && (IDENTITY_PROVENANCES as readonly string[]).includes(value);
}

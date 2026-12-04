// workspaces-pocg.16: how a sender's identity was established, a domain concept (the queue, the stream, the message pump and the classifier all record it), declared
// here and not in routes/require-sender-identity.ts, which is the HTTP layer that derives it from a request. The routes import this; nothing in the domain or an
// adapter imports the routes (layering-routes-census.test.ts).
//
//  transport:v1      the sender came in the X-OpenRig-Session header, which the CLI sets from the seat env. The caller chooses it: this is
//                    cooperative attribution, not authentication (workspaces-kzjz; docs/as-built/architecture/coordination-primitive.md,
//                    "Seat identity and its trust boundary").
//  relay:v1          the identity was carried through a relay hop: an admitted tailnet peer asserts it verified this actor one hop away
//                    (transport or seat credential). Not verified here, never a seat of this host (workspaces-x4ek;
//                    domain/seat-identity/relayed-actor.ts). A relayed Mission Control actor is member@rig@<relaying host>.
//  claimed:v1        the sender said who it was in the body; nothing proved it
//  origin-unknown:v1 no sender could be established
//  seat-credential:v1 the X-OpenRig-Session seat was proven by that seat's live launch credential (workspaces-8en0): the daemon minted it for
//                    the seat's current launch. It stops a wrong, stale or copied name and a paired host; not code running as the daemon's user.

export const IDENTITY_PROVENANCES = ["transport:v1", "relay:v1", "claimed:v1", "origin-unknown:v1", "seat-credential:v1"] as const;
export type IdentityProvenance = (typeof IDENTITY_PROVENANCES)[number];

export function isIdentityProvenance(value: unknown): value is IdentityProvenance {
  return typeof value === "string" && (IDENTITY_PROVENANCES as readonly string[]).includes(value);
}

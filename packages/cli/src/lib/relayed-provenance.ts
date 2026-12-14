// workspaces-ztzw: say so when a CLI listing includes rows whose acting identity was stamped `relay:v1`
// (asserted by a peer host one hop away, not verified locally). Mirrors `withheld-bodies.ts`: one notice
// on STDERR so stdout JSON (parsed by agents or jq) stays byte-for-byte unchanged, and nothing on stderr
// when every row is local (`transport:v1`, `seat-credential:v1`, null, or absent).

export const RELAYED_PROVENANCE = "relay:v1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The actors named by `relay:v1` rows of a list response, in first-seen order, and how many rows were relayed. */
export function relayedActorsIn(body: unknown): { rows: number; actors: string[] } {
  const actors: string[] = [];
  let rows = 0;
  if (!Array.isArray(body)) return { rows, actors };
  for (const row of body) {
    if (!isRecord(row) || row["identityProvenance"] !== RELAYED_PROVENANCE) continue;
    rows += 1;
    const raw = typeof row["actorSession"] === "string" && row["actorSession"].length > 0
      ? row["actorSession"]
      : (typeof row["actor"] === "string" && row["actor"].length > 0 ? row["actor"] : "(an unnamed actor)");
    if (!actors.includes(raw)) actors.push(raw);
  }
  return { rows, actors };
}

/** One notice per listing: how many rows carry a relayed, unverified actor and who was named. Nothing when none was. */
export function warnRelayedActors(kind: string, body: unknown): void {
  const { rows, actors } = relayedActorsIn(body);
  if (rows === 0) return;
  const subject = rows === 1 ? `1 ${kind} names a relayed actor` : `${String(rows)} ${kind}s name relayed actors`;
  console.error(`${subject} (relayed, unverified — asserted one hop away, not verified here): ${actors.join(", ")}.`);
}

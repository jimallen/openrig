// workspaces-4lga: say so when a message listing came back with its bodies withheld.
//
// The daemon shows an outbox or inbox listing's bodies only to the seat the listing is about. Every other caller, a plain shell
// included, gets the rows with `bodyWithheld: { shownOnlyTo: <seat> }` in place of each body (daemon
// domain/message-body-access.ts). Without a word, that reads as messages with no text. So the listing says it once, on STDERR,
// and names the seat that sees them. Stdout (the JSON an agent parses, which carries the marker on every withheld row) is
// unchanged.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The seats named by the withheld rows of a list response, in first-seen order, and how many rows were withheld. */
export function withheldBodiesIn(body: unknown): { rows: number; seats: string[] } {
  const seats: string[] = [];
  let rows = 0;
  if (!Array.isArray(body)) return { rows, seats };
  for (const row of body) {
    if (!isRecord(row) || !isRecord(row["bodyWithheld"])) continue;
    rows += 1;
    const seat = row["bodyWithheld"]["shownOnlyTo"];
    const name = typeof seat === "string" && seat.length > 0 ? seat : "(an unnamed seat)";
    if (!seats.includes(name)) seats.push(name);
  }
  return { rows, seats };
}

/** One notice per listing: how many bodies were withheld, who sees them, and how to read them. Nothing when none was. */
export function warnWithheldBodies(kind: string, body: unknown): void {
  const { rows, seats } = withheldBodiesIn(body);
  if (rows === 0) return;
  const what = rows === 1 ? `The body of 1 ${kind} was` : `The bodies of ${String(rows)} ${kind.replace(/entry$/, "entries")} were`;
  console.error(`${what} withheld: bodies are shown only to ${seats.join(", ")}. ` +
    `Run the command as that seat (its OPENRIG_SESSION_NAME) to read them.`);
}

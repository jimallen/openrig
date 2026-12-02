/**
 * workspaces-eb1z.2: what `rig send --replace-key` tells the sender. The daemon's answer carries a `supersession` (the Supersession of
 * workspaces-eb1z.1): the ids it closed, and each open id it left alone with why. This turns that answer into plain lines; an answer
 * without one (a send with no key, or a daemon older than the flag) gives none, and the caller says so where it matters.
 */

interface NotReplaced {
  id: string;
  reason: string;
}

interface SupersessionAnswer {
  key: string;
  superseded: string[];
  notSuperseded: NotReplaced[];
}

/** The supersession in a send's answer, or null when it carries none or one this CLI cannot read. */
export function supersessionOf(data: Record<string, unknown>): SupersessionAnswer | null {
  const raw = data["supersession"];
  if (!raw || typeof raw !== "object") return null;
  const { key, superseded, notSuperseded } = raw as Record<string, unknown>;
  if (typeof key !== "string" || !Array.isArray(superseded) || !Array.isArray(notSuperseded)) return null;
  const ids = superseded.filter((id): id is string => typeof id === "string");
  const left = notSuperseded.flatMap((row): NotReplaced[] => {
    if (!row || typeof row !== "object") return [];
    const { id, reason } = row as Record<string, unknown>;
    return typeof id === "string" ? [{ id, reason: typeof reason === "string" ? reason : "unknown" }] : [];
  });
  return { key, superseded: ids, notSuperseded: left };
}

/** One line per message the key reached; a line saying nothing was in its scope when nothing was. */
export function replaceKeyLines(data: Record<string, unknown>, seat: string, key: string): string[] {
  const answer = supersessionOf(data);
  if (!answer) return [`Replace key ${key}: the daemon did not report a supersession, so nothing is known to have been replaced.`];
  const lines = answer.superseded.map((id) => `Replaced: ${id} (replace key ${answer.key}); it is closed and will not be delivered.`);
  for (const row of answer.notSuperseded) {
    const why = row.reason === "departed" ? "some of it already left for the seat"
      : row.reason === "in_attempt" ? "a delivery attempt holds it (it may already have been sent)"
      : `the daemon gave the reason "${row.reason}"`;
    lines.push(`Not replaced: ${row.id}; ${why}.`);
  }
  if (lines.length === 0) lines.push(`Replace key ${answer.key}: no earlier open message of yours to ${seat} carried it, so nothing was replaced.`);
  return lines;
}

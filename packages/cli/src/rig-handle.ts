import type { DaemonClient } from "./client.js";
import { printJsonRefusal, printRefusalHint, refusalHintLine } from "./daemon-refusal.js";

interface RigSummaryEntry {
  id: string;
  name: string;
  archivedAt?: string | null;
  lifecycleState?: string;
}

/**
 * Outcome of resolving a rig handle (name OR id) to a concrete id, shared by
 * `rig down` and `rig add`. A mutation only ever runs on a `resolved` id or a
 * `passthrough` handle; callers halt on `refused` or `ambiguous` (and `rig down` also on
 * `not_found`) BEFORE any POST.
 */
export type HandleResolution =
  // `byName` is true when the handle matched an active rig's name, not an id.
  | { kind: "resolved"; id: string; byName: boolean }
  | { kind: "ambiguous"; name: string; ids: string[] }
  | { kind: "not_found"; handle: string }
  | { kind: "refused"; status: number; body: Record<string, unknown> }
  // Summary unavailable (other non-200 / fetch error): fall back to today's id-only
  // behavior - POST the raw handle as the id and let the daemon resolve it by
  // exact id (404 if absent). Safe: the daemon matches a single exact id, so a
  // name posted this way cannot reach the wrong rig.
  | { kind: "passthrough"; handle: string };

/** A rig as advice weighs it: every rig counts by id (an id wins, archived included); only unarchived ones count by name. */
export interface AdviceRig { id: string; name: string; archived: boolean }

/**
 * OF-135: how advice names a rig in `rig up <rig> --existing`, `rig down <rig>` and `<seat>@<rig>`: its name while that name
 * reaches it and only it, else its id. The same rule as the daemon's rigAdviceHandle (domain/rig-ref.ts), over EVERY rig the
 * caller has listed (OF-152: archived ones included, as resolveRigHandle matches ids across them): the name reaches the rig
 * when no rig has the name as its id and this rig is the one unarchived rig with that name. `null` (the rigs could not be
 * read) gives the id, which is always exact.
 */
export function rigAdviceHandle(rigId: string, rigName: string, rigs: readonly AdviceRig[] | null): string {
  if (rigs === null || rigs.some((r) => r.id === rigName)) return rigId;
  const named = rigs.filter((r) => !r.archived && r.name === rigName);
  const [onlyNamed] = named;
  return named.length === 1 && onlyNamed?.id === rigId ? rigName : rigId;
}

/** Every rig, archived included, for rigAdviceHandle (the summary resolveRigHandle reads). `null` when it cannot be read. */
export async function fetchAdviceRigs(client: Pick<DaemonClient, "get">): Promise<AdviceRig[] | null> {
  try {
    const res = await client.get<RigSummaryEntry[]>("/api/rigs/summary?includeArchived=true");
    if (res.status !== 200 || !Array.isArray(res.data)) return null;
    return res.data.map((r) => ({ id: r.id, name: r.name, archived: r.archivedAt != null }));
  } catch {
    return null;
  }
}

/**
 * Resolve a rig handle (rig name OR id) to a concrete rig id, mirroring the
 * `/api/rigs/summary` path `rig up` uses. Resolution is a PRE-STEP: each
 * command's existing request + guards downstream are unchanged; this only maps
 * the handle to an id.
 *
 * Safety order (mutating ops):
 *  1. id-exact-match FIRST, across ALL rigs incl. archived - an id is unique, so
 *     it is never ambiguous, and an archived rig's id must still reach the
 *     canonical id path (also when an active rig is NAMED like that id).
 *  2. else name-filter over ACTIVE (non-archived) rigs only:
 *     - exactly 1 active match -> resolve to that id;
 *     - >1 active matches      -> AMBIGUOUS: halt, never guess;
 *     - 0 active matches       -> NOT_FOUND.
 *
 * `/api/rigs/summary` defaults to ACTIVE-only and exposes `archivedAt`; we fetch
 * with `includeArchived=true` so an archived id still id-matches, then filter
 * names to active. So an active+archived same-name pair is NOT ambiguous (only
 * the active candidate counts), and an archived-only name does not resolve by
 * name (use the id, or the archive path).
 */
export async function resolveRigHandle(client: DaemonClient, handle: string): Promise<HandleResolution> {
  let summaries: RigSummaryEntry[];
  try {
    // includeArchived=true so an archived rig's id still id-matches below;
    // names are filtered to active.
    const res = await client.get<RigSummaryEntry[]>("/api/rigs/summary?includeArchived=true");
    const body: unknown = res.data;
    if (typeof body === "object" && body !== null && !Array.isArray(body) &&
        (refusalHintLine(body) !== null || (res.status === 403 && (body as Record<string, unknown>)["error"] === "outside_tailnet"))) {
      return { kind: "refused", status: res.status, body: body as Record<string, unknown> };
    }
    if (res.status !== 200 || !Array.isArray(res.data)) {
      return { kind: "passthrough", handle };
    }
    summaries = res.data;
  } catch {
    return { kind: "passthrough", handle };
  }

  // 1. id-exact-match first, across ALL rigs incl. archived (ids are never
  //    ambiguous; archived ids still reach the id path).
  if (summaries.some((r) => r.id === handle)) {
    return { kind: "resolved", id: handle, byName: false };
  }

  // 2. name-filter over ACTIVE (non-archived) rigs only, symmetric with `up`.
  const activeNameMatches = summaries.filter((r) => r.name === handle && r.archivedAt == null);
  const [onlyActive] = activeNameMatches;
  if (activeNameMatches.length === 1 && onlyActive !== undefined) {
    return { kind: "resolved", id: onlyActive.id, byName: true };
  }
  if (activeNameMatches.length > 1) {
    return { kind: "ambiguous", name: handle, ids: activeNameMatches.map((r) => r.id) };
  }
  return { kind: "not_found", handle };
}

/** Show the original structured refusal in the command's selected output mode. */
export function reportRigHandleRefusal(refusal: Extract<HandleResolution, { kind: "refused" }>, json = false): void {
  if (json) {
    if (printJsonRefusal(refusal.body)) return;
    console.log(JSON.stringify(refusal.body, null, 2));
  } else {
    const message = refusal.body["message"] ?? refusal.body["error"];
    console.error(typeof message === "string" ? message : `Rig lookup refused (HTTP ${String(refusal.status)})`);
    printRefusalHint(refusal.body);
  }
}

// workspaces-l6g3 (b): tell the rig when a seat's conversation now lives in a Claude BACKGROUND session, before a restart trips on it.
//
// Measured on stu 2026-11-25 (exec.cos@eztrack backgrounded by a slash command; its restore refused) and on sparky 2026-11-25 (claude 2.1.332, a private
// instance; handoffs/workspaces-l6g3-design-b.md, "Measurement" and "Measurement 3"):
//   - `/background` ends the seat's pane and FORKS the conversation into a background session with a NEW session id; `claude agents --json` then lists
//     one row `{kind: "background", id, sessionId, cwd, ...}` whose cwd is the pane's cwd. The original session id is not listed.
//   - while that row is listed, resuming ITS session id is refused ("running in the background (<id>) ... claude stop <id>").
// So a seat is joined to its background session by FOLDER, not by session id: a seat's cwd is its own folder (`.workspaces/<pod>-<member>`), the row's cwd is
// that folder, and the seat's own pane no longer runs Claude (without that corroboration a deliberate worker started in the same folder would match).
//
// Bounded context: seat supervision (beside idle-seat-alert.ts). Aggregate: a BACKGROUND HOLD, one seat's conversation held by one background session,
// identified by (seat, background id). Invariant: a hold is reported at most once however many sweeps see it, because the notice's id derives from it and
// the notice is a durable queue row. Ambiguity is never silence and never a pick: a folder shared by several seats, or several background sessions in one
// folder, is reported as UNKNOWN, naming every seat and session involved.
//
// The domain core: no process, no filesystem, no queue. It declares the port it needs (ClaudeSessionListing); an adapter shells out to the claude CLI.
import { createHash } from "node:crypto";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { SessionName } from "./session-name.js";

/** Tags on every notice: the first marks all of them. */
export const BACKGROUND_HELD_SEAT_TAG = "background-held-seat";

/** What the seat's own pane shows: Claude runs there, it does not ("gone": no pane, a dead pane process, or a pane with no Claude), or it could not be told. */
export type PaneObservation = "present" | "gone" | "unknown";

/** A Claude Code seat the sweep watches. `cwd` and `home` are canonical (the caller resolved links). */
export interface WatchedSeat {
  readonly sessionName: SessionName;
  readonly logicalId: LogicalId;
  readonly rigId: RigId;
  readonly rigName: string;
  /** The seat's working folder. */
  readonly cwd: string;
  /** The Claude config home the seat runs under: a background session is listed in the home it was started in. */
  readonly home: string;
  readonly pane: PaneObservation;
}

/** One Claude background session as the listing reports it, translated to the domain's words. */
export interface BackgroundSession {
  /** The short id `claude stop`, `attach` and `logs` take. */
  readonly id: string;
  readonly sessionId: string;
  /** Canonical working folder. */
  readonly cwd: string;
  readonly home: string;
}

export type ClaudeSessionListingResult =
  | { readonly status: "ok"; readonly sessions: readonly BackgroundSession[] }
  /** The listing could not be read or understood. Never "no sessions": the sweep says nothing it cannot support. */
  | { readonly status: "unknown"; readonly reason: string };

/** Outbound port: the Claude background sessions of one config home (what `claude agents --json` reports, kind "background", NOT the history). */
export interface ClaudeSessionListing {
  list(home: string): Promise<ClaudeSessionListingResult>;
}

export type BackgroundHeldVerdict =
  | { readonly kind: "held"; readonly seat: WatchedSeat; readonly session: BackgroundSession }
  | { readonly kind: "unknown"; readonly reason: "shared_cwd" | "several_sessions"; readonly seats: readonly WatchedSeat[]; readonly sessions: readonly BackgroundSession[] };

const byName = (a: WatchedSeat, b: WatchedSeat): number => (a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : a.sessionName < b.sessionName ? -1 : a.sessionName > b.sessionName ? 1 : 0);
const byId = (a: BackgroundSession, b: BackgroundSession): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const key = (home: string, cwd: string): string => `${home}\u0000${cwd}`;

/**
 * Which seats are held by a background session. Pure. A group is the seats and background sessions sharing one (config home, folder); it is reported only
 * when at least one of its seats has LOST ITS PANE (pane "gone"; "present" and "unknown" are no corroboration). Then:
 *   - one seat and one session: held;
 *   - several seats (any pane state): unknown, shared_cwd, naming every seat in the folder, since the session may belong to any of them;
 *   - one seat and several sessions: unknown, several_sessions, naming every session.
 */
export function judgeBackgroundHeldSeats(seats: readonly WatchedSeat[], sessions: readonly BackgroundSession[]): BackgroundHeldVerdict[] {
  const seatsBy: Map<string, WatchedSeat[]> = new Map();
  for (const seat of seats) {
    const k = key(seat.home, seat.cwd);
    seatsBy.set(k, [...(seatsBy.get(k) ?? []), seat]);
  }
  const sessionsBy: Map<string, BackgroundSession[]> = new Map();
  for (const session of sessions) {
    const k = key(session.home, session.cwd);
    sessionsBy.set(k, [...(sessionsBy.get(k) ?? []), session]);
  }
  const verdicts: BackgroundHeldVerdict[] = [];
  for (const [k, group] of [...seatsBy.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const found = sessionsBy.get(k);
    if (!found || found.length === 0) continue;
    if (!group.some((seat) => seat.pane === "gone")) continue;
    const ordered = [...group].sort(byName);
    const listed = [...found].sort(byId);
    const [seat] = ordered;
    const [session] = listed;
    if (ordered.length > 1) verdicts.push({ kind: "unknown", reason: "shared_cwd", seats: ordered, sessions: listed });
    else if (listed.length > 1) verdicts.push({ kind: "unknown", reason: "several_sessions", seats: ordered, sessions: listed });
    else if (seat && session) verdicts.push({ kind: "held", seat, session });
  }
  return verdicts;
}

export interface BackgroundHeldSeatNotice {
  /** Derived from the hold: (seat, background id), or for an unknown the set of seats and sessions. The same hold always yields the same id. */
  readonly itemId: string;
  readonly summary: string;
  readonly body: string;
  readonly tags: readonly string[];
  /** Every seat the notice names (the destinations leave out the Chief of Staff when it is one of them: it cannot tell itself). */
  readonly seats: readonly WatchedSeat[];
}

/** An id is echoed into a command only when it is a plain id: anything else is shown as data and the remedy says to read it from `claude agents`. */
export const PLAIN_BACKGROUND_ID: RegExp = /^[A-Za-z0-9_-]{1,64}$/;

/** An id or session id as a person sees it: the text when it is plain, else a fixed phrase. The listing adapter refuses anything else, so this is the second wall. */
const NOT_SHOWN = "(an id that is not shown: it is not a plain id)";
const shown = (text: string): string => (PLAIN_BACKGROUND_ID.test(text) ? text : NOT_SHOWN);

const slug = (text: string): string => text.replace(/[^A-Za-z0-9._-]+/g, "-");
const shortHash = (parts: readonly string[]): string => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);

function stopRemedy(session: BackgroundSession): string {
  if (!PLAIN_BACKGROUND_ID.test(session.id)) return "Stop it with `claude stop <id>`, taking the id from `claude agents` (the id it reported is not a plain id, so it is not repeated here).";
  return `Stop it with \`claude stop ${session.id}\` (the conversation is kept; \`claude attach ${session.id}\` opens it instead).`;
}

const CHECKED = "Checked: `claude agents --json` lists a background session in the seat's folder, and the seat's own pane no longer runs Claude. OpenRig did not stop it and will not.";

/** The notice for one verdict. Pure. */
export function backgroundHeldSeatNotice(verdict: BackgroundHeldVerdict): BackgroundHeldSeatNotice {
  if (verdict.kind === "held") {
    const { seat, session } = verdict;
    const idForItem = PLAIN_BACKGROUND_ID.test(session.id) ? session.id : shortHash([session.id, session.sessionId]);
    return {
      itemId: `bg-held-${slug(seat.sessionName)}-${slug(idForItem)}`,
      summary: `${seat.logicalId} of ${seat.rigName} is held by Claude background session ${shown(session.id)}`,
      body: [
        `${seat.logicalId} (${seat.sessionName}) left its pane, and a Claude background session now holds a conversation in its folder ${seat.cwd}: background session ${shown(session.id)} (session ${shown(session.sessionId)}).`,
        `A restart or \`rig up\` of this seat is refused while that session runs, and the seat looks gone to OpenRig.`,
        stopRemedy(session),
        CHECKED,
      ].join("\n"),
      tags: [BACKGROUND_HELD_SEAT_TAG],
      seats: [seat],
    };
  }
  const [firstSeat] = verdict.seats;
  if (!firstSeat) throw new Error("backgroundHeldSeatNotice: unknown verdict must include at least one seat");
  const seatNames = verdict.seats.map((s) => `${s.logicalId} (${s.sessionName})`);
  const sessionNames = verdict.sessions.map((s) => `${shown(s.id)} (session ${shown(s.sessionId)})`);
  const why = verdict.reason === "shared_cwd"
    ? `${String(verdict.seats.length)} seats share the folder ${firstSeat.cwd}, so OpenRig cannot say which one the background session belongs to`
    : `${String(verdict.sessions.length)} Claude background sessions run in the folder ${firstSeat.cwd}, so OpenRig cannot say which one holds the seat's conversation`;
  return {
    itemId: `bg-held-unknown-${shortHash([...verdict.seats.map((s) => s.sessionName), ...verdict.sessions.map((s) => s.id)])}`,
    summary: `UNKNOWN: a Claude background session may hold ${verdict.seats.map((s) => s.logicalId).join(", ")} of ${firstSeat.rigName}`,
    body: [
      `UNKNOWN which seat is held: ${why}.`,
      `Seats: ${seatNames.join(", ")}. Background sessions: ${sessionNames.join(", ")}.`,
      `A seat whose pane is gone while a session runs in its folder cannot be restarted until that session is stopped (\`claude stop <id>\`, then \`claude attach <id>\` if you want the conversation). Look at \`claude agents\` and decide; OpenRig stopped nothing.`,
      CHECKED,
    ].join("\n"),
    tags: [BACKGROUND_HELD_SEAT_TAG, "unknown"],
    seats: verdict.seats,
  };
}

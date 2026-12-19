// workspaces-l6g3 (b): the sweep that files the background-held-seat notice. The judgement is the pure core in background-held-seat.ts; this class feeds it
// from the daemon's own readers (the seats' folders and panes, the claude CLI's listing behind a port) and files what it decides as queue items from
// `daemon@kernel` to the rig's Chief of Staff and the operator, the OF-286 notice path again (idle-seat-alert-notice.ts, restore-held-seat-notice.ts).
//
//   - cheap by construction: the claude CLI is run only when a seat's pane has been GONE on two consecutive passes (a single failed tmux read answers
//     "gone" too, because getPanePid reports every failure as null); a rig whose seats all run Claude never executes anything.
//   - once per hold: the item id derives from (seat, background id), and `getById` answers whether it was ever filed, in any state; a daemon restart
//     inside a hold files nothing again. The hold ends when the row leaves the listing, so a later move files a new notice.
//   - the Chief of Staff is not a destination when it is one of the seats named (it cannot tell itself, and is the held one in the stu incident); the
//     operator always is.
//   - a listing that cannot be read is never "no sessions": it is logged once and files nothing; a failed filing is tried again next pass.
//   - one pass at a time; a pass never throws.
import { backgroundHeldSeatNotice, judgeBackgroundHeldSeats, type BackgroundSession, type ClaudeSessionListing, type PaneObservation, type WatchedSeat } from "./background-held-seat.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";

/** Only a Claude occupant with a canonical session and folder can be watched for a background hold. */
export function isWatchableHeldClaudeSeat(entry: NodeInventoryEntry): entry is NodeInventoryEntry & { canonicalSessionName: NonNullable<NodeInventoryEntry["canonicalSessionName"]>; cwd: string } {
  return entry.runtime === "claude-code" && Boolean(entry.canonicalSessionName) && Boolean(entry.cwd);
}
import type { QueueCreateInput } from "./queue-repository.js";
import { qitemId as mintQitemId } from "./qitem-id.js";
import { rigChiefOfStaff, type RigTopologyFacts } from "./rig-chief-of-staff.js";
import type { RigId } from "./rig-id.js";

export const BACKGROUND_HELD_SEAT_SOURCE = "daemon@kernel";
export const BACKGROUND_HELD_SEAT_OPERATOR = "operator-agent@kernel";
export const BACKGROUND_HELD_SWEEP_INTERVAL_MS = 60_000;

export interface BackgroundHeldSeatNoticeDeps {
  topology: RigTopologyFacts;
  /** The repository the notice is filed through; `getById` answers whether a hold's notice was ever filed, in any state. */
  queue: { create(input: QueueCreateInput): Promise<unknown>; getById(qitemId: string): unknown };
  /** Every Claude Code seat of the live rigs with its folder, config home and what its pane shows now. Folders and homes may be raw (links not resolved). */
  seats(): readonly WatchedSeat[] | Promise<readonly WatchedSeat[]>;
  listing: ClaudeSessionListing;
  /** Resolves links so a seat's folder and a session's folder compare equal when they are the same folder. */
  canonicalPath(path: string): string;
  log?: (line: string) => void;
  intervalMs?: number;
}

export class BackgroundHeldSeatNotifier {
  private readonly deps: BackgroundHeldSeatNoticeDeps;
  private readonly log: (line: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly told: Set<string> = new Set();
  /** Seats whose pane read "gone" on the previous pass. */
  private goneBefore: Set<string> = new Set();

  constructor(deps: BackgroundHeldSeatNoticeDeps) {
    this.deps = deps;
    this.log = deps.log ?? ((line) => { console.warn(line); });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.deps.intervalMs ?? BACKGROUND_HELD_SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private once(key: string, line: string): void {
    if (this.told.has(key)) return;
    this.told.add(key);
    this.log(line);
  }

  /** One pass over the live seats. Never throws; one pass at a time. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let clean = true;
      const seats = await this.watched();
      const homes = [...new Set(seats.filter((seat) => seat.pane === "gone").map((seat) => seat.home))].sort();
      const sessions: BackgroundSession[] = [];
      for (const home of homes) {
        const listed = await this.deps.listing.list(home);
        if (listed.status === "unknown") {
          clean = false;
          this.once(`listing|${home}|${listed.reason}`, `[background-held-seat] the Claude session listing for ${home} could not be read, so nothing is reported for it: ${listed.reason}`);
          continue;
        }
        for (const session of listed.sessions) sessions.push({ ...session, cwd: this.deps.canonicalPath(session.cwd), home: this.deps.canonicalPath(session.home) });
      }
      for (const verdict of judgeBackgroundHeldSeats(seats, sessions)) {
        if (!(await this.file(backgroundHeldSeatNotice(verdict)))) clean = false;
      }
      if (clean) this.told.clear();
    } catch (err) {
      this.once(`pass|${err instanceof Error ? err.message : String(err)}`, `[background-held-seat] pass failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }

  /** The seats with canonical folders; a pane that reads "gone" counts as gone only when it also read gone on the previous pass. */
  private async watched(): Promise<WatchedSeat[]> {
    const raw = await this.deps.seats();
    const now: Set<string> = new Set();
    const seats = raw.map((seat): WatchedSeat => {
      if (seat.pane === "gone") now.add(seat.sessionName);
      const pane: PaneObservation = seat.pane === "gone" && !this.goneBefore.has(seat.sessionName) ? "unknown" : seat.pane;
      return { ...seat, pane, cwd: this.deps.canonicalPath(seat.cwd), home: this.deps.canonicalPath(seat.home) };
    });
    this.goneBefore = now;
    return seats;
  }

  /** Files one notice to each destination not already told. True when every destination is told (now or before). */
  private async file(notice: ReturnType<typeof backgroundHeldSeatNotice>): Promise<boolean> {
    const named: Set<string> = new Set(notice.seats.map((seat) => seat.sessionName));
    const rigs: Map<RigId, string> = new Map();
    for (const seat of notice.seats) rigs.set(seat.rigId, seat.rigName);
    const destinations: Set<string> = new Set();
    for (const [rigId, rigName] of rigs) {
      const cos = rigChiefOfStaff(this.deps.topology, rigId);
      if (!cos.ok) this.once(`no-cos|${rigId}`, `[background-held-seat] no Chief of Staff for ${rigName} (${cos.reason}); the operator is still told`);
      else if (!named.has(cos.session)) destinations.add(cos.session);
    }
    destinations.add(BACKGROUND_HELD_SEAT_OPERATOR);
    let all = true;
    for (const destination of [...destinations].sort()) {
      const qitemId = mintQitemId(`${notice.itemId}-to-${destination.replace(/[^A-Za-z0-9._-]+/g, "-")}`);
      try {
        if (this.deps.queue.getById(qitemId) != null) continue;
        await this.deps.queue.create({
          qitemId, sourceSession: BACKGROUND_HELD_SEAT_SOURCE, destinationSession: destination, body: notice.body, summary: notice.summary,
          tags: [...notice.tags, ...[...rigs.values()].map((name) => `rig:${name}`)],
        });
        this.log(`[background-held-seat] told ${destination}: ${notice.summary}`);
      } catch (err) {
        all = false;
        this.once(`file|${qitemId}|${err instanceof Error ? err.message : String(err)}`, `[background-held-seat] could not tell ${destination}: ${err instanceof Error ? err.message : String(err)}; trying again next pass`);
      }
    }
    return all;
  }
}

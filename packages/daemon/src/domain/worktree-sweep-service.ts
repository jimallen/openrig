// workspaces-o2ic U2: the worktree sweep's use case. When a rig comes back (the daemon starts, a restore completes, a seat is launched: `rig up`
// and a relaunch both launch seats), sweep each repo its seats work in and file ONE notice listing the worktrees that need a look, only when that
// list differs from the last one filed for the rig. Report only. The judgement is the pure core (worktree-sweep.ts); this class feeds it through
// its outbound ports and files what it renders. Everything it touches arrives as a port; startup.ts builds the adapters and hands them in.
//
//   - Boot never waits: start() defers every sweep, and a sweep never throws (a failure is a named error line in the notice, or a log line).
//   - One sweep per rig at a time. A launch storm (`rig up` launches every seat) is one sweep: requests for a rig inside SWEEP_SETTLE_MS of each
//     other coalesce, and a request that arrives while the rig's sweep runs queues exactly one more after it.
//   - The ledger is written only after the notice was filed, so a failed filing is tried again by the next sweep.
//   - The notice goes to the rig's Chief of Staff (rigChiefOfStaff's rule), else to human@kernel, and its footer says which and why.
import {
  escapeSweepField, extractSweepNoticeKey, fingerprintAgainst, nextCommand, normalizeSweepFingerprint, ownerPresentAdvice, parseOwnerMarker, renderSweep, sweepRepo, type LiveSeats, type LiveSeatsRead, type ProcessCwds, type RepoListing, type RepoSweep, type SweepRepo, type SweepReport, type RenderedSweep, type WorktreeFacts,
} from "./worktree-sweep.js";
import type { RigId } from "./rig-id.js";
import type { Clock } from "./time-values.js";
import { ownerNamedBySeats, type KeepReason } from "./worktree/ports.js";

export const WORKTREE_SWEEP_SOURCE = "daemon@kernel";
export const WORKTREE_SWEEP_HUMAN = "human@kernel";
export const WORKTREE_SWEEP_TAG = "worktree-sweep";
/** How long a rig's sweep waits after the last request before it runs, so one `rig up` is one sweep. */
export const SWEEP_SETTLE_MS = 30_000;

/** A rig as the sweep reads it: its name and the working directories its seats were given. */
export interface SweepRig {
  rigId: RigId;
  rigName: string;
  seatCwds: readonly string[];
}

/** Optional filter on WorktreeInventory.list() to skip expensive git status reads for trees the caller does not need status for. */
export interface WorktreeListOptions {
  /** Return true for trees that need working-tree status (`dirtyEntries`). Ownership metadata (`ownerMarker`) and any error reading it are always read first. */
  includeStatus?: (tree: Pick<WorktreeFacts, "path" | "ownerMarker">) => boolean;
}

/** Outbound port: the repos and their worktrees (the git and file-system adapter). */
export interface WorktreeInventory {
  /** The repo `cwd` is inside, or null when it is in none. Rejects only on a failure that is not "not a repo". */
  repoOf(cwd: string): Promise<SweepRepo | null>;
  /** Every registered worktree except the main one, with its facts, and every entry directly under .rig-worktrees. Rejects when the repo cannot be listed. */
  list(repo: SweepRepo, opts?: WorktreeListOptions): Promise<RepoListing>;
}

/** Outbound port: the ledger of the last report filed per rig. */
export interface SweepLedger {
  /** The fingerprint last filed for the rig, or null for none (or one that cannot be read: then the notice is filed again, never lost). */
  lastFiled(rigId: RigId): string | null;
  record(rigId: RigId, fingerprint: string): void;
}

export type SweepRecipient = { ok: true; session: string; basis: string } | { ok: false; reason: string };

export interface SweepNotice {
  sourceSession: string;
  destinationSession: string;
  summary: string;
  body: string;
  evidenceRef: string;
  tags: string[];
  nudge: false;
}

/** The trigger events, as the event bus carries them (only `type` and `rigId` are read). */
export interface SweepTriggerEvent {
  type: string;
  rigId?: RigId | undefined;
  /** workspaces-2kk9 U1: a removed seat's working directory (node.removed), swept with the rig although the seat is gone. */
  cwd?: string;
}

/** workspaces-cbpmh: every known seat (LiveSeats over all rigs, archived included), plus the names a seat of a non-archived rig answers.
 *  Without `activeRigSessions` every name answers (ownerNamedBySeats): a missing fact never makes an owner absent. */
export interface ExistingSeats extends LiveSeats {
  readonly activeRigSessions?: ReadonlySet<string> | undefined;
}

export interface WorktreeSweepPorts {
  rigs(): readonly SweepRig[];
  rig(rigId: RigId): SweepRig | null;
  liveSeats(): LiveSeats;
  /** All seats in every rig, including stopped and archived seats. A failure is never absence. */
  existingSeats(): ExistingSeats;
  inventory: WorktreeInventory;
  processCwds(): Promise<ProcessCwds>;
  /** Apply the shared removal rule to a candidate; no empty result unless every fact was read. */
  assessRemoval(repo: SweepRepo, tree: WorktreeFacts, listing: RepoListing, processes: ProcessCwds): Promise<readonly KeepReason[]>;
  recipient(rigId: RigId): SweepRecipient;
  ledger: SweepLedger;
  /** workspaces-dl9r: closed `worktree-sweep` notice bodies previously closed by `destination` (e.g. `done` or `canceled`).
   *  An unchanged row set the recipient already closed is not re-filed even if the ledger moved on or was cleared. */
  closedNoticeBodies?(destination: string): readonly string[];
  file(notice: SweepNotice): Promise<void>;
  subscribe(listener: (event: SweepTriggerEvent) => void): () => void;
  defer(run: () => void, ms: number): { cancel(): void };
  readonly clock: Clock;
  log(line: string): void;
}

/** Which bus events are "a rig came back", and the words the notice uses for each. */
export const SWEEP_TRIGGERS: Readonly<Record<string, string>> = {
  "restore.completed": "restore",
  "restore.subset_completed": "restore",
  "node.launched": "seat launch",
  // workspaces-2kk9 U1: a removed seat's trees lose their owner at that moment, so the CoS hears of them now, not at the next come-back.
  "node.removed": "seat removed",
};

const RECIPIENT_RULE = "the rig's Chief of Staff: one node with role chief-of-staff, else one made from the chief-of-staff agent, else the one root of its delegates_to edges";

export interface SweepOutcome { filed: boolean; reason: string; rendered: RenderedSweep | null }

interface RigState { timer: { cancel(): void } | null; triggers: string[]; cwds: string[]; running: boolean; again: { triggers: string[]; cwds: string[] } | null }

export class WorktreeSweepService {
  private readonly ports: WorktreeSweepPorts;
  private readonly state: Map<RigId, RigState> = new Map();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(ports: WorktreeSweepPorts) {
    this.ports = ports;
  }

  /** A fresh snapshot of every known seat, including stopped and archived rigs, and the names a non-archived rig answers (workspaces-cbpmh). */
  existingSeatInventory(): { sessions: string[]; nodeIds: string[]; activeRigSessions?: string[] } {
    const seats = this.ports.existingSeats();
    return {
      sessions: [...seats.sessions], nodeIds: [...seats.nodeIds],
      ...(seats.activeRigSessions === undefined ? {} : { activeRigSessions: [...seats.activeRigSessions] }),
    };
  }

  /** Subscribe to the trigger events and schedule a daemon-start sweep for every rig. Returns at once. */
  start(): void {
    if (this.unsubscribe || this.stopped) return;
    this.unsubscribe = this.ports.subscribe((event) => {
      const words = SWEEP_TRIGGERS[event.type];
      if (words && event.rigId) this.request(event.rigId, words, event.cwd ? [event.cwd] : []);
    });
    let rigs: readonly SweepRig[] = [];
    try { rigs = this.ports.rigs(); } catch (err) { this.ports.log(`worktree sweep: the rigs could not be listed at daemon start: ${message(err)}`); }
    for (const rig of rigs) this.request(rig.rigId, "daemon start");
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const s of this.state.values()) s.timer?.cancel();
    this.state.clear();
  }

  /** Ask for a sweep of one rig, coalesced with the others inside the settle window. `cwds` are swept beside the rig's seats'
   *  (a removed seat's, which the rig no longer lists: workspaces-2kk9 U1). */
  request(rigId: RigId, trigger: string, cwds: readonly string[] = []): void {
    if (this.stopped) return;
    const s = this.state.get(rigId) ?? { timer: null, triggers: [], cwds: [], running: false, again: null };
    this.state.set(rigId, s);
    if (s.running) {
      s.again ??= { triggers: [], cwds: [] };
      s.again.triggers.push(trigger);
      s.again.cwds.push(...cwds);
      return;
    }
    s.triggers.push(trigger);
    s.cwds.push(...cwds);
    s.timer?.cancel();
    s.timer = this.ports.defer(() => { void this.fire(rigId); }, SWEEP_SETTLE_MS);
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  private async fire(rigId: RigId): Promise<void> {
    const s = this.state.get(rigId);
    if (!s || this.isStopped()) return;
    s.timer = null;
    const triggers = s.triggers;
    const cwds = s.cwds;
    s.triggers = [];
    s.cwds = [];
    s.running = true;
    try {
      await this.sweepAndFile(rigId, describeTriggers(triggers), cwds);
    } catch (err) {
      this.ports.log(`worktree sweep of rig ${rigId}: failed: ${message(err)}`);
    } finally {
      s.running = false;
      const again = s.again;
      s.again = null;
      if (again && !this.isStopped()) {
        s.triggers.push(...again.triggers);
        s.cwds.push(...again.cwds);
        s.timer = this.ports.defer(() => { void this.fire(rigId); }, SWEEP_SETTLE_MS);
      }
    }
  }

  /** Read every repo of the rig and judge it. Never rejects: a part that could not be read is a named error in the report. */
  async report(rig: SweepRig): Promise<SweepReport> {
    const errors: string[] = [];
    const repos: Map<string, SweepRepo> = new Map();
    for (const cwd of [...new Set(rig.seatCwds)]) {
      try {
        const repo = await this.ports.inventory.repoOf(cwd);
        if (repo && !repos.has(repo.commonDir)) repos.set(repo.commonDir, repo);
      } catch (err) {
        errors.push(`seat cwd ${cwd}: the repo could not be read: ${message(err)}`);
      }
    }
    let live: LiveSeatsRead;
    try { live = this.ports.liveSeats(); } catch (err) {
      errors.push(`the live seats could not be read: ${message(err)}`);
      live = { ok: false, reason: message(err) };
    }
    let existing: ExistingSeats | { ok: false; reason: string };
    try { existing = this.ports.existingSeats(); } catch (err) {
      errors.push(`the existing seats could not be read: ${message(err)}`);
      existing = { ok: false, reason: message(err) };
    }
    const processes = await this.ports.processCwds().catch((err: unknown): ProcessCwds => ({ ok: false, reason: message(err) }));
    const unplaced = processes.ok ? undefined : processes.unplaced;
    if (!processes.ok && !unplaced) errors.push(`the process table could not be read: ${processes.reason}`);
    const swept: RepoSweep[] = [];
    for (const repo of repos.values()) {
      try {
        const listing = await this.ports.inventory.list(repo);
        const initial = sweepRepo(repo, listing, live, processes);
        const rows = [];
        for (const row of initial.rows) {
          if (row.cls !== "OWNER_STOPPED" || row.excludedByGlob !== undefined) { rows.push(row); continue; }
          if ("ok" in existing) {
            rows.push({ ...row, cls: "UNREADABLE" as const, why: `the existing seats could not be read (${existing.reason}), so owner absence is unknown` });
            continue;
          }
          const tree = listing.trees.find((candidate) => candidate.path === row.path);
          if (!tree) throw new Error(`Missing worktree listing entry for ${row.path}`);
          const owner = tree.ownerMarker === null ? null : parseOwnerMarker(tree.ownerMarker);
          if (!owner) {
            rows.push(row);
            continue;
          }
          // workspaces-i56ym: gc keeps a tree whose owner is still known (owner-present), so its row must not advise a gc dry run.
          // workspaces-cbpmh: "still known" is gc's own rule (ownerNamedBySeats), so the sweep and gc cannot disagree.
          const named = ownerNamedBySeats(owner, existing);
          if (named.nodePresent || named.sessionPresent) {
            rows.push({ ...row, ...ownerPresentAdvice(repo) });
            continue;
          }
          if (repo.mergeTarget === null) {
            rows.push({ ...row, why: `owner absent; ${repo.mergeTargetError ?? "no merge target is known"}, so removal safety is unknown` });
            continue;
          }
          try {
            const reasons = await this.ports.assessRemoval(repo, tree, listing, processes);
            rows.push(reasons.length ? { ...row, why: `owner absent; not safe to remove: ${reasons.map((r) => r.detail).join("; ")}` }
              : { ...row, cls: "SAFE_TO_REMOVE" as const, command: nextCommand("SAFE_TO_REMOVE", repo, row.path), why: `owner absent from every rig; clean and merged into ${repo.mergeTarget}; removal checks passed at sweep time` });
          } catch (err) {
            rows.push({ ...row, cls: "UNREADABLE" as const, why: `removal checks failed: ${message(err)}` });
          }
        }
        swept.push({ ...initial, rows });
      } catch (err) {
        swept.push({ repo, error: `the worktrees could not be listed: ${message(err)}`, rows: [] });
      }
    }
    return { rigName: rig.rigName, repos: swept, errors, ...(unplaced ? { unplaced } : {}) };
  }

  /** One sweep of one rig: judge, then file the notice when its fingerprint differs from the one last filed. `extraCwds` are read
   *  beside the rig's seat cwds: a removed seat's, whose repo may hold no other seat (workspaces-2kk9 U1). */
  async sweepAndFile(rigId: RigId, trigger: string, extraCwds: readonly string[] = []): Promise<SweepOutcome> {
    const rig = this.ports.rig(rigId);
    if (!rig) return { filed: false, reason: "no such rig", rendered: null };
    const report = await this.report({ ...rig, seatCwds: [...rig.seatCwds, ...extraCwds] });
    const recipient = this.ports.recipient(rigId);
    const destination = recipient.ok ? recipient.session : WORKTREE_SWEEP_HUMAN;
    const note = recipient.ok
      ? `Sent to ${recipient.session} as ${RECIPIENT_RULE} (found by ${recipient.basis}).`
      : `Sent to ${WORKTREE_SWEEP_HUMAN}: the rig has no Chief of Staff by ${RECIPIENT_RULE} (${recipient.reason}).`;
    const at = this.ports.clock.now();
    const rendered = renderSweep(report, trigger, at, note);
    const last = this.ports.ledger.lastFiled(rigId);
    const lastNormalized = last === null ? "" : normalizeSweepFingerprint(last);
    const fingerprint = fingerprintAgainst(rendered, lastNormalized);
    if (fingerprint === lastNormalized) {
      if (last !== null && last !== fingerprint) this.ports.ledger.record(rigId, fingerprint);
      return { filed: false, reason: last === null ? "nothing to tell" : "same as the last notice", rendered };
    }
    if (fingerprint === "") {
      this.ports.ledger.record(rigId, "");
      return { filed: false, reason: "nothing to tell", rendered };
    }
    if (this.ports.closedNoticeBodies) {
      try {
        const expectedRig = escapeSweepField(rig.rigName);
        const closed = this.ports.closedNoticeBodies(destination).map(extractSweepNoticeKey)
          .find((key) => key?.rigName === expectedRig && key.fingerprint === fingerprintAgainst(rendered, key.fingerprint));
        if (closed) {
          this.ports.ledger.record(rigId, closed.fingerprint);
          return { filed: false, reason: "already closed unchanged", rendered };
        }
      } catch (err) {
        this.ports.log(`worktree sweep of rig ${rigId}: closed notice lookup failed (filing anyway): ${message(err)}`);
      }
    }
    await this.ports.file({
      sourceSession: WORKTREE_SWEEP_SOURCE, destinationSession: destination, summary: rendered.summary, body: rendered.body,
      evidenceRef: `worktree sweep of rig ${rig.rigName} after ${trigger} at ${at}`, tags: [WORKTREE_SWEEP_TAG], nudge: false,
    });
    this.ports.ledger.record(rigId, fingerprint);
    return { filed: true, reason: "filed", rendered };
  }
}

/** "seat launch" ×5 and a restore read "restore, seat launch ×5". */
export function describeTriggers(triggers: readonly string[]): string {
  const counts: Map<string, number> = new Map();
  for (const t of triggers) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].map(([t, n]) => (n > 1 ? `${t} ×${String(n)}` : t)).join(", ") || "a request";
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// workspaces-9oyay, in the seat messaging context: a running Claude seat whose process was launched without the accept setting is found by looking, not
// by the first message sent to it. On stu, 2026-12-23, a seat sat like that for three hours before a peer read `rig seat queued`.
//
// Aggregate: the watch, which holds one verdict per Claude process. Invariants, owned here:
//   - a process is judged once: its launch arguments cannot change while it lives, so the full argument table is read only when a new process appears;
//   - only the one Claude in a seat's own pane is judged. A host runs many other processes of that name (stu: 12, 5 of them without the setting);
//   - nothing is reported on doubt: a pane that shows no single Claude, and arguments that could not be read, are no verdict;
//   - a process is reported only when it is still there on the next pass, so a short `claude` command in a launching pane is not;
//   - nothing is reported while native delivery is off: launches leave the setting out then, and no message would use the socket;
//   - one notice per (process, destination), here and, through the teller's id, across daemon restarts.
// It decides nothing about delivery: eligibility (claude-native-inbox.ts) still checks every condition on every attempt.

import type { ClaudeLaunchedProcess } from "../native-process-lineage.js";
import type { RigId } from "../rig-id.js";
import { runTimerTask, type TimerHandle, type TimerPort } from "../timer-edge.js";

/** A running Claude seat and the one Claude in its own pane; null when there is none or it could not be told. */
export interface SeatClaude {
  readonly seat: string;
  readonly rigId: RigId;
  readonly process: ClaudeLaunchedProcess | null;
}

/** Outbound port: the Claude seats of the live rigs and their processes. */
export interface SeatClaudes {
  inPanes(): Promise<readonly SeatClaude[]>;
  /** The whole launch arguments of these processes; one that is gone is absent. Rejects when they cannot be read. */
  argumentsOf(pids: readonly number[]): Promise<ReadonlyMap<number, string>>;
}

export interface LacksSettingNote {
  readonly seat: string;
  readonly process: ClaudeLaunchedProcess;
  readonly destination: string;
  readonly toHuman: boolean;
}

/** Outbound port: carries a notice. Telling the same (process, destination) again must be the same notice. */
export interface LacksSettingTeller {
  tellLacksSetting(note: LacksSettingNote): Promise<void>;
}

export interface AcceptSettingWatchDeps {
  readonly claudes: SeatClaudes;
  /** Whether native Claude delivery is on now. */
  readonly enabled: () => boolean;
  /** Whether these launch arguments carry the setting. */
  readonly accepts: (launchArguments: string) => boolean;
  readonly teller: LacksSettingTeller;
  /** The session of the rig's Chief of Staff, or null when the rig has none. */
  readonly chiefOfStaff: (rigId: RigId) => string | null;
  /** The local human inbox's address. */
  readonly human: string;
  readonly timers: Pick<TimerPort, "repeat">;
  readonly log?: (line: string) => void;
}

export const ACCEPT_SETTING_PASS_MS = 60_000;

const keyOf = (process: ClaudeLaunchedProcess): string => `${String(process.pid)}\0${process.startedAt}`;

export class AcceptSettingWatch {
  private readonly deps: AcceptSettingWatchDeps;
  /** Whether each process now in a seat's pane carries the setting, by identity. */
  private accepting: ReadonlyMap<string, boolean> = new Map();
  /** The seats whose process lacks it: which process, and whether an earlier pass saw the same one. */
  private lacking: ReadonlyMap<string, { readonly key: string; readonly confirmed: boolean }> = new Map();
  /** (process, destination) pairs already carried. */
  private readonly told: Set<string> = new Set();
  private timer: TimerHandle | null = null;
  private running = false;

  constructor(deps: AcceptSettingWatchDeps) {
    this.deps = deps;
  }

  start(): void {
    this.timer ??= this.deps.timers.repeat(() => { runTimerTask("accept-setting-watch", () => this.pass()); }, ACCEPT_SETTING_PASS_MS);
  }

  stop(): void {
    this.timer?.cancel();
    this.timer = null;
  }

  /** Whether the seat's Claude is known to lack the setting. False on doubt, and while native delivery is off. */
  lacksSetting(seat: string): boolean {
    return this.lacking.get(seat)?.confirmed === true && this.deps.enabled();
  }

  /** One look at every running Claude seat. Never throws; one pass at a time. */
  async pass(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!this.deps.enabled()) {
        this.lacking = new Map();
        return;
      }
      const seats = await this.deps.claudes.inPanes();
      await this.judge(seats);
      const before = this.lacking;
      const now: Map<string, { key: string; confirmed: boolean }> = new Map();
      const confirmed: { claude: SeatClaude; process: ClaudeLaunchedProcess }[] = [];
      for (const claude of seats) {
        if (claude.process === null) continue;
        const key = keyOf(claude.process);
        if (this.accepting.get(key) !== false) continue;
        const again = before.get(claude.seat)?.key === key;
        now.set(claude.seat, { key, confirmed: again });
        if (again) confirmed.push({ claude, process: claude.process });
      }
      this.lacking = now;
      for (const { claude, process } of confirmed) await this.tell(claude, process);
    } catch (error) {
      this.deps.log?.(`accept setting: the pass failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Judges the processes not seen before, and forgets those that left. */
  private async judge(seats: readonly SeatClaude[]): Promise<void> {
    const kept: Map<string, boolean> = new Map();
    const unseen: ClaudeLaunchedProcess[] = [];
    for (const { process } of seats) {
      if (process === null) continue;
      const known = this.accepting.get(keyOf(process));
      if (known === undefined) unseen.push(process);
      else kept.set(keyOf(process), known);
    }
    this.accepting = kept;
    if (unseen.length === 0) return;
    const launchArguments = await this.deps.claudes.argumentsOf(unseen.map((process) => process.pid));
    for (const process of unseen) {
      const text = launchArguments.get(process.pid);
      if (text !== undefined) kept.set(keyOf(process), this.deps.accepts(text));
    }
  }

  private async tell(claude: SeatClaude, process: ClaudeLaunchedProcess): Promise<void> {
    const chief = this.deps.chiefOfStaff(claude.rigId);
    // A seat is not told about itself: on stu the seat was the Chief of Staff.
    const destinations = chief === null || chief === claude.seat ? [this.deps.human] : [chief, this.deps.human];
    for (const destination of destinations) {
      const pair = `${keyOf(process)}\0${destination}`;
      if (this.told.has(pair)) continue;
      try {
        await this.deps.teller.tellLacksSetting({ seat: claude.seat, process, destination, toHuman: destination === this.deps.human });
        this.told.add(pair);
      } catch (error) {
        this.deps.log?.(`seat ${claude.seat}: telling ${destination} that its Claude lacks the accept setting failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

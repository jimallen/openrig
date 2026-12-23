// workspaces-9oyay, in the seat messaging context: a running Claude seat whose process was launched without the accept setting is found by looking, not
// by the first message sent to it. On stu, 2026-12-23, a seat sat like that for three hours before a peer read `rig seat queued`.
//
// Aggregate: the watch, which holds one verdict per Claude process. Invariants, owned here:
//   - a process is judged once: its launch arguments cannot change while it lives, so the full argument table is read only for a process not known yet;
//   - only the one Claude in a seat's own pane is judged. A host runs many other processes of that name (stu: 12, 5 of them without the setting);
//   - nothing is reported on doubt: a pane that shows no single Claude, and arguments that could not be read, are no verdict, and a verdict is only of
//     the process it was made for. When the clock could not date a process at one look, its start alone does not say whether it is still the same one,
//     so its arguments are read again;
//   - a process is reported only when it is still there on the next pass, so a short `claude` command in a launching pane is not;
//   - nothing is reported while native delivery is off: launches leave the setting out then, and no message would use the socket;
//   - one notice per (process, destination), here and, through the teller's id, across daemon restarts.
// It decides nothing about delivery: eligibility (claude-native-inbox.ts) still checks every condition on every attempt.

import { matchObservedProcess, type ObservedProcess } from "../process-start-clock.js";
import type { RigId } from "../rig-id.js";
import { runTimerTask, type TimerHandle, type TimerPort } from "../timer-edge.js";

/** A running Claude seat and the one Claude in its own pane; null when there is none or it could not be told. */
export interface SeatClaude {
  readonly seat: string;
  readonly rigId: RigId;
  readonly process: ObservedProcess | null;
}

/** Outbound port: the Claude seats of the live rigs and their processes. */
export interface SeatClaudes {
  inPanes(): Promise<readonly SeatClaude[]>;
  /** The whole launch arguments of these processes; one that is gone is absent. Rejects when they cannot be read. */
  argumentsOf(pids: readonly number[]): Promise<ReadonlyMap<number, string>>;
}

export interface LacksSettingNote {
  readonly seat: string;
  readonly process: ObservedProcess;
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

/** The verdict on one process. Its start is replaced once, when the clock dates a process first seen by the second ps named. */
interface Judged {
  process: ObservedProcess;
  readonly accepts: boolean;
}

export class AcceptSettingWatch {
  private readonly deps: AcceptSettingWatchDeps;
  /** The verdict on each process now in a seat's pane, by pid. */
  private judged: ReadonlyMap<number, Judged> = new Map();
  /** The seats whose process lacks the setting: the verdict, and whether an earlier pass saw the same process. */
  private lacking: ReadonlyMap<string, { readonly verdict: Judged; readonly confirmed: boolean }> = new Map();
  /** Whom it told about which process. */
  private readonly told: { process: ObservedProcess; readonly destination: string }[] = [];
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
      const now: Map<string, { verdict: Judged; confirmed: boolean }> = new Map();
      const confirmed: { claude: SeatClaude; process: ObservedProcess }[] = [];
      for (const claude of seats) {
        const verdict = claude.process === null ? undefined : this.judged.get(claude.process.pid);
        if (verdict?.accepts !== false) continue;
        const again = before.get(claude.seat)?.verdict === verdict;
        now.set(claude.seat, { verdict, confirmed: again });
        if (again) confirmed.push({ claude, process: verdict.process });
      }
      this.lacking = now;
      for (const { claude, process } of confirmed) await this.tell(claude, process);
    } catch (error) {
      // The panes were not seen, so nothing said of them before still stands.
      this.lacking = new Map();
      this.deps.log?.(`accept setting: the pass failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Leaves a verdict on each process now in a pane, and on no other. A process known from the look before keeps its verdict; one that only may be it
   *  (matchObservedProcess) keeps it when its arguments, read again, say the same. A process whose arguments cannot be read has no verdict and is asked
   *  about again. */
  private async judge(seats: readonly SeatClaude[]): Promise<void> {
    const verdicts: Map<number, Judged> = new Map();
    const open: { process: ObservedProcess; maybe: Judged | undefined }[] = [];
    for (const { process } of seats) {
      if (process === null) continue;
      const known = this.judged.get(process.pid);
      const match = known ? matchObservedProcess(known.process, process) : "other";
      if (known && match === "same") verdicts.set(process.pid, known);
      else open.push({ process, maybe: match === "undetermined" ? known : undefined });
    }
    this.judged = verdicts;
    if (open.length === 0) return;
    let launchArguments: ReadonlyMap<number, string>;
    try {
      launchArguments = await this.deps.claudes.argumentsOf(open.map(({ process }) => process.pid));
    } catch (error) {
      this.deps.log?.(`accept setting: the arguments of ${String(open.length)} process(es) could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const { process, maybe } of open) {
      const text = launchArguments.get(process.pid);
      if (text === undefined) continue;
      const accepts = this.deps.accepts(text);
      if (maybe?.accepts !== accepts) { verdicts.set(process.pid, { process, accepts }); continue; }
      if (maybe.process.startIsPsFallback) maybe.process = process;
      verdicts.set(process.pid, maybe);
    }
  }

  private async tell(claude: SeatClaude, process: ObservedProcess): Promise<void> {
    const chief = this.deps.chiefOfStaff(claude.rigId);
    // A seat is not told about itself: on stu the seat was the Chief of Staff.
    const destinations = chief === null || chief === claude.seat ? [this.deps.human] : [chief, this.deps.human];
    for (const destination of destinations) {
      const before = this.told.find((note) => note.destination === destination && matchObservedProcess(note.process, process) !== "other");
      if (before) {
        if (before.process.startIsPsFallback) before.process = process;
        continue;
      }
      try {
        await this.deps.teller.tellLacksSetting({ seat: claude.seat, process, destination, toHuman: destination === this.deps.human });
        this.told.push({ process, destination });
      } catch (error) {
        this.deps.log?.(`seat ${claude.seat}: telling ${destination} that its Claude lacks the accept setting failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

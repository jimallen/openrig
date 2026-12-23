// The SeatClaudes port (workspaces-9oyay) over the seat inventory, the terminals and the host's process table. The Claude in a pane comes from the
// lineage table, with one read for all seats of a pass. The verdict on its launch arguments does not: that table is read without `-ww`, so the
// arguments come from the untruncated table that delivery eligibility reads.

import type { ProcessRow } from "../domain/claude-native-inbox.js";
import { launchedProcessOf, observeClaudePaneRuntime, type NativeProcessLister, type NativeProcessRow } from "../domain/native-process-lineage.js";
import type { NodeInventoryEntry } from "../domain/node-inventory-types.js";
import type { SeatClaude, SeatClaudes } from "../domain/seat-messaging/accept-setting-watch.js";

export interface SeatClaudeProcessesDeps {
  /** Every seat of the live rigs. */
  inventory: () => readonly NodeInventoryEntry[];
  tmux: Parameters<typeof observeClaudePaneRuntime>[0]["tmux"];
  listProcesses: NativeProcessLister;
  listArguments: () => Promise<ProcessRow[]>;
}

export class SeatClaudeProcesses implements SeatClaudes {
  private readonly deps: SeatClaudeProcessesDeps;
  constructor(deps: SeatClaudeProcessesDeps) {
    this.deps = deps;
  }

  async inPanes(): Promise<SeatClaude[]> {
    let table: Promise<NativeProcessRow[]> | null = null;
    const listProcesses = (): Promise<NativeProcessRow[]> => (table ??= Promise.resolve().then(() => this.deps.listProcesses()));
    const seats: SeatClaude[] = [];
    for (const entry of this.deps.inventory()) {
      if (entry.runtime !== "claude-code" || entry.sessionStatus !== "running" || !entry.canonicalSessionName) continue;
      const found = await observeClaudePaneRuntime({ target: entry.canonicalSessionName, tmux: this.deps.tmux, listProcesses });
      const launched = found === null ? null : launchedProcessOf(found.process);
      seats.push({
        seat: entry.canonicalSessionName, rigId: entry.rigId,
        process: launched === null ? null : { ...launched, startIsPsFallback: found?.process.startIsPsFallback === true },
      });
    }
    return seats;
  }

  async argumentsOf(pids: readonly number[]): Promise<Map<number, string>> {
    const wanted = new Set(pids);
    return new Map((await this.deps.listArguments()).filter((row) => wanted.has(row.pid)).map((row) => [row.pid, row.args]));
  }
}

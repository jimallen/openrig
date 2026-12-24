// workspaces-hsx5w: where OpenRig started a Codex seat, written by the launch shell itself (Linux). A running Codex hides its working
// directory, so the worktree cleanup must know where it was started, and a name or the present directory of its parent shell proves nothing
// (review 374, F1). Just before it starts Codex, the launch shell writes its own process line (pid and exact start), the boot, and its
// directory. The record counts only for that very process (codexSeatLaunchCwd, domain/worktree/unplaced-process.ts).
//
// One file per seat, replaced at each launch. Nothing here can fail a launch: where the record cannot be written there is none, and the
// cleanup then keeps every worktree while that Codex runs. macOS has no /proc, so the shell writes nothing there.
import { mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeSessionForPath } from "../domain/provider/codex/codex-seat-home.js";
import type { SeatLaunchRecord } from "../domain/worktree/unplaced-process.js";
import { linuxProcStartTicks, parseLinuxProcStat } from "../domain/worktree/worktree-process-classification.js";
import { shellQuote } from "./shell-quote.js";

const LAUNCH_RECORDS_FOLDER = "codex-launches";
export const BOOT_ID_FILE = "sys/kernel/random/boot_id";

/** The shell words that record the running shell in `file`. `$$` is the shell itself, also inside the subshell that keeps umask and names apart. */
export function launchRecordCommand(file: string, proc = "/proc"): string {
  const target = shellQuote(file);
  return [
    `( umask 077; IFS= read -r s <${shellQuote(proc)}/$$/stat && IFS= read -r b <${shellQuote(`${proc}/${BOOT_ID_FILE}`)}`,
    `d=$(pwd -P) && printf '%s\\n' "$s" "$b" "$d" >${target}.$$ && /bin/mv -f -- ${target}.$$ ${target} ) 2>/dev/null || :`,
  ].join(" && ");
}

/** A record as the shell wrote it, or null when it is not a whole one. */
export function parseLaunchRecord(text: string): SeatLaunchRecord | null {
  const [stat = "", bootId = "", ...rest] = text.split("\n");
  const pid = parseLinuxProcStat(stat)?.pid;
  const startTicks = linuxProcStartTicks(stat);
  const cwd = rest.slice(0, -1).join("\n");
  return pid === undefined || startTicks === null || bootId === "" || !cwd.startsWith("/") ? null : { pid, startTicks, bootId, cwd };
}

/** What the Codex launcher asks for: the words the launch shell of a seat runs first, or "" when no record can be kept. */
export interface SeatLaunchRecorder {
  command(sessionName: string): string;
}

/** A launch script's command with the record before it, both run by the shell of that script. */
export function recordedLaunch(recorder: SeatLaunchRecorder | undefined, sessionName: string, command: string): string {
  const record = recorder?.command(sessionName) ?? "";
  return record === "" ? command : `${record}\n${command}`;
}

export class NodeCodexLaunchRecords implements SeatLaunchRecorder {
  private readonly folder: string;
  constructor(openrigHome: string) {
    this.folder = join(openrigHome, LAUNCH_RECORDS_FOLDER);
  }

  command(sessionName: string): string {
    try {
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    } catch {
      return "";
    }
    return launchRecordCommand(join(this.folder, sanitizeSessionForPath(sessionName)));
  }

  /** Every record there is. A file that is not a whole record is no evidence, so it is left out. */
  async read(): Promise<readonly SeatLaunchRecord[]> {
    const names = await readdir(this.folder).catch(() => []);
    const texts = await Promise.all(names.map((name) => readFile(join(this.folder, name), "utf8").catch(() => "")));
    return texts.flatMap((text) => parseLaunchRecord(text) ?? []);
  }
}

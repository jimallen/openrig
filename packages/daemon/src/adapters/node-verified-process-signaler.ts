// workspaces-goc1 U2 (lane=irreversible): OS adapter for VerifiedProcessSignaler (domain/host-memory-kill.ts).
// Re-reads a single PID's live (pid, ppid, uid, ucomm, lstart, executablePath) immediately before EVERY SIGTERM
// and EVERY SIGKILL, verifying sameProcessIdentity (ProcessStartClock), uid, executablePath, and never-kill barrier.
// Signals ONLY individual positive PIDs (pid > 1) — NEVER negative-PID process groups (-pgid).
import {
  classifyNeverKill,
  type KillTargetPid,
  type ProcessLivenessProbe,
  type SignalOutcome,
  type VerifiedProcessSignaler,
} from "../domain/host-memory-kill.js";
import { sameProcessIdentity, withTrueStartTimes } from "../domain/process-start-clock.js";
import { processStartStampOf, type ProcessStartInstant } from "../domain/process-start-stamp.js";
import { parsePsLstart } from "./ps-lstart.js";
import { readProcessTable } from "./node-process-table.js";

const SINGLE_PID_TIMEOUT_MS = 3_000;
// Signed UID (`-?\d+`) handles macOS negative uid_t formatting (e.g. `nobody` = -2) so live re-verification
// classifies a PID recycled by a negative-UID process cleanly as `refused_foreign_uid` (workspaces-x7u4).
const SINGLE_PID_ROW_RE =
  /^(\d+)\s+(\d+)\s+(-?\d+)\s+(.+?)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/;
const SINGLE_PID_LSTART_FRAGMENT_RE = /\b[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4}\b/;

export interface LiveSinglePidRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly ucomm: string;
  /** The identity stamp of the start (domain/process-start-stamp.ts), written from the instant ps names, re-dated by the clock. */
  readonly startedAt: string;
  readonly executablePath: string | null;
}

/** One single-PID ps row as read: its start is the instant ps names (workspaces-43k2.99). */
export type ParsedSinglePidRow = Omit<LiveSinglePidRow, "executablePath" | "startedAt"> & { readonly startedAt: ProcessStartInstant };

export type SinglePidReadResult =
  | { readonly status: "alive"; readonly row: LiveSinglePidRow }
  | { readonly status: "exited" }
  | { readonly status: "unreadable"; readonly detail: string };

export interface VerifiedProcessSignalerDeps {
  readonly executablePathsOf: (pids: readonly number[]) => Promise<Map<number, string>>;
  readonly readSinglePidPs?: (pid: number) => Promise<string>;
  readonly probeAlive?: (pid: number) => "alive" | "exited";
  readonly sendSignal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  readonly adjustStartTimes?: typeof withTrueStartTimes;
}

function defaultProbeAlive(pid: number): "alive" | "exited" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    if (isErrnoCode(err, "ESRCH")) return "exited";
    // EPERM means the process exists (owned by another uid).
    return "alive";
  }
}

function defaultSendSignal(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`refused to signal non-positive or init pid=${String(pid)}`);
  }
  process.kill(pid, signal);
}

/** Parse a single-PID `ps -p <pid> -o pid=,ppid=,uid=,ucomm=,lstart=` line (C locale). Fail-closed on ambiguity. */
export function parseSinglePidPsRow(
  raw: string,
  expectedPid: number,
): { readonly ok: true; readonly row: ParsedSinglePidRow } | { readonly ok: false; readonly detail: string } {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const line = lines[0];
  if (line === undefined) return { ok: false, detail: "empty_ps_output" };
  if (lines.length > 1) return { ok: false, detail: "multiple_rows_for_single_pid" };
  const match = SINGLE_PID_ROW_RE.exec(line);
  const rawUcomm = match?.[4];
  const rawStartedAt = match?.[5];
  if (!match || rawUcomm === undefined || rawStartedAt === undefined) {
    return { ok: false, detail: "malformed_single_pid_row" };
  }
  const pid = Number(match[1]);
  const ppid = Number(match[2]);
  const rawUid = Number(match[3]);
  const uid = rawUid === 0 ? 0 : rawUid;
  const ucomm = rawUcomm.trim();
  const startedAt = parsePsLstart(rawStartedAt);
  if (
    pid !== expectedPid
    || !Number.isSafeInteger(ppid) || ppid < 0
    || !Number.isSafeInteger(uid)
    || ucomm.length === 0
    || SINGLE_PID_LSTART_FRAGMENT_RE.test(ucomm)
    || startedAt === null
  ) {
    return { ok: false, detail: "invalid_single_pid_fields" };
  }
  return { ok: true, row: { pid, ppid, uid, ucomm, startedAt } };
}

export function createNodeVerifiedProcessSignaler(deps: VerifiedProcessSignalerDeps): VerifiedProcessSignaler {
  const probeAlive = deps.probeAlive ?? defaultProbeAlive;
  const sendSignal = deps.sendSignal ?? defaultSendSignal;
  const adjustStartTimes = deps.adjustStartTimes ?? withTrueStartTimes;
  const readSinglePidPs = deps.readSinglePidPs ?? ((pid: number) =>
    readProcessTable(["-p", String(pid), "-o", "pid=,ppid=,uid=,ucomm=,lstart="], {
      env: { ...process.env, LC_ALL: "C" },
      timeoutMs: SINGLE_PID_TIMEOUT_MS,
    }));

  async function readLivePid(pid: number): Promise<SinglePidReadResult> {
    if (!Number.isSafeInteger(pid) || pid <= 1) {
      return { status: "unreadable", detail: `invalid_pid:${String(pid)}` };
    }
    if (probeAlive(pid) === "exited") {
      return { status: "exited" };
    }
    let raw: string;
    try {
      raw = await readSinglePidPs(pid);
    } catch (err) {
      if (probeAlive(pid) === "exited") return { status: "exited" };
      return { status: "unreadable", detail: errorMessage(err) };
    }
    const parsed = parseSinglePidPsRow(raw, pid);
    if (!parsed.ok) {
      if (probeAlive(pid) === "exited") return { status: "exited" };
      return { status: "unreadable", detail: parsed.detail };
    }
    let adjustedRow: ParsedSinglePidRow = parsed.row;
    try {
      const adjusted = await adjustStartTimes([{ ...parsed.row }]);
      if (adjusted[0]) adjustedRow = adjusted[0];
    } catch (err) {
      return { status: "unreadable", detail: `start_clock_failed:${errorMessage(err)}` };
    }
    let executablePath: string | null = null;
    try {
      const exeMap = await deps.executablePathsOf([pid]);
      executablePath = exeMap.get(pid) ?? null;
    } catch {
      // Keep honest null when executable witness read fails.
    }
    return { status: "alive", row: { ...adjustedRow, startedAt: processStartStampOf(adjustedRow.startedAt), executablePath } };
  }

  return {
    async isStillSameProcess(target: KillTargetPid, expectedUid: number): Promise<ProcessLivenessProbe> {
      const expectedExe = target.executablePath?.trim() ?? "";
      if (expectedExe.length === 0) return "unreadable";
      const live = await readLivePid(target.pid);
      if (live.status === "exited") return "exited";
      if (live.status === "unreadable") return "unreadable";
      if (live.row.uid !== expectedUid) return "identity_changed";
      if (!sameProcessIdentity(target, live.row)) return "identity_changed";
      const liveExe = live.row.executablePath?.trim() ?? "";
      if (liveExe.length === 0) return "unreadable";
      if (liveExe !== expectedExe) {
        return "identity_changed";
      }
      return "alive_same";
    },

    async reverifyAndSignal(
      target: KillTargetPid,
      signal: "SIGTERM" | "SIGKILL",
      expectedUid: number,
      protectedPids: ReadonlySet<number>,
    ): Promise<SignalOutcome> {
      // Hard pre-check before touching OS: never signal <= 1 or any protected PID.
      if (!Number.isSafeInteger(target.pid) || target.pid <= 1 || protectedPids.has(target.pid)) {
        return { pid: target.pid, signal, result: "refused_never_kill", detail: "protected_or_invalid_pid" };
      }
      // Fail-closed executable witness requirement: never skip exe verification because target witness is null/empty.
      const expectedExe = target.executablePath?.trim() ?? "";
      if (expectedExe.length === 0) {
        return { pid: target.pid, signal, result: "refused_unreadable", detail: "target_executable_unverified" };
      }
      const live = await readLivePid(target.pid);
      if (live.status === "exited") {
        return { pid: target.pid, signal, result: "already_exited" };
      }
      if (live.status === "unreadable") {
        return { pid: target.pid, signal, result: "refused_unreadable", detail: live.detail };
      }
      if (live.row.uid !== expectedUid) {
        return { pid: target.pid, signal, result: "refused_foreign_uid", detail: `live_uid=${String(live.row.uid)}` };
      }
      if (!sameProcessIdentity(target, live.row)) {
        return {
          pid: target.pid,
          signal,
          result: "refused_identity_changed",
          detail: `startedAt changed (${target.startedAt} -> ${live.row.startedAt})`,
        };
      }
      const liveExe = live.row.executablePath?.trim() ?? "";
      if (liveExe.length === 0) {
        return {
          pid: target.pid,
          signal,
          result: "refused_unreadable",
          detail: "live_executable_unverified",
        };
      }
      if (liveExe !== expectedExe) {
        return {
          pid: target.pid,
          signal,
          result: "refused_identity_changed",
          detail: "executable_witness_changed",
        };
      }
      const neverKill = classifyNeverKill(live.row, protectedPids, expectedUid);
      if (neverKill.protected) {
        return { pid: target.pid, signal, result: "refused_never_kill", detail: neverKill.reason };
      }

      try {
        sendSignal(target.pid, signal);
        return { pid: target.pid, signal, result: "signaled" };
      } catch (err) {
        if (isErrnoCode(err, "ESRCH")) {
          return { pid: target.pid, signal, result: "already_exited" };
        }
        if (isErrnoCode(err, "EPERM")) {
          return { pid: target.pid, signal, result: "eperm", detail: errorMessage(err) };
        }
        return { pid: target.pid, signal, result: "error", detail: errorMessage(err) };
      }
    },
  };
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

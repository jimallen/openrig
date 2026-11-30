// workspaces-o2ic U2: the Linux adapter of the worktree sweep's process-cwd port (ProcessCwds in domain/worktree-sweep.ts). It answers one
// question: which directories are this user's processes working in? A worktree with a process inside it is live, whoever owns it.
//
// It reads /proc/<pid>/cwd with readlink, and only for processes of this uid (the owner of /proc/<pid>). It never opens a process's fd directory
// or its environ (opening a pipe fd steals bytes from its reader), never signals a process, and judges nothing. A process that exits mid-scan is
// skipped; any other read failure makes the survey unavailable. Off Linux the port answers "unsupported", which the sweep reports as an error line;
// macOS has its own reader, darwin-lsof-cwds.ts (workspaces-o2ic.3), and host-process-cwds.ts picks one.
import { readdir, readlink, stat } from "node:fs/promises";
import type { ProcessCwds, WorktreeProcess } from "../domain/worktree-sweep.js";
import { processDetails } from "./worktree-process-details.js";

export interface ProcCwdsIo {
  platform: NodeJS.Platform;
  uid: number;
  listPids(): Promise<string[]>;
  ownerUid(pid: string): Promise<number>;
  cwdOf(pid: string): Promise<string>;
  details?(): Promise<Map<number, Omit<WorktreeProcess, "cwd">>>;
}

const nodeIo = (): ProcCwdsIo => ({
  platform: process.platform,
  uid: typeof process.getuid === "function" ? process.getuid() : -1,
  listPids: async () => (await readdir("/proc")).filter((name) => /^\d+$/.test(name)),
  ownerUid: async (pid) => (await stat(`/proc/${pid}`)).uid,
  cwdOf: (pid) => readlink(`/proc/${pid}/cwd`),
  details: processDetails,
});

/** A cwd whose directory was deleted reads with this suffix; it is inside no tree any more. */
const DELETED_SUFFIX = " (deleted)";

export function linuxProcCwds(io: ProcCwdsIo = nodeIo()): () => Promise<ProcessCwds> {
  return async () => {
    if (io.platform !== "linux") return { ok: false, reason: `process cwds are read from /proc on Linux only; ${io.platform} is unsupported` };
    let pids: string[];
    try {
      pids = await io.listPids();
    } catch (err) {
      return { ok: false, reason: `/proc could not be listed: ${err instanceof Error ? err.message : String(err)}` };
    }
    const cwds: string[] = [];
    const details = io.details ? await io.details() : new Map<number, Omit<WorktreeProcess, "cwd">>();
    const processes: WorktreeProcess[] = [];
    const failures: string[] = [];
    for (const pid of pids) {
      try {
        if ((await io.ownerUid(pid)) !== io.uid) continue;
        const cwd = await io.cwdOf(pid);
        if (!cwd.endsWith(DELETED_SUFFIX)) {
          cwds.push(cwd);
          const detail = details.get(Number(pid)) ?? { pid: Number(pid), ppid: -1, startedAt: "unavailable", command: "unavailable" };
          processes.push({ ...detail, cwd });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") continue;
        failures.push(`process ${pid} could not be inspected: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length) return { ok: false, reason: `${failures[0]}${failures.length > 1 ? `; ${failures.length - 1} more process(es) unreadable` : ""}`, cwds, ...(io.details ? { processes } : {}) };
    return io.details ? { ok: true, cwds, processes } : { ok: true, cwds };
  };
}

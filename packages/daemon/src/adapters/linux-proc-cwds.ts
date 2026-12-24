// workspaces-o2ic U2: the Linux adapter of the worktree sweep's process-cwd port (ProcessCwds in domain/worktree-sweep.ts). It answers one
// question: which directories are this user's processes working in? A worktree with a process inside it is live, whoever owns it.
//
// It reads /proc/<pid>/cwd with readlink, and only for processes of this uid (the owner of /proc/<pid>). It never opens a process's fd directory
// or its environ (opening a pipe fd steals bytes from its reader), never signals a process, and judges nothing. A process that exits mid-scan is
// skipped; any other read failure makes the survey unavailable, and it names the unplaced processes when they are all it lacks (workspaces-31yzx).
// Off Linux the port answers "unsupported", which the sweep reports as an error line;
// macOS has its own reader, darwin-lsof-cwds.ts (workspaces-o2ic.3), and host-process-cwds.ts picks one.
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import type { ProcessCwds, UnplacedProcess, WorktreeProcess } from "../domain/worktree-sweep.js";
import { codexSeatLaunchCwd, type SeatLaunchRecord } from "../domain/worktree/unplaced-process.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { classifyUnreadableCwdProcess, linuxProcStartTicks, parseLinuxProcStat, type ProcessAncestryNode } from "../domain/worktree/worktree-process-classification.js";
import { BOOT_ID_FILE, NodeCodexLaunchRecords } from "./codex-launch-records.js";
import { processDetails } from "./worktree-process-details.js";

export interface ProcCwdsIo {
  platform: NodeJS.Platform;
  uid: number;
  listPids(): Promise<string[]>;
  ownerUid(pid: string): Promise<number>;
  cwdOf(pid: string): Promise<string>;
  statOf?(pid: string): Promise<string>;
  /** The exact arguments of a process. Read only for the parent of a process that hides its cwd. */
  argvOf?(pid: string): Promise<readonly string[]>;
  bootId?(): Promise<string>;
  /** What the launch shells of Codex seats recorded about themselves. Read only when a process hides its cwd. */
  launchRecords?(): Promise<readonly SeatLaunchRecord[]>;
  openrigRootPids?(): Promise<ReadonlySet<number>> | ReadonlySet<number>;
  details?(): Promise<Map<number, Omit<WorktreeProcess, "cwd">>>;
}

/** The exact arguments in a `/proc/<pid>/cmdline`: each one ends with a NUL, an empty one included. */
export function cmdlineArguments(raw: string): readonly string[] {
  return raw.split("\0").slice(0, -1);
}

export const nodeProcCwdsIo = (openrigRootPids?: ProcCwdsIo["openrigRootPids"]): ProcCwdsIo => ({
  platform: process.platform,
  uid: typeof process.getuid === "function" ? process.getuid() : -1,
  listPids: async () => (await readdir("/proc")).filter((name) => /^\d+$/.test(name)),
  ownerUid: async (pid) => (await stat(`/proc/${pid}`)).uid,
  cwdOf: (pid) => readlink(`/proc/${pid}/cwd`),
  statOf: (pid) => readFile(`/proc/${pid}/stat`, "utf8"),
  argvOf: async (pid) => cmdlineArguments(await readFile(`/proc/${pid}/cmdline`, "utf8")),
  bootId: async () => (await readFile(`/proc/${BOOT_ID_FILE}`, "utf8")).trim(),
  launchRecords: () => new NodeCodexLaunchRecords(getOpenRigHome()).read(),
  openrigRootPids: openrigRootPids ?? (() => new Set([process.pid])),
  details: processDetails,
});

/** A cwd whose directory was deleted reads with this suffix; it is inside no tree any more. */
const DELETED_SUFFIX = " (deleted)";

export function linuxProcCwds(io: ProcCwdsIo = nodeProcCwdsIo()): () => Promise<ProcessCwds> {
  return async () => {
    if (io.platform !== "linux") return { ok: false, reason: `process cwds are read from /proc on Linux only; ${io.platform} is unsupported` };
    let pids: string[];
    try {
      pids = await io.listPids();
    } catch (err) {
      return { ok: false, reason: `/proc could not be listed: ${err instanceof Error ? err.message : String(err)}` };
    }
    const cwds: string[] = [];
    // workspaces-zuo4: display details are optional metadata; a details() failure keeps verified cwds.
    let details: Map<number, Omit<WorktreeProcess, "cwd">>;
    if (io.details) {
      try {
        details = await io.details();
      } catch {
        details = new Map();
      }
    } else {
      details = new Map();
    }
    const processes: WorktreeProcess[] = [];
    const failures: string[] = [];
    const unplaced: UnplacedProcess[] = [];
    const ancestryCache: Map<number, ProcessAncestryNode | null> = new Map();
    let rootPidsPromise: Promise<ReadonlySet<number> | null> | null = null;

    const getRootPids = (): Promise<ReadonlySet<number> | null> => {
      rootPidsPromise ??= (async () => {
        try {
          return io.openrigRootPids ? await io.openrigRootPids() : new Set<number>();
        } catch {
          return null;
        }
      })();
      return rootPidsPromise;
    };

    const loadAncestry = async (startPid: number): Promise<void> => {
      if (!io.statOf) return;
      const seen: Set<number> = new Set();
      let cur = startPid;
      for (let depth = 0; depth < 64; depth++) {
        if (seen.has(cur)) return;
        seen.add(cur);
        let node = ancestryCache.get(cur);
        if (node === undefined) {
          try {
            const [rawStat, uid] = await Promise.all([io.statOf(String(cur)), io.ownerUid(String(cur))]);
            const parsed = parseLinuxProcStat(rawStat);
            node = parsed?.pid === cur ? { pid: parsed.pid, ppid: parsed.ppid, uid, command: parsed.comm } : null;
          } catch {
            node = null;
          }
          ancestryCache.set(cur, node);
        }
        if (!node || node.pid === 1 || node.ppid <= 0) return;
        cur = node.ppid;
      }
    };

    /** Where OpenRig's launch shell recorded that it started this process, or null. The process must still have that parent after the reads, so
     *  every fact read about the parent is about one process. */
    const launchCwdOf = async (node: ProcessAncestryNode | null): Promise<string | null> => {
      if (!node || !io.argvOf || !io.statOf || !io.bootId || !io.launchRecords) return null;
      const parent = String(node.ppid);
      try {
        if ((await io.ownerUid(parent)) !== io.uid) return null;
        const [argv, cwd, stat, bootId, records] = await Promise.all([io.argvOf(parent), io.cwdOf(parent), io.statOf(parent), io.bootId(), io.launchRecords()]);
        const startTicks = linuxProcStartTicks(stat);
        if (startTicks === null) return null;
        const launchCwd = codexSeatLaunchCwd(node.command, { pid: node.ppid, startTicks, bootId, argv, cwd }, records);
        if (launchCwd === null || launchCwd.endsWith(DELETED_SUFFIX)) return null;
        return parseLinuxProcStat(await io.statOf(String(node.pid)))?.ppid === node.ppid ? launchCwd : null;
      } catch {
        return null;
      }
    };

    for (const pid of pids) {
      let owned = false;
      try {
        if ((await io.ownerUid(pid)) !== io.uid) continue;
        owned = true;
        const cwd = await io.cwdOf(pid);
        if (!cwd.endsWith(DELETED_SUFFIX)) {
          cwds.push(cwd);
          const detail = details.get(Number(pid)) ?? { pid: Number(pid), ppid: -1, startedAt: "unavailable", command: "unavailable" };
          processes.push({ ...detail, cwd });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") continue;
        if (owned && code === "EACCES" && io.statOf) {
          const numPid = Number(pid);
          const [rootPids] = await Promise.all([getRootPids(), loadAncestry(numPid)]);
          if (rootPids !== null) {
            const verdict = classifyUnreadableCwdProcess({
              pid: numPid,
              cause: { kind: "permission_denied" },
              currentUid: io.uid,
              openrigRootPids: rootPids,
              readNode: (p) => ancestryCache.get(p) ?? null,
            });
            if (verdict.kind === "unrelated_system_process") continue;
          }
          const node = ancestryCache.get(numPid) ?? null;
          const launchCwd = await launchCwdOf(node);
          unplaced.push({ pid: numPid, command: node?.command ?? "unavailable", ...(launchCwd === null ? {} : { launchCwd }) });
        }
        failures.push(`process ${pid} could not be inspected: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length && failures[0] !== undefined) return { ok: false, reason: `${failures[0]}${failures.length > 1 ? `; ${String(failures.length - 1)} more process(es) unreadable` : ""}`, cwds, ...(io.details ? { processes } : {}), ...(unplaced.length === failures.length ? { unplaced } : {}) };
    return io.details ? { ok: true, cwds, processes } : { ok: true, cwds };
  };
}

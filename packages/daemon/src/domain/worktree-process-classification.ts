// workspaces-c29b: pure domain rule classifying a same-UID Linux process whose `/proc/<pid>/cwd` returned EACCES.
//
// Why same-UID EACCES happens on Linux: privilege-dropping OS login/session/keyring daemons (e.g. `sshd` forked by root
// `sshd`, `systemd --user`, `(sd-pam)`, `ssh-agent` under `gnome-keyring-d`) clear `PR_SET_DUMPABLE`, so the kernel
// restricts `/proc/<pid>/cwd` to root even though `/proc/<pid>` is owned by this user.
//
// Fail-closed invariant: a process is classified `unrelated_system_process` ONLY when ALL of the following hold:
//   1. The read failure is strictly `EACCES` (never EIO, EPERM, or an unknown error).
//   2. Its ancestry forms an unbroken, cycle-free chain all the way to PID 1 (`pid` -> `ppid` -> ... -> `1`).
//   3. No PID in the chain (including `pid` itself) is in `openrigRootPids` (the daemon PID and registered seat root PIDs).
//   4. Every same-UID process in the chain has a command name in the closed `KNOWN_NON_SEAT_SYSTEM_COMMANDS` set.
// Anything else — an OpenRig seat or child, a process under tmux/bash/node/a runner, an orphaned non-system worker
// reparented to PID 1 or systemd --user, broken/unreadable ancestry, or a cycle — returns `unclassified` (fail closed).

/** Closed set of OS login/session/keyring daemons that clear PR_SET_DUMPABLE on Linux and never run as OpenRig seats. */
export const KNOWN_NON_SEAT_SYSTEM_COMMANDS: ReadonlySet<string> = new Set([
  "sshd",
  "sshd-session",
  "systemd",
  "(sd-pam)",
  "sd-pam",
  "ssh-agent",
  "gpg-agent",
  "gnome-keyring-daemon",
  "gnome-keyring-d",
  "dbus-daemon",
  "dbus-broker",
  "polkitd",
]);

export interface ProcessAncestryNode {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly command: string;
}

export type UnreadableCwdVerdict =
  | { readonly kind: "unrelated_system_process"; readonly reason: string }
  | { readonly kind: "unclassified"; readonly reason: string };

/** Parse `<pid> (<comm>) <state> <ppid> ...` from Linux `/proc/<pid>/stat`, handling spaces and nested parentheses
 *  inside `<comm>` (e.g. `2996 ((sd-pam)) S 2873 ...`) by locating the first `(` and last `)`. */
export function parseLinuxProcStat(raw: string): { pid: number; comm: string; ppid: number } | null {
  const open = raw.indexOf("(");
  const close = raw.lastIndexOf(")");
  if (open <= 0 || close <= open) return null;
  const pid = Number(raw.slice(0, open).trim());
  const comm = raw.slice(open + 1, close);
  const tail = raw.slice(close + 1).trim().split(/\s+/);
  // tail[0] is process state (e.g. 'S', 'R'), tail[1] is ppid
  const ppid = Number(tail[1]);
  if (!Number.isInteger(pid) || pid <= 0 || !comm || !Number.isInteger(ppid) || ppid < 0) return null;
  return { pid, comm, ppid };
}

const MAX_ANCESTRY_DEPTH = 64;

export interface ClassifyUnreadableCwdInput {
  readonly pid: number;
  readonly errorCode: string | undefined;
  readonly currentUid: number;
  readonly openrigRootPids: ReadonlySet<number>;
  readNode(pid: number): ProcessAncestryNode | null;
}

/** Fail-closed classification for a same-UID process whose cwd could not be read. */
export function classifyUnreadableCwdProcess(input: ClassifyUnreadableCwdInput): UnreadableCwdVerdict {
  if (input.errorCode !== "EACCES") {
    return { kind: "unclassified", reason: `error code ${input.errorCode ?? "unknown"} is not EACCES` };
  }
  const visited = new Set<number>();
  let curPid = input.pid;
  let leafCommand: string | null = null;

  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH; depth++) {
    if (visited.has(curPid)) {
      return { kind: "unclassified", reason: `cyclic process ancestry at pid ${curPid}` };
    }
    visited.add(curPid);

    if (input.openrigRootPids.has(curPid)) {
      return { kind: "unclassified", reason: `pid ${curPid} is in OpenRig seat/daemon root registry` };
    }

    const node = input.readNode(curPid);
    if (!node) {
      return { kind: "unclassified", reason: `ancestry unreadable at pid ${curPid}` };
    }
    if (leafCommand === null) leafCommand = node.command;

    if (node.uid === input.currentUid && !KNOWN_NON_SEAT_SYSTEM_COMMANDS.has(node.command)) {
      return { kind: "unclassified", reason: `same-uid ancestor ${node.pid} (${node.command}) is not a known non-seat system daemon` };
    }

    if (node.pid === 1) {
      return { kind: "unrelated_system_process", reason: `pid ${input.pid} (${leafCommand}) has unbroken non-OpenRig system-daemon ancestry to pid 1` };
    }
    if (node.ppid <= 0) {
      return { kind: "unclassified", reason: `ancestry ended at pid ${node.pid} without reaching pid 1` };
    }
    curPid = node.ppid;
  }

  return { kind: "unclassified", reason: `ancestry exceeded depth ${MAX_ANCESTRY_DEPTH}` };
}

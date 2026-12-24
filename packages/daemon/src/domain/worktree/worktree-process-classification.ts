// workspaces-c29b, workspaces-zuo4: pure domain rule classifying a same-UID process whose cwd could not be read
// (Linux `/proc/<pid>/cwd` EACCES or macOS `lsof` omitting the cwd for a process still listed by `ps`).
//
// Why this happens:
//   - On Linux: privilege-dropping OS login/session/keyring daemons (e.g. `sshd` forked by root `sshd`, `systemd --user`,
//     `(sd-pam)`, `ssh-agent` under `gnome-keyring-d`) clear `PR_SET_DUMPABLE`, so the kernel returns EACCES on `/proc/<pid>/cwd`.
//   - On macOS (measured on stu 2026-12-06T22:16:09Z, handoffs/workspaces-zuo4-stu-capture.md): exited zombie processes
//     (`ps` state `Z`, `comm` `<defunct>`) remain in `ps -U <uid>` until reaped, while the kernel has already released their
//     cwd and descriptors so `lsof` omits them. Unrelated OS system daemons may also omit cwds while carrying an unbroken
//     chain to PID 1 (`/sbin/launchd`).
//
// Fail-closed invariant: a process is classified ONLY when ALL of the following hold:
//   1. The read failure's cause is strictly `permission_denied` (Linux EACCES) or `no_cwd_reported` (macOS `lsof`), as the
//      adapters map it — never EIO, EPERM, timeout, or unknown (`unrecognised`).
//   2. `pid` itself is NOT in `openrigRootPids` (the daemon PID and registered seat root PIDs).
//   3. Either:
//      a) (`no_cwd_reported` only) the target row in the `ps` snapshot has matching `pid` and `currentUid` and kernel zombie state
//         (`isZombieProcessState(state)` matching `/^Z[+<>ELNSWsX]*$/`; never trusting `comm === "<defunct>"` alone), OR
//      b) Its ancestry forms an unbroken, cycle-free chain all the way to PID 1 (`pid` -> `ppid` -> ... -> `1`), no PID in the
//         chain is in `openrigRootPids`, and every same-UID process in the chain is in `KNOWN_NON_SEAT_SYSTEM_COMMANDS`.
// Anything else — an OpenRig seat or child (when live), a process under tmux/zsh/bash/Python/node/a runner, a live process
// spoofing `<defunct>`, broken/unreadable ancestry, or a cycle — returns `unclassified` (fail closed).

/** Closed set of OS login/session/keyring daemons that never run as OpenRig seats. */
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
  /** Optional kernel process state from BSD `ps -o state=` (e.g. `Z`, `Ss`, `S+`). */
  readonly state?: string;
}

export type UnreadableCwdVerdict =
  | { readonly kind: "unrelated_system_process"; readonly reason: string }
  | { readonly kind: "exited_zombie_process"; readonly reason: string }
  | { readonly kind: "exited_process"; readonly reason: string }
  | { readonly kind: "own_probe_process"; readonly reason: string }
  | { readonly kind: "unclassified"; readonly reason: string };

/** Kernel zombie state in BSD `ps -o state=`: primary state char is strictly `Z`, followed only by valid BSD state modifiers. */
const ZOMBIE_STATE_RE = /^Z[+<>AELNSVWsX]*$/;

/** Closed set of probe executables spawned by OpenRig's darwin cwd adapter (`darwin-lsof-cwds.ts`). */
const OWN_PROBE_COMMANDS: ReadonlySet<string> = new Set(["lsof", "ps"]);

export function isZombieProcessState(state: string | undefined): boolean {
  return typeof state === "string" && ZOMBIE_STATE_RE.test(state);
}

/** Pure POSIX basename without importing node:path (keeps the domain core I/O-free). */
function posixBasename(rawComm: string): string {
  let end = rawComm.length;
  while (end > 1 && rawComm[end - 1] === "/") end -= 1;
  const trimmed = rawComm.slice(0, end);
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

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

/** When a process started, as the exact clock-tick text of its `/proc/<pid>/stat` line (field 22), or null. Together with the pid and the boot it
 *  names one process and no later one. */
export function linuxProcStartTicks(raw: string): string | null {
  const ticks = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : null;
}

/** Parse `ps -A -ww -o pid=,ppid=,uid=,state=,comm=` output strictly (macOS/BSD).
 *  `comm=` is last because macOS executable paths may contain spaces (e.g. `Herdr Core.app`, `iOS 27.2.simruntime`).
 *  An unrelated exiting/kernel row with empty `comm=` parses with `command: ""` (never poisoning the whole table;
 *  non-zombie targets with empty `command` still fail closed). Any malformed line, duplicate PID, or empty table fails closed. */
export function parsePsProcessTable(stdout: string): { ok: true; nodes: Map<number, ProcessAncestryNode> } | { ok: false; reason: string } {
  const nodes: Map<number, ProcessAncestryNode> = new Map();
  const lines = stdout.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return { ok: false, reason: "ps process table is empty" };
  for (const [i, line] of lines.entries()) {
    const m = /^\s*(\d+)\s+(\d+)\s+(0|-?[1-9]\d*)\s+(\S+)(?:\s+(.*?))?\s*$/.exec(line);
    const state = m?.[4];
    if (!m || !state) return { ok: false, reason: `ps process table line ${String(i + 1)} is malformed` };
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const uid = Number(m[3]);
    const rawComm = (m[5] ?? "").trim();
    const command = rawComm ? posixBasename(rawComm) : "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isSafeInteger(uid)) {
      return { ok: false, reason: `ps process table line ${String(i + 1)} has invalid fields` };
    }
    if (nodes.has(pid)) return { ok: false, reason: `ps process table line ${String(i + 1)}: pid ${String(pid)} listed twice` };
    nodes.set(pid, { pid, ppid, uid, state, command });
  }
  return { ok: true, nodes };
}

const MAX_ANCESTRY_DEPTH = 64;

/** Why a same-UID process's cwd could not be read, in the domain's words (workspaces-ca02.6): the adapters map the platform's
 *  answer once. `permission_denied`: the cwd link refused this user (Linux EACCES). `no_cwd_reported`: `lsof` listed the process
 *  with no cwd (darwin). `unrecognised`: anything else, which is never classified (fail closed). */
export type UnreadableCwdCause =
  | { readonly kind: "permission_denied" }
  | { readonly kind: "no_cwd_reported" }
  | { readonly kind: "unrecognised"; readonly detail: string };

export interface ClassifyUnreadableCwdInput {
  readonly pid: number;
  readonly cause: UnreadableCwdCause;
  readonly currentUid: number;
  readonly openrigRootPids: ReadonlySet<number>;
  /** PIDs of live `lsof`/`ps` probe children spawned by OpenRig's darwin cwd adapter (`no_cwd_reported` only). */
  readonly ownProbePids?: ReadonlySet<number>;
  /** True only when the `ps -A` snapshot parsed cleanly and proved at least one process of `currentUid` is present (`no_cwd_reported` only). */
  readonly snapshotProvesUidPresent?: boolean;
  readNode(pid: number): ProcessAncestryNode | null;
}

/** Fail-closed classification for a same-UID process whose cwd could not be read. */
export function classifyUnreadableCwdProcess(input: ClassifyUnreadableCwdInput): UnreadableCwdVerdict {
  if (!Number.isSafeInteger(input.currentUid) || input.currentUid < 0) {
    return { kind: "unclassified", reason: `invalid currentUid ${String(input.currentUid)}` };
  }
  if (input.cause.kind === "unrecognised") {
    return { kind: "unclassified", reason: `the cwd read failed with ${input.cause.detail}, which is neither a permission denial nor a missing cwd` };
  }
  if (input.openrigRootPids.has(input.pid)) {
    return { kind: "unclassified", reason: `pid ${String(input.pid)} is in OpenRig seat/daemon root registry` };
  }
  if (input.cause.kind === "no_cwd_reported") {
    const target = input.readNode(input.pid);
    if (input.snapshotProvesUidPresent === true && target === null) {
      return { kind: "exited_process", reason: `pid ${String(input.pid)} is no longer present in ps snapshot` };
    }
    if (target?.pid === input.pid && target.uid === input.currentUid && typeof target.state === "string" && isZombieProcessState(target.state)) {
      return { kind: "exited_zombie_process", reason: `pid ${String(input.pid)} (${target.command || "<empty>"}) is an exited zombie (state ${target.state}) with no cwd` };
    }
    if (
      input.ownProbePids?.has(input.pid)
      && target?.pid === input.pid
      && target.uid === input.currentUid
      && OWN_PROBE_COMMANDS.has(target.command)
    ) {
      return { kind: "own_probe_process", reason: `pid ${String(input.pid)} (${target.command}) is an active OpenRig sweep probe child` };
    }
  }
  const visited: Set<number> = new Set();
  let curPid = input.pid;
  let leafCommand: string | null = null;

  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH; depth++) {
    if (visited.has(curPid)) {
      return { kind: "unclassified", reason: `cyclic process ancestry at pid ${String(curPid)}` };
    }
    visited.add(curPid);

    if (input.openrigRootPids.has(curPid)) {
      return { kind: "unclassified", reason: `pid ${String(curPid)} is in OpenRig seat/daemon root registry` };
    }

    const node = input.readNode(curPid);
    if (node?.pid !== curPid) {
      return { kind: "unclassified", reason: `ancestry unreadable at pid ${String(curPid)}` };
    }
    leafCommand ??= node.command;

    if (node.uid === input.currentUid && !KNOWN_NON_SEAT_SYSTEM_COMMANDS.has(node.command)) {
      return { kind: "unclassified", reason: `same-uid ancestor ${String(node.pid)} (${node.command}) is not a known non-seat system daemon` };
    }

    if (node.pid === 1) {
      return { kind: "unrelated_system_process", reason: `pid ${String(input.pid)} (${leafCommand}) has unbroken non-OpenRig system-daemon ancestry to pid 1` };
    }
    if (node.ppid <= 0) {
      return { kind: "unclassified", reason: `ancestry ended at pid ${String(node.pid)} without reaching pid 1` };
    }
    curPid = node.ppid;
  }

  return { kind: "unclassified", reason: `ancestry exceeded depth ${String(MAX_ANCESTRY_DEPTH)}` };
}

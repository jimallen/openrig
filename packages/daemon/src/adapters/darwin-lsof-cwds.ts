// workspaces-o2ic.3: the macOS adapter of the worktree sweep's process-cwd port (ProcessCwds in domain/worktree-sweep.ts). It answers the same
// question as the Linux adapter (linux-proc-cwds.ts): which directories are this user's processes working in? macOS has no /proc, so it asks
// lsof, which reads cwds through libproc and prints them as fields (`-F`): `p<pid>` starts a process, `n<path>` is the cwd's name.
//
// lsof's answer is not proof of completeness. Measured on stu (handoffs/o2ic3-stu-lsof-measurement.md, 2026-11-28): a clean exit with empty
// stderr once left out two live processes of this uid. So the adapter lists this uid's pids with ps before and after the lsof run, and every pid
// in both listings must have a cwd: those lsof left out are asked for once more, by pid, in one batch; one still alive and still without a cwd
// makes the answer a named failure, never a smaller table. The sweep core then reports every would-be-idle tree UNREADABLE, as it does for any
// unread fact.
//
// It runs lsof and ps from the system directories (SYSTEM_PATH, never the daemon's own PATH, which on stu may lack /usr/sbin), with LC_ALL=C. It
// reads names only, never a descriptor's contents; it terminates only its own timed-out probes, never surveyed processes.
import { execFile } from "node:child_process";
import type { ProcessCwds, WorktreeProcess } from "../domain/worktree-sweep.js";
import { classifyUnreadableCwdProcess, parsePsProcessTable } from "../domain/worktree/worktree-process-classification.js";
import { processDetails } from "./worktree-process-details.js";

/** Where macOS keeps lsof (/usr/sbin) and ps (/bin). */
export const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

/** One finished command: its exit status (null when it was killed or never started), its output, and why it failed to start or run. */
export interface CommandRun {
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export interface LsofCwdsIo {
  platform: NodeJS.Platform;
  uid: number;
  run(command: "lsof" | "ps", args: readonly string[]): Promise<CommandRun>;
  openrigRootPids?(): Promise<ReadonlySet<number>> | ReadonlySet<number>;
  /** PIDs of live `lsof`/`ps` probe children currently spawned by OpenRig's darwin cwd adapter. */
  ownProbePids?(): ReadonlySet<number>;
  details?: typeof processDetails | undefined;
}

/** Active child PIDs currently running via `systemCommandRunner` across all darwin cwd probes in this daemon. */
const activeDarwinProbePids: Set<number> = new Set();

/** The output cap of one command: a cut-off listing could omit the very process standing in a worktree, so hitting it is a failure. */
export const MAX_OUTPUT_BYTES: number = 64 * 1024 * 1024;

/** Bounded timeout for full-user macOS lsof/ps sweep probes (workspaces-zuo4: full-user lsof scans 2,000+ processes and exceeded 3s under load 84 on stu). */
export const COMMAND_TIMEOUT_MS = 15_000;

/** Runs lsof or ps by name from `searchPath`. Each command is its own literal call, so no computed program is ever started. */
export function systemCommandRunner(
  searchPath: string = SYSTEM_PATH,
  timeoutMs: number = COMMAND_TIMEOUT_MS,
  trackedProbePids: Set<number> = activeDarwinProbePids,
): LsofCwdsIo["run"] {
  return (command, args) =>
    new Promise((resolve) => {
      const options = { env: { PATH: searchPath, LC_ALL: "C" }, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" as const, timeout: timeoutMs, killSignal: "SIGKILL" as const };
      const tracked: { pid: number | undefined } = { pid: undefined };
      const done = (err: Error | null, stdout: string, stderr: string): void => {
        if (typeof tracked.pid === "number" && tracked.pid > 0) trackedProbePids.delete(tracked.pid);
        if (!err) { resolve({ code: 0, stdout, stderr, error: null }); return; }
        if ((err as Error & { killed?: boolean }).killed) { resolve({ code: null, stdout, stderr, error: "inspection-timeout" }); return; }
        const code = (err as Error & { code?: unknown }).code;
        if (typeof code === "number") { resolve({ code, stdout, stderr, error: null }); return; }
        resolve({ code: null, stdout, stderr, error: typeof code === "string" ? `${code}: ${err.message}` : err.message });
      };
      const child = command === "lsof" ? execFile("lsof", [...args], options, done) : execFile("ps", [...args], options, done);
      tracked.pid = child.pid;
      if (typeof tracked.pid === "number" && tracked.pid > 0) trackedProbePids.add(tracked.pid);
    });
}

export const nodeLsofCwdsIo = (openrigRootPids?: LsofCwdsIo["openrigRootPids"]): LsofCwdsIo => ({
  platform: process.platform,
  uid: typeof process.getuid === "function" ? process.getuid() : -1,
  run: systemCommandRunner(),
  openrigRootPids: openrigRootPids ?? (() => new Set([process.pid])),
  ownProbePids: () => new Set(activeDarwinProbePids),
  details: () => processDetails({ trackedProbePids: activeDarwinProbePids }),
});

/** One process's cwd as lsof printed it. */
export interface LsofCwdRecord {
  pid: string;
  cwd: string;
}

/**
 * The cwd records of `lsof -F` output, or why it is not lsof field output. A line is one field: its first character names it. `p` starts a
 * process; `n` is the name of its selected descriptor (the cwd, with `-d cwd`); `c`, `f` and the other field letters are read past. A process
 * with no absolute `n` has no cwd here. Anything else (a line that does not start with a field letter, a field before any `p`, a pid that is not
 * a number, a repeated pid) is not trusted: the whole output is refused.
 */
export function parseLsofCwds(stdout: string): { ok: true; records: LsofCwdRecord[] } | { ok: false; reason: string } {
  const records: LsofCwdRecord[] = [];
  const seen: Set<string> = new Set();
  let pid: string | null = null;
  let cwd: string | null = null;
  const close = (): void => {
    if (pid !== null && cwd !== null) records.push({ pid, cwd });
  };
  const lines = stdout.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const [i, line] of lines.entries()) {
    const field = line[0];
    if (field === undefined || !/[a-zA-Z]/.test(field)) return { ok: false, reason: `lsof output line ${String(i + 1)} is not an lsof field` };
    const value = line.slice(1);
    if (field === "p") {
      if (!/^\d+$/.test(value)) return { ok: false, reason: `lsof output line ${String(i + 1)}: pid "${value}" is not a number` };
      if (seen.has(value)) return { ok: false, reason: `lsof output line ${String(i + 1)}: pid ${value} listed twice` };
      close();
      seen.add(value);
      pid = value;
      cwd = null;
    } else if (pid === null) {
      return { ok: false, reason: `lsof output line ${String(i + 1)} comes before any process` };
    } else if (field === "n" && value.startsWith("/") && cwd === null) {
      cwd = value;
    }
  }
  close();
  return { ok: true, records };
}

/** lsof's exit 1 means it could not inspect some processes and printed the rest; the completeness check decides whether that cost anything. */
const lsofExitOk = (run: CommandRun): boolean => run.error === null && (run.code === 0 || run.code === 1);

const failure = (what: string, run: CommandRun): string =>
  run.error !== null ? `${what} could not run (${run.error})` : `${what} exited ${String(run.code)}${run.stderr.trim() ? `: ${run.stderr.trim().slice(0, 200)}` : ""}`;

/** This uid's pids, by ps. */
async function ownPids(io: LsofCwdsIo): Promise<{ ok: true; pids: Set<string> } | { ok: false; reason: string }> {
  const run = await io.run("ps", ["-U", String(io.uid), "-o", "pid="]);
  if (run.error !== null || run.code !== 0) return { ok: false, reason: failure("ps", run) };
  const pids = run.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (pids.some((p) => !/^\d+$/.test(p))) return { ok: false, reason: "ps printed a line that is not a pid" };
  if (pids.length === 0) return { ok: false, reason: "ps listed no process of this uid" };
  return { ok: true, pids: new Set(pids) };
}

async function lsofCwds(io: LsofCwdsIo, select: readonly string[]): Promise<{ ok: true; records: LsofCwdRecord[] } | { ok: false; reason: string }> {
  const run = await io.run("lsof", ["-a", ...select, "-d", "cwd", "-Fpn"]);
  if (!lsofExitOk(run)) return { ok: false, reason: failure("lsof", run) };
  const parsed = parseLsofCwds(run.stdout);
  return parsed.ok ? parsed : { ok: false, reason: parsed.reason };
}

/** At most this many pids go in one `lsof -p` retry (a list that long is itself a sign something is wrong). */
export const RETRY_PIDS_MAX = 200;

export function darwinLsofCwds(io: LsofCwdsIo = nodeLsofCwdsIo()): () => Promise<ProcessCwds> {
  let tail: Promise<void> = Promise.resolve();
  const runOnce = async (): Promise<ProcessCwds> => {
    if (io.platform !== "darwin") return { ok: false, reason: `process cwds are read with lsof on macOS only; ${io.platform} is unsupported` };
    if (!Number.isSafeInteger(io.uid) || io.uid < 0) return { ok: false, reason: `invalid current uid ${String(io.uid)}` };
    const seenProbePids: Set<number> = new Set();
    const sampleOwnProbes = (): void => {
      const current = io.ownProbePids?.();
      if (current) for (const pid of current) seenProbePids.add(pid);
    };
    sampleOwnProbes();
    const before = await ownPids(io);
    if (!before.ok) return { ok: false, reason: before.reason };
    sampleOwnProbes();
    const first = await lsofCwds(io, ["-u", String(io.uid)]);
    if (!first.ok) return { ok: false, reason: first.reason };
    sampleOwnProbes();
    const after = await ownPids(io);
    if (!after.ok) return { ok: false, reason: after.reason };

    const cwds = new Map(first.records.map((r) => [r.pid, r.cwd]));
    let missing = [...before.pids].filter((pid) => after.pids.has(pid) && !cwds.has(pid));
    if (missing.length > RETRY_PIDS_MAX) return { ok: false, reason: `lsof gave no cwd for ${String(missing.length)} running processes of this uid` };
    if (missing.length > 0) {
      const retry = await lsofCwds(io, ["-p", missing.join(",")]);
      if (!retry.ok) return { ok: false, reason: retry.reason };
      for (const r of retry.records) if (missing.includes(r.pid)) cwds.set(r.pid, r.cwd);
      const still = await ownPids(io);
      if (!still.ok) return { ok: false, reason: still.reason };
      missing = missing.filter((pid) => still.pids.has(pid) && !cwds.has(pid));
      if (missing.length > 0) {
        sampleOwnProbes();
        const filtered = await filterUnclassifiedMissingPids(io, missing, seenProbePids);
        if (filtered.unclassified.length > 0) {
          const base = `lsof gave no cwd for ${String(filtered.unclassified.length)} running process(es) of this uid (pid ${filtered.unclassified.slice(0, 5).join(", ")}${filtered.unclassified.length > 5 ? ", ..." : ""})`;
          return { ok: false, reason: filtered.detail ? `${base}: ${filtered.detail}` : base };
        }
      }
    }
    if (!io.details) return { ok: true, cwds: [...cwds.values()] };
    // workspaces-zuo4: display details are optional metadata; a details() failure must keep the
    // verified cwd table and mark only the detail fields unknown (never discard verified cwds).
    let details: Map<number, Omit<WorktreeProcess, "cwd">>;
    try {
      details = await io.details();
    } catch {
      details = new Map();
    }
    const processes = [...cwds].flatMap(([pid, cwd]) => {
      const detail = details.get(Number(pid)) ?? { pid: Number(pid), ppid: -1, startedAt: "unavailable", command: "unavailable" };
      return [{ ...detail, cwd }];
    });
    return { ok: true, cwds: [...cwds.values()], processes };
  };
  return () => {
    const result = tail.then(runOnce, runOnce);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

/** Fail-closed classification of still-missing darwin PIDs using read-only `ps` metadata and the shared c29b/zuo4 domain rule. */
async function filterUnclassifiedMissingPids(
  io: LsofCwdsIo,
  missing: readonly string[],
  seenProbePids: ReadonlySet<number>,
): Promise<{ unclassified: string[]; detail: string | null }> {
  let rootPids: ReadonlySet<number>;
  try {
    rootPids = io.openrigRootPids ? await io.openrigRootPids() : new Set<number>();
  } catch {
    return { unclassified: [...missing], detail: "openrigRootPids lookup failed" };
  }
  const snapshot = await io.run("ps", ["-A", "-ww", "-o", "pid=,ppid=,uid=,state=,comm="]);
  if (snapshot.error !== null || snapshot.code !== 0) {
    return { unclassified: [...missing], detail: failure("ps snapshot", snapshot) };
  }
  const parsed = parsePsProcessTable(snapshot.stdout);
  if (!parsed.ok) {
    return { unclassified: [...missing], detail: `ps snapshot: ${parsed.reason}` };
  }
  const probePids: Set<number> = new Set(seenProbePids);
  const currentProbes = io.ownProbePids?.();
  if (currentProbes) for (const pid of currentProbes) probePids.add(pid);
  const snapshotProvesUidPresent = [...parsed.nodes.values()].some((node) => node.uid === io.uid);
  const unclassified: string[] = [];
  const diagnostics: string[] = [];
  for (const pid of missing) {
    const numPid = Number(pid);
    const verdict = classifyUnreadableCwdProcess({
      pid: numPid,
      cause: { kind: "no_cwd_reported" },
      currentUid: io.uid,
      openrigRootPids: rootPids,
      ownProbePids: probePids,
      snapshotProvesUidPresent,
      readNode: (p) => parsed.nodes.get(p) ?? null,
    });
    if (
      verdict.kind === "exited_process"
      || verdict.kind === "exited_zombie_process"
      || verdict.kind === "own_probe_process"
      || verdict.kind === "unrelated_system_process"
    ) {
      continue;
    }
    unclassified.push(pid);
    if (diagnostics.length < 3) {
      const node = parsed.nodes.get(numPid);
      diagnostics.push(
        node
          ? `pid ${pid} [state=${node.state ?? "?"} comm=${node.command || "<empty>"}]: ${verdict.reason}`
          : `pid ${pid}: ${verdict.reason}`,
      );
    }
  }
  return { unclassified, detail: diagnostics.length > 0 ? diagnostics.join("; ") : null };
}

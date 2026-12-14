import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import type { RelaunchCheckPort, SeatLeaseObservation } from "../domain/relaunch-checks.js";
import { ChildProcessTimeoutError } from "../domain/child-process-timeout-error.js";

/** Default upper bound for the `ps -o lstart=` lease probe (workspaces-6rya); it runs off the event loop (workspaces-ckoha). */
export const LEASE_PS_TIMEOUT_MS = 3_000;

/** A lease as registered by `rig seat lease`: the seat's own work holding something others wait on (a UI test host, say). */
export interface SeatLease {
  holder: string; pid: number; reason?: string; registeredAt: string;
  /** When the holder process started, as the OS reports it; with the pid it names that one process (a reused pid has another). */
  holderStartedAt?: string;
}

/** A holder names the lease's file: letters, digits, dot, dash, underscore; it starts with a letter or digit. */
const HOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface LeaseRefusal { ok: false; code: "invalid_lease_holder" | "invalid_lease_pid"; message: string }

/** What the store needs to know about a process. */
export interface LeaseProcessProbe {
  /** Whether any process has this pid: signal 0 checks without sending. EPERM means it exists under another user. */
  exists(pid: number): boolean;
  /** When the process with this pid started, as the OS reports it; null when it cannot be read. Rejects with ChildProcessTimeoutError
   *  when the read does not finish within its bound (fail closed). */
  startedAt(pid: number): Promise<string | null>;
}

export function createOsLeaseProcessProbe(timeoutMs: number = LEASE_PS_TIMEOUT_MS): LeaseProcessProbe {
  const boundMs = Math.max(1, Math.trunc(timeoutMs));
  return {
    exists(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    startedAt(pid) {
      // lstart in the C locale, as listNativeProcesses reads it (Linux and macOS). Asynchronous: a ps that is slow (a loaded host) or hung
      // waits off the event loop, so the daemon goes on answering (workspaces-ckoha). The bound and SIGKILL are as before.
      return new Promise((resolve, reject) => {
        execFile("ps", ["-o", "lstart=", "-p", String(pid)], {
          encoding: "utf8",
          env: { ...process.env, LC_ALL: "C" },
          timeout: boundMs,
          killSignal: "SIGKILL",
        }, (error, stdout) => {
          if (error) {
            if (error.killed) reject(new ChildProcessTimeoutError("ps", boundMs));
            else resolve(null);
            return;
          }
          const out = stdout.trim();
          resolve(out === "" ? null : out);
        });
      });
    },
  };
}

export const osLeaseProcessProbe: LeaseProcessProbe = createOsLeaseProcessProbe();

/**
 * workspaces-o9o.8: seat leases on disk, one JSON file per holder under <root>/<seat>/ (root: $OPENRIG_HOME/state/seat-leases). A lease
 * counts while its holder process is alive; a dead one is stale and reported, never counted. Writes are atomic (temp file, then rename).
 */
export class SeatLeaseStore {
  private readonly root: string;
  private readonly probe: LeaseProcessProbe;
  constructor(root: string, probe: LeaseProcessProbe = osLeaseProcessProbe) {
    this.root = root;
    this.probe = probe;
  }

  private seatDir(seat: string): string {
    return nodePath.join(this.root, encodeURIComponent(seat));
  }

  async acquire(seat: string, lease: { holder: string; pid: number; reason?: string }, now: Date = new Date()): Promise<{ ok: true; lease: SeatLease } | LeaseRefusal> {
    if (!HOLDER.test(lease.holder)) {
      return { ok: false, code: "invalid_lease_holder", message: `A lease holder is 1-64 letters, digits, dots, dashes or underscores, starting with a letter or digit (got "${lease.holder}").` };
    }
    if (!Number.isInteger(lease.pid) || lease.pid <= 1) {
      return { ok: false, code: "invalid_lease_pid", message: `A lease names the pid of the process that holds it, a whole number above 1 (got ${String(lease.pid)}).` };
    }
    const holderStartedAt = await this.probe.startedAt(lease.pid);
    const record: SeatLease = {
      holder: lease.holder, pid: lease.pid, ...(lease.reason ? { reason: lease.reason } : {}), registeredAt: now.toISOString(),
      ...(holderStartedAt ? { holderStartedAt } : {}),
    };
    const dir = this.seatDir(seat);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = nodePath.join(dir, `${lease.holder}.json`);
    const temp = `${file}.${String(process.pid)}.tmp`;
    writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    renameSync(temp, file);
    return { ok: true, lease: record };
  }

  /** True when the holder's lease was there and is now gone. */
  release(seat: string, holder: string): boolean {
    if (!HOLDER.test(holder)) return false;
    const file = nodePath.join(this.seatDir(seat), `${holder}.json`);
    try {
      statSync(file);
    } catch {
      return false;
    }
    rmSync(file, { force: true });
    return true;
  }

  /** Alive only when the pid is in use by the same process that registered the lease (o9o.8 finding 3). */
  private async liveness(record: Partial<SeatLease> & { pid: number }): Promise<"alive" | "gone" | "unknown"> {
    if (!this.probe.exists(record.pid)) return "gone";
    const now = await this.probe.startedAt(record.pid);
    if (!record.holderStartedAt || now === null) return "unknown";
    return now === record.holderStartedAt ? "alive" : "gone";
  }

  /** The seat's leases, each with whether its holder is alive. A seat with no folder has none. Rejects when the folder cannot be read, or
   *  when a holder's start time cannot be read within the probe's bound. */
  async leases(seat: string): Promise<SeatLeaseObservation[]> {
    const dir = this.seatDir(seat);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const found: SeatLeaseObservation[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = JSON.parse(readFileSync(nodePath.join(dir, name), "utf8")) as Partial<SeatLease>;
      if (typeof record.holder !== "string" || typeof record.pid !== "number") throw new Error(`lease file ${name} is not a lease`);
      found.push({ holder: record.holder, pid: record.pid, ...(record.reason ? { reason: record.reason } : {}), liveness: await this.liveness({ ...record, pid: record.pid }) });
    }
    return found;
  }
}

/** The node filesystem behind the relaunch checks' port. */
export function nodeRelaunchChecks(leases: SeatLeaseStore): RelaunchCheckPort {
  return {
    leases: (seat) => leases.leases(seat),
    folderFiles: (dir) => readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => ({ name: entry.name, modifiedAt: statSync(nodePath.join(dir, entry.name)).mtime.toISOString() })),
  };
}

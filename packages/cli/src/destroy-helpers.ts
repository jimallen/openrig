import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, parse, resolve } from "node:path";
import { sqlite } from "./sqlite-binding.js";
import { HcClient, HcError, SEAT_LABEL, hcTerminalName, resolveHcSocket } from "@openrig/daemon/hc";
import { listManagedSessionNames, type ManagedAttachmentType } from "@openrig/daemon/managed-sessions";
import { createDatabaseOwnershipClaim, databaseOwnershipRoot, type DatabaseOwnership } from "@openrig/daemon/database-ownership";
// The shared OS-order resolver (workspaces-ijg2): the judge reads each target as the OS walks it, the same reading every
// other configured judge-then-act site uses, so there is no second copy of the walk here (workspaces-68co).
import { osResolvedPath } from "@openrig/daemon/os-resolved-path";
import { isOwnHostUrl } from "./own-daemon-endpoint.js";
import { GuidedHealthRefusalError } from "./daemon-refusal.js";

export const DESTROY_CONFIRM_TOKEN = "destroy-openrig-state";

export type DestroyScope = "state" | "all";

export interface DestroyRuntimeConfig {
  stateRoot: string;
  dbPath: string;
  transcriptsPath: string;
  daemonHost: string;
  daemonPort: number;
  /** workspaces-o9o.181: set when this OPENRIG_HOME names no daemon of its own (the one resolver, home-daemon-address.ts):
   *  destroy then probes and signals no listener at all, so it can never reach the default port's daemon. */
  noDaemon?: string;
}

export interface DestroyTarget {
  path: string;
  kind: "state_root" | "db_file" | "db_shm" | "db_wal" | "transcripts_dir";
  backupPath?: string;
}

export interface DestroyPlan {
  scope: DestroyScope;
  backup: boolean;
  stateRoot: string;
  /** workspaces-s4jl: the configured database, inside the state root or not. Its owner is checked before anything is moved or removed. */
  dbPath: string;
  daemonHost: string;
  daemonPort: number;
  /** workspaces-o9o.181: set when this OPENRIG_HOME names no daemon of its own (the one resolver, home-daemon-address.ts):
   *  destroy then probes and signals no listener at all, so it can never reach the default port's daemon. */
  noDaemon?: string;
  managedTmuxSessions: string[];
  /** Canonical seat names whose binding is `hc` (or that have no binding at all), each killed by terminal. */
  managedHcSeats: string[];
  /** One entry per list that could not be read from a database that is there ("hc seats", "tmux-bound seats"). A full destroy with
   *  any stops before it touches anything: without the list, deleting the state would delete the only record of which terminals were ours. */
  seatEnumerationFailures: string[];
  targets: DestroyTarget[];
  warnings: string[];
}

export interface DestroyResult {
  scope: DestroyScope;
  backup: boolean;
  stateRoot: string;
  backupPaths: string[];
  daemonStopped: boolean;
  portCleared: boolean;
  stateRecreated: boolean;
  tmuxKilled: number;
  tmuxMissing: number;
  /** Seats still bound to tmux (a binding from before the hc cutover). This build runs no tmux, so it cannot end them: they are
   *  named, and state is left untouched while any, as for `hcUnconfirmed`. Always empty when a caller supplies `killTmuxSession`. */
  tmuxUnended: string[];
  hcKilled: number;
  hcMissing: number;
  /** Seats whose terminal was named by a different seat's label: left untouched. */
  hcRefused: string[];
  /** Seats whose fate is unknown (core unreachable, no reply, kill not observed). State is left untouched while any. */
  hcUnconfirmed: string[];
  /** Copied from the plan: a full destroy that could not list its seats did nothing at all (daemon, seats and state untouched). */
  seatEnumerationFailures: string[];
  /** workspaces-s4jl: why the database was left in place because another process owns or holds it, or null. State is untouched when set. */
  databaseRefused: string | null;
  /** workspaces-ob79.7: guided refusal from the listener health probe; nothing was signalled or removed. */
  listenerRefusal?: { message: string; body: unknown };
  warnings: string[];
}

/** workspaces-s4jl: the processes that hold files open, or why that could not be read. */
export type OpenFileHolders = { kind: "found"; pids: number[] } | { kind: "unavailable"; reason: string };

export interface ListenerInspection {
  kind: "openrig" | "other_http" | "unreachable" | "refused";
  healthy?: boolean;
  detail?: string;
  refusal?: { message: string; body: unknown };
}

export interface DestroyDeps {
  /** workspaces-o9o.181: stops the planned daemon at exactly this endpoint (never OPENRIG_URL). Called only when a daemon is
   *  planned; a plan with no daemon runs no stop step at all. */
  stopDaemon: (endpoint: { host: string; port: number }) => Promise<void>;
  inspectListener: (host: string, port: number) => Promise<ListenerInspection>;
  findListeningPid: (port: number) => number | null;
  killProcess: (pid: number) => void;
  exists: (path: string) => boolean;
  renamePath: (from: string, to: string) => void;
  removePath: (path: string) => void;
  mkdirp: (path: string) => void;
  listManagedTmuxSessions: (dbPath: string) => string[];
  /** No production caller supplies one: this build runs no tmux (hc cutover), and a seat still bound to tmux is reported, not killed. */
  killTmuxSession?: (sessionName: string) => boolean;
  listManagedHcSeats: (dbPath: string) => string[];
  killHcSeat: (seat: string) => Promise<HcSeatOutcome>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** The account's home directory, which no target may be or contain (workspaces-42t). Defaults to os.homedir(). */
  homeDir?: () => string;
  /** workspaces-s4jl: claim the database's ownership lock without waiting: the daemon's own lock, which every daemon of this version holds
   *  for its life. Anything but `owned` leaves the database in place. */
  claimDatabase: (dbPath: string) => DatabaseOwnership;
  /** workspaces-s4jl: the processes holding these files open (lsof). A second check, for a daemon from before the lock: a holder it names
   *  leaves the database in place, but an empty or unavailable answer never permits on its own. */
  findOpenFileHolders: (paths: string[], scope?: "files" | "tree") => OpenFileHolders;
}

/**
 * workspaces-42t: why a destroy target must never be deleted or moved, or null. `rig destroy` removes its targets recursively, and they
 * come from configuration (OPENRIG_HOME, the database and transcripts settings): one that names the filesystem root, the home
 * directory or an ancestor of it would take the account's files with it.
 */
function judgeDestroyTarget(targetPath: string, home: string): { reason: string | null; physical: string | null } {
  try {
    const lexical = osResolvedPath(resolve(targetPath));
    const physical = osResolvedPath(targetPath);
    const homes = new Set([osResolvedPath(resolve(home)), osResolvedPath(home)]);
    const difference = lexical === physical ? "" : ` (lexical: ${lexical}; OS-resolved: ${physical})`;
    for (const target of new Set([lexical, physical])) {
      if (target === parse(target).root || dirname(target) === target) return { reason: `it is the filesystem root${difference}`, physical };
      for (const h of homes) {
        if (target === h) return { reason: `it is the home directory${difference}`, physical };
        if (isWithinPath(h, target)) return { reason: `it contains the home directory${difference}`, physical };
      }
    }
    return { reason: difference ? `it resolves to different locations${difference}` : null, physical };
  } catch (error) {
    return { reason: `its path could not be safely resolved: ${error instanceof Error ? error.message : String(error)}`, physical: null };
  }
}

export function unsafeDestroyTarget(targetPath: string, home: string): string | null {
  return judgeDestroyTarget(targetPath, home).reason;
}

function normalizePathForPrefix(path: string): string {
  return path.endsWith("/") ? path : `${path}/`;
}

export function isWithinPath(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(normalizePathForPrefix(root));
}

function formatTimestamp(date: Date): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}-${hh}${min}${ss}`;
}

export function buildBackupPath(targetPath: string, exists: (path: string) => boolean, now: Date = new Date()): string {
  const stamp = formatTimestamp(now);
  const base = `${targetPath}.backup-${stamp}`;
  if (!exists(base)) return base;
  let suffix = 2;
  while (exists(`${base}-${String(suffix)}`)) suffix += 1;
  return `${base}-${String(suffix)}`;
}

function listManagedSessionNamesAt(dbPath: string, attachmentType: ManagedAttachmentType): string[] {
  const db = new (sqlite())(dbPath, { readonly: true, fileMustExist: true });
  try {
    // The rule (no binding reads as tmux, latest session by created_at, bindingless nodes are hc candidates) is the daemon's, read through
    // its adapter (workspaces-egy6.15); this file opens the database read-only and closes it.
    return listManagedSessionNames(db, attachmentType);
  } finally {
    db.close();
  }
}

export function listManagedTmuxSessionsFromDb(dbPath: string): string[] {
  return listManagedSessionNamesAt(dbPath, "tmux");
}

/** Seats bound to an hc terminal (migration 121 sets `attachment_type = 'hc'`), plus bindingless nodes. Reads only
 *  columns that exist before 121, so it also runs on a database that was never migrated. */
export function listManagedHcSeatsFromDb(dbPath: string): string[] {
  return listManagedSessionNamesAt(dbPath, "hc");
}

export function buildDestroyPlan(
  scope: DestroyScope,
  backup: boolean,
  config: DestroyRuntimeConfig,
  deps: Pick<DestroyDeps, "exists" | "listManagedTmuxSessions" | "listManagedHcSeats" | "now">
): DestroyPlan {
  const warnings: string[] = [];
  const targets: DestroyTarget[] = [];

  const stateRootExists = deps.exists(config.stateRoot);
  targets.push({
    path: config.stateRoot,
    kind: "state_root",
    ...(backup && stateRootExists ? { backupPath: buildBackupPath(config.stateRoot, deps.exists, deps.now()) } : {}),
  });

  const addExternalTarget = (path: string, kind: DestroyTarget["kind"]) => {
    if (!deps.exists(path)) return;
    if (isWithinPath(path, config.stateRoot)) return;
    targets.push({
      path,
      kind,
      ...(backup ? { backupPath: buildBackupPath(path, deps.exists, deps.now()) } : {}),
    });
    warnings.push(`${kind} is outside state root and will be ${backup ? "backed up separately" : "deleted separately"}: ${path}`);
  };

  addExternalTarget(config.dbPath, "db_file");
  addExternalTarget(`${config.dbPath}-shm`, "db_shm");
  addExternalTarget(`${config.dbPath}-wal`, "db_wal");
  addExternalTarget(config.transcriptsPath, "transcripts_dir");

  let managedTmuxSessions: string[] = [];
  let managedHcSeats: string[] = [];
  const seatEnumerationFailures: string[] = [];
  // A database that is not there has no seats to list, so it is not a failure. One that is there and cannot be read is: the run stops.
  if (scope === "all" && deps.exists(config.dbPath)) {
    const cause = (err: unknown) => (err instanceof Error ? err.message : String(err));
    try {
      managedTmuxSessions = deps.listManagedTmuxSessions(config.dbPath);
    } catch (err) {
      seatEnumerationFailures.push(`tmux-bound seats: ${cause(err)}`);
    }
    try {
      managedHcSeats = deps.listManagedHcSeats(config.dbPath);
    } catch (err) {
      seatEnumerationFailures.push(`hc seats: ${cause(err)}`);
    }
    if (seatEnumerationFailures.length > 0) {
      warnings.push(
        `Could not list the seats in ${config.dbPath} (${seatEnumerationFailures.join("; ")}). Without that list the state cannot be deleted without orphaning running terminals. `
        + "Nothing was stopped or ended. State was left untouched. Fix: repair or restore the database and repeat, or use --state to leave seats alone."
      );
    }
  }

  return {
    scope,
    backup,
    stateRoot: config.stateRoot,
    dbPath: config.dbPath,
    daemonHost: config.daemonHost,
    daemonPort: config.daemonPort,
    ...(config.noDaemon !== undefined ? { noDaemon: config.noDaemon } : {}),
    managedTmuxSessions,
    managedHcSeats,
    seatEnumerationFailures,
    targets,
    warnings,
  };
}

// workspaces-06u5: this host's own addresses (its tailnet address, where the daemon listens) are local, as loopback and the wildcard are.
function isLocalHost(host: string): boolean {
  return host === "0.0.0.0" || isOwnHostUrl(host);
}

function listenerRefusedResult(
  plan: DestroyPlan,
  warnings: string[],
  refusal: { message: string; body: unknown },
): DestroyResult {
  return {
    scope: plan.scope,
    backup: plan.backup,
    stateRoot: plan.stateRoot,
    backupPaths: [],
    daemonStopped: false,
    portCleared: false,
    stateRecreated: false,
    tmuxKilled: 0,
    tmuxMissing: 0,
    tmuxUnended: [],
    hcKilled: 0,
    hcMissing: 0,
    hcRefused: [],
    hcUnconfirmed: [],
    seatEnumerationFailures: [],
    databaseRefused: null,
    listenerRefusal: refusal,
    warnings,
  };
}

export async function executeDestroy(plan: DestroyPlan, deps: DestroyDeps): Promise<DestroyResult> {
  const warnings = [...plan.warnings];
  const backupPaths: string[] = [];
  let stateRecreated = false;

  // workspaces-42t: a target that is the root, the home directory or an ancestor of it is refused before anything is touched.
  const home = (deps.homeDir ?? homedir)();
  const judgedTargets: { target: DestroyTarget; physical: string }[] = [];
  for (const target of plan.targets) {
    const judgment = judgeDestroyTarget(target.path, home);
    if (judgment.reason !== null || judgment.physical === null) throw new Error(`rig destroy refuses to remove or move ${target.path} (${target.kind}): ${judgment.reason ?? "its path could not be safely resolved"}. Check OPENRIG_HOME and the configured database and transcripts paths.`);
    judgedTargets.push({ target, physical: judgment.physical });
  }

  // The seats could not be listed: stop before the daemon is touched, so the run can be repeated as it was.
  if (plan.scope === "all" && plan.seatEnumerationFailures.length > 0) {
    return {
      scope: plan.scope, backup: plan.backup, stateRoot: plan.stateRoot, backupPaths,
      daemonStopped: false, portCleared: false, stateRecreated,
      tmuxKilled: 0, tmuxMissing: 0, tmuxUnended: [], hcKilled: 0, hcMissing: 0, hcRefused: [], hcUnconfirmed: [],
      seatEnumerationFailures: plan.seatEnumerationFailures, databaseRefused: null, warnings,
    };
  }

  let daemonStopped = false;
  let portCleared = false;

  if (plan.noDaemon !== undefined) {
    // workspaces-o9o.181: this home names no daemon, so it holds no port: no stop step runs, and nothing is probed or
    // signalled (verify-sec, third review: the stop step used to run first, and the real one probes OPENRIG_URL).
    warnings.push(`This OPENRIG_HOME names no daemon of its own; no listener was probed or signalled. ${plan.noDaemon}`);
    portCleared = true;
  } else {
    // The stop step gets only the planned endpoint, never OPENRIG_URL.
    try {
      await deps.stopDaemon({ host: plan.daemonHost, port: plan.daemonPort });
    } catch (err) {
      if (err instanceof GuidedHealthRefusalError) {
        return listenerRefusedResult(plan, warnings, { message: err.message, body: err.refusal });
      }
      warnings.push(`stopDaemon failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (isLocalHost(plan.daemonHost)) {
      const before = await deps.inspectListener(plan.daemonHost, plan.daemonPort);
      if (before.kind === "refused") {
        return listenerRefusedResult(
          plan,
          warnings,
          before.refusal ?? { message: before.detail ?? "Daemon refused the request.", body: null },
        );
      }
      if (before.kind === "openrig") {
        const listenerPid = deps.findListeningPid(plan.daemonPort);
        if (listenerPid !== null) {
          try {
            deps.killProcess(listenerPid);
          } catch (err) {
            warnings.push(`Failed to terminate listener pid ${String(listenerPid)}: ${err instanceof Error ? err.message : String(err)}`);
          }
          for (let attempt = 0; attempt < 20; attempt += 1) {
            const inspected = await deps.inspectListener(plan.daemonHost, plan.daemonPort);
            if (inspected.kind === "refused") {
              return listenerRefusedResult(
                plan,
                warnings,
                inspected.refusal ?? { message: inspected.detail ?? "Daemon refused the request.", body: null },
              );
            }
            if (inspected.kind === "unreachable") break;
            await deps.sleep(100);
          }
        } else {
          warnings.push(`OpenRig responded on port ${String(plan.daemonPort)}, but no listener pid was found.`);
        }
      } else if (before.kind === "other_http") {
        warnings.push(`Port ${String(plan.daemonPort)} is occupied by a live non-OpenRig HTTP listener. State was left untouched.`);
      }

      const after = await deps.inspectListener(plan.daemonHost, plan.daemonPort);
      if (after.kind === "refused") {
        return listenerRefusedResult(
          plan,
          warnings,
          after.refusal ?? { message: after.detail ?? "Daemon refused the request.", body: null },
        );
      }
      portCleared = after.kind === "unreachable";
      daemonStopped = portCleared;
    } else {
      warnings.push(`Daemon host ${plan.daemonHost} is not local. rig destroy only operates on local daemon targets; state was left untouched.`);
    }
  }

  if (!portCleared) {
    return {
      scope: plan.scope,
      backup: plan.backup,
      stateRoot: plan.stateRoot,
      backupPaths,
      daemonStopped,
      portCleared,
      stateRecreated,
      tmuxKilled: 0,
      tmuxMissing: 0,
      tmuxUnended: [],
      hcKilled: 0,
      hcMissing: 0,
      hcRefused: [],
      hcUnconfirmed: [],
      seatEnumerationFailures: [],
      databaseRefused: null,
      warnings,
    };
  }

  // workspaces-s4jl: before any seat is ended or any state moved, the database must be this run's to move. Every daemon of this version holds
  // its database's ownership lock for its life; destroy takes it without waiting and holds it until the state is recreated, so a daemon
  // that starts meanwhile waits for it instead of opening a database that is about to move. A lock held elsewhere, or one that cannot be
  // checked, leaves everything in place. lsof is a second check, for a daemon from before the lock.
  // Scan before taking our own lock, so the scan does not report the lock file this destroy holds itself. Evaluate it after the
  // configured database check to preserve the more specific ownership refusal. Like s4jl's lsof check, this is a point-in-time scan.
  const stateHolders = deps.exists(plan.stateRoot) ? deps.findOpenFileHolders([resolve(plan.stateRoot)], "tree") : null;
  let ownership: Extract<DatabaseOwnership, { kind: "owned" }> | null = null;
  if (deps.exists(plan.dbPath)) {
    const claimed = deps.claimDatabase(plan.dbPath);
    if (claimed.kind !== "owned") {
      const holder = claimed.kind === "owned_elsewhere" ? holderPids(deps.findOpenFileHolders([claimed.lockPath])) : "";
      const why = claimed.kind === "owned_elsewhere"
        ? `another OpenRig process${holder} owns it: it holds the ownership lock ${claimed.lockPath}`
        : `its ownership lock ${claimed.lockPath} could not be checked (${claimed.reason})`;
      return databaseLeftInPlace(plan, warnings, daemonStopped, portCleared,
        `The database ${plan.dbPath} was left in place because ${why}. Nothing was moved or removed. Stop the daemon that uses this database, then repeat.`);
    }
    const files = [plan.dbPath, `${plan.dbPath}-wal`, `${plan.dbPath}-shm`].filter((path) => deps.exists(path));
    const holders = deps.findOpenFileHolders(files);
    if (holders.kind === "found" && holders.pids.length > 0) {
      claimed.release();
      return databaseLeftInPlace(plan, warnings, daemonStopped, portCleared,
        `The database ${plan.dbPath} was left in place because it is open in process ${holders.pids.join(", ")} (a daemon from before the ownership lock, or another program). Nothing was moved or removed. Stop that process, then repeat.`);
    }
    if (holders.kind === "unavailable") {
      warnings.push(`Could not list the processes holding ${plan.dbPath} open (${holders.reason}); its ownership lock was the only check.`);
    }
    ownership = claimed;
  }

  if (stateHolders?.kind === "found" && stateHolders.pids.length > 0) {
    ownership?.release();
    return databaseLeftInPlace(plan, warnings, daemonStopped, portCleared,
      `The state root ${plan.stateRoot} was left in place because a file in it is open in process ${stateHolders.pids.join(", ")}. Nothing was moved or removed. Stop that process, then repeat.`);
  }
  if (stateHolders?.kind === "unavailable") {
    warnings.push(`Could not list the processes holding files in ${plan.stateRoot} open (${stateHolders.reason}); other open files may not be protected.`);
  }

  try {
    let tmuxKilled = 0;
    let tmuxMissing = 0;
    const tmuxUnended: string[] = [];
    let hcKilled = 0;
    let hcMissing = 0;
    const hcRefused: string[] = [];
    const hcUnconfirmed: string[] = [];
    if (plan.scope === "all") {
      for (const sessionName of plan.managedTmuxSessions) {
        if (!deps.killTmuxSession) tmuxUnended.push(sessionName);  // nothing here runs tmux: the seat is not ended, and is not "gone"
        else if (deps.killTmuxSession(sessionName)) tmuxKilled += 1;
        else tmuxMissing += 1;
      }
      for (const seat of plan.managedHcSeats) {
        // One seat's trouble never stops the next: every reachable seat is still ended.
        let outcome: HcSeatOutcome;
        try {
          outcome = await deps.killHcSeat(seat);
        } catch {
          outcome = "unconfirmed";
        }
        if (outcome === "killed") hcKilled += 1;
        else if (outcome === "missing") hcMissing += 1;
        else if (outcome === "refused") hcRefused.push(seat);
        else hcUnconfirmed.push(seat);
      }
    }

    // An unreachable core is not "the seat is gone", and a terminal we refused to end is still running. The state still names the seats; deleting it would orphan them
    // with nothing left to say which terminals were ours. Stop here, state untouched, so the run can be repeated.
    if (hcUnconfirmed.length > 0) {
      warnings.push(
        `Could not confirm ${String(hcUnconfirmed.length)} hc seat${hcUnconfirmed.length === 1 ? "" : "s"} ended (${hcUnconfirmed.join(", ")}): the hc core was unreachable, did not answer, or the seat did not finish. State was left untouched. Start the core and repeat, or use --state to leave seats alone.`
      );
    }
    for (const seat of hcRefused) {
      warnings.push(`The hc terminal named for seat ${seat} carries a different seat label; it was left untouched, and so was the state that names the seat. Relabel or end that terminal yourself, then repeat.`);
    }
    if (tmuxUnended.length > 0) {
      warnings.push(
        `${String(tmuxUnended.length)} seat${tmuxUnended.length === 1 ? " is" : "s are"} still bound to tmux (${tmuxUnended.join(", ")}) and this build runs no tmux, so ${tmuxUnended.length === 1 ? "it was" : "they were"} not ended. State was left untouched. End ${tmuxUnended.length === 1 ? "it" : "them"} with the tmux of the host that started ${tmuxUnended.length === 1 ? "it" : "them"}, or use --state to leave seats alone.`
      );
    }
    // A refused seat is alive: deleting the state that names it would orphan it, as an unconfirmed one would be.
    if (hcUnconfirmed.length > 0 || hcRefused.length > 0 || tmuxUnended.length > 0) {
      return {
        scope: plan.scope,
        backup: plan.backup,
        stateRoot: plan.stateRoot,
        backupPaths,
        daemonStopped,
        portCleared,
        stateRecreated,
        tmuxKilled,
        tmuxMissing,
        tmuxUnended,
        hcKilled,
        hcMissing,
        hcRefused,
        hcUnconfirmed,
        seatEnumerationFailures: [],
        databaseRefused: null,
        warnings,
      };
    }

    // Narrow the accepted o9o.17 same-user swap window: every target is judged again after the last await and before the first
    // move or removal, in one pass, so a target that fails leaves every target in place. A swap after this pass still needs
    // descriptor-relative OS operations, which Node does not expose here.
    for (const { target, physical: originalPhysical } of judgedTargets) {
      const judgment = judgeDestroyTarget(target.path, home);
      if (judgment.reason !== null || judgment.physical === null) throw new Error(`rig destroy refuses to remove or move ${target.path} (${target.kind}): ${judgment.reason ?? "its path could not be safely resolved"}. Nothing was moved or removed.`);
      if (judgment.physical !== originalPhysical) throw new Error(`rig destroy refuses to remove or move ${target.path} (${target.kind}): its OS-resolved location changed from ${originalPhysical} to ${judgment.physical}. Nothing was moved or removed.`);
    }

    for (const target of plan.targets) {
      if (!deps.exists(target.path)) continue;
      if (plan.backup && target.backupPath) {
        deps.renamePath(target.path, target.backupPath);
        backupPaths.push(target.backupPath);
      } else {
        deps.removePath(target.path);
      }
    }

    deps.mkdirp(plan.stateRoot);
    stateRecreated = true;

    return {
      scope: plan.scope,
      backup: plan.backup,
      stateRoot: plan.stateRoot,
      backupPaths,
      daemonStopped,
      portCleared,
      stateRecreated,
      tmuxKilled,
      tmuxMissing,
      tmuxUnended,
      hcKilled,
      hcMissing,
      hcRefused,
      hcUnconfirmed,
      seatEnumerationFailures: [],
      databaseRefused: null,
      warnings,
    };
  } finally {
    ownership?.release();
  }
}


function holderPids(holders: OpenFileHolders): string {
  return holders.kind === "found" && holders.pids.length > 0 ? ` (pid ${holders.pids.join(", ")})` : "";
}

/** workspaces-s4jl: the result of a run that left the database, the seats and the state as they were. */
function databaseLeftInPlace(plan: DestroyPlan, warnings: string[], daemonStopped: boolean, portCleared: boolean, why: string): DestroyResult {
  return {
    scope: plan.scope, backup: plan.backup, stateRoot: plan.stateRoot, backupPaths: [],
    daemonStopped, portCleared, stateRecreated: false,
    tmuxKilled: 0, tmuxMissing: 0, tmuxUnended: [], hcKilled: 0, hcMissing: 0, hcRefused: [], hcUnconfirmed: [],
    seatEnumerationFailures: [], databaseRefused: why, warnings: [...warnings, why],
  };
}

/** workspaces-s4jl: processes holding files open, read with lsof. Exit 1 can mean nobody holds a file. A tree scan reports any holder
 *  found even if it later fails; otherwise an error, timeout or signal is `unavailable`, never "nobody". */
export function findOpenFileHoldersWithLsof(paths: string[], scope: "files" | "tree" = "files"): OpenFileHolders {
  if (paths.length === 0) return { kind: "found", pids: [] };
  // Tree scans keep warnings: an incomplete traversal is not an empty scan. If it did find a holder, refuse even if it later failed.
  const args = scope === "tree" ? ["-t", "-x", "f", "+D", ...paths] : ["-t", "-w", "--", ...paths];
  const run = spawnSync("lsof", args, { encoding: "utf-8", timeout: 10_000 });
  const stdout = typeof run.stdout === "string" ? run.stdout : "";
  const pids = [...new Set(stdout.split(/\s+/).filter(Boolean).map((p) => Number.parseInt(p, 10)).filter((p) => Number.isInteger(p) && p > 0))];
  if (scope === "tree" && pids.length > 0) return { kind: "found", pids };
  if (run.error) return { kind: "unavailable", reason: run.error.message };
  if (run.signal !== null || (run.status !== 0 && run.status !== 1)) {
    const detail = run.signal !== null ? run.signal : run.status !== null ? `status ${String(run.status)}` : "unknown status";
    return { kind: "unavailable", reason: `lsof ended with ${detail}` };
  }
  if (scope === "tree" && run.stderr.trim()) return { kind: "unavailable", reason: run.stderr.trim() };
  return { kind: "found", pids };
}

/** workspaces-s4jl: the daemon's ownership claim over the CLI's lazy SQLite binding: better-sqlite3 loads on the first claim, never at
 *  import (sqlite-binding.ts, node-runtime-gate-census.test.ts). */
/** workspaces-s4jl: destroy's claim never waits: a held lock means another OpenRig process owns the database now. */
export function createClaimDatabaseWithoutWaiting(root: () => string): (dbPath: string) => DatabaseOwnership {
  const claim = createDatabaseOwnershipClaim(sqlite, root);
  return (dbPath) => claim(dbPath, { waitMs: 0 });
}
export const claimDatabaseWithoutWaiting: (dbPath: string) => DatabaseOwnership = createClaimDatabaseWithoutWaiting(databaseOwnershipRoot);

export function findListeningPidWithLsof(port: number): number | null {
  try {
    const output = execFileSync("lsof", ["-ti", `tcp:${String(port)}`, "-sTCP:LISTEN"], { encoding: "utf-8" }).trim();
    if (!output) return null;
    const first = output.split(/\s+/)[0]?.trim();
    if (!first) return null;
    const pid = parseInt(first, 10);
    return Number.isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

// ---- hc seats --------------------------------------------------------------------------------------------------
// The socket client, the seat label and the terminal name are the daemon's (`@openrig/daemon/hc`, hc-surface.ts).

/** The outcome of ending one seat's hc terminal. Only `killed` and `missing` are positive evidence the seat is gone. */
export type HcSeatOutcome = "killed" | "missing" | "refused" | "unconfirmed";

export interface HcTerminalFacts {
  address: string;
  labels?: Record<string, string>;
  state?: string;
  reason?: string | null;
}

/** Nothing reached the core, or it did not answer: the seat's fate is unknown. */
export class HcDestroyUnavailableError extends Error {}
/** The core answered with a refusal; `kind` is hc's stable word (`not_found`, ...). */
export class HcDestroyRefusedError extends Error {
  readonly kind: string;
  constructor(message: string, kind: string) {
    super(message);
    this.kind = kind;
  }
}

export type HcCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Ends one seat's terminal, and only a terminal that carries that seat's label. Goes by terminal, by address: it never
 *  closes an app tab or space, which would end every terminal in it (design section 5). */
export async function killHcSeat(seat: string, call: HcCall): Promise<HcSeatOutcome> {
  let found: HcTerminalFacts;
  try {
    found = (await call("terminal.get", { terminal: hcTerminalName(seat) })) as HcTerminalFacts;
  } catch (err) {
    if (err instanceof HcDestroyRefusedError && err.kind === "not_found") return "missing";
    return "unconfirmed";
  }
  if (found.labels?.[SEAT_LABEL] !== seat) return "refused";
  if (found.state === "finished") return found.reason === "spawn_pending" ? "unconfirmed" : "missing";
  try {
    const after = (await call("terminal.kill", { terminal: found.address })) as HcTerminalFacts;
    return after.state === "finished" ? "killed" : "unconfirmed";
  } catch (err) {
    if (err instanceof HcDestroyRefusedError && err.kind === "not_found") return "missing";
    return "unconfirmed";
  }
}

/** One request on its own connection, after a `hello` at this build's generation (the daemon's `HcClient`). Nothing
 *  that reached the core and got no answer, a foreign generation and a missing socket are all "unavailable": the seat's
 *  fate is unknown. A refusal of the request itself keeps hc's `kind`. */
export function hcCallOverSocket(socketPath: string, timeoutMs?: number): HcCall {
  const client = new HcClient(socketPath, timeoutMs);
  return async (method, params) => {
    try {
      return await client.call<unknown>(method, params);
    } catch (err) {
      if (err instanceof HcError && err.kind !== "unsupported_generation") throw new HcDestroyRefusedError(err.message, err.kind);
      throw new HcDestroyUnavailableError(err instanceof Error ? err.message : String(err));
    }
  };
}

export function killHcSeatWithCore(seat: string): Promise<HcSeatOutcome> {
  return killHcSeat(seat, hcCallOverSocket(resolveHcSocket()));
}

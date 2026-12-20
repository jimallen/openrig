import { basename } from "node:path";
import { HcClient, HcError, HcOutcomeUnknownError, HcUnavailableError, type HcTerminal } from "./hc-client.js";
import { hcExactTerminalRef, hcTerminalIsLocal, sessionEnvFromLabels, sessionEnvLabels, SESSION_ENV_LABEL_PREFIX, SESSION_ENV_PRESENT_PREFIX } from "./hc-identity.js";
import { SEAT_CREDENTIAL_ENV } from "../domain/seat-identity/seat-credential.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { refusedLaunch } from "./hc-launch-refusal.js";
import { SPACE_LABEL, TAB_LABEL } from "./hc-placement.js";
import { placementNamesOf, reconcileCarriedTab, withoutAppOwnedLabels } from "./hc-placement-carry.js";
import type { PlacementNameRestorer } from "./hc-placement-names.js";
import { SEAT_LABEL, hcTerminalName, isSeatTerminal, seatEnvironment, type SeatLaunchRecords } from "./hc-seat.js";
import { DeliveryGuardError, type SeatDeliveryGuard } from "../domain/seat-delivery-guard.js";
import type { SeatLaunchHints, TmuxResult } from "./tmux.js";

function invalidPidMessage(pid: unknown): string {
  return typeof pid === "number" ? `Refusing to signal pid ${String(pid)}.` : "Refusing to signal: pid is not a number.";
}
import type { NodeId } from "../domain/node-id.js";

/** Label a probe terminal carries instead of the seat label, so a probe is never read as a seat. */
export const PROBE_LABEL = "openrig.probe";

export type HcSignal = "TERM" | "KILL";

/** The part of the delivery guard a kill, a respawn or a signal needs. */
export type HcLifecycleGuard = Pick<SeatDeliveryGuard, "input" | "checkInput" | "target" | "maybeTarget" | "ownsLifecycle">;

export interface HcLifecycleOptions {
  daemonEnv?: NodeJS.ProcessEnv;
  /** The tmux adapter's deliveryGuard, when the daemon has one. killSession, respawnPane and signalPaneProcess go through it. */
  guard?: HcLifecycleGuard;
  /** The tmux adapter's `deliveryGuard.maybeTarget`: true when a managed seat record names this session. A probe must
   *  not reuse one. */
  isManagedSeat?: (name: string) => boolean;
  /** Sends a signal to a local pid. Injected so unit tests never signal a real process. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** What the seats' terminals were made with (the host's createSession writes it), so a respawn that names no env keeps the seat's own. */
  launches?: SeatLaunchRecords;
  /** OF-281: puts the old terminal's Herdr space and tab names back after the run. Absent: names are not restored (no app port). */
  placementNames?: PlacementNameRestorer;
  /** A successful respawn creates a new terminal with no predecessor scrollback. */
  onRespawn?: (seat: string, command: string | undefined, shell: string) => void;
}

/** The metadata probe's own terminal for this name (createProbeSession). */
function isProbeOf(terminal: HcTerminal, name: string): boolean {
  return terminal.labels[PROBE_LABEL] === name && terminal.name === hcTerminalName(name);
}

function failure(err: unknown, what: string): TmuxResult {
  if (err instanceof DeliveryGuardError) return { ok: false, code: err.code, message: err.message };
  // The kind, never the core's text: a launch call carried the seat's credentials.
  if (err instanceof HcError && err.kind === "not_found") return { ok: false, code: "session_not_found", message: `${what}: no such seat terminal` };
  if (err instanceof HcError) return { ok: false, code: "unknown", message: `hc refused ${what}: ${err.kind}` };
  if (err instanceof HcUnavailableError) return { ok: false, code: "transport_unavailable", message: `hc core unavailable: ${what}` };
  if (err instanceof HcOutcomeUnknownError) return { ok: false, code: "outcome_unknown", message: `no reply from hc for ${what}: check it before trying again` };
  throw err;
}

/** The seat host's lifecycle on herdr-core, behind the method names of the tmux adapter it replaces.
 *
 *  A seat is one terminal, found by its name (`hcTerminalName`) and carrying its canonical name in the `openrig.seat`
 *  label. A "pane target" in the tmux adapter becomes the seat's canonical name: a terminal's address changes on every
 *  respawn, the label is what follows (design gap 5). With a delivery guard, killSession, respawnPane and signalPaneProcess
 *  run through it as the tmux adapter's do (see `guarded`); the other methods change no seat's program and take no lease. */
export class HcLifecycle {
  private readonly client: HcClient;
  private readonly options: HcLifecycleOptions;
  /** Seats launched and not yet bound, name to node id: the tmux adapter's `freshManaged`. Until the binding commits, the guard
   *  cannot resolve such a seat by its name, and the launch's rollback must still be able to kill it under its lease. */
  private readonly freshManaged: Map<string, string> = new Map();
  /** Probes this adapter made, name to address: the tmux adapter's `freshProbes`. Input goes only to one of these. */
  private readonly freshProbes: Map<string, string> = new Map();

  constructor(client: HcClient = new HcClient(), options: HcLifecycleOptions = {}) {
    this.client = client;
    this.options = options;
  }

  /** A managed launch made this seat under its lease. */
  noteLaunched(name: string, nodeId: NodeId): void { this.freshManaged.set(name, nodeId); }

  /** The launch's binding is committed: the guard resolves the seat from here on. */
  finishLaunchBinding(name: string): void { this.freshManaged.delete(name); }

  private async guarded(target: string, act: (check: () => void) => Promise<TmuxResult>, endingOnly = false): Promise<TmuxResult> {
    try {
      return await this.admitted(target, act, { endingOnly });
    } catch (err) {
      return failure(err, target);
    }
  }

  /** True for a target only `admitted` can place: a launch not yet bound, or a name no managed record has (it may be a probe). For
   *  any other target the guard resolves it and a plain `guard.input` is right, with no read of the core. */
  needsAdmission(target: string): boolean {
    const guard = this.options.guard;
    return !!guard && (this.freshManaged.has(target) || !guard.maybeTarget(target));
  }

  /** The tmux adapter's guardedInput, on what identifies a seat here. `act` calls `check` synchronously before each effect. Throws
   *  what the core or the guard throws; the caller words it, as a lifecycle call and an input word failures differently.
   *
   *  The guard is asked about the seat the terminal's label names, not the target as given. A caller may hold an address, and a
   *  respawn changes the address without the binding following at once, so an address can be one the guard has no row for.
   *  What tmux proves with a pane id (ids are reused, names are recycled), hc proves with the label: inside the lease the terminal
   *  must carry the seat's label. An address is not compared with the bound one, because a stale binding would wedge the kill.
   *
   *  Three cases pass without a seat's lease, as on tmux: a target with no terminal (`act` reports that and any effect is refused,
   *  so there is nothing to serialize), with `endingOnly` a terminal with nothing live to end, and the metadata probe's own terminal,
   *  which no managed record names. With `madeHere` the probe must be one this adapter made, at the address it was made: input
   *  writes into a shell, where a kill only ends it. A seat under a lifecycle lease joins it: `guard.input` reuses the lease and does
   *  not wait. */
  async admitted<T>(target: string, act: (check: () => void) => Promise<T>, options: { endingOnly?: boolean; madeHere?: boolean } = {}): Promise<T> {
    const guard = this.options.guard;
    const unguardedTargetCheck = (): void => undefined;
    if (!guard) return act(unguardedTargetCheck);
    const noTarget = () => { throw new DeliveryGuardError("guard_target_changed", `${target}: its terminal changed after it was read; nothing was done.`); };
    const seen = await this.find(target);
    if (seen === null || (options.endingOnly && seen.state !== "live")) return act(noTarget);
    const isProbe = isProbeOf(seen, target) && !guard.maybeTarget(target) && (!options.madeHere || this.freshProbes.get(target) === seen.address);
    if (isProbe) {
      return act(() => {
        if (guard.maybeTarget(target)) throw new DeliveryGuardError("guard_target_managed", `${target}: a managed record now names this probe; nothing was done.`);
      });
    }
    const created = this.freshManaged.get(target);
    const identity = created ?? seen.labels[SEAT_LABEL] ?? target;
    return guard.input(identity, async () => {
      const bound = guard.target(identity);
      const fresh = created === bound.nodeId && guard.ownsLifecycle(bound.nodeId);
      const current = await this.find(target);
      // Revalidate after the asynchronous read.
      guard.checkInput(identity);
      if (current === null) return act(noTarget);
      const seat = fresh ? target : bound.session;
      if (current.labels[SEAT_LABEL] !== seat || current.name !== hcTerminalName(seat)) {
        throw new DeliveryGuardError("guard_target_changed", `${target}: the terminal is not the managed seat's; nothing was done.`);
      }
      return guard.input(identity, () => act(() => { guard.checkInput(identity); }));
    });
  }

  /** End the seat's program (hangup, terminate, kill) and wait for hc's observed result. The finished record stays
   *  readable at its old address; nothing is removed. A seat with no live terminal is `session_not_found`, as a gone
   *  tmux session is. Only a seat's terminal or the probe of that name is ended: an address that names anything else is refused. */
  async killSession(name: string): Promise<TmuxResult> {
    return this.guarded(name, (check) => this.killUnchecked(name, check), true);
  }

  private async killUnchecked(name: string, check: () => void): Promise<TmuxResult> {
    try {
      const found = await this.find(name);
      if (found?.state !== "live") return { ok: false, code: "session_not_found", message: `${name}: no live terminal` };
      if (!isSeatTerminal(found) && !isProbeOf(found, name)) return { ok: false, code: "not_a_seat", message: `${name}: the terminal is not a seat's, so it is not killed` };
      const result = await this.kill(name, found, check);
      if (result.ok) { this.freshManaged.delete(name); this.freshProbes.delete(name); }
      return result;
    } catch (err) {
      return failure(err, name);
    }
  }

  private async kill(name: string, live: HcTerminal, check: () => void): Promise<TmuxResult> {
    check();
    const ended = await this.client.call<HcTerminal>("terminal.kill", { terminal: live.address });
    if (ended.state !== "finished") return { ok: false, code: "kill_incomplete", message: `${name}: hc reports the terminal still ${ended.state}` };
    return { ok: true };
  }

  /** Restart the seat's program in place: kill, then run again under the same name and labels. The address changes,
   *  so callers follow the label, not the address. Without `command` the seat gets a blank login shell: hc has no
   *  creation command to re-run (tmux's KI-14 hazard cannot happen). The predecessor's scrollback stays readable at
   *  its old address, as a finished terminal, until someone removes it; it is no longer above the new program's output.
   *  Unlike `respawn-pane` without `-k`, a live program is ended here, not refused. */
  /** `unsetEnv` is tmux's (its session environment outlives a respawn); an hc respawn starts from the env it is given and the daemon's, so it needs none. */
  async respawnPane(target: string, command?: string, opts?: { cwd?: string; env?: Record<string, string>; unsetEnv?: readonly string[] } & SeatLaunchHints): Promise<TmuxResult> {
    return this.guarded(target, (check) => this.respawnUnchecked(target, command, opts, check));
  }

  private async respawnUnchecked(target: string, command: string | undefined, opts: ({ cwd?: string; env?: Record<string, string> } & SeatLaunchHints) | undefined, check: () => void): Promise<TmuxResult> {
    const daemon = this.options.daemonEnv ?? process.env;
    // An env the caller names is judged before the seat is read: a name that cannot be an env name touches nothing.
    if (opts?.env) {
      try {
        seatEnvironment(opts.env, daemon, opts);
      } catch (err) {
        return { ok: false, code: "invalid_env", message: (err as Error).message };
      }
    }
    let before: HcTerminal | null;
    try {
      before = await this.find(target);
    } catch (err) {
      return failure(err, target);
    }
    if (before === null) return { ok: false, code: "session_not_found", message: `${target}: no terminal to respawn` };
    // The seat is named by its label, never by the target: a caller holding a pane id (`t1`) must not get a terminal called
    // after the address. A terminal that is not a seat's (a probe) is not respawned here.
    const seat = before.labels[SEAT_LABEL];
    if (!seat) return { ok: false, code: "not_a_seat", message: `${target}: the terminal carries no seat label, so it is not respawned as a seat` };
    // The seat's env across the respawn (OF-200): what the caller names, else what the seat's terminal was made with (kept by the host
    // that made it), else the identity names its launch wrote as labels. hc starts the new program from the env it is given alone, so
    // a respawn that named none would lose the seat's own names that the first launch carried.
    const recalled = this.options.launches?.recall(seat);
    const namedEnv = opts?.env ?? recalled?.env ?? (this.options.launches?.restartEnv(sessionEnvFromLabels(before.labels)) ?? sessionEnvFromLabels(before.labels));
    // workspaces-8en0: a respawn the caller did not hand a seat credential (an in-place restart, a respawn after a daemon restart) starts its new
    // program with a fresh one; a caller's own (the handover successor's) is kept. Given back below when nothing is started.
    const noCredentialGiveBack = (): void => undefined;
    const fresh = opts?.env?.[SEAT_CREDENTIAL_ENV] !== undefined || !this.options.launches ? { ok: true as const, env: namedEnv, giveBack: noCredentialGiveBack, credentialMissing: false } : this.options.launches.withFreshCredential(namedEnv);
    if (!fresh.ok) return fresh;
    const seatEnv = fresh.env;
    const hints: SeatLaunchHints = { ...(recalled?.hints ?? {}), ...(opts?.remoteControl !== undefined ? { remoteControl: opts.remoteControl } : {}) };
    let launch: ReturnType<typeof seatEnvironment>;
    try {
      launch = seatEnvironment(seatEnv, daemon, hints);
    } catch (err) {
      fresh.giveBack();
      return { ok: false, code: "invalid_env", message: (err as Error).message };
    }
    // Read the layout before killing the old terminal: that kill can remove its otherwise valid one-seat tab.
    const placement = await reconcileCarriedTab(withoutAppOwnedLabels(withoutLaunchEnvLabels(before.labels)), this.options.placementNames);
    if (before.state === "live") {
      try {
        const killed = await this.kill(seat, before, check);
        if (!killed.ok) {
          // Only a confirmed still-live predecessor can safely regain its credential.
          if (killed.code === "kill_incomplete") fresh.giveBack();
          return killed;
        }
      } catch (err) {
        // workspaces-y6h49: the kill never reached hc when the guard refused it before the call (a human typing in the seat, a lease
        // that moved) or the core could not be reached at all, so the predecessor still runs on the credential just revoked: give it
        // back. A lost kill reply (outcome_unknown) may have ended it, so that revocation stays.
        if (err instanceof DeliveryGuardError || err instanceof HcUnavailableError) fresh.giveBack();
        return failure(err, seat);
      }
    }
    const shell = daemon["SHELL"] !== undefined && daemon["SHELL"].length > 0 ? daemon["SHELL"] : "/bin/sh";
    const argv = ["env", ...launch.unset.flatMap((key) => ["-u", key]), ...respawnProgramArgv(command, shell)];
    const cwd = opts?.cwd ?? before.cwd;
    this.options.launches?.remember(seat, { cwd, env: seatEnv, hints });
    let started: { address: string };
    try {
      check();
      started = await this.client.call<{ address: string }>("terminal.run", {
        argv, env: launch.env, name: hcTerminalName(seat), cwd,
        // What placed the old terminal (the app's space and tab labels) follows to the new one, and so do OpenRig's own labels (the launch env's
        // identity, which the next respawn reads back). The app's other labels (`herdr.seen`, `herdr.pinned`, `where`...) are the app's: not carried (OF-281).
        // The launch-env labels are written again from this launch's env (as createSession writes them), never carried: a value the
        // previous program was launched with (a seat's own CLAUDE_CONFIG_DIR, since cleared) must not outlive it.
        labels: { ...placement.labels, ...sessionEnvLabels(seatEnv), [SEAT_LABEL]: seat },
        no_parent: true, no_notify: true, outlive_parent: true,
      });
    } catch (err) {
      // The predecessor is already gone, and a lost run reply can mean the successor started.
      // Keep its credential and the predecessor's revocation; a later retry rotates them again.
      // A finished record named by its old address while a newer terminal already holds the seat's name: nothing is started.
      if (err instanceof HcError && err.kind === "name_taken") return { ok: false, code: "pane_superseded", message: `${seat}: ${target} is no longer the seat's terminal (the name is held by a live one)` };
      const result = (await refusedLaunch(this.client, err, seat)) ?? failure(err, seat);
      // The old program is already gone: say so, so the caller does not read "nothing happened".
      return result.ok ? result : { ...result, message: `${result.message} (the previous program had already ended)` };
    }
    this.options.onRespawn?.(seat, command, shell);
    const warnings = [...launch.warnings, ...await this.prunePredecessors(seat, [before.address, started.address])];
    if (fresh.credentialMissing) warnings.push("The seat respawned without a credential; acting requests may be refused while credential enforcement is enabled.");
    // OF-281: the app drops a one-pane tab when its terminal ends (8 ms after the kill is already too late) and names the tab it makes again by position.
    const names = this.options.placementNames ? placementNamesOf(before.labels) : null;
    if (this.options.placementNames && !placement.dropped && names && typeof started.address === "string" && (before.labels[SPACE_LABEL] !== undefined || before.labels[TAB_LABEL] !== undefined)) {
      try {
        warnings.push(...await this.options.placementNames(seat, started.address, names));
      } catch (err) {
        warnings.push(`${seat}: its Herdr space and tab names were not restored (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
  }

  /** A respawn leaves its predecessor as a finished record, readable at its old address (the cutover keeps it for the person
   *  who wants to see what the retiree printed). Nothing removes it but `terminal.rm`, so every restart would add one, each
   *  holding up to 1,000 rows in the core's memory. Measured on a private core (hc 0.1.15): finished records keep their name
   *  and labels, `terminal.list` omits them unless asked with `all`, `terminal.get <name>` answers the live terminal, else the
   *  latest finished one, and removing an older record by address leaves the others and the name's answer untouched. So a
   *  respawn keeps exactly ONE predecessor, the one it just replaced, and removes the seat's older finished records. The
   *  `keep` addresses are never touched, whatever their state: the new terminal can itself be finished by now. A failed
   *  removal is a warning, never a failed respawn: the seat is already running. */
  private async prunePredecessors(seat: string, keep: string[]): Promise<string[]> {
    try {
      const listed = (await this.client.call<{ terminals: HcTerminal[] }>("terminal.list", { all: true })).terminals;
      const old = listed.filter((t) => t.state === "finished" && t.name === hcTerminalName(seat) && t.labels[SEAT_LABEL] === seat && !keep.includes(t.address));
      const warnings: string[] = [];
      for (const terminal of old) {
        try {
          await this.client.call("terminal.rm", { terminal: terminal.address });
        } catch (err) {
          warnings.push(`${seat}: an older finished terminal (${terminal.address}) could not be removed: ${err instanceof HcError ? err.kind : "core unavailable"}`);
        }
      }
      return warnings;
    } catch (err) {
      if (err instanceof HcError || err instanceof HcUnavailableError || err instanceof HcOutcomeUnknownError) {
        return [`${seat}: older finished terminals could not be listed, so none were removed`];
      }
      throw err;
    }
  }

  /** Signal one local process by pid, with no shell. */
  signalPid(pid: number, signal: HcSignal): Promise<TmuxResult> {
    if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve({ ok: false, code: "invalid_pid", message: invalidPidMessage(pid) });
    try {
      (this.options.kill ?? process.kill.bind(process))(pid, `SIG${signal}`);
      return Promise.resolve({ ok: true });
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
      if (code === "ESRCH") return Promise.resolve({ ok: false, code: "process_not_found", message: `No process ${String(pid)}.` });
      return Promise.resolve({ ok: false, code: "unknown", message: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Signal the seat's root process: with argv launch that is the login shell (`env` execs it), as a tmux pane's root is.
   *  Only a LIVE terminal is signalled: a finished terminal still reports its old pid, which the OS may have given to
   *  an unrelated process. */
  async signalPaneProcess(seat: string, signal: HcSignal): Promise<TmuxResult> {
    return this.guarded(seat, (check) => this.signalUnchecked(seat, signal, check));
  }

  private async signalUnchecked(seat: string, signal: HcSignal, check: () => void): Promise<TmuxResult> {
    let terminal: HcTerminal | null;
    try {
      terminal = await this.find(seat);
    } catch (err) {
      return failure(err, seat);
    }
    if (terminal?.state !== "live" || terminal.pid == null || !hcTerminalIsLocal(terminal.address)) {
      return { ok: false, code: "pane_pid_unavailable", message: `Could not resolve a live local pid for "${seat}".` };
    }
    if (!Number.isInteger(terminal.pid) || terminal.pid <= 1) {
      return { ok: false, code: "invalid_pid", message: invalidPidMessage(terminal.pid) };
    }
    let keepCleared = false;
    const restoreKeep = async (res: TmuxResult): Promise<TmuxResult> => {
      if (!keepCleared || res.ok) return res;
      try {
        await this.client.call("terminal.keep", { terminal: terminal.address, keep: true });
        return res;
      } catch (restoreErr) {
        const detail = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        return { ...res, message: `${res.message} (could not restore terminal keep: ${detail})` };
      }
    };
    try {
      check();
      // workspaces-yivw: Herdr app adoption enables core `keep` on a live pane, which makes hc replace an exited
      // process in place with `/bin/sh` instead of letting it finish. Turn keep off before signalling so an
      // in-place cutover (terminatePaneInPlace) observes the retiree finish, and restore it if signalling aborts or fails.
      if (terminal.keep === true) {
        await this.client.call("terminal.keep", { terminal: terminal.address, keep: false });
        keepCleared = true;
        check();
      }
    } catch (err) {
      return restoreKeep(failure(err, seat));
    }
    const signalled = await this.signalPid(terminal.pid, signal);
    if (!signalled.ok && signalled.code !== "process_not_found") {
      return restoreKeep(signalled);
    }
    return signalled;
  }

  /** `remain-on-exit`. A finished hc terminal always stays readable (state `finished`, its exit code and reason, its
   *  history capped at 1,000 rows) until `terminal.rm`, and OpenRig never starts a seat with `rm`, so `on` holds
   *  already: this only proves the seat has a terminal. There is no way to turn it off for a running terminal, so `off`
   *  is accepted with a warning and changes nothing. */
  /** The SeatTerminalSurface hold (workspaces-19wdz, F506): hc holds every finished terminal already, so this proves the seat has one. */
  holdPane(seat: string): Promise<TmuxResult> {
    return this.setRemainOnExit(seat, true);
  }

  async setRemainOnExit(seat: string, on: boolean): Promise<TmuxResult> {
    try {
      if ((await this.find(seat)) === null) return { ok: false, code: "session_not_found", message: `${seat}: no terminal` };
    } catch (err) {
      return failure(err, seat);
    }
    return on ? { ok: true } : { ok: true, warnings: [`${seat}: hc keeps a finished terminal readable until it is removed; remain-on-exit cannot be turned off`] };
  }

  /** A pane-local option as a cutover reads it back. The one that has a meaning on hc is `remain-on-exit`: it reads `on` for a
   *  terminal that exists, because a finished hc terminal stays readable until `terminal.rm` (see setRemainOnExit), and
   *  null for any other option. `undefined` (could not be read) when the core cannot be asked, and null when the terminal is
   *  not there, so the cutover's check that the pane is held still refuses a pane that is gone. */
  async paneLocalOption(target: string, option: string): Promise<string | null | undefined> {
    if (option !== "remain-on-exit") return null;
    try {
      return (await this.find(target)) === null ? null : "on";
    } catch {
      return undefined;
    }
  }

  /** Has the seat's program ended? Also true when the terminal is gone (a known-missing pane proves the cutover). An
   *  unreachable core is not dead. */
  async isPaneDead(seat: string): Promise<boolean> {
    try {
      const terminal = await this.find(seat);
      return terminal === null || terminal.state === "finished";
    } catch {
      return false;
    }
  }

  /** A private probe's terminal (the metadata probe, `rig doctor`'s seat-shell probe): a login shell under the probe's own name, labelled as a probe and never as
   *  a seat. It cannot reuse a live terminal of that name (`name_taken`, atomic) or a managed seat's name. Remove it
   *  with killSession. */
  async createProbeSession(name: string, cwd?: string): Promise<TmuxResult> {
    if (this.options.isManagedSeat?.(name)) return { ok: false, code: "guard_target_managed", message: "A probe cannot reuse a managed seat." };
    const daemon = this.options.daemonEnv ?? process.env;
    let launch: ReturnType<typeof seatEnvironment>;
    try {
      launch = seatEnvironment({}, daemon);
    } catch (err) {
      return { ok: false, code: "invalid_env", message: (err as Error).message };
    }
    const loginShell = daemon["SHELL"] !== undefined && daemon["SHELL"].length > 0 ? daemon["SHELL"] : "/bin/sh";
    const argv = ["env", ...launch.unset.flatMap((key) => ["-u", key]), loginShell, "-l"];
    try {
      const started = await this.client.call<{ address: string }>("terminal.run", {
        argv, env: launch.env, name: hcTerminalName(name), labels: { [PROBE_LABEL]: name },
        ...(cwd != null ? { cwd } : {}), no_parent: true, no_notify: true, outlive_parent: true,
      });
      this.freshProbes.set(name, started.address);
      return { ok: true };
    } catch (err) {
      if (err instanceof HcError && err.kind === "name_taken") return { ok: false, code: "duplicate_session", message: `duplicate session: ${name}` };
      return (await refusedLaunch(this.client, err, name)) ?? failure(err, name);
    }
  }

  /** The terminal a target names: a seat's canonical name (the live terminal, else the latest finished one) or the address that
   *  replaces a pane id (`t7`: that very terminal, live or finished). Callers hold the pane id their binding registered and pass it
   *  here: an address read as a seat name found nothing, so a cutover judged the live retiree "dead" without signalling it.
   *  Only an address is read specially. A name is hashed exactly as given, as probeSession, createSession and the launch do: this
   *  is where a seat is killed, and a leading `=` (tmux's exact marker, which `hcTerminalRef` strips for the readers) must not
   *  turn the kill of a seat called `=worker` into the kill of `worker` (exact-session-probe.test.ts). Null when it positively is not there. */
  private async find(target: string): Promise<HcTerminal | null> {
    const ref = hcExactTerminalRef(target);
    if (ref === null) return null;
    try {
      return await this.client.call<HcTerminal>("terminal.get", { terminal: ref });
    } catch (err) {
      if (err instanceof HcError && err.kind === "not_found") return null;
      throw err;
    }
  }
}

/** Labels without the launch-env labels (values and presence marks) a launch writes from its env (hc-identity.ts): a respawn writes
 *  them again from its own env, so none outlives the env it described. */
function withoutLaunchEnvLabels(labels: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !key.startsWith(SESSION_ENV_LABEL_PREFIX) && !key.startsWith(SESSION_ENV_PRESENT_PREFIX)));
}

const BARE_SHELL_PATH = /^\/[A-Za-z0-9_./+-]+$/;
const SINGLE_QUOTED_SHELL_PATH = /^'(\/[A-Za-z0-9_./+\- ]+)'$/;
const DOUBLE_QUOTED_SHELL_PATH = /^"(\/[A-Za-z0-9_./+\- ]+)"$/;

/** Unwrap a single bare absolute shell path (the configured default shell verbatim, an unquoted
 *  shell path without whitespace, or a single-word single/double-quoted shell path without shell
 *  metacharacters or expansions), or null for any command/script that must run through `/bin/sh -c`. */
function bareShellPath(trimmed: string, defaultShell: string): string | null {
  const configured = defaultShell.trim();
  if (configured.startsWith("/") && !configured.endsWith("/") && trimmed === configured) {
    return trimmed;
  }
  if (BARE_SHELL_PATH.test(trimmed) && !trimmed.endsWith("/")) {
    return isShellForeground(basename(trimmed), defaultShell) ? trimmed : null;
  }
  const quoted = SINGLE_QUOTED_SHELL_PATH.exec(trimmed) ?? DOUBLE_QUOTED_SHELL_PATH.exec(trimmed);
  const unquoted = quoted?.[1];
  if (unquoted !== undefined && !unquoted.endsWith("/") && isShellForeground(basename(unquoted), defaultShell)) {
    return unquoted;
  }
  return null;
}

/** Argv tail for a respawned terminal: a blank shell request (omitted, blank, or an explicit bare shell path
 *  passed by tmux KI-14 callers like SuccessorSessionLauncher) launches that shell directly with `-l`, never
 *  wrapped in `/bin/sh -c <shell>` (which on Linux dash leaves a non-exec parent `sh` owning the tty pgrp once
 *  the agent runs `exec`). Arbitrary commands and compound shell scripts still run through `/bin/sh -c`. */
function respawnProgramArgv(command: string | undefined, defaultShell: string): string[] {
  if (command === undefined) return [defaultShell, "-l"];
  const trimmed = command.trim();
  if (trimmed === "") return [defaultShell, "-l"];
  const shellPath = bareShellPath(trimmed, defaultShell);
  if (shellPath !== null) return [shellPath, "-l"];
  return ["/bin/sh", "-c", command];
}

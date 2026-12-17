/**
 * The terminal a seat runs in, as the domain needs it (workspaces-pocg.2, unit 2c). Four narrow ports, each a coherent role a domain service plays
 * toward a seat's terminal, and the types they speak in. The domain owns all of it; an adapter implements the ports and the
 * composition root (startup.ts) hands it to the services. No consumer needs to know which multiplexer is behind it.
 *
 *   SeatDelivery      hand a message or keystrokes to a seat's terminal, through the delivery guard
 *   PaneObservation   read what a seat's pane is running and showing
 *   SessionLifecycle  a seat's terminal session exists, is created, probed, respawned, ended
 *   SessionControl    mark a session with its seat, hold its pane, and read its environment and viewing client
 *
 * A service takes the intersection of the ports it uses, never the whole adapter.
 */
import type { SeatDeliveryGuard } from "./seat-delivery-guard.js";
import type { MessageHandOff, MessageId } from "./seat-messaging/ports.js";
import type { ShellExecOptions } from "./shell-exec.js";
import type { SessionName } from "./session-name.js";
import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { Clock } from "./time-values.js";
import type { RigId } from "./rig-id.js";

/**
 * What a terminal failure established about the terminal server itself (workspaces-91qk). `not_running`: the server answered that none is
 * running where the daemon looks for it, so no session can exist there. An adapter sets it only on that answer, translated from its
 * backend's own words; a failure without it says nothing about the server. The domain decides on this value, never on a message.
 */
export type TerminalServerState = "not_running";

/** How a terminal operation ended. `message` is for people; decisions read `code` and `server`. */
export type TerminalResult =
  | { ok: true; warnings?: string[] }
  | { ok: false; code: string; message: string; server?: TerminalServerState };

/** A pane of a seat's terminal session. */
export interface TerminalPane {
  id: string;
  index: number;
  cwd: string;
  width: number;
  height: number;
  active: boolean;
}

/** A session of the terminal server. */
export interface TerminalSession {
  name: string;
  windows: number;
  created: string;
  attached: boolean;
}

/** A window of a seat's terminal session. */
export interface TerminalWindow {
  index: number;
  name: string;
  panes: number;
  active: boolean;
}

/**
 * A terminal client: the human's own terminal looking at a session. `name` is what a switch names the client by; `session` is the session it is
 * CURRENTLY viewing (possibly the wrong or a dead one, which is exactly the case a retarget recovers).
 */
export interface TerminalClient {
  name: string;
  session: string;
}

/**
 * Whether a seat's terminal session exists. `absent` is positive evidence; `transport_unavailable` means the terminal server could not be reached
 * and existence was NOT determined. The two are never interchangeable.
 */
export type SessionPresence =
  | { state: "present" }
  | { state: "absent" }
  | { state: "transport_unavailable"; cause: string; server?: TerminalServerState };

/** One pane's text from a batched capture, with the time its chunk was read. `text` is null for a session that is gone or an empty capture. */
export interface PaneCapture { text: string | null; capturedAt: Date; /** The listing lacked the session. */ missing?: true }

/** One listing of every session the terminal server has, and each one's current-window activity. */
export interface SessionWindowSnapshot {
  /** Epoch ms when the read started. */
  at: number;
  /** Every session the listing named. A session absent from it does not exist on the server at that moment. */
  sessions: Set<string>;
  /** Each session's current-window activity (epoch seconds), when well formed. */
  activity: Map<string, number>;
  /** Each session's current window and that window's active pane: what a bare session name resolves to. */
  targets: Map<string, string>;
}

/**
 * Whether a snapshot shows `session` absent from the server. Only a listing that names at least one session is taken as an answer: an empty one
 * (a server with no sessions, or a reply nobody recognised) never makes every running seat look gone at once.
 */
export function snapshotLacks(snapshot: SessionWindowSnapshot | null | undefined, session: string): boolean {
  return snapshot != null && snapshot.sessions.size > 0 && !snapshot.sessions.has(session);
}

/** How many panes one batched capture reads in a single command. */
export const CAPTURE_BATCH = 24;

/** What a launch knows about a seat that its environment does not say. A terminal host that cannot use it ignores it. */
export interface SeatLaunchHints {
  /** The seat declared `remote_control: true`, so the host keeps the names that switch it off away from the seat. */
  remoteControl?: boolean;
}

/**
 * Whether a delivery may go to a seat whose program is blocked on a dialog. `refuse` (the default) leaves the seat's dialog alone; `allow` is for the
 * callers that answer one: a trust prompt's Enter, an update prompt's option. A host with no such dialog state ignores it.
 */
export type BlockedDeliveryPolicy = "refuse" | "allow";

export interface SeatDelivery {
  /** The guard every delivery to a managed seat goes through. Absent: unguarded (tests, a bare daemon). */
  deliveryGuard?: SeatDeliveryGuard | undefined;
  /** The held-message pump's hand-off. Absent: the pump is off. */
  messageHandOff?: MessageHandOff | undefined;
  /** Ends a message row nobody should still deliver and settles what its end settles (a replacement return whose last pending message it was,
   *  workspaces-pocg.34 Q605). The pump's hand-off does this when the pump runs; this is the same settlement without it. Absent: tests, a bare daemon. */
  messageCancel?: ((id: MessageId, reason: string, actor: string | null) => boolean) | undefined;
  /** Hand a message to the seat's terminal; `beforeInput` runs once the guard has admitted the write and before the first byte. */
  sendMessage(target: string, text: string, beforeInput?: () => void, options?: { bracketed?: boolean; blocked?: BlockedDeliveryPolicy }): Promise<TerminalResult>;
  /** Submit what is in the seat's input: what a person does by pressing Enter. The terminal adapter chooses the key (workspaces-43k2.69). */
  submitInput(target: string, beforeInput?: () => void, options?: { blocked?: BlockedDeliveryPolicy }): Promise<TerminalResult>;
}

/** What asking for a pane's pid answered. "gone": the terminal server positively said the pane is not there. "unknown": it could not be asked, or its answer
 *  is not a pid. A caller that needs positive proof of absence (a sweep that tells a person a seat left its pane) reads only "gone" as absence. */
export type PanePidRead = { readonly state: "pid"; readonly pid: number } | { readonly state: "gone" } | { readonly state: "unknown" };

/**
 * A pane listing as a decision reads it (workspaces-91qk): `absent` is the terminal's answer that the target is not there; `unknown`
 * is a listing that failed in a way the adapter does not recognise, which proves nothing about the target. Not every failure is unknown:
 * tmux's adapter, unchanged from before this type, lists no panes when the server socket is missing or refuses (`listPanes`), and reads
 * "can't find", "not found" or "no such" (a missing `tmux` binary included) as `absent`. Its one reader, restart-in-place's report after
 * a failed stop, therefore reports such a pane as gone; it acts on nothing, but the pane hold drops out of that report.
 */
export type PaneListRead =
  | { state: "listed"; panes: TerminalPane[] }
  | { state: "absent" }
  | { state: "unknown"; cause: string };

/** The three-valued pane listing; `listPanes` stays the read that throws, for the callers that treat any failure alike. */
export interface PaneListReads {
  readPanes(target: string): Promise<PaneListRead>;
}

/** The three-valued pane pid read; `getPanePid` stays the null-on-any-failure read the other callers use. */
export interface PanePidReads {
  readPanePid(paneId: string): Promise<PanePidRead>;
}

export interface PaneObservation {
  getPaneCommand(paneId: string, options?: ShellExecOptions): Promise<string | null>;
  getPanePid(paneId: string): Promise<number | null>;
  capturePaneContent(paneId: string, lines?: number, opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean }): Promise<string | null>;
  /** Optional styled composer evidence for the structural activity poller. */
  captureStyledComposer?(paneId: string): Promise<string | null>;
  capturePaneScreen(paneId: string): Promise<string | null>;
  listPanes(target: string): Promise<TerminalPane[]>;
  listWindows(sessionName: SessionName): Promise<TerminalWindow[]>;
  /** Many panes in one read; null when the terminal server could not be read. */
  capturePanesContent(targets: string[], lines: number, clock: Clock, opts?: { joinWrappedLines?: boolean }): Promise<Map<string, PaneCapture> | null>;
  /** Whether `capturePanesContent` reads this target as part of its batch; a target it does not is read on its own. */
  readsInCaptureBatch(target: string): boolean;
  /** Epoch seconds of a pane's last output; null when unknown. */
  readPaneLastActivity(paneId: string): Promise<number | null>;
  /** Every session's current-window activity (epoch seconds); null when the terminal server could not be read. */
  readAllSessionWindowActivity(): Promise<Map<string, number> | null>;
  /** One listing of every session, no older than `maxAgeMs` (0: read now); null when it could not be read. */
  readSessionWindowSnapshot(maxAgeMs?: number): Promise<SessionWindowSnapshot | null>;
  /** The process running in each pane (pid and command), keyed by pane; null when it could not be read. */
  readAllPaneProcesses(): Promise<Map<string, { pid: number; command: string | null }> | null>;
  /** Whether the pane's process has ended (the pane is kept for inspection). */
  isPaneDead(paneId: string): Promise<boolean>;
  /** The pane's whole scrollback, as text; null when it could not be read. */
  capturePaneHistory(paneTarget: string): Promise<string | null>;
}

export interface SessionLifecycle {
  createSession(name: string, cwd?: string, env?: Record<string, string>, hints?: SeatLaunchHints): Promise<TerminalResult>;
  /** A throwaway session for probing the host; it never reuses a managed seat's name. */
  createProbeSession(name: string, cwd?: string): Promise<TerminalResult>;
  /** workspaces-43k2.69: a word the terminal takes in a session name, made from a label (a seat name, say): the terminal's name grammar is its own. */
  sessionNameFrom(label: string): string;
  probeSession(name: string): Promise<SessionPresence>;
  hasSession(name: string): Promise<boolean>;
  killSession(name: string): Promise<TerminalResult>;
  respawnPane(
    paneTarget: string,
    command?: string,
    opts?: { cwd?: string | undefined; env?: Record<string, string>; unsetEnv?: readonly string[] } & SeatLaunchHints,
  ): Promise<TerminalResult>;
  /** The launch's binding is complete: a fresh managed session is no longer treated as just launched. */
  finishLaunchBinding(session: string): void;
  /** Make sure the terminal server is running. */
  startServer(): Promise<TerminalResult>;
  listSessions(): Promise<TerminalSession[]>;
  /** Hold a pane: keep it after its process ends, so what it printed can still be read and a respawn can reuse it. How the
   *  terminal holds a pane is its own (workspaces-19wdz, F506); `restorePaneHold` puts the prior setting back. */
  holdPane(paneTarget: string): Promise<TerminalResult>;
  /** Signal the process running in a pane. */
  signalPaneProcess(paneId: string, signal: "TERM" | "KILL"): Promise<TerminalResult>;
  /** Signal a process by pid. */
  signalPid(pid: number, signal: "TERM" | "KILL"): Promise<TerminalResult>;
}

/** A pane's own hold setting as the terminal reads it: `setting` is the terminal's value, opaque to the domain (null when
 *  the pane sets none of its own), and `option` names the setting for a report. */
export type PaneHoldReading =
  | { readonly held: true; readonly option: string; readonly setting: string }
  | { readonly held: false; readonly option: string; readonly setting: string | null };

/** The seat a session holds, as markSeatIdentity writes it onto the session. */
export interface SeatIdentityMark {
  readonly nodeId: NodeId;
  readonly sessionName: string;
  readonly rigId: RigId;
  readonly rigName: string;
  readonly logicalId: LogicalId;
}

export interface SessionControl {
  /** Mark the session with the seat it holds, so the terminal itself names the seat. The marks are written one at a
   *  time; one the terminal refuses is skipped without a report, and one that throws ends the marking with that throw. */
  markSeatIdentity(sessionName: SessionName, seat: SeatIdentityMark): Promise<void>;
  /** Remove the seat marks from a session the seat is leaving. Best effort: nothing is reported and nothing throws. */
  clearSeatIdentity(sessionName: SessionName): Promise<void>;
  getSessionEnv(session: string, key: string): Promise<string | undefined>;
  /** Whether the session's environment names a variable; null when that could not be read. */
  hasSessionEnv(sessionName: SessionName, varName: string): Promise<boolean | null>;
  getDefaultShell(): Promise<string | null>;
  /** Whether the pane is held (kept after its program ends) by its own setting, with that setting as read, to be put back
   *  later with restorePaneHold. Undefined when it could not be read. */
  readPaneHold(paneTarget: string): Promise<PaneHoldReading | undefined>;
  /** Put the pane's own hold setting back to what readPaneHold read (a null setting: the pane sets none of its own). */
  restorePaneHold(paneTarget: string, setting: string | null): Promise<TerminalResult>;
  listClients(): Promise<TerminalClient[]>;
  switchClientWindow(client: string, session: SessionName, window: number): Promise<TerminalResult>;
}

/** Everything the domain may ask of a seat's terminal; a consumer narrows it with `Pick`, or takes just the ports it uses. */
export type SeatTerminalSurface = SeatDelivery & PaneObservation & SessionLifecycle & SessionControl;

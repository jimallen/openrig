import type { RigEventLog } from "./rig-event-log.js";
import type { SeatInventory } from "./node-inventory.js";
import { setOff } from "./active-occupant.js";
import type { RigRepository } from "./rig-repository.js";
import type { NativePermissionStore } from "./native-permission-store.js";
import type { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import type { PaneObservation, SessionControl, SessionLifecycle, TerminalClient, TerminalWindow } from "./seat-terminal.js";
import type { HostEnvironment } from "./host-environment.js";
import { SeatStatusService } from "./seat-status-service.js";
import { hcAttachCommand, tmuxAttachCommand } from "./attach-commands.js";
import type { LogicalId } from "./logical-id.js";
import { sessionName as mintSessionName } from "./session-name.js";

/**
 * OPR.0.4.3.26 — seat-recovery switch-client VIEW retarget.
 *
 * Points an already-attached tmux client (a human terminal) at the
 * seat's canonical session/window. It is deliberately VIEW-ONLY: the only
 * dependencies are `rigRepo` (read, via SeatStatusService) and `tmuxAdapter`
 * (probe + switch). It holds NO SessionRegistry write surface, NO SessionReconciler,
 * NO SeatHandoverService, and never calls converge/reconcile — so it is
 * structurally incapable of mutating routing, bindings, sessions, transcripts,
 * or node identity. It composes AFTER the routing-repair verbs
 * (`reconcile-session` / seat handover) as a distinct step.
 */

const RECONCILE_GUIDANCE =
  `Repair routing first (${setOff("rig reconcile-session <session>")}, or ${setOff("rig seat handover <seat> ...")}), then re-run switch-client. switch-client only retargets a client's view; it never repairs routing.`;

function attachGuidance(session: string): string {
  return `Attach a client first: ${tmuxAttachCommand(session)}, then re-run switch-client. switch-client never opens a new terminal.`;
}

export interface SeatSwitchClientRequest {
  seatRef: string;
  /** Target a specific attached client; required when multiple are attached. */
  client?: string | null;
  /** Target window index; defaults to 0 (the canonical seat window). */
  toWindow?: number | null;
}

export interface SeatSwitchClientSuccess {
  seat_ref: string;
  session: string;
  window: number;
  target: string;
  client: string;
  /** VIEW-ONLY marker: switch-client never mutates routing/bindings/identity. */
  mutated: false;
  retargeted: true;
}

interface ClientRef {
  name: string;
  session: string;
}

export type SeatSwitchClientResult =
  | { ok: true; result: SeatSwitchClientSuccess }
  | {
      ok: false;
      code:
        | "seat_ref_required"
        | "seat_not_found"
        | "seat_ambiguous"
        | "missing_canonical_session"
        | "session_not_found"
        | "window_not_found"
        | "no_client"
        | "ambiguous_client"
        | "client_not_found"
        | "switch_failed"
        | "tmux_probe_failed"
        | "not_supported_on_host";
      message: string;
      guidance?: string;
      /** Attached clients, surfaced on the ambiguous / not-found paths so the
       *  operator can re-run with an explicit --client. */
      clients?: ClientRef[];
      matches?: Array<{ rig_name: string; logical_id: LogicalId; current_occupant: string | null }>;
    };

/** What retargeting a human's terminal client asks of the terminal: whether the session lives, its windows, the clients, and the switch. */
export type SeatSwitchClientTerminal = Pick<SessionLifecycle, "hasSession"> & Pick<PaneObservation, "listWindows"> & Pick<SessionControl, "listClients" | "switchClient">;

export class SeatSwitchClientService {
  private rigRepo: RigRepository;
  private readonly inventory: SeatInventory;
  private tmuxAdapter: SeatSwitchClientTerminal;
  private host: Pick<HostEnvironment, "hostKind">;
  private eventLog: RigEventLog;
  private readonly nativePermissions: NativePermissionStore;
  private readonly launchObservations: AppliedLaunchObservationStore;

  constructor(deps: { rigRepo: RigRepository; eventLog: RigEventLog; inventory: SeatInventory; nativePermissions: NativePermissionStore; launchObservations: AppliedLaunchObservationStore; tmuxAdapter: SeatSwitchClientTerminal; host: Pick<HostEnvironment, "hostKind"> }) {
    this.rigRepo = deps.rigRepo;
    this.nativePermissions = deps.nativePermissions;
    this.launchObservations = deps.launchObservations;
    this.inventory = deps.inventory;
    this.eventLog = deps.eventLog;
    if (!deps.rigRepo.isConnectionSharedBy(deps.nativePermissions)) throw new Error("SeatSwitchClientService: nativePermissions must share the same db handle");
    if (!deps.rigRepo.isConnectionSharedBy(deps.launchObservations)) throw new Error("SeatSwitchClientService: launchObservations must share the same db handle");
    this.tmuxAdapter = deps.tmuxAdapter;
    this.host = deps.host;
  }

  /** Honest probe-failure result. The tmux adapter intentionally RETHROWS
   *  unexpected probe failures (permission / socket errors). Every probe here
   *  (hasSession / listWindows / listClients) routes a throw through this so it
   *  surfaces as a structured tmux_probe_failed (-> HTTP 502) that names the
   *  failed operation, never an unstructured 500. */
  private probeFailed(operation: string, err: unknown): SeatSwitchClientResult {
    return {
      ok: false,
      code: "tmux_probe_failed",
      message: `tmux ${operation} probe failed: ${err instanceof Error ? err.message : String(err)}`,
      guidance: RECONCILE_GUIDANCE,
    };
  }

  async switchClient(req: SeatSwitchClientRequest): Promise<SeatSwitchClientResult> {
    // 1. Resolve seat -> canonical session, READ-ONLY (no binding mutation).
    const statusService = new SeatStatusService({ rigRepo: this.rigRepo, eventLog: this.eventLog, inventory: this.inventory, nativePermissions: this.nativePermissions, launchObservations: this.launchObservations });
    const status = statusService.getStatus(req.seatRef);
    if (!status.ok) {
      // Propagate the read-only resolution errors verbatim (seat_ref_required /
      // seat_not_found / seat_ambiguous, incl. the ambiguity match list).
      if (status.code === "seat_ambiguous") {
        return { ok: false, code: "seat_ambiguous", message: status.message, guidance: status.guidance, matches: status.matches };
      }
      return { ok: false, code: status.code, message: status.message, guidance: status.guidance };
    }

    const session = status.status.current_occupant;
    if (!session) {
      return {
        ok: false,
        code: "missing_canonical_session",
        message: `Seat "${req.seatRef}" has no canonical tmux session to view.`,
        guidance: RECONCILE_GUIDANCE,
      };
    }

    // hc has no attached clients to retarget: the Herdr app shows a seat by its label, and a viewer is opened, not switched
    // (`HcViewer.listClients` and `switchClient` say so by design). That is a property of the host, so it is answered before
    // anything is probed: not a tmux probe failure, and nothing for `rig reconcile-session` to repair.
    if (this.host.hostKind() === "hc") {
      return {
        ok: false,
        code: "not_supported_on_host",
        message: "switch-client retargets an attached tmux client, and seats run on hc, which has no attached clients to retarget.",
        guidance: `Open the seat instead: ${hcAttachCommand(session)}, or find it by its label in the Herdr app.`,
      };
    }
    // 2. Probe the canonical session (read-only). A genuine probe failure
    //    (permission, etc.) is surfaced honestly rather than swallowed.
    let sessionLive: boolean;
    try {
      sessionLive = await this.tmuxAdapter.hasSession(session);
    } catch (err) {
      return this.probeFailed(`has-session for "${session}"`, err);
    }
    if (!sessionLive) {
      return {
        ok: false,
        code: "session_not_found",
        message: `Canonical session "${session}" for seat "${req.seatRef}" is not live.`,
        guidance: RECONCILE_GUIDANCE,
      };
    }

    // 3. Resolve the target window. Default = 0 (the canonical seat window).
    //    An explicit --to-window is verified against the live session so the
    //    operator gets actionable guidance, never a raw tmux failure.
    const windowIndex = req.toWindow ?? 0;
    if (req.toWindow != null) {
      let windows: TerminalWindow[];
      try {
        windows = await this.tmuxAdapter.listWindows(mintSessionName(`=${session}`)) // `=` is tmux's exact-match target prefix on a session's name;
      } catch (err) {
        return this.probeFailed(`list-windows for "${session}"`, err);
      }
      if (!windows.some((w) => w.index === req.toWindow)) {
        const available = windows.map((w) => w.index).join(", ") || "none";
        return {
          ok: false,
          code: "window_not_found",
          message: `Window ${req.toWindow} does not exist in session "${session}".`,
          guidance: `Available windows: ${available}.`,
        };
      }
    }

    // 4. Select the attached client to retarget.
    let clients: TerminalClient[];
    try {
      clients = await this.tmuxAdapter.listClients();
    } catch (err) {
      return this.probeFailed("list-clients", err);
    }
    if (clients.length === 0) {
      return {
        ok: false,
        code: "no_client",
        message: `No attached tmux client to retarget for seat "${req.seatRef}".`,
        guidance: attachGuidance(session),
      };
    }

    let targetClient: string;
    if (req.client) {
      const match = clients.find((cl) => cl.name === req.client);
      if (!match) {
        return {
          ok: false,
          code: "client_not_found",
          message: `No attached client named "${req.client}".`,
          guidance: "Re-run with a --client from the attached clients list.",
          clients: clients.map((cl) => ({ name: cl.name, session: cl.session })),
        };
      }
      targetClient = match.name;
    } else if (clients.length === 1) {
      targetClient = clients[0]!.name;
    } else {
      // Never silently retarget one of several humans' views — force an
      // explicit --client selection.
      return {
        ok: false,
        code: "ambiguous_client",
        message: `Multiple attached clients; specify one with --client <name>.`,
        guidance: "Re-run with --client set to one of the attached clients.",
        clients: clients.map((cl) => ({ name: cl.name, session: cl.session })),
      };
    }

    // 5. Retarget the client's VIEW (the only side effect; not a mutation of
    //    OpenRig routing/identity).
    const target = `${session}:${windowIndex}`;
    // The canonical session may have ended since the probes; never switch to a prefix sibling.
    const switchResult = await this.tmuxAdapter.switchClient(targetClient, `=${target}`);
    if (!switchResult.ok) {
      return {
        ok: false,
        code: "switch_failed",
        message: `tmux switch-client failed: ${switchResult.message}`,
        guidance: RECONCILE_GUIDANCE,
      };
    }

    return {
      ok: true,
      result: {
        seat_ref: req.seatRef,
        session,
        window: windowIndex,
        target,
        client: targetClient,
        mutated: false,
        retargeted: true,
      },
    };
  }
}

import type { MonotonicClock } from "../domain/monotonic-clock.js";
import type { SeatDeliveryGuard } from "../domain/seat-delivery-guard.js";
import type { Clock } from "../domain/time-values.js";
import { HcAttach } from "./hc-attach.js";
import { HcCapture } from "./hc-capture.js";
import type { TerminalModes } from "./hc-modes.js";
import { HcClient } from "./hc-client.js";
import { HcHost } from "./hc-host.js";
import { HcIdentity } from "./hc-identity.js";
import { HcInput } from "./hc-input.js";
import { HcLifecycle } from "./hc-lifecycle.js";
import { SeatLaunchRecords } from "./hc-seat.js";
import { createPlacementNameRestorer, type PlacementNameOptions, type PlacementNameRestorer } from "./hc-placement-names.js";
import type { AppPort } from "./hc-placement.js";
import { HcViewer } from "./hc-viewer.js";
import { TmuxAdapter, type SessionWindowSnapshot, type TmuxResult } from "./tmux.js";
import { nodeId as mintNodeId, type NodeId } from "../domain/node-id.js";
import type { ViewOpen } from "./hc-viewer.js";
import type { TmuxCursorPosition } from "./tmux.js";
import type { TerminalClient, TerminalResult } from "../domain/seat-terminal.js";

function refuseTmux(what: string): Error {
  return new Error(`hc seat host: a tmux path was reached (${what}); this method has no hc replacement`);
}

export interface HcAdapterOptions {
  app?: AppPort;
  placementNames?: PlacementNameOptions;
  clock: Clock;
  monotonicClock: MonotonicClock;
}

/** The seat host on herdr-core with the tmux adapter's surface, so its 58 referring files stay put at the switch. Each area
 *  lives in its own module; this class only joins them and answers what has no meaning on hc. It extends TmuxAdapter for
 *  the type alone: its exec refuses, so a method missed here fails loudly and can never run tmux. */
export class HcAdapter extends TmuxAdapter {
  readonly client: HcClient;
  override readonly hostKind = "hc" as const;
  override readonly terminalOptionDefaultsSupported: boolean = false;
  private readonly identity: HcIdentity;
  private readonly capture: HcCapture;
  /** What the seats' terminals were made with, shared by the host that makes them and the lifecycle that respawns them (OF-200); it outlives a rewire. */
  private readonly launches = new SeatLaunchRecords();
  /** 0: a new shell has not had a launch sent; 1: its first launch, or a direct respawn, has no predecessor scrollback. */
  private readonly freshTerminalLaunch: Map<string, 0 | 1> = new Map();
  private readonly preLaunchModes: Map<string, TerminalModes | null> = new Map();
  private wired?: { guard: SeatDeliveryGuard | undefined; host: HcHost; input: HcInput; lifecycle: HcLifecycle; viewer: HcViewer };

  /** OF-281: puts a relaunched seat's Herdr space and tab names back. Absent without an app port. */
  private readonly placementNames: PlacementNameRestorer | undefined;

  /** `app` is the Herdr app's command port (`herdr-app`); the daemon passes it, a suite does not, and then no name is restored. */
  constructor(client: HcClient, options: HcAdapterOptions) {
    super((cmd) => Promise.reject(refuseTmux(cmd)), undefined, (argv) => Promise.reject(refuseTmux(argv.join(" "))));
    this.client = client;
    this.placementNames = options.app ? createPlacementNameRestorer(options.app, options.placementNames) : undefined;
    this.identity = new HcIdentity(client, { clock: options.clock, monotonicClock: options.monotonicClock });
    this.capture = new HcCapture(client, { monotonicClock: options.monotonicClock });
  }

  /** The daemon tells the host how to rebuild a seat's launch env after its own restart (see SeatLaunchRecords.rebuildFrom). */
  rebuildSeatEnvFrom(rebuild: Parameters<SeatLaunchRecords["rebuildFrom"]>[0]): void { this.launches.rebuildFrom(rebuild); }
  /** workspaces-8en0: on hc a respawn's fresh seat credential is added by the launch records (HcLifecycle), not the tmux path this class extends. */
  override issueSeatCredentialsWith(issuer: Parameters<SeatLaunchRecords["issueCredentialsWith"]>[0]): void { this.launches.issueCredentialsWith(issuer); }
  /** The env a respawn of a seat gets when this daemon kept no record of its launch and only `identity` (the labels' names) survives. */
  restartEnvOf(identity: Record<string, string>): Record<string, string> { return this.launches.restartEnv(identity); }

  /** startup sets deliveryGuard after construction, as it does on the tmux adapter, so the guarded parts follow it. */
  private parts(): NonNullable<HcAdapter["wired"]> {
    const guard = this.deliveryGuard;
    if (!this.wired || this.wired.guard !== guard) {
      const client = this.client;
      // The same core as every other call: a default attach would resolve the socket from the env on its own.
      const opener = new HcAttach(client.socketPath);
      const lifecycle = new HcLifecycle(client, { ...(guard ? { guard, isManagedSeat: (name: string) => !!guard.maybeTarget(name) } : {}), launches: this.launches, ...(this.placementNames ? { placementNames: this.placementNames } : {}), onRespawn: (seat, command, shell) => {
        this.wired?.input.forgetLaunch(seat);
        this.preLaunchModes.delete(seat);
        this.freshTerminalLaunch.set(seat, command === undefined || command === shell ? 0 : 1);
      } });
      const input = new HcInput(client, opener, guard ? { guard, admission: lifecycle } : {});
      this.wired = {
        guard,
        host: new HcHost(client, { ...(guard ? { ownsLifecycle: (nodeId: NodeId) => guard.ownsLifecycle(nodeId) } : {}), launches: this.launches, ...(this.placementNames ? { placementNames: this.placementNames } : {}) }),
        input,
        lifecycle,
        // A person at a view may answer a dialog, which a delivery refuses by default.
        viewer: new HcViewer({
          client, opener, capture: this.capture,
          input: {
            keys: (name, keys) => input.sendKeys(name, keys, undefined, { blocked: "allow" }),
            paste: (name, text) => input.sendText(name, text, undefined, { blocked: "allow" }),
            ...(guard ? { humanInput: <T>(name: string, fn: () => Promise<T>) => guard.humanInput(name, fn) } : {}),
          },
        }),
      };
    }
    return this.wired;
  }

  // Viewers. `view` makes this a stream host: without it a broker built from the adapter falls back to pipe-pane, which hc refuses.
  view(...a: Parameters<HcViewer["view"]>): Promise<ViewOpen> { return this.parts().viewer.view(...a); }
  readHistory(...a: Parameters<HcViewer["readHistory"]>): Promise<string | null> { return this.parts().viewer.readHistory(...a); }
  pressKeys(...a: Parameters<HcViewer["pressKeys"]>): Promise<TerminalResult> { return this.parts().viewer.pressKeys(...a); }
  pasteText(...a: Parameters<HcViewer["pasteText"]>): Promise<TerminalResult> { return this.parts().viewer.pasteText(...a); }
  override getPaneCursorPosition(...a: Parameters<HcViewer["getPaneCursorPosition"]>): Promise<TmuxCursorPosition | null> { return this.parts().viewer.getPaneCursorPosition(...a); }
  override startPipePane(...a: Parameters<HcViewer["startPipePane"]>): Promise<TerminalResult> { return this.parts().viewer.startPipePane(...a); }
  override stopPipePane(...a: Parameters<HcViewer["stopPipePane"]>): Promise<TerminalResult> { return this.parts().viewer.stopPipePane(...a); }
  override resizeWindow(...a: Parameters<HcViewer["resizeWindow"]>): Promise<TerminalResult> { return this.parts().viewer.resizeWindow(...a); }
  override listClients(): Promise<TerminalClient[]> { return this.parts().viewer.listClients(); }
  override switchClient(...a: Parameters<HcViewer["switchClient"]>): Promise<TerminalResult> { return this.parts().viewer.switchClient(...a); }
  override switchClientWindow(client: string, session: Parameters<TmuxAdapter["switchClientWindow"]>[1], window: number): Promise<TerminalResult> { return this.parts().viewer.switchClient(client, `=${session}:${String(window)}`); }

  // Launch and presence
  override probeSession(...a: Parameters<HcHost["probeSession"]>): ReturnType<HcHost["probeSession"]> { return this.parts().host.probeSession(...a); }
  override hasSession(...a: Parameters<HcHost["hasSession"]>): ReturnType<HcHost["hasSession"]> { return this.parts().host.hasSession(...a); }
  override async createSession(...a: Parameters<HcHost["createSession"]>): ReturnType<HcHost["createSession"]> {
    const { guard, host, lifecycle } = this.parts();
    const created = await host.createSession(...a);
    const nodeId = a[2]?.["OPENRIG_NODE_ID"];
    if (created.ok && guard && nodeId) lifecycle.noteLaunched(a[0], mintNodeId(nodeId));
    if (created.ok) { this.parts().input.forgetLaunch(a[0]); this.preLaunchModes.delete(a[0]); this.freshTerminalLaunch.set(a[0], 0); }
    return created;
  }

  // Input
  override sendText(...a: Parameters<HcInput["sendText"]>): ReturnType<HcInput["sendText"]> { return this.parts().input.sendText(...a); }
  override sendKeys(...a: Parameters<HcInput["sendKeys"]>): ReturnType<HcInput["sendKeys"]> { return this.parts().input.sendKeys(...a); }
  override async sendShellCommand(...a: Parameters<HcInput["sendShellCommand"]>): ReturnType<HcInput["sendShellCommand"]> {
    const preLaunch = a[3]?.asTerminalProgram && !a[3].preserveVisibleScreen
      ? await this.capture.terminalModes(a[0]).catch(() => null) : null;
    const result = await this.parts().input.sendShellCommand(...a);
    if (result.ok) {
      this.preLaunchModes.set(a[0], preLaunch);
      const phase = this.freshTerminalLaunch.get(a[0]);
      if (phase === 0) this.freshTerminalLaunch.set(a[0], 1);
      else if (phase === 1) this.freshTerminalLaunch.delete(a[0]);
    }
    return result;
  }
  override launchLinePending(...a: Parameters<HcInput["launchLinePending"]>): ReturnType<HcInput["launchLinePending"]> { return this.parts().input.launchLinePending(...a); }
  override launchScriptConsumed(target: string): Promise<boolean> { return this.parts().input.launchScriptConsumed(target); }
  override launchAnchor(...a: Parameters<HcInput["launchAnchor"]>): ReturnType<HcInput["launchAnchor"]> {
    return this.freshTerminalLaunch.has(a[0]) ? null : this.parts().input.launchAnchor(...a);
  }
  override launchScreenReset(target: string): boolean { return this.parts().input.launchScreenReset(target); }
  override launchMarker(target: string): string | null { return this.parts().input.launchMarker(target); }
  override launchScreenOnly(target: string): boolean;
  override launchScreenOnly(): boolean { return false; }
  override async launchModeTransition(target: string): Promise<boolean> {
    const before = this.preLaunchModes.get(target);
    if (!before || before.altScreen || before.mouse) return false;
    const current = await this.capture.terminalModes(target).catch(() => null);
    return !!current && (current.altScreen || current.mouse);
  }
  submitText(...a: Parameters<HcInput["submitText"]>): ReturnType<HcInput["submitText"]> { return this.parts().input.submitText(...a); }

  // Capture
  override capturePaneContent(...a: Parameters<HcCapture["capturePaneContent"]>): ReturnType<HcCapture["capturePaneContent"]> { return this.capture.capturePaneContent(...a); }
  override captureStyledComposer(paneId: string): Promise<string | null> { return this.capture.capturePaneContent(paneId, 20, { escapeSequences: true }); }
  override capturePaneScreen(...a: Parameters<HcCapture["capturePaneScreen"]>): ReturnType<HcCapture["capturePaneScreen"]> { return this.capture.capturePaneScreen(...a); }
  override capturePaneHistory(...a: Parameters<HcCapture["capturePaneHistory"]>): ReturnType<HcCapture["capturePaneHistory"]> { return this.capture.capturePaneHistory(...a); }
  override capturePanesContent(...a: Parameters<HcCapture["capturePanesContent"]>): ReturnType<HcCapture["capturePanesContent"]> { return this.capture.capturePanesContent(...a); }

  // Identity and listing
  override listSessions(...a: Parameters<HcIdentity["listSessions"]>): ReturnType<HcIdentity["listSessions"]> { return this.identity.listSessions(...a); }
  override listWindows(...a: Parameters<HcIdentity["listWindows"]>): ReturnType<HcIdentity["listWindows"]> { return this.identity.listWindows(...a); }
  override listPanes(...a: Parameters<HcIdentity["listPanes"]>): ReturnType<HcIdentity["listPanes"]> { return this.identity.listPanes(...a); }
  override readPanes(...a: Parameters<HcIdentity["readPanes"]>): ReturnType<HcIdentity["readPanes"]> { return this.identity.readPanes(...a); }
  override readPanePid(...a: Parameters<HcIdentity["readPanePid"]>): ReturnType<HcIdentity["readPanePid"]> { return this.identity.readPanePid(...a); }
  override getPanePid(...a: Parameters<HcIdentity["getPanePid"]>): ReturnType<HcIdentity["getPanePid"]> { return this.identity.getPanePid(...a); }
  override getPaneCommand(...a: Parameters<HcIdentity["getPaneCommand"]>): ReturnType<HcIdentity["getPaneCommand"]> { return this.identity.getPaneCommand(...a); }
  override readAllPaneProcesses(...a: Parameters<HcIdentity["readAllPaneProcesses"]>): ReturnType<HcIdentity["readAllPaneProcesses"]> { return this.identity.readAllPaneProcesses(...a); }
  override readSessionWindowSnapshot(...a: Parameters<HcIdentity["readSessionWindowSnapshot"]>): ReturnType<HcIdentity["readSessionWindowSnapshot"]> { return this.identity.readSessionWindowSnapshot(...a); }
  override readAllSessionWindowActivity(...a: Parameters<HcIdentity["readAllSessionWindowActivity"]>): ReturnType<HcIdentity["readAllSessionWindowActivity"]> { return this.identity.readAllSessionWindowActivity(...a); }
  override readPaneLastActivity(...a: Parameters<HcIdentity["readPaneLastActivity"]>): ReturnType<HcIdentity["readPaneLastActivity"]> { return this.identity.readPaneLastActivity(...a); }
  override setSessionOption(...a: Parameters<HcIdentity["setSessionOption"]>): ReturnType<HcIdentity["setSessionOption"]> { return this.identity.setSessionOption(...a); }
  override readSessionOption(...a: Parameters<HcIdentity["readSessionOption"]>): ReturnType<HcIdentity["readSessionOption"]> { return this.identity.readSessionOption(...a); }
  override getSessionOption(...a: Parameters<HcIdentity["getSessionOption"]>): ReturnType<HcIdentity["getSessionOption"]> { return this.identity.getSessionOption(...a); }
  override getSessionEnv(...a: Parameters<HcIdentity["getSessionEnv"]>): ReturnType<HcIdentity["getSessionEnv"]> { return this.identity.getSessionEnv(...a); }
  override hasSessionEnv(...a: Parameters<HcIdentity["hasSessionEnv"]>): ReturnType<HcIdentity["hasSessionEnv"]> { return this.identity.hasSessionEnv(...a); }

  // Lifecycle
  override async killSession(...a: Parameters<HcLifecycle["killSession"]>): ReturnType<HcLifecycle["killSession"]> {
    const result = await this.parts().lifecycle.killSession(...a);
    if (result.ok) { this.parts().input.forgetLaunch(a[0]); this.preLaunchModes.delete(a[0]); this.freshTerminalLaunch.delete(a[0]); }
    return result;
  }
  override respawnPane(...a: Parameters<HcLifecycle["respawnPane"]>): ReturnType<HcLifecycle["respawnPane"]> { return this.parts().lifecycle.respawnPane(...a); }
  override signalPid(...a: Parameters<HcLifecycle["signalPid"]>): ReturnType<HcLifecycle["signalPid"]> { return this.parts().lifecycle.signalPid(...a); }
  override signalPaneProcess(...a: Parameters<HcLifecycle["signalPaneProcess"]>): ReturnType<HcLifecycle["signalPaneProcess"]> { return this.parts().lifecycle.signalPaneProcess(...a); }
  override holdPane(...a: Parameters<HcLifecycle["holdPane"]>): ReturnType<HcLifecycle["holdPane"]> { return this.parts().lifecycle.holdPane(...a); }
  override setRemainOnExit(...a: Parameters<HcLifecycle["setRemainOnExit"]>): ReturnType<HcLifecycle["setRemainOnExit"]> { return this.parts().lifecycle.setRemainOnExit(...a); }
  override isPaneDead(...a: Parameters<HcLifecycle["isPaneDead"]>): ReturnType<HcLifecycle["isPaneDead"]> { return this.parts().lifecycle.isPaneDead(...a); }
  override getPaneLocalOption(...a: Parameters<HcLifecycle["paneLocalOption"]>): ReturnType<HcLifecycle["paneLocalOption"]> { return this.parts().lifecycle.paneLocalOption(...a); }
  override createProbeSession(...a: Parameters<HcLifecycle["createProbeSession"]>): ReturnType<HcLifecycle["createProbeSession"]> { return this.parts().lifecycle.createProbeSession(...a); }

  override finishLaunchBinding(session: string): void { this.parts().lifecycle.finishLaunchBinding(session); }

  // No meaning on hc: there is no server to start, no server or window options, and no pane-local options other than `remain-on-exit` (above).
  override startServer(): Promise<TmuxResult> { return Promise.resolve({ ok: true }); }
  override setServerOption(option: string, value: string): Promise<TmuxResult>;
  override setServerOption(): Promise<TmuxResult> { return Promise.resolve({ ok: true }); }
  override showServerOption(option: string): Promise<string | null>;
  override showServerOption(): Promise<string | null> { return Promise.resolve(null); }
  override setWindowOption(target: string, option: string, value: string): Promise<TmuxResult>;
  override setWindowOption(): Promise<TmuxResult> { return Promise.resolve({ ok: true }); }
  override restorePaneOption(pane: string, option: string, value: string | null): Promise<TmuxResult>;
  override restorePaneOption(): Promise<TmuxResult> { return Promise.resolve({ ok: true }); }
  /** The tmux adapter's cached listing; no poll loop shares one here, so a caller reads it fresh. */
  override peekSessionWindowSnapshot(maxAgeMs: number): SessionWindowSnapshot | null;
  override peekSessionWindowSnapshot(): SessionWindowSnapshot | null { return null; }
  override getDefaultShell(): Promise<string | null> {
    const shell = process.env["SHELL"];
    return Promise.resolve(shell !== undefined && shell.length > 0 ? shell : null);
  }
}

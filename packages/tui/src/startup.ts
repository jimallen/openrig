import { type DaemonClient, StartupRequestError } from "./daemon-client.js";
import { probeCrashCart, type CrashCartRenderOpts } from "./crash-cart/from-emit.js";
import { LocalReadingController } from "./local-reading.js";
import type { LocalRequest, LocalResult } from "./local-reading-lines.js";
import type { StartupRig, StartupSeat, StartupState } from "./startup-lines.js";
import { isStartupPrerequisites, isStartupRig } from "./startup-lines.js";
import { DaemonUnreachableError } from "./network-words.js";
import { DaemonRefusalError } from "./refusal.js";
import { displayHostUrl, redactHostUrlInText } from "@openrig/daemon/host-url-display";

export interface StartupDeps {
  client: DaemonClient;
  home: string;
  probe: () => Promise<string>;
  startDaemon: () => Promise<void>;
  onChange: () => void;
  onHelp?: () => void;
  readLocal?: (request: LocalRequest) => Promise<LocalResult>;
  onNative?: (seat: StartupSeat) => Promise<void>;
  onWork: (rig?: Pick<StartupRig, "rigId" | "rigName">, seat?: StartupSeat) => void | Promise<void>;
}

export class StartupController {
  private readonly deps: StartupDeps;
  readonly state: StartupState;
  private local?: LocalReadingController | undefined;
  private automaticEntry = true;
  /** Any user input, including Help and a control-socket command, owns navigation. */
  interacted(): void { this.automaticEntry = false; }
  constructor(deps: StartupDeps) {
    this.deps = deps;
    this.state = { connection: "probing", open: true, busy: false, page: "probe", target: displayHostUrl(deps.client.baseUrl),
      home: deps.home, notice: "Reading startup state…", detail: "", expanded: false,
      selected: 0, scroll: 0, rigs: [] };
  }
  private changed() { this.deps.onChange(); }
  private async run(action: () => Promise<void>) {
    if (this.state.busy) return undefined;
    this.state.busy = true;
    this.changed();
    try { await action(); }
    catch (error) {
      this.state.notice = redactHostUrlInText(error instanceof Error ? error.message : String(error), this.deps.client.baseUrl);
      this.state.detail = this.state.notice;
      if (error instanceof DaemonRefusalError && this.state.connection === "probing") {
        this.state.connection = "unverified";
        this.state.page = "unavailable";
      }
      if (error instanceof StartupRequestError && (error.status === 401 || error.status === 403 || error.result.freshAllowed === false)) {
        this.state.freshBlocked = this.state.notice;
      }
      if (error instanceof DaemonRefusalError && (error.refusal.status === 401 || error.refusal.status === 403 || error.freshAllowed === false)) {
        this.state.freshBlocked = this.state.notice;
      }
      return error;
    } finally { this.state.busy = false; this.changed(); }
    return undefined;
  }
  async open(origin: "ambient" | "action" = "ambient"): Promise<void> {
    this.interacted();
    this.local?.close(); this.local = undefined; this.state.local = undefined;
    this.state.open = true; this.state.consent = undefined;
    // workspaces-0xmq9: the read below draws its own busy frame first. Drawing here too would show the last rig list as actionable for a
    // moment while keys are still dropped by the read (G185 pressed Enter into it). Draw here only when no read will start.
    if (this.state.busy || this.state.recoveryRefused) this.changed();
    await this.refresh(origin);
  }
  async refresh(origin: "ambient" | "action" = "ambient"): Promise<unknown> {
    if (this.state.recoveryRefused) return;
    return this.run(async () => {
      this.state.consent = undefined;
      this.state.connection = "probing";
      this.state.notice = "Reading actual state…";
      let rigs: { id: string; name: string }[];
      try {
        // Normal entry uses the selected target's authenticated read and its existing
        // deadline. The shorter recovery probe is not a prerequisite for reading work.
        const raw = await this.deps.client.rigsSummary({ required: true });
        if (!Array.isArray(raw) || !raw.every((r: unknown): r is { id: string; name: string } => !!r && typeof r === "object" && "id" in r && typeof r.id === "string" && "name" in r && typeof r.name === "string")) {
          throw new Error("The daemon did not return a usable rig list.");
        }
        rigs = raw;
      } catch (error) {
        if (error instanceof DaemonRefusalError) throw error;
        const probe = await probeCrashCart(this.deps.probe);
        if (probe.refusal) {
          this.state.recoveryRefused = true;
          (origin === "action" ? this.deps.client.forAction() : this.deps.client).reportProbeRefusal(probe.refusal);
        }
        const readError = redactHostUrlInText(error instanceof Error ? error.message : String(error), this.deps.client.baseUrl);
        this.state.probe = probe;
        // the details name the full address (the status line has it already, so its message names only the route)
        this.state.detail = unreachableDetail(redactHostUrlInText(error instanceof DaemonUnreachableError ? error.withAddress : readError, this.deps.client.baseUrl), probe);
        if (probe.daemonState === "down" && !probe.unavailable) {
          this.state.connection = "down";
          this.state.page = "down";
          this.state.notice = probe.crashCart?.mode === "first-run" ? "Welcome. This instance has no saved rigs yet." : "The daemon is stopped. Saved rigs remain available.";
        } else {
          this.state.connection = "unverified";
          this.state.page = "unavailable";
          this.state.notice = readError;
        }
        return;
      }
      this.state.probe = undefined;
      this.state.detail = "";
      this.state.connection = "up";
      this.state.rigs = rigs.sort((a, b) => Number(b.name === "kernel") - Number(a.name === "kernel") || a.name.localeCompare(b.name));
      const currentRig = this.state.rig;
      if (currentRig && this.state.rigs.some((r) => r.id === currentRig.rigId)) await this.readRig(currentRig.rigId);
      else { this.state.page = "rigs"; this.state.selected = 0; }
      this.state.notice = "Daemon connected. Choose what to bring back.";
      // Connected users can inspect work regardless of the rigs' lifecycle states.
      // Setup and recovery remain deliberate choices through Start and return.
      if (this.automaticEntry && this.state.open) {
        this.automaticEntry = false;
        this.state.open = false;
        void this.deps.onWork();
      }
    });
  }
  private async readRig(id: string, action = false): Promise<StartupRig> {
    const client = action ? this.deps.client.forAction() : this.deps.client;
    const rig = await client.startupRequest<StartupRig>(`/${encodeURIComponent(id)}`, undefined, value => isStartupRig(value) && value.rigId === id);
    rig.seats.sort((a, b) => Number(b.logicalId === "operator.agent") - Number(a.logicalId === "operator.agent") || a.logicalId.localeCompare(b.logicalId));
    this.state.rig = rig;
    this.state.page = "seats";
    this.state.selected = Math.min(this.state.selected, Math.max(0, rig.seats.length - 1));
    this.state.consent = undefined;
    this.state.freshBlocked = undefined;
    return rig;
  }
  /** The first read of the rig list is in flight: the page has nothing to choose yet. */
  private firstRead(): boolean { return this.state.busy && this.state.page === "probe"; }
  async key(key: string): Promise<void> {
    if (this.state.recoveryRefused) return;
    // workspaces-xjvh: a key Startup has nothing to do with, taken during the first read, must not turn the automatic entry off
    // (the person would be left on Startup with the command lost). Help and Local reading are acted on, so they own navigation.
    if (!this.firstRead() || ["?", "L", "l"].includes(key)) this.interacted();
    const s = this.state;
    // Read navigation is independent of the serialized effect/probe lane.
    if (key === "?") { this.deps.onHelp?.(); return; }
    if (key === "w") {
      s.consent = undefined; s.open = false; this.local?.close(); s.local = undefined;
      void this.deps.onWork(s.rig); this.changed(); return;
    }
    if (s.local && this.local) {
      if (!await this.local.key(key)) { s.local = undefined; this.local = undefined; }
      this.changed(); return;
    }
    if ((key === "L" || key === "l" && s.page !== "kernel")) {
      this.local = new LocalReadingController(this.deps.readLocal ?? (() => Promise.resolve({ error: "Local reader unavailable in this launcher" })), () => { this.changed(); });
      s.local = this.local.state; s.consent = undefined;
      if (s.page === "confirm") s.page = "seats";
      await this.local.load(); return;
    }
    if (key === "escape" && (s.busy || !["confirm", "seats", "kernel"].includes(s.page))) {
      s.consent = undefined; s.open = false; void this.deps.onWork(); this.changed(); return;
    }
    if (s.busy) return;
    if (key === "d") { s.expanded = !s.expanded; this.changed(); return; }
    if (key === "r") { await this.refresh("action"); return; }
    if (key === "escape") {
      s.consent = undefined; s.scroll = 0;
      if (s.page === "confirm") { s.page = "seats"; s.notice = "Fresh start declined. No new conversation was launched."; }
      else if (["seats", "kernel"].includes(s.page)) { s.page = "rigs"; s.rig = undefined; s.selected = 0; }
      this.changed(); return;
    }
    const count = s.page === "rigs" ? s.rigs.length : s.rig?.seats.length ?? 0;
    if (s.expanded && (key === "up" || key === "down")) {
      s.scroll = Math.max(0, s.scroll + (key === "down" ? 1 : -1)); this.changed(); return;
    }
    if (key === "up" || key === "down" || key.startsWith("select:")) {
      const index = key.startsWith("select:") ? Number(key.slice(7)) : s.selected + (key === "down" ? 1 : -1);
      s.selected = Math.max(0, Math.min(count - 1, index)); s.expanded = false; s.freshBlocked = undefined;
      this.changed(); return;
    }
    if (s.page === "down" && ["s", "enter"].includes(key)) {
      let confirmed = false;
      const isConfirmed = (): boolean => confirmed;
      await this.run(async () => { s.notice = "Starting this daemon only… seats will be selected next."; this.changed(); await this.deps.startDaemon(); confirmed = true; });
      const failure = s.notice;
      const refreshError = await this.refresh("action");
      if (!isConfirmed() && !(refreshError instanceof DaemonRefusalError)) { s.notice = failure; s.detail = failure; this.changed(); }
      return;
    }
    if (s.page === "rigs" && key === "k" && !s.rigs.some((r) => r.name === "kernel")) {
      await this.run(async () => {
        s.prerequisites = await this.deps.client.forAction().startupRequest("/prerequisites", undefined, isStartupPrerequisites);
        s.page = "kernel";
      }); return;
    }
    if (s.page === "kernel" && ["c", "l"].includes(key)) {
      await this.run(async () => {
        const runtime = key === "c" ? "codex" : "claude-code";
        s.notice = "Preparing kernel topology… no seats are being launched."; this.changed();
        const result = await this.deps.client.forAction().startupRequest<{ rigId: string }>("/kernel", { runtime });
        s.selected = 0; await this.readRig(result.rigId, true);
        s.notice = "Kernel prepared. The operator is recommended; choose the seat to start.";
      }); return;
    }
    const selectedRig = s.rigs[s.selected];
    if (s.page === "rigs" && key === "enter" && selectedRig) {
      await this.run(async () => { const id = selectedRig.id; s.selected = 0; await this.readRig(id, true); s.notice = "Only the selected seat will be started. Other seats retain their history."; }); return;
    }
    const rig = s.rig;
    const seat = rig?.seats[s.selected];
    if (s.page === "seats" && key === "t" && rig?.seats.some((seat) => seat.observed.state === "transport_unavailable")) {
      await this.run(async () => {
        s.notice = "Starting the terminal service only…"; this.changed();
        await this.deps.client.forAction().startupRequest("/terminal", {});
        await this.readRig(rig.rigId, true);
        s.notice = "Terminal service available. Choose the seat and conversation deliberately.";
      }); return;
    }
    if (s.page === "seats" && rig && seat && key === "o" && ["running", "attention_required"].includes(seat.observed.state)) {
      await this.run(async () => {
        if (!this.deps.onNative) throw new Error("Native terminal access is unavailable in this TUI launcher.");
        await this.deps.onNative(seat);
        await this.readRig(rig.rigId, true);
        s.notice = "Returned from the existing native terminal. Inspect its state before continuing.";
      }); return;
    }
    if (s.page === "seats" && rig && seat && key === "c" && seat.contextPending) {
      await this.launch(rig.rigId, seat, "continue"); return;
    }
    if (s.page === "seats" && rig && seat && key === "f" && seat.hasHistory && seat.freshAllowed !== false && !s.freshBlocked) {
      s.consent = { rigId: rig.rigId, seat: { ...seat } }; s.page = "confirm";
      this.changed(); return;
    }
    if (s.page === "confirm" && key === "y" && s.consent) {
      const consent = s.consent; s.consent = undefined; s.page = "seats";
      await this.launch(consent.rigId, consent.seat, "fresh"); return;
    }
    if (s.page === "seats" && rig && seat && key === "enter") {
      if (["running", "attention_required"].includes(seat.observed.state)) { s.open = false; void this.deps.onWork(rig, seat); this.changed(); return; }
      await this.launch(rig.rigId, seat, seat.hasHistory ? "resume" : "start");
    }
  }
  private async launch(rigId: string, seat: StartupSeat, action: string) {
    await this.run(async () => {
      this.state.notice = `${action === "resume" ? "Resuming" : "Starting"} ${seat.logicalId}…`;
      this.changed();
      let warnings: string[];
      try {
        const result = await this.deps.client.forAction().startupRequest<{ message?: string; status?: string; code?: string; warnings?: string[] }>(
          `/${encodeURIComponent(rigId)}/${encodeURIComponent(seat.logicalId)}`, { action, revision: seat.revision });
        this.state.notice = action === "fresh" ? "A new conversation was started with the configured context. Previous history is retained." : result.message ?? result.status ?? result.code ?? "Launch finished; inspect the observed state.";
        warnings = result.warnings ?? [];
        this.state.notice = [this.state.notice, ...warnings].join("\n");
      } catch (error) {
        if (error instanceof DaemonRefusalError) throw error;
        // Read effects after every failed/lost response. Never automatically replay a POST.
        await this.readRig(rigId, true).catch((readError: unknown) => { if (readError instanceof DaemonRefusalError) throw readError; });
        throw error;
      }
      const notice = this.state.notice;
      let refreshedRig: StartupRig;
      try {
        refreshedRig = await this.readRig(rigId, true);
      } catch (error) {
        if (error instanceof DaemonRefusalError) throw error;
        // The launch response is known; only this later observation failed.
        this.state.notice = `${notice}\nStatus refresh unavailable: ${redactHostUrlInText(error instanceof Error ? error.message : String(error), this.deps.client.baseUrl)}`;
        return;
      }
      this.state.selected = Math.max(0, refreshedRig.seats.findIndex((s) => s.nodeId === seat.nodeId));
      const observed = refreshedRig.seats[this.state.selected]?.observed;
      this.state.notice = observed && observed.state !== "running" ? [observed.detail, ...warnings].join("\n") : notice;
    });
  }
}

/** workspaces-yl3: why the startup read failed, in words: the read's error (it names the address and the cause) and the
 * crash cart's verdict. An absent verdict is said, never printed as "{}". */
function unreachableDetail(readError: string, probe: CrashCartRenderOpts): string {
  const evidence = probe.daemonEvidence;
  const verdict = probe.unavailable ? `Crash cart: ${probe.unavailable}`
    : probe.daemonState === "down" ? "Crash cart: the daemon is stopped."
    : probe.daemonState === "unverified" && evidence
      ? `Crash cart: the daemon could not be verified · pid ${evidence.pidState} · probe ${evidence.probeResult} · signal ${evidence.failedSignal}`
      : "Crash cart: the daemon answered its recovery probe.";
  return [readError, verdict].join("\n");
}

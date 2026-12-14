// Seat start consent (workspaces-pocg.8 F1; build-arch's review F1 of release-7 c4d904721).
//
// The rules that decide whether a seat may be started, resumed or replaced, and the consent revision they check, used to live in
// routes/startup.ts, where only an HTTP request could run them. They live here, in the seat-lifecycle context, behind outbound ports
// named in the domain's words; the route is one driving adapter (parse the request, map the answer to a status) and the ports'
// adapters are the tmux, lifecycle, instantiator and restore wiring it already owned.
//
// Invariants, in the order they are enforced:
//   1. A decision is made against the revision the operator saw. If the seat changed since (the revision is derived from the node,
//      its session history and its startup context), the answer is selection_changed and nothing is launched. It is checked
//      again after the prerequisite probe, which can take long enough for a seat to change.
//   2. A present or unprobeable pane is never overwritten, even on explicit fresh. Only a stopped seat may be launched;
//      transport_unavailable is let through for every action but fresh (the terminal server may simply not be running yet).
//   3. A seat whose runtime is unavailable or unauthenticated is not started: a fresh conversation cannot repair authentication.
//   4. `start` on a seat with prior history is refused (history_present); only an explicit fresh replaces a conversation.
//   5. A never-occupied kernel seat is launched only if it matches its installed definition.
//   6. A seat with history is resumed only when the restore plan says it can resume the original conversation.
//
// Reads go through ports; nothing here touches a database, a terminal, a file or a clock. The answer is a typed decision (no HTTP
// status, no body, no operator-facing text): the driving adapter maps each case to its own status and words.
import { createHash } from "node:crypto";
import { assessNativeResumeProbe } from "../native-resume-probe.js";
import { deriveCanonicalSessionName, deriveSessionName } from "../session-name.js";
import type { LogicalId } from "../logical-id.js";
import type { NodeId } from "../node-id.js";

export type SeatStartAction = "resume" | "start" | "fresh" | "continue";
export const SEAT_START_ACTIONS: readonly SeatStartAction[] = ["resume", "start", "fresh", "continue"];
export function isSeatStartAction(value: unknown): value is SeatStartAction {
  return typeof value === "string" && (SEAT_START_ACTIONS as readonly string[]).includes(value);
}

/** What the consent revision is derived from: read from the node's own state, never a second owner ledger. */
/** `history` is every conversation the seat has recorded: it is the revision's input AND what the history_present rule counts (one read, one set). */
export interface ConsentState { node: unknown; history: readonly unknown[]; context: unknown }

/** A consent version derived from consumed state. The shape and the field order are part of the revision the TUI holds. */
export function consentRevision(state: ConsentState): string {
  return createHash("sha256").update(JSON.stringify({ node: state.node, history: state.history, context: state.context })).digest("hex");
}

export interface ConsentStateReader { read(nodeId: NodeId): ConsentState }

// ---- observing the seat ------------------------------------------------------------------------------------------------------

export type SeatObservationState = "stopped" | "running" | "attention_required" | "unverified" | "transport_unavailable";
/** What was seen. `detail` is present only where another source supplies the words (an unreadable pane, the native probe, an error); for a
 *  stopped seat, an unavailable terminal server or a live terminal seat the state is the whole fact and the adapter words it. */
export interface SeatObserved { state: SeatObservationState; sessionName: string; detail?: string }

export type SolePane = { ok: true; pane: string } | { ok: false; detail: string };
/** The terminal, as the consent rules see it. */
export interface SeatObservation {
  probeSession(sessionName: string): Promise<{ state: "absent" | "present" | "transport_unavailable" }>;
  solePane(sessionName: string): Promise<SolePane>;
  paneCommand(pane: string): Promise<string | null>;
  /** The pane's current text; `launchedAs` is the session its seat's launch was typed into, so only that launch's output is read
   *  (workspaces-siv6.4: a kept pane still shows an earlier launch's refusal). */
  paneContent(pane: string, launchedAs: string): Promise<string | null>;
  /** Whether the text belongs to this launch; an empty unobserved pane cannot prove a native runtime ready. */
  launchOutputObserved(pane: string, launchedAs: string, content: string): boolean;
}

/** The terminal session a seat is expected to live in: its recorded binding, else the name its pod and member derive. */
export function seatSessionName(input: { boundTmuxSession: string | null | undefined; podId: string | null | undefined; logicalId: LogicalId; rigName: string }): string {
  const dot = input.logicalId.indexOf(".");
  return input.boundTmuxSession ?? (input.podId && dot > 0
    ? deriveCanonicalSessionName(input.logicalId.slice(0, dot), input.logicalId.slice(dot + 1), input.rigName)
    : deriveSessionName(input.rigName, input.logicalId));
}

export async function observeSeat(terminal: SeatObservation, seat: { runtime: string | null }, sessionName: string): Promise<SeatObserved> {
  try {
    const presence = await terminal.probeSession(sessionName);
    if (presence.state === "absent") return { state: "stopped", sessionName };
    if (presence.state === "transport_unavailable") return { state: "transport_unavailable", sessionName };
    const pane = await terminal.solePane(sessionName);
    if (!pane.ok) return { state: "unverified", detail: pane.detail, sessionName };
    if (seat.runtime === "terminal") return { state: "running", sessionName };
    const paneCommand = await terminal.paneCommand(pane.pane);
    const paneContent = (await terminal.paneContent(pane.pane, sessionName)) ?? "";
    const probe = assessNativeResumeProbe({ runtime: seat.runtime,
      paneCommand, paneContent,
      launchOutputObserved: terminal.launchOutputObserved(pane.pane, sessionName, paneContent) });
    return { state: probe.status === "resumed" ? "running" : "attention_required", detail: probe.detail, sessionName };
  } catch (error) {
    return { state: "unverified", detail: error instanceof Error ? error.message : String(error), sessionName };
  }
}

// ---- the other outbound ports ------------------------------------------------------------------------------------------------

/** What the machine can authenticate right now. Only the two native runtimes need it. */
export interface RuntimePrerequisites { probe(): Promise<{ codex: string; claudeCode: string }> }
export function runtimeAvailable(runtime: string | null, auth: { codex: string; claudeCode: string }): boolean {
  return runtime === "codex" ? auth.codex === "ok" : runtime === "claude-code" ? auth.claudeCode === "ok" : true;
}
/** Whether a fresh start is offered for a seat: its runtime is available and its pane is stopped (decideSeatStart refuses a fresh start on
 *  any other pane, and on an unavailable runtime). workspaces-43k2.59 F401: the startup route used to restate this itself. */
export function freshStartOffered(runtime: string | null, auth: { codex: string; claudeCode: string }, observed: { state: string }): boolean {
  return runtimeAvailable(runtime, auth) && observed.state === "stopped";
}


/** What an effect reports: whether it worked, and whatever else it says (carried to the caller as is). */
export type Reported = { readonly ok: boolean } & Readonly<Record<string, unknown>>;
/** What launching a never-occupied builtin seat reports: its own status, and whatever else it says. */
export type KernelLaunched = { readonly status: string } & Readonly<Record<string, unknown>>;
export type ResumeLaunchResult = { ok: boolean; code?: string; message?: string; launched?: { status: string; error?: string }[] } & Readonly<Record<string, unknown>>;
export type ResumePreparation =
  | { ok: false; code: string; message: string }
  | { ok: true; intendedAction: string; freshRequired: boolean; reason: string | null | undefined;
      launch(): Promise<ResumeLaunchResult> };
export type KernelSeatLaunch =
  | { matches: false; code?: string; reason?: string }
  | { matches: true; launch(): Promise<KernelLaunched> };

/** What starting a seat does once the rules allow it. Every one of these is an effect somebody else owns. */
export interface StartEffects {
  continueFresh(sessionName: string): Promise<Reported>;
  launchFresh(request: { seatRef: string; fresh: true; reason: string; stop: false; storedEscape: "command" }): Promise<Reported>;
  /** A never-occupied builtin seat: whether it matches its installed definition, and the launch that reuses materialization's. */
  kernelSeat(): Promise<KernelSeatLaunch>;
  prepareResume(): Promise<ResumePreparation>;
  refreshNativeMetadata(): Promise<void>;
  captureRehydrate(): void;
}

export interface SeatStartPorts {
  consent: ConsentStateReader;
  terminal: SeatObservation;
  prerequisites: RuntimePrerequisites;
  effects: StartEffects;
}
/** The seat a request is about. `sessionName` is read when needed, not once: a launch can create the binding that names it. */
export interface SeatStartSeat { nodeId: NodeId; logicalId: LogicalId; runtime: string | null; rigName: string; sessionName(): string }

/** What the rules decided, and what the effects reported. No status, no body, no wording: the caller owns how each case is said. */
export type SeatStartDecision =
  /** The seat changed since the operator chose: `displayed` = since the choice was shown, `prerequisites` = while the runtimes were probed. */
  | { kind: "selection_changed"; when: "displayed" | "prerequisites" }
  | { kind: "continued"; result: Reported }
  /** A live, unprobeable or ambiguous pane is in the way and is never overwritten (a running one is a success: the seat is already up). */
  | { kind: "pane_in_the_way"; observed: SeatObserved; running: boolean }
  | { kind: "provider_prerequisite"; runtime: string }
  | { kind: "history_present" }
  | { kind: "fresh_launched"; result: Reported }
  | { kind: "kernel_definition_differs"; code?: string; reason?: string }
  | { kind: "kernel_launched"; result: KernelLaunched; observed: SeatObserved; ok: boolean }
  | { kind: "resume_not_prepared"; code: string; message: string }
  | { kind: "resume_unavailable"; freshRequired: boolean; reason: string | null | undefined }
  | { kind: "launch_reconciled"; result: ResumeLaunchResult; ok: boolean };

export async function decideSeatStart(seat: SeatStartSeat, request: { action: SeatStartAction; revision: string }, ports: SeatStartPorts): Promise<SeatStartDecision> {
  const { effects } = ports;
  const revisionNow = () => consentRevision(ports.consent.read(seat.nodeId));
  if (request.revision !== revisionNow()) return { kind: "selection_changed", when: "displayed" };
  const observed = await observeSeat(ports.terminal, seat, seat.sessionName());
  if (request.action === "continue") {
    const result = await effects.continueFresh(observed.sessionName);
    await effects.refreshNativeMetadata();
    return { kind: "continued", result };
  }
  // A present or unprobeable pane is never overwritten, even on explicit fresh.
  if (observed.state !== "stopped" && !(observed.state === "transport_unavailable" && request.action !== "fresh")) {
    return { kind: "pane_in_the_way", observed, running: observed.state === "running" };
  }
  if (seat.runtime === "codex" || seat.runtime === "claude-code") {
    const auth = await ports.prerequisites.probe();
    if (!runtimeAvailable(seat.runtime, auth)) return { kind: "provider_prerequisite", runtime: seat.runtime };
  }
  if (request.revision !== revisionNow()) return { kind: "selection_changed", when: "prerequisites" };
  const priorConversations = ports.consent.read(seat.nodeId).history.length;
  if (request.action === "start" && priorConversations > 0) return { kind: "history_present" };
  if (request.action === "fresh") {
    const result = await effects.launchFresh({ seatRef: observed.sessionName, fresh: true,
      reason: `TUI explicit fresh consent for ${seat.logicalId}, observed revision ${request.revision}`, stop: false,
      // OF-38: this action cannot pass startupFrom, so a refused re-read names the CLI command, not the flag.
      storedEscape: "command" });
    await effects.refreshNativeMetadata();
    if (result.ok) effects.captureRehydrate();
    return { kind: "fresh_launched", result };
  }
  // Never-occupied builtin seats reuse materialization's existing launch effect.
  if (priorConversations === 0 && seat.rigName === "kernel") {
    const kernel = await effects.kernelSeat();
    if (!kernel.matches) {
      return {
        kind: "kernel_definition_differs",
        ...(kernel.code ? { code: kernel.code } : {}),
        ...(kernel.reason ? { reason: kernel.reason } : {}),
      };
    }
    const result = await kernel.launch();
    await effects.refreshNativeMetadata();
    effects.captureRehydrate();
    const after = await observeSeat(ports.terminal, seat, seat.sessionName());
    return { kind: "kernel_launched", result, observed: after, ok: result.status === "launched" && after.state === "running" };
  }
  const prepared = await effects.prepareResume();
  if (!prepared.ok) return { kind: "resume_not_prepared", code: prepared.code, message: prepared.message };
  if (priorConversations > 0 && prepared.intendedAction !== "resume-original") return { kind: "resume_unavailable", freshRequired: prepared.freshRequired, reason: prepared.reason };
  const result = await prepared.launch();
  const outcome = result.launched?.[0];
  const ok = result.ok && (!outcome || ["resumed", "fresh-primed"].includes(outcome.status));
  await effects.refreshNativeMetadata();
  return { kind: "launch_reconciled", result, ok };
}

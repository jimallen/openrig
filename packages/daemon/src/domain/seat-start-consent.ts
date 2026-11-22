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
// Reads go through ports; nothing here touches a database, a terminal, a file or a clock.
import { createHash } from "node:crypto";
import { assessNativeResumeProbe } from "./native-resume-probe.js";
import { deriveCanonicalSessionName, deriveSessionName } from "./session-name.js";

export type SeatStartAction = "resume" | "start" | "fresh" | "continue";
export const SEAT_START_ACTIONS: readonly SeatStartAction[] = ["resume", "start", "fresh", "continue"];
export function isSeatStartAction(value: unknown): value is SeatStartAction {
  return typeof value === "string" && (SEAT_START_ACTIONS as readonly string[]).includes(value);
}

/** What the consent revision is derived from: read from the node's own state, never a second owner ledger. */
export interface ConsentState { node: unknown; history: unknown; context: unknown }

/** A consent version derived from consumed state. The shape and the field order are part of the revision the TUI holds. */
export function consentRevision(state: ConsentState): string {
  return createHash("sha256").update(JSON.stringify({ node: state.node, history: state.history, context: state.context })).digest("hex");
}

export interface ConsentStateReader { read(nodeId: string): ConsentState }

// ---- observing the seat ------------------------------------------------------------------------------------------------------

export type SeatObservationState = "stopped" | "running" | "attention_required" | "unverified" | "transport_unavailable";
export interface SeatObserved { state: SeatObservationState; detail: string; sessionName: string }

export type SolePane = { ok: true; pane: string } | { ok: false; detail: string };
/** The terminal, as the consent rules see it. */
export interface SeatObservation {
  probeSession(sessionName: string): Promise<{ state: "absent" | "present" | "transport_unavailable" }>;
  solePane(sessionName: string): Promise<SolePane>;
  paneCommand(pane: string): Promise<string | null>;
  paneContent(pane: string): Promise<string | null>;
}

/** The terminal session a seat is expected to live in: its recorded binding, else the name its pod and member derive. */
export function seatSessionName(input: { boundTmuxSession: string | null | undefined; podId: string | null | undefined; logicalId: string; rigName: string }): string {
  const dot = input.logicalId.indexOf(".");
  return input.boundTmuxSession ?? (input.podId && dot > 0
    ? deriveCanonicalSessionName(input.logicalId.slice(0, dot), input.logicalId.slice(dot + 1), input.rigName)
    : deriveSessionName(input.rigName, input.logicalId));
}

export async function observeSeat(terminal: SeatObservation, seat: { runtime: string | null }, sessionName: string): Promise<SeatObserved> {
  try {
    const presence = await terminal.probeSession(sessionName);
    if (presence.state === "absent") return { state: "stopped", detail: "No live terminal", sessionName };
    if (presence.state === "transport_unavailable") return { state: "transport_unavailable",
      detail: "The terminal server is unavailable. Start/resume can attempt atomic creation; it cannot overwrite an existing terminal.", sessionName };
    const pane = await terminal.solePane(sessionName);
    if (!pane.ok) return { state: "unverified", detail: pane.detail, sessionName };
    if (seat.runtime === "terminal") return { state: "running", detail: "Terminal is available", sessionName };
    const probe = assessNativeResumeProbe({ runtime: seat.runtime,
      paneCommand: await terminal.paneCommand(pane.pane), paneContent: (await terminal.paneContent(pane.pane)) ?? "" });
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

/** The seat's recorded conversations. */
export interface SeatHistory { count(): number }

/** What a lifecycle or restore effect answers: whether it worked, and whatever else it reports (carried to the caller as is). */
export interface EffectResult { ok: boolean }
export type ResumePreparation =
  | { ok: false; code: string; message: string }
  | { ok: true; intendedAction: string; freshRequired: boolean; reason: string | null | undefined;
      launch(): Promise<{ ok: boolean; code?: string; message?: string; launched?: Array<{ status: string; error?: string }> }> };
export type KernelSeatLaunch =
  | { matches: false }
  | { matches: true; launch(): Promise<{ status: string }> };

/** What starting a seat does once the rules allow it. Every one of these is an effect somebody else owns. */
export interface StartEffects {
  continueFresh(sessionName: string): Promise<EffectResult>;
  launchFresh(request: { seatRef: string; fresh: true; reason: string; stop: false; storedEscape: "command" }): Promise<EffectResult>;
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
  history: SeatHistory;
  effects: StartEffects;
}
/** The seat a request is about. `sessionName` is read when needed, not once: a launch can create the binding that names it. */
export interface SeatStartSeat { nodeId: string; logicalId: string; runtime: string | null; rigName: string; sessionName(): string }
/** The answer to a start request. `ok` is the whole of its outcome: a caller maps it to its own success and failure statuses. */
export interface SeatStartAnswer { ok: boolean; body: Record<string, unknown> }

const answer = (ok: boolean, body: Record<string, unknown>): SeatStartAnswer => ({ ok, body });
const refuse = (body: Record<string, unknown>): SeatStartAnswer => answer(false, body);

export async function decideSeatStart(seat: SeatStartSeat, request: { action: SeatStartAction; revision: string }, ports: SeatStartPorts): Promise<SeatStartAnswer> {
  const { effects } = ports;
  const revisionNow = () => consentRevision(ports.consent.read(seat.nodeId));
  if (request.revision !== revisionNow()) return refuse({ ok: false, code: "selection_changed", message: "The seat changed since this choice was displayed. Refresh and make a new decision." });
  const observed = await observeSeat(ports.terminal, seat, seat.sessionName());
  if (request.action === "continue") {
    const result = await effects.continueFresh(observed.sessionName);
    await effects.refreshNativeMetadata();
    return answer(result.ok, { ...result });
  }
  // A present or unprobeable pane is never overwritten, even on explicit fresh.
  if (observed.state !== "stopped" && !(observed.state === "transport_unavailable" && request.action !== "fresh")) {
    return answer(observed.state === "running", { ok: observed.state === "running", code: observed.state, message: observed.detail, sessionName: observed.sessionName });
  }
  if (seat.runtime === "codex" || seat.runtime === "claude-code") {
    const auth = await ports.prerequisites.probe();
    if (!runtimeAvailable(seat.runtime, auth)) return refuse({ ok: false, code: "provider_prerequisite", freshAllowed: false,
      message: `${seat.runtime} is unavailable or unauthenticated. Repair it and retry. Starting a fresh conversation cannot repair authentication.` });
  }
  if (request.revision !== revisionNow()) return refuse({ ok: false, code: "selection_changed",
    message: "The seat changed while prerequisites were checked. Refresh before making a new decision." });
  const priorConversations = ports.history.count();
  if (request.action === "start" && priorConversations > 0) return refuse({ ok: false, code: "history_present",
    message: "This seat has prior history. Choose resume, or explicitly confirm a fresh conversation." });
  if (request.action === "fresh") {
    const result = await effects.launchFresh({ seatRef: observed.sessionName, fresh: true,
      reason: `TUI explicit fresh consent for ${seat.logicalId}, observed revision ${request.revision}`, stop: false,
      // OF-38: this action cannot pass startupFrom, so a refused re-read names the CLI command, not the flag.
      storedEscape: "command" });
    await effects.refreshNativeMetadata();
    if (result.ok) effects.captureRehydrate();
    return answer(result.ok, { ...result });
  }
  // Never-occupied builtin seats reuse materialization's existing launch effect.
  if (priorConversations === 0 && seat.rigName === "kernel") {
    const kernel = await effects.kernelSeat();
    if (!kernel.matches) return refuse({ ok: false, message: "This kernel seat differs from the installed definition; its owner must repair the startup source." });
    const result = await kernel.launch();
    await effects.refreshNativeMetadata();
    effects.captureRehydrate();
    const after = await observeSeat(ports.terminal, seat, seat.sessionName());
    const ok = result.status === "launched" && after.state === "running";
    return answer(ok, { ...result, ok, observed: after, ...(!ok ? { message: after.detail, freshAllowed: false } : {}) });
  }
  const prepared = await effects.prepareResume();
  if (!prepared.ok) return refuse({ ok: false, code: prepared.code, message: prepared.message });
  if (priorConversations > 0 && prepared.intendedAction !== "resume-original") return refuse({ ok: false, code: "resume_unavailable", freshAllowed: prepared.freshRequired,
    message: prepared.reason ?? "The prior conversation cannot be resumed under this seat's configured policy. A fresh conversation needs a separate decision." });
  const result = await prepared.launch();
  const outcome = result.launched?.[0];
  const ok = result.ok && (!outcome || ["resumed", "fresh-primed"].includes(outcome.status));
  await effects.refreshNativeMetadata();
  return answer(ok, { ...result, ok, code: (outcome as { status?: string } | undefined)?.status ?? result.code,
    message: outcome?.error ?? result.message ?? (outcome?.status === "resumed" ? "Previous conversation resumed." : "Seat launch reconciled.") });
}

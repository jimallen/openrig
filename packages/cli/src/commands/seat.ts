import { parseDuration } from "../worktree-sweep.js";
import { missingSessionAdvice, parseStartupFromArg, STARTUP_FROM_HELP } from "../fresh-seat-advice.js";
import { Command } from "commander";
import nodePath from "node:path";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError } from "../client.js";
import { daemonResponseExitCode, formatHumanRefusal, isDaemonResponseError, isDaemonResponseOk, isDaemonServerError, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect } from "../daemon-refusal.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import { REMOVE_NODE_TIMEOUT_MS } from "./remove.js";
import type { StatusDeps } from "./status.js";
import { shellQuote } from "../cross-host-executor.js";
import { damagedRowsIn, unreadableHeldIn, warnDamagedRows, warnSavedRowRefusal } from "../lib/damaged-rows.js";
import { warnWithheldBodies } from "../lib/withheld-bodies.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";
import { formatQueuedListing, type QueuedItemView, type QueuedListingView, type QueuedWaitReasonView } from "../lib/queued-listing.js";
import { formatSeatRepresentation, type SeatRepresentationView } from "../lib/seat-representation-listing.js";
import { formatSeatPlacement, type SeatPlacementView } from "../lib/seat-placement-listing.js";

export type SeatDeps = StatusDeps;

/** Read all of STDIN to EOF as a UTF-8 string. Used by set-resume-token so the
 *  credential never appears in argv / shell history / ps. Injectable for tests. */
async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function displayScalar(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

interface SeatStatusResponse {
  seat_ref: string;
  rig_id: string;
  rig_name: string;
  /** OF-135: the rig as advice names it (its name, or its id when the name is shared); absent from older daemons. */
  rig_handle?: string;
  logical_id: string;
  pod_id: string | null;
  pod_namespace: string | null;
  runtime: string | null;
  current_occupant: string | null;
  typingGuard?: { desired: boolean; effective: boolean; pending: boolean; heldCount: number };
  permissions?: {
    selectionState: "explicit" | "inherit" | "unknown";
    desired: { mode: string } | null;
    lastLaunchArguments: { value: string | null; approvalPolicy?: string } | null;
    nativeEffect: "unverified";
    error?: string;
    effective?: {
      effectiveMode: string;
      source: string;
      fallbackReason?: string;
    };
  };
  session_status: string | null;
  session_reason?: string | null;
  startup_status: string | null;
  occupant_lifecycle: string;
  continuity_outcome: string | null;
  handover_result: string | null;
  previous_occupant: string | null;
  handover_at: string | null;
  restore_outcome: string;
  /** workspaces-o9o.30 / workspaces-9a3bx; absent from a daemon older than it. */
  skills_drift?: { state?: "drift" | "unchecked"; reason?: string; extra: string[]; missing: string[]; specSource: string; startupSource: "stored" | "snapshot" | "live"; snapshotId?: string; fix: string; observedAt: string } | null;
}

interface SeatStatusError {
  ok: false;
  code: string;
  message?: string;
  error?: string;
  guidance?: string;
  matches?: { rig_name: string; logical_id: string; current_occupant: string | null }[];
  clients?: { name: string; session: string }[];
  /** workspaces-o9o.35: a failed startup's launch pane tail (redacted by the daemon; never stored). */
  paneTail?: string;
}

interface SeatHandoverPlan {
  ok: true;
  dryRun: true;
  willMutate: false;
  seat: {
    ref: string;
    rigId: string;
    rigName: string;
    logicalId: string;
    podId: string | null;
    podNamespace: string | null;
    runtime: string | null;
  };
  source: {
    mode: "fresh" | "rebuild" | "fork" | "discovered";
    ref: string | null;
    raw: string;
    defaulted: boolean;
  };
  reason: string;
  operator: string | null;
  currentOccupant: string | null;
  currentStatus: {
    sessionStatus: string | null;
    startupStatus: string | null;
    occupantLifecycle: string;
    continuityOutcome: string | null;
    handoverResult: string | null;
    previousOccupant: string | null;
    handoverAt: string | null;
    restoreOutcome: string;
  };
  phases: {
    id: "prepare" | "commit";
    title: string;
    bindingUnchangedUntilComplete: boolean;
    steps: { id: string; title: string; description: string; willMutate: false }[];
  }[];
}

interface SeatHandoverMutationResult {
  ok: true;
  dryRun: false;
  mutated: true;
  continuityTransferred: false;
  seat: SeatHandoverPlan["seat"];
  source: {
    mode: "fresh" | "rebuild" | "fork" | "discovered";
    ref: string | null;
    raw: string;
    defaulted: boolean;
  };
  reason: string;
  operator: string | null;
  previousOccupant: string;
  currentOccupant: string;
  previousSessionIdsSuperseded: string[];
  newSessionId: string;
  discovery: {
    id: string;
    status: "claimed";
    tmuxSession: string;
    tmuxPane: string | null;
  };
  currentStatus: SeatHandoverPlan["currentStatus"];
  handoverAt: string;
  eventSeq: number;
  /** OPR.0.5.5.5 — per-source execution record (wire mirror of the daemon shape). */
  sourceOutcome?:
    | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending"; limit?: string }
    | { mode: "rebuild"; primedArtifacts: { address: string; label: string }[]; gaps: string[]; emptyChainReason?: string };
  /** Non-fatal warnings from launching the successor (wire mirror of the daemon shape). */
  warnings?: string[];
  sideEffects: {
    departingSessionKilled: false;
    startupContextDelivered: boolean;
    provenanceRecordWritten: false;
  };
}

interface SeatSwitchClientResponse {
  seat_ref: string;
  session: string;
  window: number;
  target: string;
  client: string;
  mutated: false;
  retargeted: true;
}

function display(value: string | null | undefined, empty = "none"): string {
  return value ?? empty;
}

function sessionReason(status: SeatStatusResponse): string | null {
  return status.session_reason === "session_missing" ? missingSessionAdvice(status.logical_id, status.rig_handle ?? status.rig_name, status.rig_id) : null;
}

function printHuman(status: SeatStatusResponse): void {
  console.log(`Seat ${status.seat_ref}`);
  console.log(`Rig: ${status.rig_name}`);
  console.log(`Logical ID: ${status.logical_id}`);
  console.log(`Current occupant: ${display(status.current_occupant)}`);
  if (status.typingGuard) {
    const g = status.typingGuard;
    console.log(`Typing guard: ${g.effective ? "on" : "off"}${g.pending ? ` (activation pending; requested ${g.desired ? "on" : "off"})` : ""}; ${String(g.heldCount)} retained`);
    console.log("Automatic input pauses while on, including writing lifecycle. Disabling does not replay held messages.");
  }
  console.log(`Session: ${display(status.session_status, "unknown")}`);
  const reason = sessionReason(status);
  if (reason) console.log(`Reason: ${reason}`);
  if (status.permissions) {
    const p = status.permissions;
    const formatSource = (source: string): string => {
      if (source === "member_spec") return "from the member's permission_policy";
      if (source === "rig_spec") return "from the rig's permission_policy";
      if (source === "kernel_default") return "kernel operational default";
      if (source === "system_default") return "OpenRig default";
      return source;
    };
    const modeStr = p.desired?.mode
      ? `${p.desired.mode} (explicit)`
      : p.effective
      ? `${p.effective.effectiveMode} (${formatSource(p.effective.source)}${p.effective.fallbackReason ? `; ${p.effective.fallbackReason}` : ""})`
      : p.selectionState;
    console.log(`Permission mode for future launches: ${modeStr}`);
    console.log(`Last launch arguments: ${p.lastLaunchArguments?.value ?? "unknown"}${p.lastLaunchArguments?.approvalPolicy ? `; approval=${p.lastLaunchArguments.approvalPolicy}` : ""}`);
    console.log("Native permission effect: unverified by this status read");
    if (p.error) console.log(`Permission selection unavailable: ${p.error}`);
  }
  console.log(`Startup: ${display(status.startup_status, "unknown")}`);
  console.log(`Occupant lifecycle: ${status.occupant_lifecycle}`);
  console.log(`Continuity outcome: ${display(status.continuity_outcome, "unverified")}`);
  console.log(`Handover result: ${display(status.handover_result)}`);
  console.log(`Previous occupant: ${display(status.previous_occupant)}`);
  console.log(`Handover at: ${display(status.handover_at)}`);
  if (status.skills_drift !== undefined) console.log(`Skills drift: ${skillsDriftLine(status.skills_drift)}`);
}

/** workspaces-o9o.30 / workspaces-9a3bx: one line for `rig seat status`, naming the fix as the daemon spelled it. */
function skillsDriftLine(drift: NonNullable<SeatStatusResponse["skills_drift"]> | null): string {
  if (!drift) return "none known";
  if (drift.startupSource === "live") {
    if (drift.state === "unchecked") {
      const reason = (drift.reason ?? "no reason recorded").replace(/\.$/, "");
      return `not checked: the spec ${drift.specSource} or runtime skills folder could not be read (checked ${drift.observedAt} on disk): ${reason}. Fix that, then bring the skills in line with the spec: ${drift.fix}`;
    }
    const parts = [
      drift.extra.length > 0 ? `no longer in the spec: ${drift.extra.join(", ")}` : null,
      drift.missing.length > 0 ? `in the spec but not projected: ${drift.missing.join(", ")}` : null,
    ].filter((part): part is string => part !== null);
    return `${parts.join("; ")} (spec ${drift.specSource}; checked ${drift.observedAt} on disk). To bring them in line with the spec, run: ${drift.fix}`;
  }
  const from = drift.startupSource === "snapshot" ? `snapshot ${drift.snapshotId ?? "(unknown)"}'s copy of its startup files` : "its saved startup files";
  if (drift.state === "unchecked") {
    // workspaces-l6nmh: the launch could not read the spec, so nothing was compared; the cause comes first, then the launch.
    const reason = (drift.reason ?? "no reason recorded").replace(/\.$/, "");
    return `not checked: the spec ${drift.specSource} could not be read when it was last compared (seen ${drift.observedAt} after a launch from ${from}): ${reason}. Fix that, then bring the skills in line with the spec: ${drift.fix}`;
  }
  const parts = [
    drift.extra.length > 0 ? `no longer in the spec: ${drift.extra.join(", ")}` : null,
    drift.missing.length > 0 ? `in the spec but not projected: ${drift.missing.join(", ")}` : null,
  ].filter((part): part is string => part !== null);
  return `${parts.join("; ")} (spec ${drift.specSource}; seen ${drift.observedAt} after a launch from ${from}). To bring them in line with the spec, run: ${drift.fix}`;
}

function printHumanHandoverPlan(plan: SeatHandoverPlan & { blockers?: { code: string; message: string; guidance?: string }[]; warnings?: string[] }): void {
  console.log(`Seat handover dry run: ${plan.seat.ref}`);
  console.log(`Rig: ${plan.seat.rigName}`);
  console.log(`Logical ID: ${plan.seat.logicalId}`);
  console.log(`Source: ${plan.source.mode}${plan.source.ref ? `:${plan.source.ref}` : ""}`);
  console.log(`Reason: ${plan.reason}`);
  console.log(`Operator: ${display(plan.operator)}`);
  console.log(`Current occupant: ${display(plan.currentOccupant)}`);
  console.log(`Current status: session=${display(plan.currentStatus.sessionStatus, "unknown")} startup=${display(plan.currentStatus.startupStatus, "unknown")} lifecycle=${plan.currentStatus.occupantLifecycle}`);
  for (const phase of plan.phases) {
    console.log(phase.title);
    for (const step of phase.steps) {
      console.log(`  - ${step.title}`);
    }
  }
  // workspaces-o9o.93: what the handover would be refused for, and the relaunch checks' warnings.
  for (const blocker of plan.blockers ?? []) {
    console.log(`Would be refused: ${blocker.message}`);
    if (blocker.guidance) console.log(`  ${blocker.guidance}`);
  }
  for (const warning of plan.warnings ?? []) console.log(`Warning: ${warning}`);
  console.log("No changes were made.");
}

function printHumanHandoverResult(result: SeatHandoverMutationResult): void {
  console.log(`Seat handover complete: ${result.seat.ref}`);
  console.log(`Rig: ${result.seat.rigName}`);
  console.log(`Logical ID: ${result.seat.logicalId}`);
  console.log(`Source: ${result.source.mode}${result.source.ref ? `:${result.source.ref}` : ""}`);
  console.log(`Reason: ${result.reason}`);
  console.log(`Operator: ${display(result.operator)}`);
  console.log(`Previous occupant: ${result.previousOccupant}`);
  console.log(`Current occupant: ${result.currentOccupant}`);
  console.log(`Handover result: ${display(result.currentStatus.handoverResult)}`);
  console.log("Seat binding and inventory provenance were updated.");
  // OPR.0.5.5.5 — the per-source execution record: what actually carried context.
  if (result.sourceOutcome?.mode === "fork") {
    console.log(`Native fork of ${result.sourceOutcome.forkedFrom}: the successor carries the incumbent conversation from its first byte.`);
    if (result.sourceOutcome.forkId === "pending") console.log(`Fork id: PENDING. ${result.sourceOutcome.limit ?? ""}`.trim());
  } else if (result.sourceOutcome?.mode === "rebuild") {
    const outcome = result.sourceOutcome;
    if (outcome.primedArtifacts.length > 0) {
      console.log(`Rebuild primed from ${String(outcome.primedArtifacts.length)} durable artifact${outcome.primedArtifacts.length === 1 ? "" : "s"}:`);
      for (const artifact of outcome.primedArtifacts) console.log(`  - ${artifact.address} — ${artifact.label}`);
    }
    for (const gap of outcome.gaps) console.log(`  ! declared but missing on disk: ${gap}`);
    if (outcome.emptyChainReason) {
      console.log(`Rebuild chain was EMPTY: ${outcome.emptyChainReason}`);
    }
  }
  if (result.sideEffects.startupContextDelivered) {
    if (result.source.mode === "rebuild") {
      console.log("The rebuild priming packet was delivered to the successor.");
    } else {
      // fresh handover: the captured restore packet was delivered to the launched
      // live successor agent.
      console.log("The captured startup context (restore packet) was delivered to the successor.");
    }
    console.log("No conversation continuity, provenance markdown, or session stop was performed.");
  } else if (result.source.mode === "fork") {
    console.log("No packet delivery: fork context rides the native conversation itself.");
  } else {
    // discovered handover: the operator-prepared successor is already live, so no
    // separate context delivery is performed.
    console.log("No conversation continuity, startup context delivery, provenance markdown, or session stop was performed.");
  }
  // workspaces-o9o.10: the successor launch's warnings, printed like a launch's.
  for (const warning of result.warnings ?? []) console.warn(`Warning: ${warning}`);
}

function printHumanSwitchClient(r: SeatSwitchClientResponse): void {
  console.log(`Retargeted client ${r.client} -> ${r.target} (seat ${r.seat_ref})`);
  console.log("View only: no routing, queue address, transcript, or seat binding was changed.");
}

interface LaunchHandOverReport {
  since: string;
  sinceSource: string;
  handoverFile?: string;
  handoverFileWrittenAt?: string;
  carried: unknown[];
  reissued: unknown[];
  notHandedOver: string[];
  skipped?: string;
  /** workspaces-ulss: a handover file written more than a day before the launch, which did not set the since-time. */
  staleHandoverFile?: { path: string; writtenAt: string; wouldCarry: number; command: string };
}

/** The lines that say what a fresh launch handed over, and from when; none when the answer carries no handover. */
function handOverLines(handOver: LaunchHandOverReport | undefined): string[] {
  if (!handOver) return [];
  // workspaces-o9o.94: an explicit --hand-over-since wins; an older handover file it overrode is named, so the operator sees it was not used.
  const overridden = handOver.sinceSource === "hand_over_since" && handOver.handoverFile && handOver.handoverFileWrittenAt && handOver.handoverFileWrittenAt < handOver.since
    ? `; ${handOver.handoverFile}, last written at ${handOver.handoverFileWrittenAt}, was not used` : "";
  const sinceFrom = handOver.sinceSource === "hand_over_since" ? `--hand-over-since${overridden}`
    : handOver.sinceSource === "handover_file" ? `when ${handOver.handoverFile ?? "the seat's handover file"} was last written`
    : "when this launch began; pass --hand-over-since <your check's time> to reach further back";
  const lines = [`Messages handed to the fresh occupant (taken since ${handOver.since}, ${sinceFrom}): ${String(handOver.carried.length)} re-delivered, ${String(handOver.reissued.length)} sent again.`];
  if (handOver.notHandedOver.length > 0) lines.push(`Not handed over (this seat has no message pump): ${handOver.notHandedOver.join(", ")}.`);
  if (handOver.skipped) lines.push(`Nothing handed over: ${handOver.skipped}.`);
  const stale = handOver.staleHandoverFile;
  if (stale) {
    lines.push(`Not used: ${stale.path} was last written at ${stale.writtenAt}, more than a day before this launch. ${String(stale.wouldCarry)} ${stale.wouldCarry === 1 ? "message" : "messages"} the old occupant took since then ${stale.wouldCarry === 1 ? "was" : "were"} not re-delivered; to re-deliver them (this relaunches the seat again): ${stale.command}`);
  }
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSeatMatches(raw: unknown): NonNullable<SeatStatusError["matches"]> {
  if (!Array.isArray(raw)) return [];
  const matches: NonNullable<SeatStatusError["matches"]> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const logicalId = item["logical_id"];
    const rigName = item["rig_name"];
    const occupant = item["current_occupant"];
    if (typeof logicalId !== "string" || typeof rigName !== "string") continue;
    if (occupant !== null && occupant !== undefined && typeof occupant !== "string") continue;
    matches.push({
      logical_id: logicalId,
      rig_name: rigName,
      current_occupant: occupant ?? null,
    });
  }
  return matches;
}

function parseSeatClients(raw: unknown): NonNullable<SeatStatusError["clients"]> {
  if (!Array.isArray(raw)) return [];
  const clients: NonNullable<SeatStatusError["clients"]> = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = item["name"];
    const session = item["session"];
    if (typeof name !== "string" || typeof session !== "string") continue;
    clients.push({ name, session });
  }
  return clients;
}

function parseWaitReason(raw: unknown): QueuedWaitReasonView | null | undefined {
  if (raw === null || raw === undefined) return raw;
  if (!isRecord(raw)) return undefined;
  if (raw["kind"] === "paused" && typeof raw["reason"] === "string") {
    return { kind: "paused", reason: raw["reason"] };
  }
  if (
    raw["kind"] === "behind_head"
    && typeof raw["headId"] === "string"
    && (raw["headPauseReason"] === null || typeof raw["headPauseReason"] === "string")
  ) {
    return { kind: "behind_head", headId: raw["headId"], headPauseReason: raw["headPauseReason"] };
  }
  return undefined;
}

function parseQueuedListingView(raw: unknown): QueuedListingView | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw["seat"] !== "string"
    || typeof raw["knownSeat"] !== "boolean"
    || typeof raw["total"] !== "number"
    || !Array.isArray(raw["items"])
  ) {
    return null;
  }
  const items: QueuedItemView[] = [];
  for (const entry of raw["items"]) {
    if (!isRecord(entry)) return null;
    if (
      typeof entry["id"] !== "string"
      || typeof entry["sender"] !== "string"
      || typeof entry["recordedAt"] !== "string"
      || typeof entry["state"] !== "string"
      || typeof entry["attempts"] !== "number"
      || typeof entry["preview"] !== "string"
    ) {
      return null;
    }
    const item: QueuedItemView = {
      id: entry["id"],
      sender: entry["sender"],
      recordedAt: entry["recordedAt"],
      state: entry["state"],
      attempts: entry["attempts"],
      preview: entry["preview"],
    };
    if (entry["farBindingMode"] === "far_unbound") item.farBindingMode = "far_unbound";
    if (entry["pauseReason"] === null || typeof entry["pauseReason"] === "string") item.pauseReason = entry["pauseReason"];
    const waitReason = parseWaitReason(entry["waitReason"]);
    if (waitReason !== undefined) item.waitReason = waitReason;
    if (entry["lastRefusal"] === null || typeof entry["lastRefusal"] === "string") item.lastRefusal = entry["lastRefusal"];
    if (typeof entry["endpointLost"] === "boolean") item.endpointLost = entry["endpointLost"];
    if (entry["previousOccupant"] === null || typeof entry["previousOccupant"] === "string") item.previousOccupant = entry["previousOccupant"];
    if (entry["redeliveryOf"] === null || typeof entry["redeliveryOf"] === "string") item.redeliveryOf = entry["redeliveryOf"];
    if (typeof entry["bodyBytes"] === "number") item.bodyBytes = entry["bodyBytes"];
    if (typeof entry["ageMs"] === "number") item.ageMs = entry["ageMs"];
    items.push(item);
  }
  return {
    seat: raw["seat"],
    knownSeat: raw["knownSeat"],
    total: raw["total"],
    ...(typeof raw["blocked"] === "string" ? { blocked: raw["blocked"] } : {}),
    ...(typeof raw["relaunchCommand"] === "string" ? { relaunchCommand: raw["relaunchCommand"] } : {}),
    ...(typeof raw["redaction"] === "string" ? { redaction: raw["redaction"] } : {}),
    items,
  };
}

function parseSeatRepresentationView(raw: unknown): SeatRepresentationView | null {
  if (!isRecord(raw) || !Array.isArray(raw["seats"])) return null;
  const seats: SeatRepresentationView["seats"] = [];
  for (const entry of raw["seats"]) {
    if (!isRecord(entry)) return null;
    const state = entry["state"];
    if (
      typeof entry["rigName"] !== "string"
      || typeof entry["logicalId"] !== "string"
      || typeof entry["sessionName"] !== "string"
      || (state !== "represented" && state !== "unrepresented" && state !== "unknown")
    ) {
      return null;
    }
    let tasks: { source: string; ref: string }[] | undefined;
    if (entry["tasks"] !== undefined) {
      if (!Array.isArray(entry["tasks"])) return null;
      tasks = [];
      for (const task of entry["tasks"]) {
        if (!isRecord(task) || typeof task["source"] !== "string" || typeof task["ref"] !== "string") return null;
        tasks.push({ source: task["source"], ref: task["ref"] });
      }
    }
    let reasons: string[] | undefined;
    if (entry["reasons"] !== undefined) {
      if (!Array.isArray(entry["reasons"]) || !entry["reasons"].every((r): r is string => typeof r === "string")) return null;
      reasons = entry["reasons"];
    }
    seats.push({
      rigName: entry["rigName"],
      logicalId: entry["logicalId"],
      sessionName: entry["sessionName"],
      state,
      ...(tasks !== undefined ? { tasks } : {}),
      ...(reasons !== undefined ? { reasons } : {}),
    });
  }
  return { seats };
}

function parseSeatPlacementView(raw: unknown): SeatPlacementView | null {
  if (!isRecord(raw) || !Array.isArray(raw["seats"])) return null;
  const seats: SeatPlacementView["seats"] = [];
  for (const entry of raw["seats"]) {
    if (!isRecord(entry)) return null;
    const state = entry["state"];
    if (
      typeof entry["rigName"] !== "string"
      || typeof entry["logicalId"] !== "string"
      || typeof entry["sessionName"] !== "string"
      || (state !== "placed" && state !== "unplaced" && state !== "unknown")
    ) {
      return null;
    }
    let shownIn: { space: string; tab: string } | null | undefined;
    if (entry["shownIn"] === null) {
      shownIn = null;
    } else if (entry["shownIn"] !== undefined) {
      if (!isRecord(entry["shownIn"]) || typeof entry["shownIn"]["space"] !== "string" || typeof entry["shownIn"]["tab"] !== "string") return null;
      shownIn = { space: entry["shownIn"]["space"], tab: entry["shownIn"]["tab"] };
    }
    seats.push({
      rigName: entry["rigName"],
      logicalId: entry["logicalId"],
      sessionName: entry["sessionName"],
      state,
      ...(typeof entry["space"] === "string" ? { space: entry["space"] } : {}),
      ...(typeof entry["tab"] === "string" ? { tab: entry["tab"] } : {}),
      ...(shownIn !== undefined ? { shownIn } : {}),
      ...(typeof entry["reason"] === "string" ? { reason: entry["reason"] } : {}),
    });
  }
  return { seats };
}

interface SeatHandoverQueuedResult { renewal: { id: string; seat: string; state: string } }

function isSeatHandoverQueuedResult(value: unknown): value is SeatHandoverQueuedResult {
  if (!isRecord(value)) return false;
  const renewal = value["renewal"];
  if (!isRecord(renewal)) return false;
  return (
    typeof renewal["id"] === "string"
    && typeof renewal["seat"] === "string"
    && typeof renewal["state"] === "string"
  );
}

function printSeatError(error: SeatStatusError | Record<string, unknown>, fallback: string): void {
  const message = typeof error.message === "string" ? error.message : undefined;
  const errText = typeof error.error === "string" ? error.error : undefined;
  console.error(message ?? errText ?? fallback);
  printRefusalHint(error);
  // workspaces-o9o.35: what the launch pane showed, as rig up prints it.
  if (typeof error.paneTail === "string" && error.paneTail) console.error(`pane: ${error.paneTail}`);
  if (typeof error.guidance === "string" && error.guidance) {
    console.error(error.guidance);
  }
  if (error.code === "seat_ambiguous") {
    for (const match of parseSeatMatches(error.matches)) {
      console.error(`  ${match.logical_id}@${match.rig_name} (${display(match.current_occupant)})`);
    }
  }
  const clients = parseSeatClients(error.clients);
  if (clients.length) {
    console.error("Attached clients:");
    for (const cl of clients) {
      console.error(`  ${cl.name} (viewing ${display(cl.session)})`);
    }
  }
}

/** OF-32: where a fresh launch took (or would take) its startup files from. */
type StartupSourceReport = { kind: "spec"; specSource: string; specPath: string } | { kind: "stored"; reason: string } | { kind: "snapshot"; snapshotId: string };

function describeStartupSource(source: StartupSourceReport): string {
  if (source.kind === "spec") {
    return source.specPath === source.specSource
      ? `Startup files: re-read from ${source.specSource}.`
      : `Startup files: re-read from ${source.specSource} (now ${source.specPath}).`;
  }
  if (source.kind === "snapshot") return `Startup files: replayed from snapshot ${source.snapshotId}'s copy (--startup-from snapshot:${source.snapshotId}).`;
  const why = source.reason === "requested" ? "--startup-from stored"
    : source.reason === "not_in_spec" ? "the rig's spec does not declare this seat"
      : "this rig records no spec source";
  return `Startup files: replayed from the seat's last successful launch (${why}).`;
}

/** Emit one ob79 JSON refusal document on guided 2xx/3xx/4xx/5xx in `--json` mode, keeping human mode and unguided responses unchanged. */
function handleGuidedRefusal(
  response: { status: number; data: unknown },
  json: boolean,
  errorExitCode?: number,
): boolean {
  if (reportGuidedRedirect(response, json)) {
    if (errorExitCode !== undefined) process.exitCode = errorExitCode;
    return true;
  }
  if (json && printJsonRefusal(response.data)) {
    process.exitCode = errorExitCode ?? (isDaemonServerError(response) ? 2 : 1);
    return true;
  }
  if (!json && !isDaemonResponseError(response) && refusalHintLine(response.data) !== null) {
    console.error(formatHumanRefusal(response.data, response.status));
    printRefusalHint(response.data);
    process.exitCode = errorExitCode ?? 1;
    return true;
  }
  return false;
}

export function seatCommand(depsOverride?: SeatDeps & { readStdin?: () => Promise<string> }): Command {
  const cmd = new Command("seat")
    .description("Inspect OpenRig seat observability state");
  const getDeps = (): SeatDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };
  const readStdin = depsOverride?.readStdin ?? defaultReadStdin;

  const guardRequest = async (method: "GET" | "POST", path: string, body: Record<string, unknown> | undefined, json?: boolean) => {
    const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(daemon, { json: Boolean(json) })) return;
    const client = deps.clientFactory(getDaemonUrl(daemon));
    // workspaces-ulss: some of these verbs reach terminal-guarded routes (/api/transport: cancel-message, cancel-redeliveries,
    // retire-unsettled); DaemonClient sends this home's token on every request (workspaces-1tob, CoS ruling 2026-11-27), so no verb
    // here names which routes the daemon guards.
    const result = method === "GET" ? await client.get<Record<string, unknown>>(path) : await client.post<Record<string, unknown>>(path, body ?? {});
    if (handleGuidedRefusal(result, Boolean(json))) return;
    console.log(JSON.stringify(result.data, null, json ? undefined : 2));
    if (!json && isDaemonResponseError(result)) printRefusalHint(result.data);
    // OF-136: held entries the daemon served flagged `unreadable`, and those it could not attribute to any seat.
    if (isDaemonResponseOk(result) && path.startsWith("/api/seat/held-messages/")) {
      warnDamagedRows("outbox entry", damagedRowsIn(result.data, "items"));
      warnDamagedRows("held outbox entry", unreadableHeldIn(result.data));
    }
    // workspaces-jxjk: a held body is shown only to the seat it is held for; say once when a listing or an entry came back without it.
    if (isDaemonResponseOk(result) && (path.startsWith("/api/seat/held-messages/") || path.startsWith("/api/seat/retire-held-message/"))) {
      const data = result.data as { items?: unknown; entry?: unknown } | null;
      warnWithheldBodies("held outbox entry", Array.isArray(data?.items) ? data.items : data?.entry !== undefined ? [data.entry] : []);
    }
    warnSavedRowRefusal(result.status, result.data);
    const exitCode = daemonResponseExitCode(result);
    if (exitCode !== 0) process.exitCode = exitCode;
  };
  cmd.command("revoke-credential").argument("<seat>").option("--json")
    .description("Revoke a seat's launch credential until its next launch")
    .action(async (seat: string, opts: { json?: boolean }) => guardRequest("POST", `/api/seat/${encodeURIComponent(seat)}/credential/revoke`, {}, opts.json));
  cmd.command("set-typing-guard").argument("<seat>").requiredOption("--enabled <boolean>", "true pauses all automatic terminal input; false permits new sends")
    .requiredOption("--reason <text>").option("--json").description("Protect this seat's draft by retaining automatic delivery, even at an empty prompt")
    .addHelpText("after", `
This persistent, per-seat preference defaults off. On pauses ALL automatic terminal
input, even at an empty prompt; it is not a typing detector or permission mode.
Messages and wakes are retained in the existing outbox. Writing lifecycle operations
refuse before effects; raw/force/submit-only options do not bypass protection.
Direct human terminal input remains available. Other seats keep their own settings.

Activation can be pending while an already-started operation finishes. Read
rig seat status <seat> and wait for effective=true before relying on protection.
Inspect retained bodies with rig seat held-messages <seat> (or --id <id>).
Turning the guard off permits NEW sends; it never flushes or retries held messages.
Retire a reviewed record with rig seat retire-held-message <seat> <id> --reason <text>.
Retirement preserves evidence and frees quota; it does not deliver or close work.

Active retention defaults: 100 records / 8 MiB per seat, 1 MiB per message.
New admissions refuse at capacity. Already-committed queue intent is preserved even
when a concurrent activation exceeds that cap; inspect and retire it explicitly.
Protection covers OpenRig's managed input paths, not external tmux tools or another
process writing directly to the terminal. Disable deliberately before lifecycle work.
`)
    .action(async (seat: string, opts: { enabled: string; reason: string; json?: boolean }) => {
      if (opts.enabled !== "true" && opts.enabled !== "false") { console.error("--enabled must be true or false"); process.exitCode = 1; return; }
      await guardRequest("POST", `/api/seat/set-typing-guard/${encodeURIComponent(seat)}`, { enabled: opts.enabled === "true", reason: opts.reason }, opts.json);
    });
  cmd.command("held-messages").argument("<seat>").option("--limit <n>", "Page size", "100").option("--offset <n>", "Page offset", "0").option("--id <id>", "Read one retained or retired record by ID").option("--json")
    .description("Read retained messages outside the protected terminal; reading never delivers them")
    .action(async (seat: string, opts: {limit: string; offset: string; id?: string; json?: boolean}) => {
      await guardRequest("GET", `/api/seat/held-messages/${encodeURIComponent(seat)}?limit=${encodeURIComponent(opts.limit)}&offset=${encodeURIComponent(opts.offset)}${opts.id ? `&id=${encodeURIComponent(opts.id)}` : ""}`, undefined, opts.json);
    });
  // workspaces-o9o.9: the rows `rig send` calls "queued", which held-messages (the typing guard's retained rows) never lists.
  cmd.command("queued").argument("<seat>").option("--limit <n>", "Most rows to show", "100").option("--id <id>", "Read one open message in full, redacted").option("--json")
    .description("List the messages waiting for a seat (accepted, not yet received), in delivery order; reading changes nothing")
    .addHelpText("after", `
<seat> is the exact session name, as rig send and rig seat cancel-message take it.
Each row: id, sender, when it was recorded, state (accepted, or attempting), attempt count,
why the last attempt paused, and a short preview of the body. Previews go through the
same secret redaction as transcripts. The first row is the next one the seat gets.
Use --id <id> to read one open message in full, with transcript redaction.
These are not the typing guard's held messages: rig seat held-messages lists those.
End a message that will never arrive with rig seat cancel-message <seat> <id> --reason <text>.
`)
    .action(async (seat: string, opts: { limit: string; id?: string; json?: boolean }) => {
      const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
      const result = await deps.clientFactory(getDaemonUrl(daemon)).get<Record<string, unknown>>(`/api/seat/queued/${encodeURIComponent(seat)}?${opts.id !== undefined ? `id=${encodeURIComponent(opts.id)}` : `limit=${encodeURIComponent(opts.limit)}`}`);
      if (handleGuidedRefusal(result, Boolean(opts.json))) return;
      if (isDaemonResponseError(result)) {
        if (opts.json && result.status === 403) console.log(JSON.stringify(result.data));
        else {
          console.error(typeof result.data["error"] === "string" ? result.data["error"] : `rig seat queued failed (HTTP ${String(result.status)})`);
          printRefusalHint(result.data);
        }
        process.exitCode = isDaemonServerError(result) ? 2 : 1;
        return;
      }
      if (opts.json) { console.log(JSON.stringify(result.data)); return; }
      if (opts.id !== undefined) { console.log(result.data["body"]); return; }
      const listing = parseQueuedListingView(result.data);
      if (!listing) {
        console.error("Unexpected seat queued response from daemon.");
        process.exitCode = 2;
        return;
      }
      for (const line of formatQueuedListing(listing)) console.log(line);
    });
  // workspaces-gy8r (Jim, 2026-11-30): "a seat cannot exist unless it is represented in a task".
  cmd.command("unrepresented").option("--rig <name>", "Only this rig's seats").option("--all", "List represented seats too").option("--json")
    .description("List the live seats no open task represents; exit 1 when there is one, 2 when a task source could not answer")
    .addHelpText("after", `
A seat is represented when an open task names it: an open queue row addressed to it (pending, in progress
or blocked), or a task the host's tracker reports when seat_tasks.command is set. UNKNOWN means a source
could not answer (a failing, slow or garbled tracker); it is never counted as unrepresented. With no tracker
configured, queue rows alone cannot show a seat has no task, so a seat with no queue row is UNKNOWN
("tracker not configured: queue rows only"), not unrepresented.
Exit: 0 every seat represented; 1 at least one unrepresented; 2 none unrepresented but at least one unknown.
`)
    .action(async (opts: { rig?: string; all?: boolean; json?: boolean }) => {
      const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
      const result = await deps.clientFactory(getDaemonUrl(daemon)).get<Record<string, unknown>>(`/api/seat/representation${opts.rig ? `?rig=${encodeURIComponent(opts.rig)}` : ""}`);
      if (handleGuidedRefusal(result, Boolean(opts.json), 2)) return;
      if (isDaemonResponseError(result)) {
        if (opts.json && result.status === 403) console.log(JSON.stringify(result.data));
        else {
          console.error(typeof result.data["error"] === "string" ? result.data["error"] : `rig seat unrepresented failed (HTTP ${String(result.status)})`);
          printRefusalHint(result.data);
        }
        process.exitCode = 2;
        return;
      }
      const view = parseSeatRepresentationView(result.data);
      if (!view) {
        console.error("Unexpected seat representation response from daemon.");
        process.exitCode = 2;
        return;
      }
      const { lines, exitCode } = formatSeatRepresentation(view, opts.all === true);
      if (opts.json) console.log(JSON.stringify(result.data));
      else for (const line of lines) console.log(line);
      process.exitCode = exitCode;
    });
  // workspaces-rang (Jim, 2026-11-30): every seat visible in its tab, in this host's own Herdr app.
  cmd.command("unplaced").option("--rig <name>", "Only this rig's seats").option("--all", "List placed seats too").option("--json")
    .description("List the live seats this host's Herdr app does not show in their rig's space; exit 1 when there is one, 2 when the app or the terminal core could not be read")
    .addHelpText("after", `
A seat is placed when this host's own Herdr app shows its terminal in a tab of the space named rig:<rig>. A seat of
another host is checked by that host's daemon, in that host's app. UNKNOWN means the app could not be read (not
installed, no window open, an unreadable answer) or the terminal core could not say which terminal is the seat's;
it is never counted as unplaced. Lay a rig out again with rig-here --rig <rig> on this host.
Exit: 0 every seat placed; 1 at least one unplaced; 2 none unplaced but at least one unknown.
`)
    .action(async (opts: { rig?: string; all?: boolean; json?: boolean }) => {
      const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
      const result = await deps.clientFactory(getDaemonUrl(daemon)).get<Record<string, unknown>>(`/api/seat/placement${opts.rig ? `?rig=${encodeURIComponent(opts.rig)}` : ""}`);
      if (handleGuidedRefusal(result, Boolean(opts.json), 2)) return;
      if (isDaemonResponseError(result)) {
        if (opts.json && result.status === 403) console.log(JSON.stringify(result.data));
        else {
          console.error(typeof result.data["error"] === "string" ? result.data["error"] : `rig seat unplaced failed (HTTP ${String(result.status)})`);
          printRefusalHint(result.data);
        }
        process.exitCode = 2;
        return;
      }
      const view = parseSeatPlacementView(result.data);
      if (!view) {
        console.error("Unexpected seat placement response from daemon.");
        process.exitCode = 2;
        return;
      }
      const { lines, exitCode } = formatSeatPlacement(view, opts.all === true);
      if (opts.json) console.log(JSON.stringify(result.data));
      else for (const line of lines) console.log(line);
      process.exitCode = exitCode;
    });
  cmd.command("retire-held-message").argument("<seat>").argument("<id>").requiredOption("--reason <text>").option("--json")
    .description("Release one held message's active quota, preserving evidence; does not deliver or close work")
    .action(async (seat: string, id: string, opts: {reason: string; json?: boolean}) => {
      await guardRequest("POST", `/api/seat/retire-held-message/${encodeURIComponent(seat)}/${encodeURIComponent(id)}`, { reason: opts.reason }, opts.json);
    });
  cmd.command("cancel-message").argument("<seat>").argument("<id>").requiredOption("--reason <text>")
    .description("End a message that will never arrive. It is not sent, and its seat's queue goes on.")
    .action(async (seat: string, id: string, opts: { reason: string }) => {
      await guardRequest("POST", `/api/transport/cancel-message/${encodeURIComponent(seat)}/${encodeURIComponent(id)}`, { reason: opts.reason });
    });
  // workspaces-ulss: a failed fresh launch can leave dozens of re-deliveries queued ahead of a seat's current work.
  cmd.command("cancel-redeliveries").argument("<seat>").requiredOption("--reason <text>")
    .description("End every open re-delivery a relaunch queued for a seat. Original messages are not touched.")
    .addHelpText("after", `
<seat> is the exact session name, as rig seat queued lists it. A re-delivery is a message a fresh launch handed
from the seat's stopped occupant to the new one; rig seat queued marks it [re-delivery of <id>]. Each one ended
records who ended it and the reason. Allowed from a plain shell, from the operator seat, and from any seat of the
destination seat's own rig. One re-delivery: rig seat cancel-message <seat> <id> --reason <text>, which a seat of
the destination's rig may also use on a re-delivery.
`)
    .action(async (seat: string, opts: { reason: string }) => {
      await guardRequest("POST", `/api/transport/cancel-redeliveries/${encodeURIComponent(seat)}`, { reason: opts.reason });
    });

  cmd.command("retire-unsettled-send").argument("<seat>").argument("<id>").requiredOption("--reason <text>").option("--json")
    .description("Close a send to an hc seat that was never confirmed delivered or lost, after looking at the seat; sends nothing")
    .addHelpText("after", `
\`rig health\` names a message to an hc seat that is still unsettled after 15 minutes (its id and seat). Such a message is never
resent for you: the text may already be there. Look at the seat (rig capture <seat>), send again only if the text is not there
(or press Enter there if it is waiting in the input), then close the row with this command. The close is recorded with who,
when and why; the row's label and pending record stay as evidence. It asserts nothing about delivery.
Refused, changing nothing: a row already delivered, failed or retired by another verb, a row for another seat, or one not yet
15 minutes old (the sweep may still settle it).
`)
    .action(async (seat: string, id: string, opts: {reason: string; json?: boolean}) => {
      await guardRequest("POST", `/api/transport/retire-unsettled/${encodeURIComponent(seat)}/${encodeURIComponent(id)}`, { reason: opts.reason }, opts.json);
    });


  cmd
    .command("status")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Show read-only seat handover observability status")
    .addHelpText("after", `
Examples:
  rig seat status spec-writer@openrig-pm
  rig seat status spec.writer@openrig-pm --json
  rig seat status spec.writer --json`)
    .action(async (seat: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;

      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.get<SeatStatusResponse | SeatStatusError>(`/api/seat/status/${encodeURIComponent(seat)}`);
      if (handleGuidedRefusal(res, Boolean(opts.json))) return;

      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        const exitCode = daemonResponseExitCode(res);
        if (exitCode !== 0) process.exitCode = exitCode;
        return;
      }

      if (isDaemonResponseError(res)) {
        const error = res.data as SeatStatusError;
        printSeatError(error, `Seat status failed (HTTP ${String(res.status)})`);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }

      printHuman(res.data as SeatStatusResponse);
    });

  cmd
    .command("handover")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--source <source>", "Source: fresh (default; launches a new agent), discovered:<id> (operator-prepared), fork:<id> (native fork of the source conversation), or rebuild (fresh agent primed from the seat's durable artifacts).")
    .option("--when-idle", "Request a handover at the next idle boundary (default source: rebuild)")
    .option("--within <duration>", "Expire a deferred request sooner than 24h (e.g. 30m)")
    .option("--reason <reason>", "Why the handover is happening")
    .option("--operator <address>", "Operator initiating the handover")
    .option("--dry-run", "Plan the handover without changing topology")
    .option("--despite <check>", "Hand over even though this relaunch check is held: lease (the seat's work holds a lease, see rig seat lease) or children (the seat's agent is still running processes other than MCP servers, language servers and caffeinate). Repeat for both; the --reason is recorded", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--json", "JSON output for agents")
    .description("Hand a seat to a successor (two-phase). Pass --dry-run to plan without changing topology.")
    .addHelpText("after", `
Examples:
  rig seat handover spec-writer@openrig-pm --reason context-wall --dry-run
  rig seat handover spec-writer@openrig-pm --source rebuild --reason context-wall --dry-run --json
  rig seat handover spec-writer@openrig-pm --source fork:0b0165d7 --reason successor-test --operator orch-lead@openrig-pm --dry-run
  rig seat handover spec-writer@openrig-pm --source discovered:01H... --reason mvp-proof --json
  rig seat handover spec-writer@openrig-pm --reason context-wall --despite children

With --when-idle the daemon checks activity immediately before stopping the retiree. Direct terminal input after that check can still start a turn.
The request expires after 24h at most; --within can shorten it. Authorization is checked when requested: later token rotation or revocation does not cancel it.
Inspect with rig seat renewals <seat> and cancel a pending request with rig seat cancel-renewal <id>. Discovered is unavailable when idle; plain discovered handover is unchanged.

A fresh, fork or rebuild handover replaces the seat's live occupant in its pane, so it is refused, before anything is stopped, while
the seat's work holds a lease or its agent still runs work of its own (the checks rig seat launch --fresh --stop makes). Name the
check to hand over anyway: --despite lease / --despite children. A check that cannot be read only warns. A discovered handover
stops nothing and is not judged.`)
    .action((seat: string, opts: HandoverActionOpts) => runSeatHandover(seat, opts, getDeps()));

  // OPR.0.4.3.26 — seat-recovery VIEW retarget. Points an already-attached tmux
  // client at the seat's canonical session/window. VIEW-ONLY: never mutates
  // routing/queue/transcript/identity, never launches an agent, never kills a
  // session. Composes AFTER reconcile-session / handover as a distinct step.
  cmd
    .command("switch-client")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--to-window <n>", "Target window index (default: 0, the canonical seat window)")
    .option("--client <id>", "Target a specific attached tmux client (required when multiple are attached)")
    .option("--json", "JSON output for agents")
    .description("Retarget an attached tmux client's view to the seat's canonical session (view-only)")
    .addHelpText("after", `
Retargets what a client SEES; it never changes OpenRig routing, queue addresses,
transcripts, or seat bindings. Repair routing first with rig reconcile-session /
rig seat handover, THEN retarget the view. Examples:
  rig seat switch-client dev-impl@my-rig
  rig seat switch-client dev-impl@my-rig --to-window 1
  rig seat switch-client dev-impl@my-rig --client /dev/ttys003 --json`)
    .action(async (seat: string, opts: { toWindow?: string; client?: string; json?: boolean }) => {
      let toWindow: number | undefined;
      if (opts.toWindow != null) {
        const n = Number(opts.toWindow);
        if (!Number.isInteger(n) || n < 0) {
          const error: SeatStatusError = {
            ok: false,
            code: "invalid_window",
            message: `Invalid --to-window "${opts.toWindow}": must be a non-negative integer.`,
          };
          if (opts.json) {
            console.log(JSON.stringify(error, null, 2));
          } else {
            printSeatError(error, "Invalid --to-window");
          }
          process.exitCode = 2;
          return;
        }
        toWindow = n;
      }

      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;

      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.post<SeatSwitchClientResponse | SeatStatusError>(
        `/api/seat/switch-client/${encodeURIComponent(seat)}`,
        { client: opts.client, toWindow },
      );

      if (handleGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        const exitCode = daemonResponseExitCode(res);
        if (exitCode !== 0) process.exitCode = exitCode;
        return;
      }

      if (isDaemonResponseError(res)) {
        printSeatError(res.data as SeatStatusError, `Seat switch-client failed (HTTP ${String(res.status)})`);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }

      printHumanSwitchClient(res.data as SeatSwitchClientResponse);
    });

  // OPR.0.3.4.10 — clear stuck attention_required / failed startup_status.
  cmd
    .command("clear-attention")
    .argument("<session>", "Canonical session name (e.g. dev-impl@my-rig)")
    .option("--reason <text>", "Attest startup or subset-restore attention; cannot bypass full-restore or pane-identity checks")
    .option("--json", "JSON output for agents")
    .description("Reconcile seat attention using the checks for its attention class")
    .addHelpText("after", `
Examples:
  rig seat clear-attention dev-impl@my-rig
  rig seat clear-attention dev-impl@my-rig --reason "founder re-authed, confirmed live"
  rig seat clear-attention dev-impl@my-rig --json

--reason can acknowledge startup-status and subset-restore attention. It does
not bypass full-restore continuity or pane-identity checks. Acknowledgment alone
does not prove that the original conversation resumed.
If the recorded native token needs correction and you know the actual token:
  printf '%s' "$TOKEN" | rig seat set-resume-token dev-impl@my-rig --token-stdin --reason "verified native token"
Then rerun clear-attention to check the live evidence. Setting the token alone,
or stopping and relaunching the seat, does not prove continuity.
reconcile-session adopts a binding; it does not clear a failed full-restore
attempt. Use clear-attention for that: the recorded token must match the live
foreground process and its pane must be usable. This check sends no input.
Version-named Claude processes behind a shell need an OS executable-path
witness (Linux /proc or macOS proc_pidpath). If that read is unavailable, the
identity remains unverified; a version number alone cannot clear it.
`)
    .action(async (session: string, opts: { reason?: string; json?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const res = await client.post<Record<string, unknown>>(
        `/api/sessions/${encodeURIComponent(session)}/clear-attention`,
        opts.reason ? { reason: opts.reason } : {},
      );
      if (handleGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (isDaemonResponseError(res)) process.exitCode = 1;
        return;
      }
      if (isDaemonResponseError(res)) {
        const code = res.data["code"] as string | undefined;
        const detail = res.data["detail"] as string | undefined;
        console.error(`${code ?? "error"}: ${detail ?? displayScalar(res.data["error"], "unknown")}`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      const clearedBy = typeof res.data["clearedBy"] === "string" ? res.data["clearedBy"] : "unknown";
      const from = typeof res.data["from"] === "string" ? res.data["from"] : "unknown";
      console.log(`Cleared ${session}: ${from} -> ready (${clearedBy})`);
    });

  // S5 (OPR.0.5.4.7) — the seat-lifecycle verb surface: set-model / stop / clean.
  // Thin CLI over the daemon's SeatLifecycleService; refusals print message +
  // guidance + match list exactly as the daemon named them.
  const runLifecycleVerb = async (
    path: "set-model" | "set-effort" | "set-claude-home" | "set-code-mode" | "set-env-passthrough" | "set-mcp" | "apply-spec" | "set-permissions" | "launch" | "launch-plan" | "continue" | "stop" | "clean" | "restart" | "restart-plan" | "restart-verify" | "lease",
    seat: string,
    body: Record<string, unknown>,
    opts: { json?: boolean },
    printOk: (data: Record<string, unknown>) => void,
  ): Promise<void> => {
    const deps = getDeps();
    const daemon = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
    const client = deps.clientFactory(getDaemonUrl(daemon));
    let res;
    try {
      const route = `/api/seat/${path}/${encodeURIComponent(seat)}`;
      res = path === "launch" || path === "continue" || path === "restart"
        ? await client.post<Record<string, unknown>>(route, body, { timeoutMs: 120_000 })
        // #260: a dynamic Claude mode waits up to 5 s for the capability query before the
        // daemon answers; stop/clean run hc terminal.kill teardown (workspaces-1ze8).
        : path === "stop" || path === "clean" || path === "set-permissions"
          ? await client.post<Record<string, unknown>>(route, body, {
            timeoutMs: path === "set-permissions" ? 10_000 : REMOVE_NODE_TIMEOUT_MS,
          })
          : await client.post<Record<string, unknown>>(route, body);
    } catch (err) {
      if ((path === "stop" || path === "clean") && err instanceof DaemonConnectionError && !(err instanceof DaemonTimeoutError)) {
        err.recheck = `rig seat status ${shellWord(seat)}`;
        throw err;
      }
      if ((path !== "launch" && path !== "launch-plan" && path !== "continue" && path !== "restart" && path !== "stop" && path !== "clean") || !(err instanceof DaemonTimeoutError)) throw err;
      const verbNoun = path === "continue" ? "continuation" : path;
      const error = err.provablyNotSent ? {
        ok: false as const,
        code: `${path.replace(/-/g, "_")}_not_sent`,
        status: "not_sent",
        message: `${err.message} The ${verbNoun} was not sent — the daemon is stalled or overloaded.`,
        guidance: "Retry once the daemon recovers; check 'rig status' and the daemon logs / slow-operations.jsonl if it remains unresponsive.",
      } : path === "restart" ? {
        ok: false as const,
        code: "restart_outcome_unknown",
        status: "unknown",
        message: "The CLI timed out waiting for the daemon; the in-place restart may still be in progress.",
        guidance: `Check the outcome before running it again: ${setOff(`rig seat restart ${shellWord(seat)} --keep-conversation --plan`)} refuses with restart_in_progress while it is still running, then shows its result as lastRestart.`,
      } : {
        ok: false as const,
        code: path === "launch-plan" ? "launch_plan_timeout" : `${path}_outcome_unknown`,
        status: "unknown",
        message: path === "launch-plan" ? "The read-only launch preview timed out; no launch was requested." : `The CLI timed out waiting for the daemon; the ${verbNoun} may still be in progress.`,
        guidance: path === "launch-plan" ? "Retry the preview when the daemon responds." : `Check the outcome before retrying with ${setOff(`rig seat status ${shellWord(seat)}`)}.`,
      };
      if (opts.json) console.log(JSON.stringify(error, null, 2));
      else printSeatError(error, error.message);
      process.exitCode = 1;
      return;
    }
    if (handleGuidedRefusal(res, Boolean(opts.json))) return;
    // A restart that ran answers 200 with its outcome; only a verified replacement exits 0. Likewise
    // --verify answers 200 with its outcome, and only `moved` exits 0.
    const restartFailed = isDaemonResponseOk(res) && (
      (path === "restart" && res.data["outcome"] !== "restarted_account_unverified")
      || (path === "restart-verify" && res.data["outcome"] !== "moved"));
    if (opts.json) {
      console.log(JSON.stringify(res.data, null, 2));
      const exitCode = daemonResponseExitCode(res);
      if (exitCode !== 0) process.exitCode = exitCode;
      else if (restartFailed) process.exitCode = 1;
      return;
    }
    if (restartFailed) process.exitCode = 1;
    if (path === "launch" || path === "launch-plan" || path === "continue" || path === "restart" || path === "restart-plan") {
      for (const warning of (res.data["warnings"] as string[] | undefined) ?? []) console.warn(`Warning: ${warning}`);
    }
    if (isDaemonResponseError(res)) {
      const error = path === "continue" && res.data["code"] === "continuation_unavailable"
        ? {
          ...res.data,
          message: "No verified pending fresh-context delivery exists for this occupant. It is unknown whether context was already delivered or was never pending.",
          guidance: `Inspect its current state: rig seat status ${shellQuote(seat)}`,
        }
        : res.data;
      printSeatError(error, `Seat ${path} failed (HTTP ${String(res.status)})`);
      // workspaces-o9o.94 review (verify-sec): a fresh launch that fails after stopping the old occupant has already
      // handed its messages over, and its answer says so; the operator sees which since was used then too.
      for (const line of handOverLines(res.data["handOver"] as LaunchHandOverReport | undefined)) console.error(line);
      process.exitCode = isDaemonServerError(res) ? 2 : 1;
      return;
    }
    printOk(res.data);
  };

  cmd
    .command("set-permissions")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--mode <mode>", "floor, full_bypass, inherit, or a Claude mode supported by the bound managed launch context")
    .requiredOption("--reason <text>", "Reason for the audited future-launch selection")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Select native permissions for future managed launches; no relaunch or work-posture change")
    .addHelpText("after", "\nUse inherit to clear this seat's explicit selection. Current native processes, history, rules and hooks remain unchanged. A later lifecycle action needs its own authorization.")
    .action(async (seat: string, opts: { mode: string; reason: string; operator?: string; json?: boolean }) => {
      await runLifecycleVerb("set-permissions", seat, { mode: opts.mode, reason: opts.reason, operator: opts.operator }, opts, data => {
        const selection = data["to"] as { mode: string } | null;
        console.log(`Permission mode: ${selection?.mode ?? "inherit"}${data["changed"] === false ? " (unchanged)" : " (audited)"}`);
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("set-effort")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--effort <level>", "The runtime's own effort level (for example low, medium, high)")
    .option("--clear", "Remove this seat's explicit choice and go back to its authored or default effort")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.effort_changed event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Save one seat's reasoning effort for its next managed continuation (audited); no restart")
    .addHelpText("after", `
Only this seat changes; its peers, model and account don't. The running process
keeps its current effort until the seat's next managed continuation. Whether the
native session then uses the level is a separate fact this command can't see.
Examples:
  rig seat set-effort dev-impl@my-rig --effort high --reason "long refactor"
  rig seat set-effort dev.impl --clear --reason "back to the spec's effort" --json`)
    .action(async (seat: string, opts: { effort?: string; clear?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if (Boolean(opts.clear) === (opts.effort !== undefined)) {
        console.error("Pass exactly one of --effort <level> or --clear.");
        process.exitCode = 1;
        return;
      }
      const body = opts.clear ? { clear: true, reason: opts.reason, operator: opts.operator } : { effort: opts.effort, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-effort", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const saved = data["saved"] as { choice: string | null; authored: string | null; effective: string | null; source: string };
        const name = formatSeatRef(s);
        const level = saved.source === "seat_choice" ? `${saved.effective ?? "unknown"} (this seat's choice)`
          : saved.source === "authored" ? `${saved.effective ?? "unknown"} (authored)` : "no effort flag (runtime default)";
        console.log(data["changed"] === false ? `Effort for ${name} already resolves to ${level}. No change recorded.` : `Effort for ${name}: ${level}.`);
        console.log(String(data["effect"]));
        const running = data["running"] === "yes" ? "running now" : data["running"] === "no" ? "not running now" : `running state unknown (${displayScalar(data["runningDetail"], "probe failed")})`;
        console.log(`Seat ${running}. Emitted at launch: not yet. Native effort: not observed.`);
        if (typeof data["warning"] === "string" && data["warning"]) console.log(`Warning: ${data["warning"]}`);
      });
    });

  cmd
    .command("set-claude-home")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--dir <path>", "The seat's own Claude config home: an absolute path or ~/<path> (expanded against the daemon's HOME)")
    .option("--clear", "Go back to the daemon's own Claude home (nothing is exported)")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.claude_home_changed event")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Save one Claude seat's own Claude config home (CLAUDE_CONFIG_DIR) for its next launch (audited); no restart")
    .addHelpText("after", `
Only this seat changes. Its next launch, resume, restore and handover successor run with
CLAUDE_CONFIG_DIR set to the home, stored in one canonical spelling (absolute, no trailing
slash), because Claude names a home's login after the exact path. The home must already
exist and be logged in (CLAUDE_CONFIG_DIR=<dir> claude); OpenRig never creates one or
writes its settings, and lists here what it lacks (names only). The running process and
its conversation stay where they are: a conversation lives in the home it started in, so
move a running seat to the new home with rig seat handover <seat> --source fresh.
Examples:
  rig seat set-claude-home build-impl@eztrack --dir ~/.claude-cel --reason "cel account"
  rig seat set-claude-home build.impl --clear --reason "back to the daemon's account" --json`)
    .action(async (seat: string, opts: { dir?: string; clear?: boolean; reason: string; operator?: string; json?: boolean }) => {
      if (Boolean(opts.clear) === (opts.dir !== undefined)) {
        console.error("Pass exactly one of --dir <path> or --clear.");
        process.exitCode = 1;
        return;
      }
      const body = opts.clear ? { clear: true, reason: opts.reason, operator: opts.operator } : { dir: opts.dir, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-claude-home", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const to = data["to"] as string | null;
        const name = formatSeatRef(s);
        const home = to ?? "the daemon's own Claude home";
        console.log(data["changed"] === false ? `Claude home for ${name} is already ${home}. No change recorded.` : `Claude home for ${name}: ${home}.`);
        console.log(String(data["effect"]));
        const running = data["running"] === "yes" ? "running now" : data["running"] === "no" ? "not running now" : `running state unknown (${displayScalar(data["runningDetail"], "probe failed")})`;
        console.log(`Seat ${running}.`);
        for (const finding of (data["findings"] as string[] | undefined) ?? []) console.log(`Home check: ${finding}`);
      });
    });

  cmd
    .command("set-env-passthrough")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--env <name>", "Environment variable NAME to pass into the Pi child (repeatable; never a value)", (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option("--clear", "Clear all env_passthrough names on this Pi seat (back to the baseline only)")
    .option("--spec <file>", "Read allowed env_passthrough names from this trusted spec file (overrides the rig's recorded spec)")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.env_passthrough_changed event")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Save one Pi seat's retained env_passthrough variable names for its next launch (audited; names only, spec-bounded & BR-3 validated); no restart")
    .addHelpText("after", `
Only this Pi seat changes (useful for runtime-switched Pi seats whose base spec member declares another runtime).
Variable NAMES only — never values; every name must pass the BR-3 refusal list and lie within what the trusted rig
spec declares (the member's own list for a Pi member, or the union of the rig's Pi members' lists for a
runtime-switched seat). Nothing is relaunched: the updated list takes effect at the seat's next launch, resume,
restore, or handover successor.
Examples:
  rig seat set-env-passthrough verify-qa2@eztrack --env TYPESAFE_API_KEY --reason "qfjq: enable Jev on Pi reviewer"
  rig seat set-env-passthrough verify-qa2@eztrack --clear --reason "remove extra env names" --json`)
    .action(async (seat: string, opts: { env: string[]; clear?: boolean; spec?: string; reason: string; operator?: string; json?: boolean }) => {
      const hasEnv = opts.env.length > 0;
      if (Boolean(opts.clear) === hasEnv) {
        console.error("Pass either --env <name> (one or more) or --clear, not both.");
        process.exitCode = 1;
        return;
      }
      const body = opts.clear
        ? { clear: true, reason: opts.reason, operator: opts.operator }
        : { envPassthrough: opts.env, reason: opts.reason, operator: opts.operator, ...(opts.spec !== undefined ? { specFile: nodePath.resolve(opts.spec) } : {}) };
      await runLifecycleVerb("set-env-passthrough", seat, body, opts, (data) => {
        const s = data["seat"] as { sessionName?: string } | undefined;
        const from = (data["from"] as string[] | undefined) ?? [];
        const to = (data["to"] as string[] | undefined) ?? [];
        const name = s?.sessionName ?? seat;
        console.log(
          data["changed"] === false
            ? `env_passthrough for ${name} is already [${to.join(", ")}]. No change recorded.`
            : `env_passthrough for ${name}: [${from.join(", ")}] -> [${to.join(", ")}].`,
        );
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("set-mcp")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .argument("<server>", "MCP server name, as declared under the member's mcp_servers in the rig spec")
    .argument("<state>", "on or off")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.mcp_server_changed event")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--spec <file>", "Read the declaration from this spec file (it must declare this rig); overrides the rig's recorded spec")
    .option("--json", "JSON output for agents")
    .description("Switch one declared Codex MCP server on or off for this seat instance only (audited); no restart")
    .addHelpText("after", `
A server declared on a rig spec member is off for every seat instance of that member.
'on' reads the declaration from the rig's recorded spec file as it is now, checks it
(absolute command, existing executable, outside the seat's directory and the spec's
directory) and saves it for this seat's next managed launch, resume, restore or
restart. 'off' removes it. Other seats, the running process and the shared Codex
config are unchanged.
Examples:
  rig seat set-mcp verify-ops@eztrack lsp on --reason "mcpls pilot"
  rig seat set-mcp verify-ops@eztrack lsp off --reason "pilot rollback" --json`)
    .action(async (seat: string, server: string, state: string, opts: { reason: string; operator?: string; spec?: string; json?: boolean }) => {
      if (state !== "on" && state !== "off") {
        console.error("State must be on or off.");
        process.exitCode = 1;
        return;
      }
      if (opts.spec !== undefined && state !== "on") {
        console.error("--spec applies only to on.");
        process.exitCode = 1;
        return;
      }
      const body = { server, state, reason: opts.reason, operator: opts.operator, ...(opts.spec !== undefined ? { specFile: nodePath.resolve(opts.spec) } : {}) };
      await runLifecycleVerb("set-mcp", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const name = formatSeatRef(s);
        console.log(data["changed"] === false
          ? `MCP server ${server} for ${name} is already ${state}. No change recorded.`
          : `MCP server ${server} for ${name}: ${state}${typeof data["declaredIn"] === "string" && data["declaredIn"] ? ` (declared in ${data["declaredIn"]})` : ""}.`);
        const on = (data["switchedOn"] as string[] | undefined) ?? [];
        console.log(`Switched on for this seat: ${on.length ? on.join(", ") : "none"}.`);
        console.log(String(data["effect"]));
        if (typeof data["warning"] === "string" && data["warning"]) console.log(`Warning: ${data["warning"]}`);
      });
    });

  cmd
    .command("set-code-mode")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .argument("<state>", "on | off")
    .requiredOption("--reason <text>", "Reason recorded on the node.code_mode_changed audit event")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Switch a seat's Code Mode declaration on or off for its next fresh launch (claude-code, codex, pi, agy); no relaunch")
    .addHelpText("after", `
Updates only nodes.code_mode (effective on the next fresh launch); never mutates a live seat or active conversation.
Supported runtimes:
  claude-code  native CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 (requires claude_config_dir; incompatible with remote_control)
  codex        Codex's native code mode (--enable code_mode_host); no openrig MCP server
  agy          projects the read-only openrig_code_mode stdio MCP server exposing openrig_code_exec
  pi           projects the read-only openrig-core/pi/code-mode-extension.cjs tool guarded by pi/rig-body-guard.cjs
Examples:
  rig seat set-code-mode build-impl@my-rig on --reason "enable read-only Code Mode for next fresh launch"
  rig seat set-code-mode build-impl@my-rig off --reason "revert to standard tools"`)
    .action(async (seat: string, state: string, opts: { reason: string; operator?: string; json?: boolean }) => {
      if (state !== "on" && state !== "off") {
        console.error(`Invalid state ${JSON.stringify(state)}: expected "on" or "off".`);
        process.exitCode = 1;
        return;
      }
      const body = { state, reason: opts.reason, operator: opts.operator };
      await runLifecycleVerb("set-code-mode", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const name = formatSeatRef(s);
        const driver = typeof data["driver"] === "string" ? ` (${data["driver"]})` : "";
        console.log(
          data["changed"] === false
            ? `Code Mode for ${name}${driver} is already ${state}. No change recorded.`
            : `Code Mode for ${name}${driver}: ${state}.`,
        );
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("apply-spec")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--spec <file>", "Read the member from this spec file (it must declare this rig); overrides the rig's recorded spec source")
    .option("--yes", "Write the fields (the default is a dry run that writes nothing)")
    .option("--reason <text>", "Reason recorded on the node.spec_fields_applied event")
    .option("--operator <address>", "Operator recorded on the audit event when no session identity is present")
    .option("--json", "JSON output for agents")
    .description("Make a seat retain the launch fields its spec now states (Pi: env_passthrough, model_overrides, pi.link_operator_models; Claude Code: remote_control, ask_in_modal, code_mode; all four (pi, claude-code, codex, agy): agent_ref, profile); dry run unless --yes; no relaunch")
    .addHelpText("after", `
A seat keeps these fields on its node, and every launch other than rig up from the spec reads them there:
  pi           env_passthrough, model_overrides, pi.link_operator_models
  claude-code  remote_control, ask_in_modal, code_mode
  all four     agent_ref, profile for pi, claude-code, codex and agy (the seat's identity: a fresh launch
               from the spec refuses a seat whose recorded agent_ref or profile differs from its member's,
               as after rig add records a path: ref)
A surge seat (<member><N>, added beside <member> with rig-here's add-seat --as) is read as declared by
<member>: its agent_ref and profile are taken from <member>, and a Pi surge seat also inherits <member>'s
env_passthrough (BR-3 validated); other per-seat fields stay as they are.
A later spec change reaches a running rig's seat only through this command (or rig up). It reads the seat's
member from the rig's recorded spec source (judged by the same trust rule as set-mcp) or from --spec, checks the
fields as the spec load does, and shows 'retained -> spec' for each (names and override keys only, never a
value). Without --yes it writes nothing. With --yes it writes the runtime's fields in one transaction and records
one audit event. A field the spec no longer states is cleared. Nothing is relaunched and no process is touched:
the new values apply at the seat's next launch: a seat launch, a restore, rig up --existing, or a handover
successor. Codex and agy seats apply agent_ref and profile only. Other runtimes are refused. A kernel seat's Claude Code fields (remote_control, ask_in_modal, code_mode) are
not applied; its agent_ref and profile are realigned like any seat's.
Examples:
  rig seat apply-spec verify-ops@eztrack
  rig seat apply-spec verify-ops@eztrack --yes --reason "release c84c5ba3 adds OPENAI_API_KEY"
  rig seat apply-spec exec-cos@eztrack --yes --reason "jims-team adds ask_in_modal to the CoS"
  rig seat apply-spec build-impl2@eztrack --yes --reason "surge seat: agent_ref back to the spec's"
  rig seat apply-spec verify-ops@eztrack --spec ~/.agents-release/current/rigs/jims-team/rig.yaml --json`)
    .action(async (seat: string, opts: { spec?: string; yes?: boolean; reason?: string; operator?: string; json?: boolean }) => {
      const body = { yes: opts.yes === true, reason: opts.reason, operator: opts.operator, ...(opts.spec !== undefined ? { specFile: nodePath.resolve(opts.spec) } : {}) };
      await runLifecycleVerb("apply-spec", seat, body, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const surgeOf = typeof data["surgeOf"] === "string" ? `, surge seat of ${data["surgeOf"]}` : "";
        console.log(`${data["dryRun"] === true ? "Dry run for" : data["written"] === true ? "Applied to" : "Checked"} ${formatSeatRef(s)} (spec ${String(data["declaredIn"])}, ${String(data["specSource"])}${surgeOf}):`);
        if (typeof data["hostOverlay"] === "string") console.log(`  host overlay: ${data["hostOverlay"]}`);
        for (const f of (data["fields"] as { field: string; retained: string[]; spec: string[]; changed: boolean }[] | undefined) ?? []) {
          const binaryFlag = f.field === "pi.link_operator_models" || f.field === "remote_control" || f.field === "ask_in_modal" || f.field === "chrome";
          const show = (v: string[]) => {
            if (f.field === "code_mode") {
              if (v[0] === "true") return "true";
              if (v[0] === "false") return "false";
              return "default";
            }
            return binaryFlag ? (v.length ? "true" : "false") : `[${v.join(", ")}]`;
          };
          console.log(f.changed ? `  ${f.field}: ${show(f.retained)} -> ${show(f.spec)}` : `  ${f.field}: no change (${show(f.retained)})`);
        }
        for (const f of (data["identity"] as { field: string; retained: string | null; spec: string | null; changed: boolean }[] | undefined) ?? []) {
          const show = (v: string | null) => v ?? "none";
          console.log(f.changed ? `  ${f.field}: ${show(f.retained)} -> ${show(f.spec)}` : `  ${f.field}: no change (${show(f.retained)})`);
        }
        console.log(String(data["effect"]));
      });
    });

  cmd
    .command("effort")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Show one seat's effort four ways: requested, saved, sent at launch, and what the native session records")
    .addHelpText("after", `
Read-only. The launch value is the flag on the running process's own command line.
The native value is the effort the session recorded for a turn since that process
started (Claude's transcript, Codex's rollout); until the seat takes a turn, or
where it can't be read, it is NOT VERIFIED, never assumed from the flag.
Examples:
  rig seat effort dev-impl@my-rig
  rig seat effort dev.impl --json`)
    .action(async (seat: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(daemon));
      const res = await client.get<Record<string, unknown>>(`/api/seat/effort/${encodeURIComponent(seat)}`);
      if (handleGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        const exitCode = daemonResponseExitCode(res);
        if (exitCode !== 0) process.exitCode = exitCode;
        return;
      }
      if (isDaemonResponseError(res)) {
        printSeatError(res.data, `Seat effort failed (HTTP ${String(res.status)})`);
        process.exitCode = isDaemonServerError(res) ? 2 : 1;
        return;
      }
      printEffortReport(res.data);
    });

  cmd
    .command("set-model")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--model <id>", "Target model id (e.g. the canonical id an alias pin migrates to)")
    .requiredOption("--reason <text>", "Audit reason recorded on the node.model_changed event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Persist a seat's model id (audited); subsequent managed resumes use the new model")
    .addHelpText("after", `
Session lineage is untouched — only nodes.model changes, and every managed
resume/successor launch reads it at call time. Examples:
  rig seat set-model dev-impl@my-rig --model claude-fable-5 --reason "alias fable -> canonical"
  rig seat set-model dev.impl --model claude-fable-5 --reason "canonical migration" --json`)
    .action(async (seat: string, opts: { model: string; reason: string; operator?: string; json?: boolean }) => {
      await runLifecycleVerb("set-model", seat, { model: opts.model, reason: opts.reason, operator: opts.operator }, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        if (data["changed"] === false) {
          console.log(`Model for ${formatSeatRef(s)} already ${String(data["to"])} — no change recorded.`);
          return;
        }
        console.log(`Model for ${formatSeatRef(s)}: ${displayScalar(data["from"], "none")} -> ${String(data["to"])} (audited).`);
        console.log("The next managed resume/successor launch composes the new model.");
      });
    });

  cmd
    .command("launch")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--fresh", "Explicitly create a blank native occupant; no continuity source is used")
    .option("--reason <text>", "Audit reason (required when executing, optional with --plan)")
    .option("--plan", "Preview this fresh launch without changing any seat or starting tmux")
    .option("--stop", "Stop the current live managed occupant before launching fresh")
    .option("--hand-over-since <time>", "Messages the stopped occupant took from this time on (ISO 8601, e.g. 2026-11-15T23:06:06Z) are re-delivered to the fresh one. Used as given, even when the seat's handover file is older. Default: the moment this launch began, or the seat's HANDOVER*.md time when that is earlier and less than a day before it; either misses anything taken between your own pre-relaunch check and the launch: pass your check's time")
    .option("--despite <check>", "Launch even though this relaunch check is held: lease (the seat's work holds a lease, see rig seat lease) or children (the seat's agent is still running processes other than MCP servers, language servers and caffeinate). Repeat for both; the --reason is recorded", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--startup-from <source>", "spec (default): re-read the rig's spec as it is now; snapshot:<snapshot-id>: replay that snapshot's copy of the seat's startup files (checked before anything is stopped); stored: replay the startup files saved by the seat's last successful launch")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Launch a deliberate fresh occupant for exactly one existing seat")
    .addHelpText("after", `
No resume, fork, rebuild, snapshot, checkpoint, or restore packet is used.
A live managed seat requires --stop; adopted and unmanaged sessions are refused.
Sibling seats stay attached and untouched. The runtime adapter composes a new
command from current settings; launch does not replay a stored wrapper command.
The seat launch environment and managed executable selection still apply.
Startup files come from the rig's spec as it is now: the spec it was launched from is
read again (a spec library link follows its current target), so a new persona release
reaches a fresh seat. If that spec has moved or been deleted, no longer passes the launch
preflight, or now gives this seat a different runtime, agent or profile, the launch is
refused with the reason and nothing is stopped.
"Saved startup files" are the ones the seat's last successful launch wrote: its first
launch, or the last fresh launch that started an occupant. A launch that fails leaves
them unchanged. --startup-from stored replays them instead of reading the spec. A rig
created before OpenRig recorded spec sources, and a seat the spec does not declare
(one added with rig add), replay them too and say so in a warning.
Resume never re-reads the spec: the conversation already holds the text it was given.
From the moment launch starts, nothing is delivered to the seat's old occupant. Once it is
stopped, every message it took from --hand-over-since on goes to the fresh occupant as a
labelled re-delivery naming the original id (the old one may have acted on it), and any
message already attempted on it goes again. The result names the since-time used.
Before a live occupant is stopped, the launch checks the seat's own unfinished work: a
lease registered with rig seat lease whose holder process is alive, and processes running
under the seat's agent other than MCP servers, language servers and caffeinate. Either
refuses the launch, naming each holder or process, until it finishes or you pass
--despite lease / --despite children. A check that cannot be read only warns.
The seat's newest HANDOVER*.md (in its folder) is when its old occupant last wrote down
what it knew. Without --hand-over-since, when it is earlier than the launch and less than
a day before it, messages taken from then on are handed over too; an older one is not
used, and the output says how many messages it would have handed over and the command
that does. With --hand-over-since, that time is used as given and the output names the
file it did not use. Either way the fresh occupant is told the file's path.
Preview is a read-only snapshot, not a reservation or a native readiness check.
A successful preview exits 0; inspect launchable to decide whether launch is allowed.
Unreadable tmux produces complete:false and unknown eligibility unless already blocked.
Examples:
  rig seat launch dev.impl --fresh --plan --json
  rig seat launch dev-impl@my-rig --fresh --reason "deliberate blank restart"
  rig seat launch dev.impl --fresh --stop --reason "replace managed occupant" --json
  rig seat launch dev.impl --fresh --stop --startup-from stored --reason "keep the running persona"
  rig seat launch dev.impl --fresh --stop --hand-over-since 2026-11-15T23:06:06Z --reason "relaunch after check"
  rig seat launch dev.impl --fresh --stop --despite children --reason "the build it runs is abandoned"`)
    .action(async (seat: string, opts: { fresh: boolean; reason?: string; plan?: boolean; stop?: boolean; startupFrom?: string; handOverSince?: string; despite?: string[]; operator?: string; json?: boolean }) => {
      if (opts.startupFrom !== undefined && parseStartupFromArg(opts.startupFrom) === null) {
        const error = { ok: false, code: "invalid_startup_from", message: `--startup-from takes ${STARTUP_FROM_HELP} (got "${opts.startupFrom}").` };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      if (!opts.plan && !opts.reason?.trim()) {
        const error = { ok: false, code: "missing_reason", message: "Execution requires --reason; use --plan for a read-only preview." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      await runLifecycleVerb(opts.plan ? "launch-plan" : "launch", seat, {
        fresh: opts.fresh,
        reason: opts.reason,
        stop: opts.stop === true,
        operator: opts.operator,
        ...(opts.startupFrom ? { startupFrom: opts.startupFrom } : {}),
        ...(opts.handOverSince !== undefined && !opts.plan ? { handOverSince: opts.handOverSince } : {}),
        ...(opts.despite && opts.despite.length > 0 ? { despite: opts.despite } : {}),
      }, opts, (data) => {
        if (opts.plan) {
          console.log(`Fresh launch preview: ${String(data["sessionName"])} (no changes made).`);
          console.log(`Current occupant: ${String(data["currentOccupant"])}.`);
          console.log(`Complete: ${String(data["complete"])}; launchable: ${data["launchable"] == null ? "unknown" : displayScalar(data["launchable"])}; stop required: ${data["stopRequired"] == null ? "unknown" : displayScalar(data["stopRequired"])}; would stop: ${data["wouldStop"] == null ? "unknown" : displayScalar(data["wouldStop"])}.`);
          for (const blocker of data["blockers"] as { message: string; guidance?: string }[]) {
            console.log(`Blocked: ${blocker.message}`);
            if (blocker.guidance) console.log(blocker.guidance);
          }
          const startup = data["startup"] as { projectionCount: number; fileCount: number; actionCount: number; source?: StartupSourceReport };
          console.log(`Startup: ${String(startup.projectionCount)} projections, ${String(startup.fileCount)} files, ${String(startup.actionCount)} actions.`);
          if (startup.source) console.log(describeStartupSource(startup.source));
          for (const sibling of data["siblings"] as { logicalId: string }[]) console.log(`Sibling ${sibling.logicalId}: unchanged.`);
          return;
        }
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const superseded = data["supersededSessionIds"] as string[] | undefined;
        console.log(`Fresh occupant ready: ${formatSeatRef(s)} (${String(data["sessionName"])}).`);
        console.log(`Generation: ${String(data["generation"])}; model: ${displayScalar(data["model"], "none")}.`);
        console.log(`Startup policy: ${String(data["startupPolicyHash"])}; superseded sessions: ${String(superseded?.length ?? 0)}.`);
        const source = data["startupSource"] as StartupSourceReport | undefined;
        if (source) console.log(describeStartupSource(source));
        for (const line of handOverLines(data["handOver"] as LaunchHandOverReport | undefined)) console.log(line);
        const pointer = data["handoverPointer"] as { path: string; sent: boolean; detail?: string } | undefined;
        if (pointer) console.log(pointer.sent ? `The fresh occupant was told its predecessor's handover is at ${pointer.path}.` : `Tell the fresh occupant its predecessor's handover is at ${pointer.path} (not sent: ${pointer.detail ?? "unknown"}).`);
        console.log("No continuity source was used; siblings and durable work were preserved.");
      });
    });

  cmd
    .command("lease")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--holder <name>", "What holds the lease, e.g. ui-test-host (letters, digits, dot, dash, underscore)")
    .option("--pid <pid>", "The process that holds it; the lease counts while this process is alive (required unless --release)")
    .option("--reason <text>", "What it is for, shown to an operator whose launch it refuses")
    .option("--release", "Release the holder's lease")
    .option("--json", "JSON output for agents")
    .description("Register (or release) a lease the seat's own work holds, so a fresh launch does not stop the seat under it")
    .addHelpText("after", `
A script a seat runs that takes something others wait on (a shared UI test host, say)
registers it on acquire and releases it when done. While its process is alive,
rig seat launch --fresh --stop refuses to stop the seat's occupant unless the operator
passes --despite lease. A lease whose process has gone is stale and ignored.
Examples:
  rig seat lease dev.impl --holder ui-test-host --pid $$ --reason "UI tests on the shared host"
  rig seat lease dev.impl --holder ui-test-host --release`)
    .action(async (seat: string, opts: { holder: string; pid?: string; reason?: string; release?: boolean; json?: boolean }) => {
      const pid = opts.pid === undefined ? undefined : Number(opts.pid);
      if (!opts.release && (pid === undefined || !Number.isInteger(pid))) {
        const error = { ok: false, code: "invalid_lease_pid", message: `--pid takes the holder's process id, a whole number (got "${opts.pid ?? ""}").` };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      await runLifecycleVerb("lease", seat, {
        holder: opts.holder, ...(opts.release ? { release: true } : { pid }), ...(opts.reason ? { reason: opts.reason } : {}),
      }, opts, (data) => {
        console.log(data["released"] ? `Released ${opts.holder}'s lease on ${String(data["seat"])}.` : `${opts.holder} holds a lease on ${String(data["seat"])} while pid ${String(pid)} runs.`);
      });
    });

  cmd
    .command("restart")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--keep-conversation", "Resume the seat's own conversation in its own pane; never a fresh launch or fork")
    .option("--reason <text>", "Audit reason (required when executing)")
    .option("--plan", "Run every check and show what a restart would keep; nothing is stopped or restarted")
    .option("--verify", "After a real tool-using turn, check whether the restarted seat can be reported as moved")
    .option("--expect-account <text>", "With --verify: the account Codex's /status Account line must name")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Restart one Codex seat in place so it reads its Codex home's current account")
    .addHelpText("after", `
The seat's own conversation resumes in its own pane with the settings the running
Codex uses now (model, effort, profile, permissions, cwd, Codex home), with one
exception: an explicit effort choice saved with rig seat set-effort is applied, and
--plan shows that change. With no saved choice (never set, or cleared with --clear),
an effort difference refuses as settings_drift, as a pending set-model does; the
next ordinary managed launch or resume resolves effort instead.
This never switches an account (use rig auth switch first), never reads credentials,
never launches fresh, forks or retries. Peers sharing the Codex home are reported,
not restarted.
Mid-turn activity and child processes are shown in --plan and the result; deciding
whether to interrupt them is the operator's call.
--plan starts no Codex process: the network override, --no-daemon and add-dirs are
taken from the running Codex's own command line, not probed again. Building the
command can create OpenRig's own seat-bin link, as every managed launch does.
A restart that started under an earlier daemon run and never recorded a result is
shown as staleRestart; it does not block a new restart.
Results: restarted_account_unverified, not_started (the original is still running),
incomplete (it exited; the resume was not proven; the pane may be held for recovery),
native_unknown (what happened could not be observed). Only --verify reports moved,
and only with a completed tool turn since the restart AND --expect-account matched.
Examples:
  rig seat restart dev.impl --keep-conversation --plan --json
  rig seat restart dev-impl@my-rig --keep-conversation --reason "take the home's new account"
  rig seat restart dev.impl --keep-conversation --verify --expect-account me@example.com`)
    .action(async (seat: string, opts: { keepConversation: boolean; reason?: string; plan?: boolean; verify?: boolean; expectAccount?: string; operator?: string; json?: boolean }) => {
      if (opts.plan && opts.verify) {
        const error = { ok: false, code: "invalid_options", message: "--plan and --verify are separate steps; pass one." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      if (!opts.plan && !opts.verify && !opts.reason?.trim()) {
        const error = { ok: false, code: "missing_reason", message: "A restart requires --reason; use --plan for a read-only preview." };
        if (opts.json) console.log(JSON.stringify(error, null, 2));
        else console.error(error.message);
        process.exitCode = 1;
        return;
      }
      if (opts.verify) {
        await runLifecycleVerb("restart-verify", seat, { expectAccount: opts.expectAccount }, opts, (data) => {
          console.log(`${String(data["outcome"])}: ${String(data["message"])}`);
          const turn = data["toolTurn"] as { completed: number; errors: number; state: string };
          console.log(`Tool turn since the restart: ${turn.state}, ${String(turn.completed)} completed, ${String(turn.errors)} errors.`);
          console.log(`Account evidence: ${(data["accountEvidence"] as { detail: string }).detail}`);
        });
        return;
      }
      await runLifecycleVerb(opts.plan ? "restart-plan" : "restart", seat, opts.plan ? {} : { reason: opts.reason, operator: opts.operator }, opts, (data) => {
        printRestartReport(data);
      });
    });

  cmd
    .command("continue")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--json", "JSON output for agents")
    .description("Deliver pending startup context after clearing a native prompt, in the same fresh conversation")
    .addHelpText("after", "\nReview and answer the native prompt yourself first. This reuses the existing occupant and does not relaunch or replay an attempted delivery.")
    .action(async (seat: string, opts: { json?: boolean }) => {
      await runLifecycleVerb("continue", seat, {}, opts, data => {
        console.log(String(data["message"]));
      });
    });

  cmd
    .command("stop")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--reason <text>", "Audit reason recorded on the session.stopped event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Stop exactly one LIVE managed seat (kills only that seat's tmux session; audited)")
    .addHelpText("after", `
Siblings are untouched. The seat's older still-live sessions are ended too (a
tmux session that another seat owns is never killed). An older live session whose
tmux session is already gone, or belongs to another seat, is marked exited as stale
cleanup with no stop recorded; if the latest session is also gone, its record and
the seat's binding are left for rig seat clean. A dead seat with no older live
session is refused (use rig seat clean); an adopted session is refused (use rig
unclaim). Stopping ends that agent's session and any
work in progress: check it first (rig capture <seat>) and stop only a seat you
own or were asked to stop. rig seat launch <seat> --fresh --reason <text> starts
a fresh occupant there; it does not resume the stopped conversation.
An intentionally stopped seat does not degrade an otherwise running rig.
Running counts still exclude the stopped seat; stopping every seat leaves the
rig stopped. Examples:
  rig seat stop dev-impl@my-rig --reason "wave boundary retirement"
  rig seat stop dev.impl --reason "stuck occupant" --json`)
    .action(async (seat: string, opts: { reason: string; operator?: string; json?: boolean }) => {
      await runLifecycleVerb("stop", seat, { reason: opts.reason, operator: opts.operator }, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        // An older daemon sends neither field: its reply means the latest session was stopped.
        const older = Array.isArray(data["olderSessionsEnded"])
          ? data["olderSessionsEnded"] as { sessionName?: string; killed?: boolean; staleCleanup?: boolean }[] : [];
        const latestStopped = data["latestSessionStopped"] !== false;
        if (latestStopped) {
          console.log(`Stopped ${String(data["sessionName"])} (seat ${formatSeatRef(s)}).`);
        } else {
          console.log(`Seat ${formatSeatRef(s)}: its latest session ${String(data["sessionName"])} was already gone from tmux, so nothing was stopped there.`);
        }
        for (const row of older) {
          const name = String(row.sessionName);
          if (row.staleCleanup) {
            console.log(`Marked older session ${name} exited as stale cleanup: its tmux session was already gone or belongs to another seat, so nothing was killed and no stop was recorded.`);
          } else if (row.killed) {
            console.log(`Also ended older live session ${name} (its tmux session was killed).`);
          } else {
            console.log(`Also ended older live session ${name} (it shares the stopped latest session's tmux session).`);
          }
        }
        if (latestStopped) {
          console.log("Session marked exited, binding cleared; siblings untouched. Relaunch via the normal launch surface.");
        } else {
          console.log("The latest session's record and the seat's binding were left as they were. Run rig seat clean to return the seat to launchable; siblings untouched.");
        }
      });
    });

  cmd
    .command("clean")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .requiredOption("--reason <text>", "Audit reason recorded on the session.cleaned event")
    .option("--operator <address>", "Operator recorded on the audit event")
    .option("--json", "JSON output for agents")
    .description("Return a DEAD seat to launchable (clears stale binding + session records; audited)")
    .addHelpText("after", `
Live owner state is preserved: the node row, session history (incl. resume
tokens), and the occupant-tenure ledger are untouched. A live seat is refused
(use rig seat stop). Examples:
  rig seat clean dev-impl@my-rig --reason "clean exit observed, relaunch wanted"
  rig seat clean dev.impl --reason "post-crash tidy" --json`)
    .action(async (seat: string, opts: { reason: string; operator?: string; json?: boolean }) => {
      await runLifecycleVerb("clean", seat, { reason: opts.reason, operator: opts.operator }, opts, (data) => {
        const s = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
        const actions = data["actions"] as { sessionsExited?: string[]; bindingCleared?: boolean } | undefined;
        console.log(`Cleaned seat ${formatSeatRef(s)}.`);
        console.log(`Sessions marked exited: ${actions?.sessionsExited?.length ? actions.sessionsExited.join(", ") : "none (already terminal)"}; binding cleared: ${actions?.bindingCleared ? "yes" : "no"}.`);
        console.log("Owner state preserved (node, session history, tenure ledger). The seat is launchable again.");
      });
    });

  // OPR.0.4.0.22 — set a managed seat's durable resume token (attested + audited).
  // The token is read from STDIN ONLY (never a positional argv, which would leak
  // via shell history + argv/ps) and is NEVER echoed back.
  cmd
    .command("set-resume-token")
    .argument("<session>", "Canonical session name (e.g. dev-impl@my-rig)")
    .option("--token-stdin", "Read the resume token from STDIN (the only supported input path)")
    .requiredOption("--reason <text>", "Operator attestation recorded in the append-only audit event")
    .option("--allow-held-by-other-seat", "Set it even though another seat (in a rig that is not archived) already holds this token; the override and those seats are recorded with --reason")
    .option("--json", "JSON output for agents")
    .description("Set a managed seat's durable resume token (token read from stdin; attested + audited)")
    .addHelpText("after", `
The token is read from STDIN only (never an argument). Examples:
  printf '%s' "$RESUME_TOKEN" | rig seat set-resume-token dev-impl@my-rig --token-stdin --reason "founder re-authed"
  pbpaste | rig seat set-resume-token dev-qa@my-rig --token-stdin --reason "manual codex thread id" --json

A token another seat already holds (in a rig that is not archived) is refused: two seats resuming one conversation would
both write to it. --allow-held-by-other-seat sets it anyway; the override and the seats that held it are recorded with
--reason in the audit event.
`)
    .action(async (session: string, opts: { tokenStdin?: boolean; reason: string; allowHeldByOtherSeat?: boolean; json?: boolean }) => {
      const deps = getDeps();
      if (!opts.tokenStdin) {
        console.error("set-resume-token requires --token-stdin: the token is read from stdin, never passed as an argument (it would leak via shell history / ps). Pipe it in, e.g. printf '%s' \"$TOKEN\" | rig seat set-resume-token <session> --token-stdin --reason \"...\".");
        process.exitCode = 2;
        return;
      }
      const token = (await readStdin()).trim();
      if (!token) {
        console.error("No resume token received on stdin.");
        process.exitCode = 2;
        return;
      }
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: Boolean(opts.json) })) return;
      const client = deps.clientFactory(getDaemonUrl(status));
      const res = await client.post<Record<string, unknown>>(
        `/api/sessions/${encodeURIComponent(session)}/resume-token`,
        { token, reason: opts.reason, ...(opts.allowHeldByOtherSeat ? { allowHeldByOtherSeat: true } : {}) },
      );
      // The token is NEVER echoed in either output mode (the daemon response is
      // already redacted).
      if (handleGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (isDaemonResponseError(res)) process.exitCode = 1;
        return;
      }
      if (isDaemonResponseError(res)) {
        console.error(`error: ${displayScalar(res.data["message"] ?? res.data["error"], "unknown")}`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      console.log(`Set resume token for ${session}: ${displayScalar(res.data["resumeType"])} (provenance: operator). Token redacted.`);
    });

  cmd.command("renewals").argument("<seat>", "Canonical session name or logical seat ref").option("--json", "JSON output")
    .description("List deferred handovers for a seat")
    .action(async (seat: string, opts: { json?: boolean }) => {
      const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
      const res = await deps.clientFactory(getDaemonUrl(daemon)).get<{ renewals: { id: string; state: string; requestedBy: string; requestedAt: string; expiresAt: string; detail?: string | null }[] }>(`/api/seat/renewals/${encodeURIComponent(seat)}`);
      if (handleGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) console.log(JSON.stringify(res.data));
      else if (isDaemonResponseError(res)) { console.error("Could not read deferred handovers."); printRefusalHint(res.data); process.exitCode = 1; }
      else for (const row of res.data.renewals) console.log(`${row.id} ${row.state === "claimed" ? "unknown (claimed before restart or still running)" : row.state} requested by ${row.requestedBy} at ${row.requestedAt}, expires ${row.expiresAt}${row.detail ? `: ${row.detail}` : ""}`);
      if (opts.json && res.status === 403) process.exitCode = 1;
    });
  cmd.command("cancel-renewal").argument("<id>", "Pending renewal id").option("--json", "JSON output")
    .description("Cancel a pending deferred handover")
    .action(async (id: string, opts: { json?: boolean }) => {
      const deps = getDeps(); const daemon = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return;
      const res = await deps.clientFactory(getDaemonUrl(daemon)).post<{ ok?: boolean; error?: string }>(`/api/seat/renewals/${encodeURIComponent(id)}/cancel`, {});
      if (handleGuidedRefusal(res, Boolean(opts.json))) return;
      if (opts.json) console.log(JSON.stringify(res.data));
      else if (isDaemonResponseError(res)) { console.error(res.data.error ?? "Could not cancel deferred handover."); printRefusalHint(res.data); }
      else console.log(`Cancelled ${id}.`);
      if (isDaemonResponseError(res)) process.exitCode = 1;
    });
  return cmd;
}

interface HandoverActionOpts {
  source?: string;
  whenIdle?: boolean;
  within?: string;
  reason?: string;
  operator?: string;
  dryRun?: boolean;
  /** workspaces-o9o.93: the relaunch checks to override by name. */
  despite?: string[];
  json?: boolean;
}

/** Shared handover action for both `rig seat handover` and the top-level
 *  `rig handover` verb (OPR.0.4.3.04). Posts to the same daemon route. */
export async function runSeatHandover(seat: string, opts: HandoverActionOpts, deps: SeatDeps): Promise<void> {
  if (!opts.reason?.trim()) {
    const error: SeatStatusError = {
      ok: false,
      code: "missing_reason",
      message: "Missing required option: --reason <reason>",
      guidance: "Provide an explicit handover reason, for example: --reason context-wall",
    };
    if (opts.json) {
      console.log(JSON.stringify(error, null, 2));
    } else {
      printSeatError(error, "Missing required option: --reason <reason>");
    }
    process.exitCode = 2;
    return;
  }

  let withinMs: number | undefined;
  if (opts.within !== undefined) {
    try { withinMs = parseDuration(opts.within); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; return; }
    if (!opts.whenIdle || !Number.isSafeInteger(withinMs) || withinMs <= 0 || withinMs > 24 * 60 * 60 * 1000) { console.error("--within requires --when-idle and a positive duration at most 24h."); process.exitCode = 2; return; }
  }
  const daemon = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(daemon, { json: Boolean(opts.json) })) return; // B8-1b: epistemic-matched

  const client = deps.clientFactory(getDaemonUrl(daemon));
  const handoverRoute = `/api/seat/handover/${encodeURIComponent(seat)}`;
  const handoverBody = {
    source: opts.source,
    ...(opts.whenIdle ? { whenIdle: true } : {}),
    ...(withinMs === undefined ? {} : { withinMs }),
    reason: opts.reason,
    operator: opts.operator,
    dryRun: opts.dryRun === true,
    ...(opts.despite && opts.despite.length > 0 ? { despite: opts.despite } : {}),
  };
  type SeatHandoverResponse = SeatHandoverPlan | SeatHandoverMutationResult | SeatHandoverQueuedResult | SeatStatusError;
  let res;
  try {
    // #260: a mutating handover launches and readies the successor, so it gets the
    // launch request window. A dry run only plans, and keeps the default deadline.
    res = opts.dryRun === true
      ? await client.post<SeatHandoverResponse>(handoverRoute, handoverBody)
      : await client.post<SeatHandoverResponse>(handoverRoute, handoverBody, { timeoutMs: 120_000 });
  } catch (err) {
    // The daemon keeps working when the client stops waiting, so reaching the bound leaves a
    // mutating handover's outcome unknown. One request; no retry.
    if (opts.dryRun === true || !(err instanceof DaemonTimeoutError)) throw err;
    const error = err.provablyNotSent ? {
      ok: false as const,
      code: "handover_not_sent",
      status: "not_sent",
      message: `${err.message} Handover was not sent — the daemon is stalled or overloaded.`,
      guidance: "Retry once the daemon recovers; check 'rig status' and the daemon logs / slow-operations.jsonl if it remains unresponsive.",
    } : {
      ok: false as const,
      code: "handover_outcome_unknown",
      status: "unknown",
      message: "The CLI stopped waiting for the daemon after 120 seconds, so the handover outcome is unknown. The daemon may still be working on it.",
      guidance: `Inspect the seat before considering another handover: ${setOff(`rig seat status ${shellWord(seat)}`)}. A handover result shown there may belong to an earlier attempt.`,
    };
    if (opts.json) console.log(JSON.stringify(error, null, 2));
    else printSeatError(error, error.message);
    process.exitCode = 1;
    return;
  }

  if (handleGuidedRefusal(res, Boolean(opts.json))) return;
  if (opts.json) {
    console.log(JSON.stringify(res.data, null, 2));
    const exitCode = daemonResponseExitCode(res);
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }

  if (isDaemonResponseError(res)) {
    printSeatError(res.data as SeatStatusError, `Seat handover failed (HTTP ${String(res.status)})`);
    process.exitCode = isDaemonServerError(res) ? 2 : 1;
    return;
  }

  if (opts.whenIdle) {
    if (!isSeatHandoverQueuedResult(res.data)) {
      console.error("Unexpected queued handover response from daemon.");
      process.exitCode = 2;
      return;
    }
    console.log(`Handover ${res.data.renewal.id} for ${res.data.renewal.seat}: ${res.data.renewal.state}.`);
    return;
  }
  const data = res.data as SeatHandoverPlan | SeatHandoverMutationResult;
  if (data.dryRun) {
    printHumanHandoverPlan(data);
  } else {
    printHumanHandoverResult(data);
  }
}

/**
 * OPR.0.4.3.04 — top-level `rig handover <seat>` verb: the operator-facing
 * surface for the full-cycle handover composer. Same route + behavior as
 * `rig seat handover`; hoisted to top-level for discoverability.
 */
export function handoverCommand(depsOverride?: SeatDeps): Command {
  const getDeps = (): SeatDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };
  return new Command("handover")
    .argument("<seat>", "Canonical session name or logical seat ref")
    .option("--source <source>", "Successor source: fresh (default; launches a new agent), discovered:<id> (operator-prepared), fork:<id> (native fork of the source conversation), or rebuild (fresh agent primed from the seat's durable artifacts).")
    .option("--reason <reason>", "Why the handover is happening")
    .option("--operator <address>", "Operator initiating the handover")
    .option("--dry-run", "Plan the handover without changing topology")
    .option("--despite <check>", "Hand over even though this relaunch check is held: lease (the seat's work holds a lease, see rig seat lease) or children (the seat's agent is still running processes other than MCP servers, language servers and caffeinate). Repeat for both; the --reason is recorded", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--json", "JSON output for agents")
    .description("Hand a seat to a successor: create -> deliver context -> verify continuity -> rebind")
    .addHelpText("after", `
All four sources execute (OPR.0.5.5.5): fresh delivers a captured restore
packet; discovered adopts an operator-prepared live session; fork:<id> launches
a NATIVE FORK of the source conversation (the successor carries the incumbent
context from its first byte); rebuild launches fresh and primes from the seat's
durable artifact chain, recording exactly what it found. A source that cannot
proceed (e.g. fork with no discoverable native id) refuses honestly before any
mutation — a handover is never silently completed.

Examples:
  rig handover spec-writer@openrig-pm --reason context-wall --dry-run
  rig handover spec-writer@openrig-pm --source fresh --reason context-wall
  rig handover spec-writer@openrig-pm --source fork:spec-writer@openrig-pm --reason context-wall
  rig handover spec-writer@openrig-pm --source rebuild --reason degraded-incumbent
  rig handover spec-writer@openrig-pm --source discovered:01H... --reason mvp-proof --json
  rig handover spec-writer@openrig-pm --reason context-wall --despite lease

A fresh, fork or rebuild handover is refused, before anything is stopped, while the seat's work holds a lease or its agent still
runs work of its own; --despite lease / --despite children hands over anyway. A discovered handover is not judged.`)
    .action((seat: string, opts: HandoverActionOpts) => runSeatHandover(seat, opts, getDeps()));
}

function formatSeatRef(seat: { logicalId?: string; rigName?: string } | undefined): string {
  return `${seat?.logicalId ?? "unknown"}@${seat?.rigName ?? "unknown"}`;
}

function printEffortReport(data: Record<string, unknown>): void {
  const seat = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
  const requested = data["requested"] as { value: string | null; at: string; reason: string } | null;
  const saved = data["saved"] as { effective: string | null; source: string };
  const emitted = data["emitted"] as { state: string; value?: string | null; pid?: number; detail?: string };
  const observed = data["observed"] as { state: string; value?: string; at?: string; source?: string; outcome?: string; detail?: string };
  const precedence = data["precedence"] as { decided: boolean; detail: string };
  const launchPid = emitted.pid !== undefined ? ` (process ${String(emitted.pid)})` : "";
  console.log(`Effort for ${formatSeatRef(seat)} (${String(data["runtime"])}):`);
  console.log(`  Requested: ${requested ? `${requested.value ?? "cleared"} at ${requested.at} ("${requested.reason}")` : "never set with rig seat set-effort"}`);
  console.log(`  Saved:     ${saved.effective ? `${saved.effective} (${saved.source === "seat_choice" ? "this seat's choice" : "authored"})` : "no effort flag (runtime default)"}`);
  console.log(`  Launch:    ${emitted.state === "observed" ? `${emitted.value ?? "no effort flag"}${launchPid}` : `unknown: ${emitted.detail ?? "no detail"}`}`);
  console.log(`  Native:    ${observed.state === "observed" ? `${observed.value ?? "unknown"} sent with the latest turn, ${observed.outcome ?? "unknown"} (${observed.source ?? "unknown"}, ${observed.at ?? "unknown"})` : `NOT VERIFIED: ${observed.detail ?? "no detail"}`}`);
  console.log(String(data["summary"]));
  if (!precedence.decided) console.log(`Note: ${precedence.detail}`);
}

function printRestartReport(data: Record<string, unknown>): void {
  const seat = data["seat"] as { logicalId?: string; rigName?: string } | undefined;
  console.log(`${displayScalar(data["outcome"], "preview")}: ${formatSeatRef(seat)} (${String(data["sessionName"])}, pane ${String(data["pane"])}, ${String(data["paneShape"])}).`);
  console.log(String(data["message"]));
  console.log(`Conversation: ${String(data["conversationId"])} (proved by ${String(data["conversationProof"])}).`);
  const activity = data["activity"] as { state: string; detail: string };
  console.log(`Activity: ${activity.state}. ${activity.detail}`);
  const children = data["childProcesses"] as { pid: number; name: string }[];
  if (children.length > 0) console.log(`Child processes (stopped with Codex): ${children.map((child) => `${child.name} ${String(child.pid)}`).join(", ")}.`);
  const settings = data["settings"] as { note?: string } | undefined;
  if (settings?.note) console.log(`Settings: ${settings.note}`);
  console.log(`Codex home: ${String(data["codexHome"])}.`);
  console.log(`Billing route: ${(data["billingRoute"] as { detail: string }).detail}`);
  const account = data["account"] as { credentialStore: { detail: string }; authFile: { detail: string }; startupGate: string | null };
  console.log(`Account: unverified. ${account.credentialStore.detail} ${account.authFile.detail}`);
  if (account.startupGate) console.log(`Codex startup gate: ${account.startupGate}`);
  const stale = data["staleRestart"] as { startedAt: string; detail: string } | undefined;
  if (stale) console.log(`Stale restart from ${stale.startedAt}: ${stale.detail}`);
  const last = data["lastRestart"] as { outcome: string; finishedAt: string; cause?: { detail: string } } | undefined;
  if (last) console.log(`Last restart: ${last.outcome} at ${last.finishedAt}${last.cause ? `: ${last.cause.detail}` : ""}.`);
  // kox5 F1 re-review: a failed socket restart names why.
  const cause = data["restartCause"] as { detail: string } | undefined;
  if (cause) console.log(`Restart cause: ${cause.detail}.`);
  const held = data["paneHeld"] as { detail: string } | undefined;
  if (held) console.log(`Pane held (remain-on-exit on): ${held.detail}`);
  const seen = data["observedAfterStop"] as { detail: string } | undefined;
  if (seen) console.log(`Observed after the stop: ${seen.detail}.`);
  if (typeof data["remainingStep"] === "string" && data["remainingStep"]) console.log(`Remaining step: ${data["remainingStep"]}`);
  if (typeof data["recoveryCommand"] === "string" && data["recoveryCommand"]) console.log(`Recovery command: ${data["recoveryCommand"]}`);
  for (const item of (data["couldNotSee"] as string[] | undefined) ?? []) console.log(`Could not see: ${item}`);
  for (const peer of data["peers"] as { logicalId: string; effect: string }[]) console.log(`Peer ${peer.logicalId}: ${peer.effect}`);
}

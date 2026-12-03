import type { ContinuityStates } from "../domain/continuity-states.js";
import type { SessionRegistry } from "../domain/session-registry.js";
// The TUI's selection/consent boundary. State comes from existing repositories;
// effects remain owned by kernel materialization, restore, and seat lifecycle.
import type { EventBus } from "../domain/event-bus.js";
import { restoreLeaseJudge } from "./restore-lease-judge.js";
import { captureSkippingUnreadable } from "../domain/snapshot-capture.js";
import { Hono, type Context } from "hono";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { SnapshotRepository } from "../domain/snapshot-repository.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import type { RuntimeAdapter } from "../domain/runtime-adapter.js";
import type { PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import type { ResumeMetadataRefresher } from "../domain/resume-metadata-refresher.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { RigWithRelations } from "../domain/types.js";
type SeatNode = RigWithRelations["nodes"][number];
import { defaultProbeRuntimes, kernelStandingOf, kernelVariantOfRuntime, matchKernelSeat } from "../domain/kernel-boot.js";
import type { NativeRuntime } from "../domain/runtime.js";
import type { HostEnvironment } from "../domain/host-environment.js";
import type { AuthStatusCommand } from "../domain/auth-status-command.js";
import { openSettingsStore } from "../adapters/node-settings-file.js";
import { buildRestorePlanPreview, previewSessionRows, previewContinuity } from "../domain/restore-plan-preview.js";
import { captureSeatFromCurrentState, matchesSnapshotOccupants } from "../domain/rehydrate-eligibility.js";
import { observeSolePane } from "../domain/pane-binding-observation.js";
import { RigSpecCodec } from "../domain/rigspec-codec.js";
import { RigSpecSchema } from "../domain/rigspec-schema.js";
import { seatLifecycleService } from "./seat.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { freshOccupantRelations } from "../domain/fresh-occupant-relation.js";
import { rigAdviceHandle } from "../domain/rig-ref.js";
import { consentRevision, decideSeatStart, isSeatStartAction, observeSeat as observeSeatState, seatSessionName,
  type KernelSeatLaunch, type ResumePreparation, type SeatObserved, type SeatObservation, type SeatStartDecision, type SeatStartPorts, type StartEffects } from "../domain/seat-start-consent.js";
import type { StartupReadPorts } from "./startup-read-ports-context.js";
import { RigId, rigId as mintRigId } from "../domain/rig-id.js";

export const startupRoutes = new Hono();
startupRoutes.use("*", async (c, next) => {
  const response = await authBearerTokenMiddleware({
    expectedToken: dep<string | null>(c, "terminalBearerToken") ?? null,
    credential: "terminal",
  })(c, next);
  if (response?.status === 401) return c.json({ ok: false, code: "terminal_auth_unavailable", freshAllowed: false,
    message: "This TUI cannot authenticate to the selected daemon. Check the instance and its terminal-token access, then refresh. No seat was started." }, 401);
  return response;
});
function dep<T>(c: Context, key: string): T { return c.get(key as never) as T; }
function repo(c: Context) { return dep<RigRepository>(c, "rigRepo"); }
function records(c: Context) { return dep<SessionRecords>(c, "sessionRecords"); }
function tmux(c: Context) { return dep<TmuxAdapter>(c, "tmuxAdapter"); }
/** The instance's startup bundle, composed once at src/startup.ts (workspaces-pocg.9.22). */
function startupPorts(c: Context) { return dep<StartupReadPorts>(c, "startupReadPorts"); }

/** OF-36 Q1: an auto-rehydrate capture that skips (and logs) a seat whose saved startup context is not JSON, instead of
 *  throwing out of the route. */
function captureRehydrate(c: Context, rigId: RigId) {
  const { snapshot, warnings } = captureSkippingUnreadable(dep<SnapshotCapture>(c, "snapshotCapture"), rigId, "auto-rehydrate");
  for (const warning of warnings) console.warn(`[startup] ${warning}`);
  return snapshot;
}

// One startup operation per key per daemon instance: the rule is the StartupOperations aggregate's; this maps a refusal to HTTP.
async function exclusive(c: Context, key: string, action: () => Promise<Response>): Promise<Response> {
  const outcome = await startupPorts(c).operations.exclusive(key, action);
  return outcome.ran ? outcome.value : c.json({ ok: false, code: "operation_in_progress", message: "This operation is already running. Refresh to reconcile its result." }, 409);
}

function currentSnapshot(c: Context, rig: RigWithRelations) {
  const snapshot = dep<SnapshotRepository>(c, "snapshotRepo").findLatestRestoreUsable(rig.rig.id);
  return snapshot && matchesSnapshotOccupants(startupPorts(c).rehydrateSnapshotFacts, dep<EventBus>(c, "eventBus").eventLog, rig, snapshot, dep<SessionRegistry>(c, "sessionRegistry").sessionRecords) ? snapshot : null;
}

function seatSession(c: Context, rig: RigWithRelations, node: SeatNode): string {
  return seatSessionName({ boundTmuxSession: records(c).bindingOf(node.id)?.tmuxSession, podId: node.podId, logicalId: node.logicalId, rigName: rig.rig.name });
}

function terminalOf(c: Context): SeatObservation {
  return {
    probeSession: (name) => tmux(c).probeSession(name),
    solePane: async (name) => { const pane = await observeSolePane(tmux(c), name); return pane.ok ? { ok: true, pane: pane.pane } : { ok: false, detail: pane.detail }; },
    paneCommand: (pane) => tmux(c).getPaneCommand(pane),
    paneContent: async (pane) => (tmux(c).capturePaneScreen ? await tmux(c).capturePaneScreen(pane) : await tmux(c).capturePaneContent(pane, 40)),
  };
}

// The words for what an observation says on its own (the domain supplies words only where another source does).
const OBSERVATION_WORDS: Partial<Record<SeatObserved["state"], string>> = {
  stopped: "No live terminal",
  transport_unavailable: "The terminal server is unavailable. Start/resume can attempt atomic creation; it cannot overwrite an existing terminal.",
  running: "Terminal is available",
};
function observedBody(observed: SeatObserved) {
  return { state: observed.state, detail: observed.detail ?? OBSERVATION_WORDS[observed.state] ?? "", sessionName: observed.sessionName };
}

async function observeSeat(c: Context, rig: RigWithRelations, node: SeatNode) {
  return observedBody(await observeSeatState(terminalOf(c), node, seatSession(c, rig, node)));
}

async function refreshNativeMetadata(c: Context, rigId: RigId) {
  const refresher = dep<ResumeMetadataRefresher | undefined>(c, "resumeMetadataRefresher");
  if (refresher) await refresher.refresh(records(c).latestLiveSessionsOfRig(rigId), { fillNullOnly: true });
}

startupRoutes.get("/prerequisites", async (c) => c.json(await defaultProbeRuntimes(dep<HostEnvironment>(c, "hostEnvironment"), process.env, dep<AuthStatusCommand>(c, "authStatusCommand"))));
startupRoutes.post("/terminal", (c) => exclusive(c, "terminal", async () => {
  const result = await tmux(c).startServer();
  return c.json(result, result.ok ? 200 : 409);
}));

// First setup materializes the builtin topology only. No occupant is launched.
startupRoutes.post("/kernel", (c) => exclusive(c, "kernel", async () => {
  const body = await c.req.json().catch(() => ({}));
  if (body.runtime !== "codex" && body.runtime !== "claude-code") return c.json({ ok: false, message: "Choose an authenticated runtime for the new kernel." }, 400);
  const runtime = body.runtime as NativeRuntime;
  const standing = kernelStandingOf(repo(c));
  if (standing.kind === "ambiguous") return c.json({ ok: false, message: "More than one kernel exists; select an exact rig before continuing." }, 409);
  if (standing.kind === "one") return c.json({ ok: true, rigId: standing.rigId, reused: true });
  const auth = await defaultProbeRuntimes(dep<HostEnvironment>(c, "hostEnvironment"), process.env, dep<AuthStatusCommand>(c, "authStatusCommand"));
  if ((body.runtime === "codex" ? auth.codex : auth.claudeCode) !== "ok") return c.json({ ok: false, code: "provider_prerequisite", message: "The selected runtime is unavailable or unauthenticated. Repair that prerequisite and retry; fresh history will not fix it." }, 409);
  const root = kernelRoot();
  const source = readFileSync(root + kernelVariantOfRuntime(runtime), "utf8");
  const result = await dep<PodRigInstantiator>(c, "podInstantiator").materialize(source, root, {
    cwdOverride: openSettingsStore().resolveConfig().workspaceRoot,
  });
  return c.json(result.ok ? { ok: true, rigId: result.result.rigId, message: "Kernel prepared. Choose the seats to start." } : result, result.ok ? 200 : 409);
}));

function kernelRoot() { return fileURLToPath(new URL("../../specs/rigs/launch/kernel/", import.meta.url)); }

startupRoutes.get("/:rigId", async (c) => {
  const rig = repo(c).getRig(mintRigId(c.req.param("rigId")));
  if (!rig) return c.json({ ok: false, message: "Rig is no longer available." }, 404);
  const snapshot = currentSnapshot(c, rig);
  const observedByNode = new Map<string, Awaited<ReturnType<typeof observeSeat>>>();
  for (const node of rig.nodes) observedByNode.set(node.id, await observeSeat(c, rig, node));
  const plan = buildRestorePlanPreview(rig, snapshot, previewSessionRows(dep<SessionRegistry>(c, "sessionRegistry").sessionRecords, rig, snapshot), undefined, Date.now(), freshOccupantRelations(dep<SessionRegistry>(c, "sessionRegistry").sessionRecords.currentGenerationsOfRig(rig.rig.id), dep<EventBus>(c, "eventBus").eventLog, rig.rig.id), new Map(), previewContinuity(dep<ContinuityStates>(c, "continuityStates"), rig), rigAdviceHandle(repo(c), rig.rig.id, rig.rig.name), restoreLeaseJudge(c, rig.rig.name));
  const auth = await defaultProbeRuntimes(dep<HostEnvironment>(c, "hostEnvironment"), process.env, dep<AuthStatusCommand>(c, "authStatusCommand"));
  const history = records(c).sessionsOfRig(rig.rig.id);
  const seats = [];
  for (const node of rig.nodes) {
    const forecast = plan.nodes.find((entry) => entry.logicalId === node.logicalId)!;
    const hasHistory = history.some((session) => session.nodeId === node.id);
    const available = node.runtime === "codex" ? auth.codex === "ok" : node.runtime === "claude-code" ? auth.claudeCode === "ok" : true;
    const observed = observedByNode.get(node.id)!;
    seats.push({ ...forecast, hasHistory, nodeId: node.id, runtime: node.runtime, model: node.model,
      revision: consentRevision(startupPorts(c).consentState.read(node.id)), observed,
      contextPending: history.some((session) => session.nodeId === node.id && dep<import("../domain/startup-orchestrator.js").StartupOrchestrator>(c, "startupOrchestrator")?.canContinueFresh(node.id, session.id)),
      freshAllowed: available && observed.state === "stopped",
      ...(!available ? { prerequisite: `${node.runtime} is unavailable or unauthenticated. Repair it and retry; fresh history cannot repair this prerequisite.` } : {}) });
  }
  return c.json({ rigId: rig.rig.id, rigName: rig.rig.name, seats });
});

// The kernel seat's installed definition, and the launch that reuses materialization's effect. The rule that a seat must match its
// definition is the domain's (kernel-boot.ts matchKernelSeat, workspaces-egy6.9); reading the spec and launching are this adapter's.
function kernelSeatOf(c: Context, rig: RigWithRelations, node: SeatNode): KernelSeatLaunch {
  const root = kernelRoot();
  const raw = RigSpecCodec.parse(readFileSync(root + kernelVariantOfRuntime(node.runtime ?? ""), "utf8"));
  const spec = RigSpecSchema.normalize(raw as Record<string, unknown>);
  const found = matchKernelSeat(node, spec.pods);
  if (!found) return { matches: false };
  const { pod, member } = found;
  return { matches: true, launch: async () => ({ ...await dep<PodRigInstantiator>(c, "podInstantiator").launchBinding({ rigId: rig.rig.id, rigSpec: spec, rigRoot: root, pod,
    member: { ...member, ...(node.model ? { model: node.model } : {}) }, qualifiedId: node.logicalId, nodeId: node.id, cwdOverride: node.cwd ?? undefined }) }) };
}

// A resume or first start from the restore plan: the snapshot to use, the forecast of what restore would do, and the launch.
function resumeOf(c: Context, rig: RigWithRelations, node: SeatNode): ResumePreparation {
  const selectedRig = { ...rig, nodes: [node] };
  let snapshot = currentSnapshot(c, selectedRig);
  if (!snapshot) {
    const captured = captureSeatFromCurrentState(startupPorts(c).rehydrateSnapshotFacts, dep<EventBus>(c, "eventBus").eventLog, records(c), dep<SnapshotCapture>(c, "snapshotCapture"), rig, node, dep<SessionRegistry>(c, "sessionRegistry").sessionRecords);
    if (!captured.ok) return { ok: false, code: captured.code, message: captured.message };
    for (const warning of captured.warnings) console.warn(`[startup] ${warning}`);
    snapshot = captured.snapshot;
  }
  const snapshotId = snapshot.id;
  const forecast = buildRestorePlanPreview(selectedRig, snapshot, previewSessionRows(dep<SessionRegistry>(c, "sessionRegistry").sessionRecords, selectedRig, snapshot), undefined, Date.now(), {}, new Map(), previewContinuity(dep<ContinuityStates>(c, "continuityStates"), selectedRig), rigAdviceHandle(repo(c), selectedRig.rig.id, selectedRig.rig.name), restoreLeaseJudge(c, selectedRig.rig.name)).nodes[0]!;
  return { ok: true, intendedAction: forecast.intendedAction, freshRequired: forecast.freshRequired, reason: forecast.reason,
    launch: async () => ({ ...await dep<RestoreOrchestrator>(c, "restoreOrchestrator").launchSingleNode(rig.rig.id, node.logicalId, {
      snapshotId, adapters: dep<Record<string, RuntimeAdapter>>(c, "runtimeAdapters"), fsOps: { exists: existsSync },
    }) }) };
}

function startPortsOf(c: Context, rig: RigWithRelations, node: SeatNode): SeatStartPorts {
  const effects: StartEffects = {
    continueFresh: async (sessionName) => ({ ...await seatLifecycleService(c).continueFreshStartup(sessionName) }),
    launchFresh: async (request) => ({ ...await seatLifecycleService(c).launchFresh(request) }),
    kernelSeat: () => Promise.resolve(kernelSeatOf(c, rig, node)),
    prepareResume: () => Promise.resolve(resumeOf(c, rig, node)),
    refreshNativeMetadata: () => refreshNativeMetadata(c, rig.rig.id),
    captureRehydrate: () => { captureRehydrate(c, rig.rig.id); },
  };
  return {
    consent: startupPorts(c).consentState,
    terminal: terminalOf(c),
    prerequisites: { probe: () => defaultProbeRuntimes(dep<HostEnvironment>(c, "hostEnvironment"), process.env, dep<AuthStatusCommand>(c, "authStatusCommand")) },
    effects,
  };
}

// What each decision of the seat-start rules says over HTTP: its status, its body and its words. A success answers 200, anything else 409.
function startAnswer(decision: SeatStartDecision): { status: 200 | 409; body: Record<string, unknown> } {
  const answer = (ok: boolean, body: Record<string, unknown>) => ({ status: ok ? 200 as const : 409 as const, body });
  switch (decision.kind) {
    case "selection_changed": return answer(false, { ok: false, code: "selection_changed", message: decision.when === "displayed"
      ? "The seat changed since this choice was displayed. Refresh and make a new decision."
      : "The seat changed while prerequisites were checked. Refresh before making a new decision." });
    case "continued": return answer(decision.result.ok, { ...decision.result });
    case "pane_in_the_way": {
      const observed = observedBody(decision.observed);
      return answer(decision.running, { ok: decision.running, code: observed.state, message: observed.detail, sessionName: observed.sessionName });
    }
    case "provider_prerequisite": return answer(false, { ok: false, code: "provider_prerequisite", freshAllowed: false,
      message: `${decision.runtime} is unavailable or unauthenticated. Repair it and retry. Starting a fresh conversation cannot repair authentication.` });
    case "history_present": return answer(false, { ok: false, code: "history_present",
      message: "This seat has prior history. Choose resume, or explicitly confirm a fresh conversation." });
    case "fresh_launched": return answer(decision.result.ok, { ...decision.result });
    case "kernel_definition_differs": return answer(false, { ok: false, message: "This kernel seat differs from the installed definition; its owner must repair the startup source." });
    case "kernel_launched": {
      const after = observedBody(decision.observed);
      return answer(decision.ok, { ...decision.result, ok: decision.ok, observed: after, ...(!decision.ok ? { message: after.detail, freshAllowed: false } : {}) });
    }
    case "resume_not_prepared": return answer(false, { ok: false, code: decision.code, message: decision.message });
    case "resume_unavailable": return answer(false, { ok: false, code: "resume_unavailable", freshAllowed: decision.freshRequired,
      message: decision.reason ?? "The prior conversation cannot be resumed under this seat's configured policy. A fresh conversation needs a separate decision." });
    case "launch_reconciled": {
      const outcome = decision.result.launched?.[0];
      return answer(decision.ok, { ...decision.result, ok: decision.ok, code: outcome?.status ?? decision.result.code,
        message: outcome?.error ?? decision.result.message ?? (outcome?.status === "resumed" ? "Previous conversation resumed." : "Seat launch reconciled.") });
    }
  }
}

/** One named field of a request body that may be anything: unknown when it is absent or the body is not an object. */
function fieldOf(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

// The route is one driving adapter of the seat-start rules (domain/seat-start-consent.ts): it checks the request is well formed,
// serializes by seat, and maps the answer to a status. The rules themselves are not here.
startupRoutes.post("/:rigId/:logicalId", async (c) => {
  const rig = repo(c).getRig(mintRigId(c.req.param("rigId")));
  const node = rig?.nodes.find((entry) => entry.logicalId === c.req.param("logicalId"));
  if (!rig || !node) return c.json({ ok: false, message: "Selected seat is no longer available." }, 404);
  return exclusive(c, node.id, async () => {
    const body: unknown = await c.req.json().catch(() => ({}));
    const action = fieldOf(body, "action");
    const revision = fieldOf(body, "revision");
    if (!isSeatStartAction(action) || typeof revision !== "string") return c.json({ ok: false, message: "A named action and current seat revision are required." }, 400);
    const decision = await decideSeatStart(
      { nodeId: node.id, logicalId: node.logicalId, runtime: node.runtime, rigName: rig.rig.name, sessionName: () => seatSession(c, rig, node) },
      { action, revision }, startPortsOf(c, rig, node));
    const answer = startAnswer(decision);
    return c.json(answer.body, answer.status);
  });
});

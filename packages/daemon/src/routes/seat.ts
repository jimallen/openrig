import { NodePersonaDeliveryEvidence } from "../adapters/node-persona-delivery-evidence.js";
import { hcTerminalIsLocal } from "../adapters/hc-identity.js";
import { DOMAIN_TERMINAL_PROBE_FAILED, seatWireResult } from "./seat-wire-code.js";
import { deployedAgentsReleaseRoot } from "../adapters/agents-release-root.js";
import { readGuardedStartupFile } from "../adapters/node-guarded-file-reader.js";
import { randomUUID } from "node:crypto";
import { requestPendingRenewal, resolveSeatRenewals } from "../domain/seat-pending-renewal.js";
import { nodeCredentialFileReader } from "../adapters/node-credential-file-reader.js";
import { nodeCodexSeatHomeFs } from "../adapters/node-codex-seat-home-fs.js";
import { nodeCwdFs } from "../adapters/node-cwd-fs.js";
import { nodeMonotonicClock } from "../adapters/node-monotonic-clock.js";
import { getSeatCwdFault } from "../domain/cwd-resolution.js";
import { codexSocketRestartCauseIo } from "../adapters/codex-seat-socket-files.js";
import { readNodeTranscriptTail } from "../adapters/node-seat-effort-reader.js";
import type { LaunchGenerations } from "../domain/launch-ledger.js";
import type { SeatCredentials } from "../domain/seat-identity/seat-credentials.js";
import { seatInventoryOf } from "./seat-inventory-of.js";
import { nativePermissionsOf } from "./native-permissions-of.js";
import { launchObservationsOf } from "./launch-observations-of.js";
import { STARTUP_FROM_FORMS, parseStartupFrom, type SeatStartupSpecReader, type StartupFrom } from "../domain/seat-startup-source.js";
import { messageBodiesForReader } from "../domain/message-body-access.js";
import { OutboxHandlerError } from "../domain/outbox-handler.js";
import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import "./spec-host-selector-context.js";
import type { SpecHostSelectorResolver } from "../domain/rigspec-host-overlay.js";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { DiscoveryRepository } from "../domain/discovery-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { createNodeHostEnvironment } from "../adapters/node-host-environment.js";
import { seatAttachCommand } from "../adapters/tmux-server.js";
import { observeClaudePaneStartedAt } from "../domain/native-process-lineage.js";
import type { SeatStatusService } from "../domain/seat-status-service.js";
import type { ComposedRigRepository } from "../adapters/compose-rig-repository.js";
import { composeSeatHandoverService, composeSeatSwitchClientService } from "../adapters/sqlite-seat-services-composition.js";
import type { HostEnvironment } from "../domain/host-environment.js";
import type { SeatHandoverService } from "../domain/seat-handover-service.js";
import { SeatLifecycleService } from "../domain/seat-lifecycle-service.js";
import { makePredecessorRecapResolver } from "../domain/predecessor-recap-resolver.js";
import { parseJsonlExchanges } from "../domain/session-jsonl.js";
import { nodeSessionJsonlFileReader } from "../adapters/node-session-jsonl-reader.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolveAuthoredRecapPointer } from "../domain/context-packs/seat-recap-store.js";
import { buildRebuildPrimingChain } from "../domain/rebuild-priming-chain.js";
import type { RestorePendingMarkerSource, SeatRecapShelf } from "../domain/context-packs/seat-recap-ports.js";
import { OPENRIG_HOME } from "../openrig-compat.js";
import { openSettingsStore } from "../adapters/node-settings-file.js";
import { actingSenderSession, transportSenderSession, unprovenSeatRefusal } from "./require-sender-identity.js";
import { operatorSeatName } from "./operator-seat-name.js";
import { listQueued, readQueuedBody } from "../domain/seat-messaging/queued-messages.js";
import { nodeRelaunchChecks, type SeatLeaseStore } from "../adapters/seat-lease-store.js";
import type { NativeProcessLister } from "../domain/native-process-lineage.js";
import type { ResolveHomeDirByPid } from "../domain/codex-thread-id.js";

/** The process lister the app was built with (the composition root's table). */
const listProcessesOf = (c: { get(key: "listProcesses"): unknown }): NativeProcessLister => c.get("listProcesses") as NativeProcessLister;
import { RELAUNCH_CHECK_NAMES, type RelaunchCheckName } from "../domain/relaunch-checks.js";
import { nodeShimFiles } from "../adapters/node-shim-files.js";
import type { Hono } from "hono";
import { systemClock } from "../adapters/system-clock.js";
import { isVendor } from "../domain/runtime.js";
import { InvalidSharedCodexHomeError } from "../domain/shared-codex-home.js";

// Known request names are still unknown until each route validates its values.
type SeatRequestBody = Record<string, unknown> & Partial<Record<
  "enabled" | "reason" | "operator" | "mode", unknown
>>;

export const seatRoutes: Hono = createRouteApp();

seatRoutes.post("/:seatRef/credential/revoke", (c) => {
  const credentials = c.get("seatCredentials") as SeatCredentials | null | undefined;
  if (!credentials) return c.json({ error: "Seat credentials unavailable" }, 503);
  const rigRepo = c.get("rigRepo");
  const bus = c.get("eventBus");
  const status = seatStatusService(c).getStatus(c.req.param("seatRef"));
  if (!status.ok) return c.json(status, status.code === "seat_ambiguous" ? 409 : 404);
  const node = rigRepo.getRig(status.status.rig_id)?.nodes.find((n) => n.logicalId === status.status.logical_id);
  if (!node) return c.json({ error: "Seat no longer exists" }, 404);
  const { count, event } = credentials.revokeByOperator(node.id, status.status.rig_id, transportSenderSession(c) ?? "terminal");
  bus.notifySubscribers(event);
  return c.json({ ok: true, revoked: count });
});

const QUEUED_DEFAULT_LIMIT = 100;
const QUEUED_MAX_LIMIT = 1000;

// S09 is an independent delivery preference, never a lifecycle or permission change.
seatRoutes.post("/set-typing-guard/:seatRef", async c => {
  const guard = c.get("tmuxAdapter").deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  const body: SeatRequestBody = await c.req.json<Record<string, unknown>>();
  if (typeof body.enabled !== "boolean" || typeof body.reason !== "string" || !body.reason.trim()) {
    return c.json({ error: "enabled boolean and reason required" }, 400);
  }
  const actor = transportSenderSession(c);
  if (!actor) return c.json({ error: "Sender identity required for preference audit" }, 400);
  try {
    const target = guard.target(c.req.param("seatRef"));
    const preference = await guard.set(target.nodeId, body.enabled, actor, body.reason);
    return c.json({ ...preference, tradeoff: "Automatic terminal input is paused while enabled, even at an empty prompt. Disabling does not replay retained messages." }, preference.pending ? 202 : 200);
  } catch (error) { return c.json({ error: (error as Error).message }, 409); }
});

seatRoutes.get("/held-messages/:seatRef", c => {
  const guard = c.get("tmuxAdapter").deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  try {
    const target = guard.target(c.req.param("seatRef"));
    const outbox = c.get("outboxHandler");
    if (!outbox) return c.json({ error: "Outbox unavailable" }, 503);
    // workspaces-jxjk: the bodies go only to the seat they are held for (message-body-access.ts, the 4lga reader rule).
    const reader = transportSenderSession(c);
    const id = c.req.query("id");
    if (id) {
      const entry = outbox.getById(id);
      if (!entry || entry.guardBinding?.nodeId !== target.nodeId) return c.json({ error: "No retained history for this node and ID" }, 404);
      return c.json({ entry: messageBodiesForReader([entry], reader, target.session)[0] });
    }
    const page = outbox.heldForNode(target.nodeId, Number(c.req.query("limit") ?? 100), Number(c.req.query("offset") ?? 0));
    return c.json({ ...page, items: messageBodiesForReader(page.items, reader, target.session) });
  } catch (error) { return c.json({ error: (error as Error).message }, 400); }
});

// workspaces-o9o.9: the rows `rig send` calls "queued" — open, owed a delivery by the pump — which held-messages (the guard's retained rows)
// never lists. Keyed on the exact session name, as cancel-message is, so an id read here is the id that command takes. Read-only.
seatRoutes.get("/queued/:seat", c => {
  // workspaces-8en0: a body read by id acts as a seat, so an unproven seat name is refused first, before anything is looked up.
  if (c.req.query("id") !== undefined) {
    const unproven = unprovenSeatRefusal(c, "seat.queued-body");
    if (unproven) return unproven;
  }
  const outbox = c.get("outboxHandler");
  if (!outbox) return c.json({ error: "Outbox unavailable" }, 503);
  const raw = Number(c.req.query("limit") ?? QUEUED_DEFAULT_LIMIT);
  const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, QUEUED_MAX_LIMIT) : QUEUED_DEFAULT_LIMIT;
  const queued = c.get("queuedMessages");
  if (!queued) return c.json({ error: "Queued messages unavailable" }, 503);
  const id = c.req.query("id");
  const seat = c.req.param("seat");
  if (id !== undefined) {
    if (!id) return c.json({ error: "Message id is required" }, 400);
    const actor = actingSenderSession(c, "seat.queued-body");
    const messages = c.get("seatMessages");
    const result = readQueuedBody(queued, { actor, seat, id, operator: operatorSeatName(c), sharesRig: () => !!actor && !!messages && messages.actorSharesRigWith(actor, seat) });
    if (result.kind === "forbidden") return c.json({ error: "Only the destination, its rig, the operator, or a plain shell may read this message" }, 403);
    if (result.kind === "none") return c.json({ error: "No open message for this seat and ID" }, 404);
    return c.json({ seat, id, body: result.body, redaction: "transcript" });
  }
  return c.json(listQueued(queued, seat, limit, systemClock, c.get("acceptSettingWatch")?.lacksSetting(seat) === true));
});

// workspaces-gy8r: every live seat (or one rig's, ?rig=<name>) with the open task that represents it: represented (with the tasks and their
// source), unrepresented, or unknown (with why). Read-only; a configured tracker command runs once per seat.
seatRoutes.get("/representation", async (c) => {
  const reader = c.get("seatRepresentation");
  if (!reader) return c.json({ error: "Seat representation unavailable" }, 503);
  const rig = c.req.query("rig");
  const rows = await reader.read(rig === undefined || rig === "" ? undefined : rig);
  return c.json({
    seats: rows.map(({ seat, representation }) => ({ rigName: seat.rigName, logicalId: seat.logicalId, sessionName: seat.sessionName, ...representation })),
  });
});

// workspaces-rang: every live seat (or one rig's, ?rig=<name>) with where this host's Herdr app shows it: placed (space and tab), unplaced (with where
// else it shows, if anywhere) or unknown (with why). Read-only; the app and the terminal core are each read once per request.
seatRoutes.get("/placement", async (c) => {
  const reader = c.get("seatPlacement");
  if (!reader) return c.json({ error: "Seat placement unavailable" }, 503);
  const rig = c.req.query("rig");
  const rows = await reader.read(rig === undefined || rig === "" ? undefined : rig);
  return c.json({
    seats: rows.map(({ seat, placement }) => ({ rigName: seat.rigName, logicalId: seat.logicalId, sessionName: seat.sessionName, ...placement })),
  });
});

// workspaces-fuenh: every seat of a runtime (on this host, or one rig's via ?rig=<name>) grouped by the login home it actually launches with,
// with the exact login command per home and (when ?probe=1|true) an exit-code-only local status check. Read-only; never reads auth file contents.
seatRoutes.get("/login-homes", async (c) => {
  const reader = c.get("seatLoginHomes");
  if (!reader) return c.json({ error: "Seat login homes unavailable" }, 503);
  const runtime = c.req.query("runtime");
  if (!isVendor(runtime)) {
    return c.json({ error: "invalid_runtime", message: "runtime must be claude or codex" }, 400);
  }
  const probeRaw = c.req.query("probe");
  let probe = false;
  if (probeRaw !== undefined && probeRaw !== "" && probeRaw !== "0" && probeRaw !== "false") {
    if (probeRaw === "1" || probeRaw === "true") {
      probe = true;
    } else {
      return c.json({ error: "invalid_probe", message: "probe must be 1, true, 0, or false" }, 400);
    }
  }
  const rig = c.req.query("rig");
  const rigName = rig === undefined || rig === "" ? undefined : rig;
  try {
    const report = await reader.read({ runtime, rigName, probe });
    return c.json(report, 200);
  } catch (error) {
    if (error instanceof InvalidSharedCodexHomeError) {
      return c.json({ error: "codex_home_refused", message: error.message }, 400);
    }
    throw error;
  }
});

seatRoutes.post("/retire-held-message/:seatRef/:id", async c => {
  const guard = c.get("tmuxAdapter").deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  const body: SeatRequestBody = await c.req.json<Record<string, unknown>>();
  const actor = transportSenderSession(c);
  if (!actor || typeof body.reason !== "string" || !body.reason.trim()) return c.json({ error: "Sender identity and reason required" }, 400);
  try {
    const target = guard.target(c.req.param("seatRef"));
    const outbox = c.get("outboxHandler");
    if (!outbox) return c.json({ error: "Outbox unavailable" }, 503);
    const id = c.req.param("id");
    // workspaces-d8uw2 (F513): node ownership and OF-168 unreadable-binding release are enforced inside OutboxCustody.retire.
    // workspaces-jxjk: the retired entry's body goes only to the seat it was held for, as the held-messages listing's does.
    return c.json({ entry: messageBodiesForReader([outbox.retire(id, target.nodeId, actor, body.reason)], actor, target.session)[0], effect: "Retired from active quota; evidence preserved. No delivery, native consumption or work closure is asserted." });
  } catch (error) {
    if (error instanceof OutboxHandlerError) {
      const status = error.code === "outbox_not_found" || error.code === "wrong_node"
        ? 404
        : error.code === "retirement_reason_required"
          ? 400
          : 409;
      return c.json({ error: error.message, code: error.code }, status);
    }
    if (error instanceof DeliveryGuardError) return c.json({ error: error.message }, 409);
    throw error;
  }
});

function seatStatusService(c: { get(key: "seatStatusService"): unknown }): SeatStatusService {
  return c.get("seatStatusService") as SeatStatusService;
}

seatRoutes.get("/status/:seatRef", (c) => {
  const service = seatStatusService(c);
  const result = service.getStatus(c.req.param("seatRef"));

  if (result.ok) {
    const guard = (c.get("tmuxAdapter") as TmuxAdapter | undefined)?.deliveryGuard;
    const target = guard?.maybeTarget(c.req.param("seatRef"));
    const outbox = c.get("outboxHandler");
    return c.json({ ...result.status, ...(guard && target ? { typingGuard: {
      ...guard.preference(target.nodeId), ...(outbox ? { heldCount: outbox.heldForNode(target.nodeId, 1).total } : {}),
    } } : {}) });
  }

  if (result.code === "seat_ambiguous") {
    return c.json(seatWireResult(result), 409);
  }
  if (result.code === "seat_ref_required") {
    return c.json(seatWireResult(result), 400);
  }
  return c.json(seatWireResult(result), 404);
});

/** One handover composition for the public route and the internal deferred executor. */
export function seatHandoverService(c: { get(key: keyof import("hono").ContextVariableMap): unknown }): SeatHandoverService {
  const handoverTmux = c.get("tmuxAdapter") as TmuxAdapter;
  const startupReadPorts = c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts | undefined;
  const podInstantiator = (c.get("podInstantiator") as SeatStartupSpecReader | undefined) ?? undefined;
  const seatLifecycleStore = c.get("seatLifecycleStore") as import("../domain/seat-lifecycle-ports.js").SeatLifecycleStore | undefined;
  return composeSeatHandoverService(c.get("composedRigRepo") as ComposedRigRepository, {
    clock: systemClock,
    monotonicClock: nodeMonotonicClock,
    inventory: seatInventoryOf(c),
    nativePermissions: nativePermissionsOf(c), launchObservations: launchObservationsOf(c),
    settings: openSettingsStore(),
    readinessWarning: (message) => { process.stderr.write(message); },
    credentialFiles: nodeCredentialFileReader, // workspaces-o9o.151: judges a codex successor seat's auth.json link
    codexSeatHomeFs: nodeCodexSeatHomeFs,
    seatCwdFault: (cwd) => getSeatCwdFault(cwd, nodeCwdFs),
    seatHandoverPersistence: c.get("seatHandoverPersistence") as import("../domain/seat-handover-persistence.js").SeatHandoverPersistenceFactory & { sharesConnectionWith(handle: unknown): boolean },
    sessionRegistry: c.get("sessionRegistry") as SessionRegistry,
    sessionRecords: c.get("sessionRecords") as SessionRecords,
    launchGenerations: c.get("launchGenerations") as LaunchGenerations,
    ...((c.get("seatCredentials") as SeatCredentials | null) ? { seatCredentials: c.get("seatCredentials") as SeatCredentials } : {}),
    discoveryRepo: c.get("discoveryRepo") as DiscoveryRepository,
    eventBus: c.get("eventBus") as EventBus,
    tmuxAdapter: handoverTmux,
    host: createNodeHostEnvironment(() => handoverTmux.hostKind),
    sessionEnv: (c.get("sessionEnv") as Record<string, string | undefined> | undefined) ?? undefined,
    runtimeSessionEnv: (c.get("runtimeSessionEnv") as Record<string, Record<string, string | undefined>> | undefined) ?? undefined,
    // B1 — launch a fresh successor into a live agent via the runtime adapters.
    runtimeAdapters: (c.get("runtimeAdapters") as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined) ?? undefined,
    startupRecords: startupReadPorts?.startupRecords,
    rigNames: startupReadPorts?.rigNames,
    seatStartupSource: podInstantiator,
    startupContextWriter: seatLifecycleStore?.ports.startupContext,
    readStartupFile: (file) => file.guardedRead ? readGuardedStartupFile(file) : readFileSync(file.absolutePath, "utf8"),
    rebuildArtifactExists: existsSync,
    personaDeliveryEvidence: new NodePersonaDeliveryEvidence(deployedAgentsReleaseRoot()),
    // OPR.0.4.6.02 S1 — the shared tmux option-defaults applier, so a FRESH
    // handover successor gets the same mouse/status/clipboard defaults as a
    // launched seat (orch C1 scope ruling).
    tmuxOptionDefaults: (c.get("tmuxOptionDefaults") as import("../domain/terminal/fresh-seat-terminal-defaults.js").FreshSeatTerminalDefaults | undefined) ?? undefined,
    // OF-183 — whether this daemon may change the shared Codex config.toml (a handover successor's seat home links to it).
    codexConfigWritePolicy: (c.get("codexConfigWritePolicy") as import("../domain/provider/codex/codex-config-write-policy.js").CodexConfigWritePolicy | undefined) ?? undefined,
    // workspaces-o9o.10: the successor warns, as a fresh launch does, when a Claude seat's own home sets no model.
    claudeHomeRead: { exists: (p) => existsSync(p), isDirectory: (p) => statSync(p).isDirectory(), readFile: (p) => readFileSync(p, "utf8") },
    // workspaces-o9o.50: the successor gets the git worktree shim a fresh launch gets (the same node adapter startup wires).
    shimFiles: nodeShimFiles,
    // workspaces-y6h49: a handover that fails after its successor started stops that successor in place: it reads the foreground job of
    // the pane from the process table and signals it, only for a pane on this machine.
    listProcesses: listProcessesOf(c),
    ...(handoverTmux.hostKind === "hc" ? { localPane: hcTerminalIsLocal } : {}),
    // B2 — discovered-mode resume-token capture derive-helper deps.
    contextUsageStore: (c.get("contextUsageStore") as import("../domain/resume-token-capture.js").ResumeTokenCaptureDeps["contextUsageStore"]) ?? undefined,
    resumeTokenCapturer: (c.get("resumeMetadataRefresher") as import("../domain/resume-token-capture.js").ResumeTokenCaptureDeps["resumeTokenCapturer"]) ?? undefined,
    // #421 — the pane's current Claude process start time, so capture skips an older sidecar.
    claudeProcessStartedAt: (sessionName: string) => observeClaudePaneStartedAt({ target: sessionName, tmux: c.get("tmuxAdapter") as TmuxAdapter, listProcesses: listProcessesOf(c) }),
    // Wire the predecessor-recap resolver so the successor boot packet fires
    // with a bounded from-record recap. Reuses the full ContextUsageStore from context (readAndNormalize
    // = claude transcript_path; readCodexAndNormalize = codex rollout_path) + a resume-token lookup for
    // the codex thread id; parseJsonlExchanges is the resolver's default. Absent store → resolver omitted
    // (recap sections omitted honestly). Firing proven live in the money-proof e2e.
    predecessorRecapResolver: (() => {
      const store = c.get("contextUsageStore") as ContextUsageStore | undefined;
      if (!store) return undefined;
      return makePredecessorRecapResolver({
        // B16 — session_id rides the read so the resolver can verify the name-keyed sidecar is the
        // PREDECESSOR's (canonical-name reuse means a booted successor overwrites it).
        readClaudeRecord: (sessionName) => {
          const usage = store.readAndNormalize(sessionName);
          return { transcriptPath: usage.transcriptPath, sessionId: usage.sessionId ?? null };
        },
        readCodexTranscriptPath: (args) => store.readCodexAndNormalize(args).transcriptPath,
        lookupResumeToken: (nodeId, sessionName) => {
          return (c.get("sessionRecords") as SessionRecords).recapResumeTokenOf(nodeId, sessionName);
        },
        parseExchanges: (path, n) => parseJsonlExchanges(path, n, nodeSessionJsonlFileReader),
      });
    })(),
    // OPR.0.5.3.5 mini-req 7 — the AUTHORED recap pointer for the successor
    // packet: seat dir from topology.root CONFIG (slice-06 D1 layout); every
    // outcome labeled — present with chain depth, or a named absence carrying
    // the path tried (a seat-id/directory mapping gap surfaces loudly at the
    // door drive instead of silently).
    authoredRecapResolver: (seatRef: string) => {
      const shelf = c.get("seatRecapShelf") as SeatRecapShelf | undefined;
      if (!shelf) return { absentReason: "seat recap shelf is not wired in this daemon — authored recap not resolved" };
      const topologyRoot = String(openSettingsStore().resolveOne("topology.root").value);
      return resolveAuthoredRecapPointer(shelf, seatRef, topologyRoot);
    },
    // OPR.0.5.5.5 (fix B3) — the ONE production rebuild priming chain builder
    // (rebuild-priming-chain.ts): RECAP.md, LEARNED.md, latest restore packet
    // when the seat's restore-pending marker names one, superseded recaps
    // newest-first. Declares only; the service existence-filters (named gaps).
    rebuildPrimingResolver: (seatRef: string) => {
      const shelf = c.get("seatRecapShelf") as SeatRecapShelf | undefined;
      const markers = c.get("restorePendingMarkers") as RestorePendingMarkerSource | undefined;
      if (!shelf || !markers) return { emptyReason: "seat recap shelf is not wired in this daemon — no durable chain resolved" };
      return buildRebuildPrimingChain({ shelf, markers }, seatRef, {
        topologyRoot: String(openSettingsStore().resolveOne("topology.root").value),
        openrigHome: OPENRIG_HOME,
      });
    },
    // OPR.0.4.6.PI1 FR-6 — the Pi adapter in the runtime-adapter map exposes
    // the pi-runner sidecar reader; reuse it structurally (no new context var).
    piRunnerStateStore: (() => {
      const adapters = c.get("runtimeAdapters") as Record<string, unknown> | undefined;
      const pi = adapters?.["pi"] as { readSessionFile?: (sessionName: string) => { ok: true; sessionFile: string } | { ok: false; reason: string } } | undefined;
      return typeof pi?.readSessionFile === "function"
        ? { readSessionFile: pi.readSessionFile.bind(pi) }
        : undefined;
    })(),
    agyStateStore: (() => {
      const adapters = c.get("runtimeAdapters") as Record<string, unknown> | undefined;
      const agy = adapters?.["agy"] as { readConversationId?: (sessionName: string) => { ok: true; conversationId: string } | { ok: false; reason: string } } | undefined;
      const readConversationId = agy?.readConversationId;
      return typeof readConversationId === "function"
        ? { readConversationId: (sessionName: string) => readConversationId.call(agy, sessionName) }
        : undefined;
    })(),
    // GHOST-STAGE (e/Class-B) — the canonical OccupantInvalidator so commit()'s re-key call fires
    // (invalidate the retiring occupant's seat-name-keyed stores before the successor accumulates any).
    occupantInvalidator: (c.get("occupantInvalidator") as import("../domain/occupant-invalidator.js").OccupantInvalidator | undefined) ?? undefined,
    // WAVE-O B1 (R2 508e383d) — the daemon's ONE SeatActivityService rides every
    // production handover construction, so a real committed swap reaches
    // declareOccupantSwap and the successor never inherits the retiree's evidence or
    // promoted rung authority. Optional in the deps contract; ALWAYS wired here.
    activityOracle: (c.get("seatActivityService") as import("../domain/seat-activity-service.js").SeatActivityService | undefined) ?? undefined,
    // workspaces-o9o.93: the successor replaces the live retiree, so the seat's leases and the agent's children are judged as a fresh launch
    // that stops it judges them: the same service, with the same lease store, process lister and per-seat settings. Built only when the
    // handover asks, so a handover that judges nothing (discovered, a refused request) never constructs it.
    replacementChecks: { judgeReplacement: (input) => seatLifecycleService(c).judgeReplacement(input) },
  });
}

seatRoutes.get("/renewals/:seatRef", (c) => {
  const store = c.get("pendingRenewals");
  if (!store) return c.json({ error: "Deferred handover is unavailable." }, 503);
  const resolved = resolveSeatRenewals(c.req.param("seatRef"), {
    getStatus: (ref) => seatStatusService(c).getStatus(ref),
    list: (seat) => store.list(seat),
  });
  if (!resolved.ok) {
    const status = resolved.refusal.code === "seat_ambiguous" ? 409 : 400;
    return c.json(resolved.refusal, status);
  }
  return c.json({ renewals: resolved.rows.map((row) => ({ ...row, status: row.state === "claimed" ? "unknown" : row.state })) });
});

seatRoutes.post("/renewals/:id/cancel", (c) => {
  const store = c.get("pendingRenewals");
  if (!store) return c.json({ error: "Deferred handover is unavailable." }, 503);
  if (!store.cancel(c.req.param("id"))) return c.json({ error: "Renewal is not pending." }, 409);
  return c.json({ ok: true, state: "cancelled" });
});

seatRoutes.post("/handover/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const service = seatHandoverService(c);
  // The same rule as launch: a list of check names, or 400 before the service is asked.
  const despite = despiteOf(body);
  if (despite === null) return c.json(INVALID_DESPITE, 400);
  if (body["whenIdle"] === true) {
    const store = c.get("pendingRenewals");
    const result = await requestPendingRenewal({
      seatRef: c.req.param("seatRef"), reason: typeof body["reason"] === "string" ? body["reason"] : null,
      source: typeof body["source"] === "string" ? body["source"] : null, operator: typeof body["operator"] === "string" ? body["operator"] : null,
      requestedBy: transportSenderSession(c) ?? null, dryRun: body["dryRun"] === true, despite, withinMs: body["withinMs"],
    }, { preflight: (input) => service.handover(input), create: store ? (row) => { store.create(row); } : null, clock: systemClock, newId: randomUUID });
    if (result.ok) return c.json(seatWireResult(result), 202);
    if (result.code === "renewal_unavailable") return c.json(seatWireResult(result), 503);
    if (result.code === "seat_ambiguous" || result.code === "rig_archived" || result.code === "seat_not_running") return c.json(seatWireResult(result), 409);
    if (result.code === "seat_not_found") return c.json(seatWireResult(result), 404);
    return c.json(seatWireResult(result), 400);
  }
  const result = await service.handover({
    seatRef: c.req.param("seatRef"),
    reason: typeof body["reason"] === "string" ? body["reason"] : null,
    source: typeof body["source"] === "string" ? body["source"] : null,
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
    dryRun: body["dryRun"] === true,
    despite,
  });

  if (result.ok) {
    // workspaces-o9o.93: a dry run carries what the handover would be refused for, and the checks' warnings, beside the plan.
    if ("plan" in result) return c.json({ ...result.plan, ...(result.blockers ? { blockers: result.blockers } : {}), ...(result.warnings ? { warnings: result.warnings } : {}) });
    return c.json(result.result);
  }

  if (result.code === "missing_reason" || result.code === "invalid_source" || result.code === "invalid_despite") {
    return c.json(seatWireResult(result), 400);
  }
  if (result.code === "seat_ambiguous" || result.code === "rig_archived") {
    return c.json(seatWireResult(result), 409);
  }
  if (result.code === "successor_creation_not_implemented" ||
    result.code === "source_not_supported") {
    return c.json(seatWireResult(result), 501);
  }
  if (result.code === DOMAIN_TERMINAL_PROBE_FAILED) {
    return c.json(seatWireResult(result), 502);
  }
  if (result.code === "current_occupant_required" ||
    result.code === "adopted_occupant" || // OF-164: the person releases or stops it first
    result.code === "discovered_not_active" ||
    result.code === "successor_tmux_absent" ||
    result.code === "successor_already_managed" ||
    result.code === "successor_is_current" ||
    result.code === "runtime_mismatch" ||
    result.code === "handover_unsupported_runtime" ||
    result.code === "relaunch_check_held") {
    return c.json(seatWireResult(result), 409);
  }
  if (result.code === "seat_ref_required") {
    return c.json(seatWireResult(result), 400);
  }
  if (result.code === "seat_cwd_unusable" || result.code === "claude_config_dir_missing"
    || result.code === "startup_source_unavailable" || result.code === "startup_source_changed" || result.code === "startup_source_untrusted") {
    return c.json(seatWireResult(result), 409); // the person can fix it: create the folder (OF-124), the seat's Claude home, or the recorded spec source
  }
  if (result.code === "handover_commit_failed" ||
    result.code === "successor_create_failed" ||
    result.code === "context_delivery_failed") {
    return c.json(seatWireResult(result), 500);
  }
  return c.json(seatWireResult(result), 404);
});

// S5 (OPR.0.5.4.7) — the seat-lifecycle verb surface: set-model / stop / clean.
// One service, one resolution path, one status mapping shared by all three verbs.
export function seatLifecycleService(
  c: { get(key: keyof import("hono").ContextVariableMap): unknown },
  specHostSelectorOverride?: SpecHostSelectorResolver,
): SeatLifecycleService {
  const seatLeases = c.get("seatLeases") as SeatLeaseStore | undefined;
  const podInstantiator = (c.get("podInstantiator") as (SeatStartupSpecReader & { resolveSpecHostSelector?: SpecHostSelectorResolver }) | undefined) ?? undefined;
  const resolveSpecHostSelector = podInstantiator?.resolveSpecHostSelector;
  const specHostSelector = specHostSelectorOverride
    ?? (resolveSpecHostSelector ? () => resolveSpecHostSelector.call(podInstantiator) : undefined);
  const daemonStartedAt = c.get("daemonStartedAt");
  if (!(daemonStartedAt instanceof Date)) throw new Error("SeatLifecycleService: daemonStartedAt is required");
  return new SeatLifecycleService({
    clock: systemClock,
    inPlaceRestartDaemonStartedAt: daemonStartedAt,
    startupStore: c.get("startupReadPorts") as import("../domain/seat-startup-records.js").StartupReadPorts,
    inventory: seatInventoryOf(c),
    host: c.get("hostEnvironment") as HostEnvironment,
    store: c.get("seatLifecycleStore") as import("../domain/seat-lifecycle-ports.js").SeatLifecycleStore,
    tmuxAdapter: c.get("tmuxAdapter") as TmuxAdapter,
    nodeLauncher: c.get("nodeLauncher") as import("../domain/node-launcher.js").NodeLauncher,
    startupOrchestrator: (c.get("startupOrchestrator") as import("../domain/startup-orchestrator.js").StartupOrchestrator | undefined) ?? undefined,
    runtimeAdapters: (c.get("runtimeAdapters") as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined) ?? undefined,
    occupantInvalidator: (c.get("occupantInvalidator") as import("../domain/occupant-invalidator.js").OccupantInvalidator | undefined) ?? undefined,
    activityOracle: (c.get("seatActivityService") as import("../domain/seat-activity-service.js").SeatActivityService | undefined) ?? undefined,
    transcripts: (c.get("contextUsageStore") as ContextUsageStore | undefined) ?? undefined,
    // OF-32: the instantiator re-reads a fresh seat's startup policy from its rig's spec source.
    seatStartupSource: podInstantiator,
    mcpTrust: (c.get("mcpTrust") as import("../domain/seat-lifecycle-service.js").SeatLifecycleDeps["mcpTrust"] | undefined) ?? undefined,
    specHostSelector,
    // set-claude-home's read-only findings about a Claude home (names only; never a credential file).
    claudeHomeRead: { exists: (p) => existsSync(p), isDirectory: (p) => statSync(p).isDirectory(), readFile: (p) => readFileSync(p, "utf8") },
    cwdFs: nodeCwdFs,
    // workspaces-o9o.8: the seat's leases and folder, read before a fresh launch stops a live occupant.
    ...(seatLeases ? { seatLeases, relaunchChecks: nodeRelaunchChecks(seatLeases) } : {}),
    // The process table the relaunch checks read, through the service's process-lister port (o9o.8 finding 6). Every other reader of
    // the port already defaulted to this lister, so their behaviour is unchanged.
    listProcesses: listProcessesOf(c),
    resolveHomeDirByPid: c.get("resolveHomeDirByPid") as ResolveHomeDirByPid,
    // kox5 F1 re-review: an in-place restart reads why a socket seat's restart failed from the wrapper's record.
    inPlaceRestartIo: codexSocketRestartCauseIo,
    readTranscriptTail: readNodeTranscriptTail,
  });
}

function seatLifecycleStatus(code: string): 400 | 404 | 409 | 500 | 502 {
  if (code === "seat_ref_required" || code === "missing_model" || code === "invalid_model" || code === "missing_reason" || code === "fresh_required"
    || code === "missing_effort" || code === "invalid_effort" || code === "invalid_startup_from" || code === "invalid_hand_over_since"
    || code === "missing_actor" || code === "invalid_mcp_server" || code === "invalid_mcp_state" || code === "invalid_mcp_spec_file" || code === "apply_spec_invalid_spec_file"
    || code === "invalid_claude_config_dir" || code === "invalid_code_mode_state" || code === "invalid_env_passthrough" || code === "env_passthrough_conflict" || code === "env_passthrough_invalid_spec_file" || code === "invalid_despite" || code === "invalid_lease_holder" || code === "invalid_lease_pid") return 400;
  if (code === "seat_not_found" || code === "lease_not_found") return 404;
  if (code === DOMAIN_TERMINAL_PROBE_FAILED || code === "process_table_unavailable") return 502;
  if (code === "launch_unavailable" || code === "runtime_adapter_missing" || code === "launch_failed" || code === "startup_failed"
    || code === "effort_unavailable" || code === "mcp_unavailable" || code === "apply_spec_not_saved" || code === "claude_home_unavailable"
    || code === "code_mode_unavailable" || code === "env_passthrough_not_saved" || code === "leases_unavailable") return 500;
  // seat_ambiguous / session_live / session_not_live / no_session / claimed_session /
  // nothing_to_clean — state conflicts, not client syntax errors.
  return 409;
}

seatRoutes.post("/set-permissions/:seatRef", async (c) => {
  const body: SeatRequestBody | null | undefined = await c.req.json<Record<string, unknown> | null>().catch(() => ({}));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" ? body.operator.trim() : undefined);
  if (!actor) return c.json({ error: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  if (!body || Array.isArray(body) || typeof body.mode !== "string") return c.json({ error: "mode is required" }, 400);
  if (typeof body.reason !== "string") return c.json({ error: "reason is required" }, 400);
  const result = await seatLifecycleService(c).setPermissions({
    seatRef: c.req.param("seatRef"), mode: body.mode, reason: body.reason, actor,
  });
  return c.json(seatWireResult(result), result.ok ? 200 : seatLifecycleStatus(result.code));
});

seatRoutes.post("/set-model/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const result = await seatLifecycleService(c).setModel({
    seatRef: c.req.param("seatRef"),
    model: typeof body["model"] === "string" ? body["model"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// OPR.0.7.0.7 — save (or, with clear: true, remove) one seat's effort choice for its next
// managed continuation. A distinct route fails closed against daemons without it.
seatRoutes.post("/set-effort/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const clear = body["clear"] === true;
  if (clear && body["effort"] !== undefined) return c.json({ ok: false, code: "invalid_effort", message: "Pass an effort level or clear, not both." }, 400);
  const result = await seatLifecycleService(c).setEffort({
    seatRef: c.req.param("seatRef"),
    effort: clear ? null : typeof body["effort"] === "string" ? body["effort"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// A Claude seat's own Claude config home for its next launch (or, with clear: true, back to the daemon's own). Audited.
seatRoutes.post("/set-claude-home/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const clear = body["clear"] === true;
  if (clear === (body["dir"] !== undefined)) return c.json({ ok: false, code: "invalid_claude_config_dir", message: "Pass exactly one of a directory or clear." }, 400);
  const result = await seatLifecycleService(c).setClaudeHome({
    seatRef: c.req.param("seatRef"),
    dir: clear ? null : typeof body["dir"] === "string" ? body["dir"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// workspaces-q0ygw.5 (C6): switch a seat's Code Mode declaration (`nodes.code_mode`) on or off for its next fresh launch. Audited; never touches live sessions.
seatRoutes.post("/set-code-mode/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const state = typeof body["state"] === "string" ? body["state"] : "";
  const result = await seatLifecycleService(c).setCodeMode({
    seatRef: c.req.param("seatRef"),
    state,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// Per-seat Codex MCP servers: switch one declared server on or off for one seat instance (audited, actor required).
seatRoutes.post("/set-mcp/:seatRef", async (c) => {
  const body: SeatRequestBody | null | undefined = await c.req.json<Record<string, unknown> | null>().catch(() => ({}));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" ? body.operator.trim() : undefined);
  if (!actor) return c.json({ ok: false, code: "missing_actor", message: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  const b = body ?? {};
  const result = await seatLifecycleService(c, c.get("specHostSelector")).setMcpServer({
    seatRef: c.req.param("seatRef"),
    server: typeof b["server"] === "string" ? b["server"] : "",
    state: b["state"] === "on" || b["state"] === "off" ? b["state"] : ("" as "on"),
    reason: typeof b.reason === "string" ? b.reason : "",
    actor,
    ...(typeof b["specFile"] === "string" ? { specFile: b["specFile"] } : {}),
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// workspaces-qfjq.3 — set or clear a Pi seat's retained env_passthrough names (audited; names only, never values; no relaunch).
seatRoutes.post("/set-env-passthrough/:seatRef", async (c) => {
  const body: SeatRequestBody | null | undefined = await c.req.json<Record<string, unknown> | null>().catch(() => ({}));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" ? body.operator.trim() : undefined);
  if (!actor) return c.json({ ok: false, code: "missing_actor", message: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  const b = body ?? {};
  const rawNames = b["envPassthrough"];
  if (rawNames !== undefined && !Array.isArray(rawNames)) {
    return c.json({ ok: false, code: "invalid_env_passthrough", message: "envPassthrough must be an array of environment variable names." }, 400);
  }
  const result = await seatLifecycleService(c, c.get("specHostSelector")).setEnvPassthrough({
    seatRef: c.req.param("seatRef"),
    envPassthrough: Array.isArray(rawNames) ? rawNames : [],
    clear: b["clear"] === true,
    reason: typeof b.reason === "string" ? b.reason : "",
    actor,
    ...(typeof b["specFile"] === "string" ? { specFile: b["specFile"] } : {}),
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// OF-283 — apply a seat's retained spec fields from the spec: a Pi seat's env_passthrough, model_overrides and
// pi.link_operator_models, a Claude Code seat's remote_control, ask_in_modal and code_mode.
// A dry run unless `yes` is exactly true; only a write needs an audit actor. Never relaunches anything.
seatRoutes.post("/apply-spec/:seatRef", async (c) => {
  const body: SeatRequestBody | null | undefined = await c.req.json<Record<string, unknown> | null>().catch(() => ({}));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" && body.operator.trim() ? body.operator.trim() : null);
  const b = body ?? {};
  const result = await seatLifecycleService(c, c.get("specHostSelector")).applySpec({
    seatRef: c.req.param("seatRef"),
    yes: b["yes"] === true,
    actor,
    ...(typeof b.reason === "string" ? { reason: b.reason } : {}),
    ...(typeof b["specFile"] === "string" ? { specFile: b["specFile"] } : {}),
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// OPR.0.7.0.7 — read one seat's effort four ways: requested, saved, emitted at launch, observed natively.
seatRoutes.get("/effort/:seatRef", async (c) => {
  const result = await seatLifecycleService(c).effortReport(c.req.param("seatRef"));
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

/** OF-32: where a fresh launch takes its startup policy from; absent means the spec as it is now. */
function startupFromOf(body: Record<string, unknown>): StartupFrom | undefined | null {
  const value = body["startupFrom"];
  if (value === undefined) return undefined;
  return parseStartupFrom(value);
}
const INVALID_STARTUP_FROM = { ok: false, code: "invalid_startup_from", message: `startupFrom must be ${STARTUP_FROM_FORMS}.` } as const;

// workspaces-o9o.8: held relaunch checks the operator names to launch anyway. Anything but an array of check names is refused, never dropped
// (a dropped one would launch without the override the operator meant, or with one they did not).
const INVALID_DESPITE = { ok: false, code: "invalid_despite", message: `despite must be a list of ${RELAUNCH_CHECK_NAMES.join(", ")}.` } as const;
function despiteOf(body: Record<string, unknown>): RelaunchCheckName[] | null {
  const value = body["despite"];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((name): name is RelaunchCheckName => typeof name === "string" && (RELAUNCH_CHECK_NAMES as readonly string[]).includes(name))) return null;
  return value;
}

seatRoutes.post("/lease/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  if (typeof body["holder"] !== "string") return c.json({ ok: false, code: "invalid_lease_holder", message: "holder is required." }, 400);
  if (body["release"] !== true && typeof body["pid"] !== "number") return c.json({ ok: false, code: "invalid_lease_pid", message: "pid is required, a number." }, 400);
  const result = await seatLifecycleService(c).seatLease({
    seatRef: c.req.param("seatRef"), holder: body["holder"], release: body["release"] === true,
    ...(typeof body["pid"] === "number" ? { pid: body["pid"] } : {}),
    ...(typeof body["reason"] === "string" && body["reason"].trim() ? { reason: body["reason"].trim() } : {}),
  });
  return result.ok ? c.json(result) : c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// A distinct route fails closed against older daemons that do not support previews.
seatRoutes.post("/launch-plan/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const startupFrom = startupFromOf(body);
  if (startupFrom === null) return c.json(INVALID_STARTUP_FROM, 400);
  const despite = despiteOf(body);
  if (despite === null) return c.json(INVALID_DESPITE, 400);
  const result = await seatLifecycleService(c, c.get("specHostSelector")).planFresh({
    seatRef: c.req.param("seatRef"), fresh: body["fresh"] === true, stop: body["stop"] === true, startupFrom,
    ...(despite.length > 0 ? { despite } : {}),
  });
  return result.ok ? c.json(result) : c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

seatRoutes.post("/launch/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const startupFrom = startupFromOf(body);
  if (startupFrom === null) return c.json(INVALID_STARTUP_FROM, 400);
  // workspaces-o9o.7: a since-time that is not a string is refused, never dropped (a dropped one would hand over less than asked).
  if (body["handOverSince"] !== undefined && typeof body["handOverSince"] !== "string") {
    return c.json({ ok: false, code: "invalid_hand_over_since", message: "handOverSince must be an ISO 8601 time string, such as 2026-11-15T23:06:06Z." }, 400);
  }
  const despite = despiteOf(body);
  if (despite === null) return c.json(INVALID_DESPITE, 400);
  const result = await seatLifecycleService(c, c.get("specHostSelector")).launchFresh({
    ...(despite.length > 0 ? { despite } : {}),
    startupFrom,
    seatRef: c.req.param("seatRef"),
    fresh: body["fresh"] === true,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    stop: body["stop"] === true,
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
    ...(typeof body["handOverSince"] === "string" ? { handOverSince: body["handOverSince"] } : {}),
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// OPR.0.7.0.5 — in-place restart. A refusal (nothing was stopped) is an error status; once a restart ran,
// the reply is 200 and its `outcome` says what happened, so a not-started/incomplete/unknown result is
// reported, never retried by the transport.
seatRoutes.post("/restart-plan/:seatRef", async (c) => {
  const result = await seatLifecycleService(c).restartInPlace({ seatRef: c.req.param("seatRef"), plan: true });
  return result.ok ? c.json(result) : c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

seatRoutes.post("/restart/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const result = await seatLifecycleService(c).restartInPlace({
    seatRef: c.req.param("seatRef"),
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  return result.ok ? c.json(result) : c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

seatRoutes.post("/restart-verify/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const result = await seatLifecycleService(c).verifyRestartInPlace({
    seatRef: c.req.param("seatRef"),
    expectAccount: typeof body["expectAccount"] === "string" ? body["expectAccount"] : null,
  });
  return result.ok ? c.json(result) : c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

seatRoutes.post("/continue/:seatRef", async (c) => {
  const result = await seatLifecycleService(c).continueFreshStartup(c.req.param("seatRef"));
  return c.json(seatWireResult(result), result.ok ? 200 : 409);
});

seatRoutes.post("/stop/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const result = await seatLifecycleService(c).stopSeat({
    seatRef: c.req.param("seatRef"),
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

seatRoutes.post("/clean/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const result = await seatLifecycleService(c).cleanSeat({
    seatRef: c.req.param("seatRef"),
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  if (result.ok) return c.json(result);
  return c.json(seatWireResult(result), seatLifecycleStatus(result.code));
});

// OPR.0.4.3.26 — seat-recovery VIEW retarget. Points an attached tmux client at
// the seat's canonical session/window. VIEW-ONLY: it resolves the seat READ-ONLY
// (SeatStatusService) and only probes/switches via the tmux adapter (already in
// context). It does NOT construct SeatHandoverService / SessionRegistry writes /
// SessionReconciler and never routes through converge/reconcile — no routing,
// binding, session, transcript, or identity mutation is possible here.
seatRoutes.post("/switch-client/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const tmuxAdapter = c.get("tmuxAdapter");
  const service = composeSeatSwitchClientService(c.get("composedRigRepo"), {
    inventory: seatInventoryOf(c),
    nativePermissions: nativePermissionsOf(c), launchObservations: launchObservationsOf(c),
    eventLog: c.get("eventBus").eventLog,
    tmuxAdapter,
    host: createNodeHostEnvironment(() => tmuxAdapter.hostKind),
    attachCommand: seatAttachCommand,
  });

  const rawWindow = body["toWindow"];
  const toWindow = typeof rawWindow === "number" && Number.isInteger(rawWindow) ? rawWindow : null;

  const result = await service.switchClient({
    seatRef: c.req.param("seatRef"),
    client: typeof body["client"] === "string" && body["client"] !== "" ? body["client"] : null,
    toWindow,
  });

  if (result.ok) {
    const { seat_ref, session, window, client, mutated, retargeted } = result.result;
    return c.json({ seat_ref, session, window, target: `${session}:${String(window)}`, client, mutated, retargeted });
  }

  if (result.code === "seat_ref_required") {
    return c.json(seatWireResult(result), 400);
  }
  if (result.code === "seat_not_found" ||
    result.code === "client_not_found" ||
    result.code === "window_not_found") {
    return c.json(seatWireResult(result), 404);
  }
  if (result.code === "seat_ambiguous" ||
    result.code === "missing_canonical_session" ||
    result.code === "session_not_found" ||
    result.code === "no_client" ||
    result.code === "ambiguous_client" ||
    // hc has no attached clients: the host cannot do this. A refusal the operator can read (the CLI exits 1 on a 4xx), never the 502 of a tmux-layer failure.
    result.code === "not_supported_on_host") {
    return c.json(seatWireResult(result), 409);
  }
  // switch_failed / terminal_probe_failed — a terminal-layer failure, not a client error.
  return c.json(seatWireResult(result), 502);
});

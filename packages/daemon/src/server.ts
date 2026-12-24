import { composeRigSpecSourceService } from "./adapters/sqlite-rig-source-composition.js";
import { systemClock } from "./adapters/system-clock.js";
import { composeOperatorResumeTokenService } from "./adapters/sqlite-operator-resume-token.js";
import type { OperatorResumeTokenService } from "./domain/operator-resume-token.js";
import { nodeSpecSourceFiles } from "./adapters/node-guarded-file-reader.js";
import { nodeMissionStatusStore } from "./adapters/node-mission-status-store.js";
import { specSourceTrustOf } from "./domain/recorded-spec-source-judge.js";
import { resolveSharedDocsRigsRoot } from "./openrig-compat.js";
import { composeSeatStatusService } from "./adapters/sqlite-seat-services-composition.js";
import { nodeRuntimeSkillsFolder } from "./adapters/node-runtime-skills-folder.js";
import type { RuntimeSkillsFolderPort } from "./domain/seat-skill-drift.js";
import type { Clock } from "./domain/time-values.js";
import { SqlitePermissionDriftFacts } from "./adapters/sqlite-permission-drift-facts.js";
import { rigId as mintRigId } from "./domain/rig-id.js";
import { SqliteManualCompactionSessions } from "./adapters/sqlite-manual-compaction-sessions.js";
import { SqliteTranscriptSessions } from "./adapters/sqlite-transcript-sessions.js";
import { SqliteForkSources } from "./adapters/sqlite-fork-sources.js";
import { SqliteContinuityStates } from "./adapters/sqlite-continuity-states.js";
import { NativePermissionStore } from "./domain/native-permission-store.js";
import { SqliteAppliedLaunchObservations } from "./adapters/sqlite-applied-launch-observations.js";
import { SqliteLiveRigTopology } from "./adapters/sqlite-live-rig-topology.js";
import { SqlitePodRepository } from "./adapters/sqlite-pod-repository.js";
import { sqliteConnectionForEventBus, sqliteDbForEventLog } from "./adapters/sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./adapters/sqlite-connection-identity.js";
import { SqliteNativePermissionRecords } from "./adapters/sqlite-native-permission-records.js";
import type { FileIo } from "./domain/files/files-ports.js";
import { SEAT_CREDENTIAL_HEADER } from "./domain/seat-identity/seat-credential.js";
import { peerTrustGateMiddleware } from "./middleware/peer-trust-gate.js";
import { peerProofRoutes } from "./routes/peer-proof.js";
import { PEER_PROOF_PATH } from "./adapters/peer-proof-http.js";
import { healthDiagnosisRoutes } from "./routes/health-diagnosis.js";
import { hostReadinessRoutes } from "./routes/host-readiness.js";
import type { HealthDiagnosisService } from "./domain/health/health-diagnosis.js";
import type { HealthPolicyStore } from "./domain/health/health-policy.js";
import type { HealthCheckpointSource } from "./domain/health/health-checkpoints.js";
import { Hono } from "hono";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { stampFields } from "./build-info.js";
import type { ComposedRigRepository } from "./adapters/compose-rig-repository.js";
import type { RigRepository } from "./domain/rig-repository.js";
import type { RigRecords } from "./domain/rig-records.js";
import type { SessionRegistry } from "./domain/session-registry.js";
import type { DaemonLifecycle } from "./domain/daemon-lifecycle.js";
import type { BootEpoch } from "./domain/time-values.js";
import { nodeMonotonicClock } from "./adapters/node-monotonic-clock.js";
import type { EventBus } from "./domain/event-bus.js";
import type { NodeLauncher } from "./domain/node-launcher.js";
import type { FreshSeatTerminalDefaults } from "./domain/terminal/fresh-seat-terminal-defaults.js";
import type { TmuxAdapter } from "./adapters/tmux.js";
import type { SnapshotCapture } from "./domain/snapshot-capture.js";
import type { SnapshotRepository } from "./domain/snapshot-repository.js";
import type { ComposedRestore } from "./adapters/sqlite-restore-composition.js";
import type { ComposedRigSpecExporter, ComposedRigSpecPreflight } from "./adapters/sqlite-rigspec-composition.js";
import type { ComposedPodRigInstantiator, ComposedRigInstantiator } from "./adapters/sqlite-running-name-composition.js";
import type { PodBundleSourceResolver } from "./domain/bundle/bundle-source-resolver.js";
import type { BundleIo } from "./domain/bundle/bundle-io.js";
import type { PackageRepository } from "./domain/bundle/package-repository.js";
import type { InstallRepository } from "./domain/install-repository.js";
import type { InstallEngine } from "./domain/install-engine.js";
import type { BootstrapOrchestrator } from "./domain/bootstrap-orchestrator.js";
import type { PackageInstallService } from "./domain/bundle/package-install-service.js";
import type { BootstrapRepository } from "./domain/bootstrap-repository.js";
import type { DiscoveryRepository } from "./domain/discovery-repository.js";
import type { SessionReconciler } from "./domain/session-reconciler.js";
import { rigsRoutes } from "./routes/rigs.js";
import { sessionsRoutes, nodesRoutes, sessionAdminRoutes } from "./routes/sessions.js";
import { rigSpecSourceRoutes } from "./routes/rig-spec-source.js";
import { adaptersRoutes } from "./routes/adapters.js";
import { eventsRoute } from "./routes/events.js";
import { snapshotsRoutes, restoreRoutes } from "./routes/snapshots.js";
import { handleExportYaml, handleExportJson, rigspecImportRoutes } from "./routes/rigspec.js";
import { packagesRoutes } from "./routes/packages.js";
import { bootstrapRoutes } from "./routes/bootstrap.js";
import { bundleRoutes } from "./routes/bundles.js";
import { restoreCheckRoutes } from "./routes/restore-check.js";
import { crashCartRoutes } from "./routes/crash-cart.js";
import { agentsRoutes } from "./routes/agents.js";
import { psRoutes } from "./routes/ps.js";
import type { PsProjectionService } from "./domain/ps-projection.js";
import type { UpCommandRouter } from "./domain/up-command-router.js";
import type { RigTeardownOrchestrator } from "./domain/rig-teardown.js";
import { upRoutes } from "./routes/up.js";
import { infoRoutes } from "./routes/info.js";
import { downRoutes } from "./routes/down.js";
import { kernelStatusRoutes } from "./routes/kernel-status.js";
import { startupRoutes } from "./routes/startup.js";
import type { TranscriptStore } from "./domain/transcript-store.js";
import type { SessionTransport } from "./domain/session-transport.js";
import type { AgentActivityStore } from "./domain/agent-activity-store.js";
import { transcriptRoutes } from "./routes/transcripts.js";
import { transportRoutes } from "./routes/transport.js";
import { messageRoutes } from "./routes/messages.js";
import { MESSAGING_CAPABILITY, type FarDaemons } from "./domain/seat-messaging/far-daemon.js";
import type { HostDirectory } from "./domain/seat-messaging/reply-path.js";
import { RegistryHostDirectory } from "./adapters/registry-host-directory.js";
import { compactionRoutes } from "./routes/compaction.js";
import type { ClaudeCompactionEnforcer } from "./domain/claude-compaction-enforcer.js";
import { activityRoutes } from "./routes/activity.js";
import { askRoutes } from "./routes/ask.js";
import { wakeResolveRoutes } from "./routes/wake-resolve.js";
import type { AskService } from "./domain/ask-service.js";
import type { WakeResolveService } from "./domain/wake-resolve-service.js";
import { specReviewRoutes } from "./routes/spec-review.js";
import { specLibraryRoutes } from "./routes/spec-library.js";
import "./routes/path-judge-context.js";
import "./routes/app-context.js";
import "./routes/spec-host-selector-context.js";
// Phase 3a slice 3.3 — plugin discovery routes (read-only).
// SC-29 EXCEPTION #8 verbatim: see packages/daemon/src/routes/plugins.ts
// header for full declaration.
import { pluginsRoutes } from "./routes/plugins.js";
import type { PluginDiscoveryService } from "./domain/plugin-discovery-service.js";
// Slice 28 Checkpoint C-3 — skill-library discovery routes (read-only).
// SC-29 EXCEPTION #11 cumulative; full declaration in routes/plugins.ts header.
import { skillsRoutes } from "./routes/skills.js";
import type { SkillLibraryDiscoveryService } from "./domain/skill/skill-library-discovery.js";
import { configRoutes } from "./routes/config.js";
import { hostsRoutes } from "./routes/hosts.js";
import { HOSTS_MOUNT } from "./routes/hosts-paths.js";
import { hostReadThrough } from "./middleware/host-read-through.js";
import { nodeCredentialFileReader } from "./adapters/node-credential-file-reader.js";
import { contextRemoteDaemonClient } from "./adapters/remote-daemon-http.js";
import { SqliteEdgGraphStore, resolveSessionCodeModeForEdg } from "./adapters/sqlite-edg-graph-store.js";
import { SqliteCodeModeExecStore, resolveNodeRuntimeForCodeExec, resolveSessionRuntimeForEdg } from "./adapters/sqlite-code-mode-exec-store.js";
import { graphRoutes } from "./routes/graphs.js";
import { jsonBodyErrorHandler, trackJsonBodyParseErrors } from "./middleware/json-body-error.js";
import { upgradeBusyToRetryable } from "./middleware/sqlite-busy.js";
import { getSelfHostId, getSelfHostIdSource } from "./domain/hosts/fanout-contract.js";
import { contextPacksRoutes } from "./routes/context-packs.js";
import { agentImagesRoutes } from "./routes/agent-images.js";
import type { SpecReviewService } from "./domain/spec-review-service.js";
import type { SpecLibraryService } from "./domain/spec-library-service.js";
import type { ChatMessages } from "./domain/chat-repository.js";
import { whoamiRoutes } from "./routes/whoami.js";
import { providerRoutes } from "./routes/provider.js";
import type { ProviderService } from "./domain/provider/provider-service.js";
import type { WhoamiService } from "./domain/whoami-service.js";
import { PermissionDriftObserver, type PermissionDriftReader } from "./domain/permission-drift-observer.js";
import { createNodePermissionDriftFs } from "./adapters/node-permission-drift-fs.js";
import { chatRoutes } from "./routes/chat.js";
import { streamRoutes } from "./routes/stream.js";
import { queueRoutes } from "./routes/queue.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { projectsRoutes } from "./routes/projects.js";
import { viewsRoutes } from "./routes/views.js";
import { watchdogRoutes } from "./routes/watchdog.js";
import { workflowRoutes } from "./routes/workflow.js";
import { missionControlRoutes } from "./routes/mission-control.js";
import { slicesRoutes } from "./routes/slices.js";
import { reviewRoutes } from "./routes/review.js";
import { rigModeRoutes } from "./routes/rig-mode.js";
import { missionsRoutes } from "./routes/missions.js";
import { terminalRoutes, rigTerminalRoutes } from "./routes/terminal.js";
import type { SeatInventory } from "./domain/node-inventory.js";
import type { SeatWriter } from "./domain/seat/seat-writer.js";
import { filesRoutes } from "./routes/files.js";
import { progressRoutes } from "./routes/progress.js";
import { scopeAuditRoutes } from "./routes/scope-audit.js";
import { scopesRoutes } from "./routes/scopes.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { proofRoutes } from "./routes/proof.js";
import { scopeApproveRoutes } from "./routes/scope-approve.js";
import { registerTerminalWs, type HcTerminalDeps } from "./routes/terminal-ws.js";
import { upgradeWebSocket } from "@hono/node-server";
import { newNodeListenerOptions, type NodeListenerOptions } from "./adapters/node-websocket.js";
import { steeringRoutes } from "./routes/steering.js";
import { healthSummaryRoutes } from "./routes/health-summary.js";
import { attentionRoutes } from "./routes/attention.js";
import { healthRoutes } from "./routes/health.js";
import { dbPruneRoutes } from "./routes/db-prune.js";
import { gatewayRoutes } from "./routes/gateway.js";
import type { StreamStore } from "./domain/stream-store.js";
import type { SlowOperationInstrumentation } from "./domain/slow-op-recorder.js";
import { createSlowOpRequestMiddleware } from "./middleware/slow-op-request.js";
import type { ComposedAttentionBoard } from "./adapters/sqlite-attention-board.js";
import type { ComposedQueueRepository } from "./adapters/sqlite-queue-ports.js";
import type { InboxHandler } from "./domain/inbox-handler.js";
import type { OutboxCustody } from "./domain/outbox-handler.js";
import { MessageStore, OutboxHandler } from "./adapters/sqlite-outbox-entries.js";
import type { SeatMessages } from "./domain/seat-messaging/message-store.js";
import type { QueuedMessageReader } from "./domain/seat-messaging/queued-messages.js";
import type { SeatRepresentationReader } from "./domain/seat-tasks/seat-tasks.js";
import type { SeatAdmission } from "./domain/seat-tasks/seat-admission.js";
import type { SeatPlacementReader } from "./domain/seat-placement/seat-placement.js";
import type { SeatLoginHomesReader } from "./domain/seat-login-homes/seat-login-homes.js";
import type { ProjectClassifier } from "./domain/project-classifier.js";
import type { ClassifierOccupants } from "./domain/classification-ports.js";
import type { ClassifierLeaseManager } from "./domain/classifier-lease-manager.js";
import type { ClassificationAttemptLedger } from "./domain/classification-attempts.js";
import type { ViewProjector } from "./domain/view-projector.js";
import type { WatchdogJobsRepository } from "./domain/watchdog-jobs-repository.js";
import type { WatchdogHistory } from "./domain/watchdog-history-log.js";
import type { WatchdogPolicyEngine } from "./domain/watchdog-policy-engine.js";
import type { WatchdogScheduler } from "./domain/watchdog-scheduler.js";
import type { WorkflowRuntime } from "./domain/workflow/workflow-runtime.js";
import { envRoutes } from "./routes/env.js";
import type { RigLifecycleService } from "./domain/rig-lifecycle-service.js";
import { seatRoutes, seatHandoverService, seatLifecycleService } from "./routes/seat.js";
import { renewalHandoverOutcome, renewalRelaunchHold } from "./domain/seat-pending-renewal.js";
import { createRouteTimingMiddleware } from "./middleware/route-timing.js";
import { requestPhaseMiddleware } from "./middleware/request-phase.js";
import { installNativeNonceRedaction } from "./middleware/native-nonce-redaction.js";
import { browserBoundary, type BrowserBoundaryOptions } from "./middleware/browser-boundary.js";
import type { SessionName } from "./domain/session-name.js";

export interface AppDeps {
  gatewayPersistence?: {
    audit: import("./domain/gateway/connections-projection.js").ConnectionAuditLog;
    humans: import("./domain/gateway/human-registry.js").HumanRegistryFiles;
    buffer: import("./domain/gateway/dispatch-buffer.js").DispatchBufferFiles;
    state: import("./domain/gateway/slack/state-store.js").StateFsOps;
  };
  /** Storage retention dry-run count use case (workspaces-vxhz Phase 1; read-only). */
  retentionDryRun?: () => import("./domain/retention/storage-retention-port.js").RetentionDryRunReport;
  /** The host the daemon runs on (routes that probe it read it here). */
  hostEnvironment: import("./domain/host-environment.js").HostEnvironment;
  /** The process-table lister the routes' readers use (nativeProcessListerOf(the host's table)); the routes read it from the app context, never from a module. */
  listProcesses: import("./domain/native-process-lineage.js").NativeProcessLister;
  /** Reads a process's HOME (homeResolverOf(the host's table)). */
  resolveHomeDirByPid: import("./domain/codex-thread-id.js").ResolveHomeDirByPid;
  /** The process census and the Codex thread-id resolver behind a generation receipt (both read the host's table through the lister and resolver above). */
  generationCensus: import("./domain/process-census.js").ProcessCensus;
  generationThreadIds: import("./domain/codex-thread-id.js").CodexThreadIdResolver;
  /** How an auth-status command line is run (the node adapter in production). */
  authProbe: import("./domain/auth-status-command.js").AuthProbe;
  proofSourceWatch?: import("./domain/proof/source-watch.js").ProofSourceWatch;
  /** S20 — effective bind plan for the health surface (absent = legacy body). */
  bindPlan?: import("./domain/network/bind-plan.js").BindPlan | undefined;
  /** workspaces-annq: the bind plan as it is now (a late tailnet listener included); read per request, wins over bindPlan. */
  bindStatus?: (() => import("./domain/network/bind-plan.js").BindPlan) | undefined;
  /** workspaces-d3a7: applied database schema version read through the persistence port (absent = legacy healthz body). */
  schemaVersion?: import("./domain/schema-version.js").SchemaVersionReader;
  /** Separate telemetry-history and usage read ports; absence stays explicit at the route. */
  telemetryHistory?: ((queue?: import("./domain/finite-telemetry.js").QueueTransitionTelemetry) => import("./domain/finite-telemetry.js").TelemetryHistoryFacts) | undefined;
  telemetryUsage?: { usageSamples: () => import("./domain/usage-samples.js").UsageSamples; piUsage: () => import("./domain/provider/pi/pi-usage-ledger.js").PiUsage } | undefined;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  /** The seat handover service's persistence ports, composed over the daemon's store (workspaces-pocg.9.25a). */
  seatHandoverPersistence: import("./domain/seat-handover-persistence.js").SeatHandoverPersistenceFactory & { sharesConnectionWith(handle: unknown): boolean };
  /** The seat lifecycle service's outbound ports, over the daemon's store (workspaces-pocg.9.25b1). */
  seatLifecycleStore: import("./domain/seat-lifecycle-ports.js").SeatLifecycleStore;
  daemonStartedAt?: Date;
  /** The Session aggregate's port (U12c); routes read it from the app context, never from a module. */
  sessionRecords: import("./domain/session-records.js").SessionRecords;
  /** U12c-4c: the in-flight launch ledger's service; the launch paths and the hook route share this one instance. */
  launchGenerations: import("./domain/launch-ledger.js").LaunchGenerations;
  /** workspaces-8en0: the per-seat launch credentials (mint at launch and handover, resolve on every request). Absent: no credential is minted
   *  or read, as before this unit. */
  seatCredentials?: import("./domain/seat-identity/seat-credentials.js").SeatCredentials;
  /** workspaces-8en0: the acting routes that enforce the seat credential (identity.seat_credential.enforce). Absent or empty: label mode. */
  seatCredentialEnforce?: ReadonlySet<import("./domain/seat-identity/seat-acting-routes.js").SeatActingRoute>;
  /** P7 — daemon lifecycle record store + this boot's epoch (heartbeat + clean-shutdown). */
  daemonLifecycleStore: DaemonLifecycle;
  daemonBootEpoch: BootEpoch;
  eventBus: EventBus;
  /** The rig record's atomic writes (archive, unarchive, spec source). Absent: those routes answer 503, never a silent no-op. */
  rigRecords?: (RigRecords & { sharesConnectionWith(handle: unknown): boolean }) | undefined;
  /** pocg.9.20: archive reconciles the archived rig's sessions through this port, built at the composition root. */
  archivedRigReconciler: import("./domain/rig-record-lifecycle.js").ArchivedRigReconciler;
  /** pocg.9.20: `rig edge add` (POST /api/rigs/:id/edges) writes edges through this service, built once at the composition root. */
  rigEdges: import("./domain/rig-edge-service.js").RigEdgeService;
  /** The seat inventory read model (U12d-3a): the routes read the seats of a rig, with their derived state, through it. */
  seatInventory: SeatInventory;
  /** Cross-aggregate facts used by the attention board, composed on the daemon's database. */
  attentionBoard: ComposedAttentionBoard;
  /** The seat context's writer (workspaces-pocg.10.5.6): the routes that build a SeatLifecycleService hand it on. */
  seatWriter: SeatWriter;
  nodeLauncher: NodeLauncher;
  /** Seat-scoped explicit fresh launch composes the same startup owner as rig launch. */
  startupOrchestrator?: import("./domain/startup-orchestrator.js").StartupOrchestrator;
  tmuxAdapter: TmuxAdapter;
  /** OPR.0.4.6.02 S1 — the shared tmux option-defaults applier, exposed to
   *  the seat-handover route so a fresh successor gets launch-only defaults. */
  tmuxOptionDefaults?: FreshSeatTerminalDefaults;
  /** OF-183 — whether this daemon may change the shared Codex config.toml; exposed to the seat-handover route. */
  codexConfigWritePolicy?: import("./domain/provider/codex/codex-config-write-policy.js").CodexConfigWritePolicy;
  snapshotCapture: SnapshotCapture;
  snapshotRepo: SnapshotRepository;
  /** Slice-04 OPR.0.5.0.4: the provider read-model/precheck/switch service. Routes 503 honestly if absent. */
  providerService?: ProviderService;
  restoreOrchestrator: ComposedRestore;
  // OPR.0.4.3.20 FR-4 — for refresh-before-serialize on the manual snapshot route.
  resumeMetadataRefresher?: import("./domain/resume-metadata-refresher.js").ResumeMetadataRefresher;
  rigSpecExporter: ComposedRigSpecExporter;
  rigSpecPreflight: ComposedRigSpecPreflight;
  rigInstantiator: ComposedRigInstantiator;
  packageRepo: PackageRepository;
  installRepo: InstallRepository;
  installEngine: InstallEngine;
  packageInstallService: PackageInstallService;
  bootstrapOrchestrator: BootstrapOrchestrator;
  bootstrapRepo: BootstrapRepository;
  discoveryRepo: DiscoveryRepository;
  sessionReconciler: SessionReconciler;
  rigExpansionService?: import("./domain/rig-expansion-service.js").RigExpansionService;
  rigLifecycleService?: RigLifecycleService;
  /** OF-208: erases seats' simulators on removal and over the size cap; absent in harnesses that do not wire it. */
  simulatorLifecycle?: import("./domain/simulator-lifecycle.js").SimulatorLifecycle | undefined;
  /**
   * Slice 15 — Seat-activity service (terminal-active primitive). The
   * daemon owns one instance and wires it into PsProjectionService and
   * the per-node enrichment. Optional so existing test harnesses that
   * construct AppDeps directly don't need to provide one.
   */
  seatActivityService?: import("./domain/seat-activity-service.js").SeatActivityService;
  /** OF-267 (B): reads a Pi seat's herdr-core terminal status for the busy report in `rig ps` (absent without an hc core). */
  seatTerminalStatus?: import("./domain/seat-posture.js").SeatTerminalStatusReader | undefined;
  /** workspaces-o9o.31: a Codex seat's open tool calls, from its rollout, for the busy report in `rig ps` and the node views. */
  codexOpenCalls?: import("./domain/codex-open-calls.js").SeatOpenCallsSource;
  /** 5b82324b — the structural pane-activity cache; feeds attachAgentActivity so ACTIVITY is real. */
  seatStructuralActivityService?: import("./domain/seat-structural-activity-service.js").SeatStructuralActivityService | undefined;
  /** OPR.0.4.3.19 — periodic liveness identity reconciler (started post-bind). */
  seatIdentityReconciler?: import("./domain/seat-identity-reconciler.js").SeatIdentityReconciler;
  /** OF-286: tells a rig's Chief of Staff when a Pi or OMP seat starts and stops looping on model errors; index.ts starts it after bind and stops it on shutdown. */
  seatModelErrorLoopNotifier?: import("./domain/seat-model-error-loop-notice.js").SeatModelErrorLoopNotifier;
  /** workspaces-ja6y: tells a rig's Chief of Staff when a watched seat has been idle with no work for N minutes, once per idle spell; index.ts starts it after bind and stops it on shutdown. */
  idleSeatAlertNotifier?: import("./domain/idle-seat-alert-notice.js").IdleSeatAlertNotifier;
  pendingRenewals?: import("./domain/seat-pending-renewal.js").PendingRenewalStore;
  pendingRenewalRunner?: import("./adapters/pending-renewal-runner.js").PendingRenewalRunner;
  /** workspaces-gy8r PR-C: tells a rig's Chief of Staff once per spell when a live seat has had no open task for `seat_tasks.prompt_minutes`; removes nothing; index.ts starts it after bind and stops it on shutdown. */
  unrepresentedSeatPromptNotifier?: import("./adapters/unrepresented-seat-prompt-notice.js").UnrepresentedSeatPromptNotifier;
  /** workspaces-o2ic U2: the report-only worktree sweep, run when a rig comes back (daemon start, restore, seat launch); index.ts starts it after bind and stops it on shutdown. */
  worktreeSweep?: import("./domain/worktree-sweep-service.js").WorktreeSweepService;
  /** workspaces-goc1 U1: host-wide memory/swap watch (load + hourly, report & alert only in U1); index.ts starts it after bind and stops it on shutdown. */
  hostMemoryWatch?: import("./domain/host-memory-watch-service.js").HostMemoryWatchService;
  /** workspaces-rpg53: host inotify watch headroom check (started post-bind). */
  hostInotifyWatch?: import("./domain/host-inotify-watch-service.js").HostInotifyWatchService;
  /** workspaces-l6g3 (b): tells the rig's Chief of Staff and the operator when a seat's conversation was moved to a Claude background session (its pane gone, a background session in its folder); index.ts starts it after bind and stops it on shutdown. */
  backgroundHeldSeatNotifier?: import("./domain/background-held-seat-notice.js").BackgroundHeldSeatNotifier;
  /** workspaces-9oyay: finds a running Claude seat launched without the accept setting before a message is sent to it; index.ts starts it after bind and stops it on shutdown. */
  acceptSettingWatch?: import("./domain/seat-messaging/accept-setting-watch.js").AcceptSettingWatch;
  psProjectionService: PsProjectionService;
  upRouter: UpCommandRouter;
  teardownOrchestrator: RigTeardownOrchestrator;
  podInstantiator: ComposedPodRigInstantiator;
  /** workspaces-9a3bx: outbound filesystem port for live seat persona-skill inspection (defaults to nodeRuntimeSkillsFolder). */
  runtimeSkillsFolder?: RuntimeSkillsFolderPort | undefined;
  /** workspaces-9a3bx: clock for live seat persona-skill drift timestamps (defaults to systemClock). */
  seatSkillsClock?: Clock | undefined;
  podBundleSourceResolver: PodBundleSourceResolver | null;
  /** The bundle context's file and archive I/O, built once by the composition root (workspaces-egy6.1). */
  bundleIo: BundleIo;
  runtimeAdapters?: Record<string, import("./domain/runtime-adapter.js").RuntimeAdapter> | undefined;
  transcriptStore?: TranscriptStore;
  sessionTransport?: SessionTransport | undefined;
  /** Seat Messaging across hosts: the client of the far daemons, shared with the pump's far ports. */
  farDaemons?: FarDaemons;
  /** This host's names for other hosts, for the From and reply lines of a cross-host arrival (workspaces-o9o.16). Default: this host's registry. */
  hostDirectory?: HostDirectory;
  askService?: AskService;
  wakeResolveService?: WakeResolveService;
  chatRepo?: ChatMessages;
  streamStore?: StreamStore;
  classifierOccupants?: ClassifierOccupants;
  slowOpRecorder?: SlowOperationInstrumentation | undefined;
  requestPhaseObserver?: import("./domain/request-phase-observer.js").RequestPhaseObserver | undefined;
  queueRepo?: ComposedQueueRepository | undefined;
  /** workspaces-q0ygw.3.3 (EDG P3d): durable EDG graph store and local --on-receipt continuation service. */
  edgGraphStore?: import("./domain/edg/ports.js").EdgGraphStore | undefined;
  /** workspaces-vf4pb.2: durable real `openrig_code_exec` invocation store. */
  codeModeExecStore?: import("./domain/code-mode-exec/ports.js").CodeModeExecStore | undefined;
  /** workspaces-vf4pb.2: read-only native Codex `exec` cell reader from current seat rollouts. */
  codexNativeExecReader?: import("./domain/code-mode-exec/ports.js").CodexNativeExecReader | undefined;
  /** workspaces-vf4pb.5: read-only native Claude Code Mode reader over live Claude seats' own transcripts. */
  claudeNativeReplReader?: import("./domain/code-mode-exec/ports.js").ClaudeNativeReplReader | undefined;
  edgContinuationService?: import("./domain/edg-continuation/ports.js").EdgContinuationService<import("./domain/queue-repository.js").QueueItem> | undefined;
  /** workspaces-q0ygw.3.4 (EDG P3e): bounded origin-polls-far-daemon observer for cross-host `--on-receipt` continuations. */
  edgCrossHostContinuationObserver?: import("./domain/edg-continuation/ports.js").CrossHostContinuationObserver | undefined;
  /** S02 — the standing stuck sweep's observable heartbeat (ADDITIVE on healthz;
   *  absent = legacy body). Set by the index.ts scheduler when the loop starts. */
  stuckSweepStatus?: import("./domain/queue/queue-stuck-sweep.js").StuckSweepStatus;
  /** workspaces-eebq: how many SQLITE_BUSY errors the daemon's writable connection has raised (ADDITIVE on healthz; absent = legacy body). */
  sqliteBusyCounter?: import("./db/connection.js").SqliteBusyCounter;
  /** S01 — the wake-or-escalate ladder's heartbeat + open-escalations count (ADDITIVE on
   *  healthz; absent = legacy body). Part of the operator rung's stated delivery floor. */
  wakeLadderStatus?: import("./domain/queue-wake-ladder.js").WakeLadderStatus;
  inboxHandler?: InboxHandler;
  outboxHandler?: OutboxCustody;
  /** workspaces-pocg.9 U11a-1: the seat-message lane's port; routes read it from here, no longer from the outbox handler's db. */
  seatMessages?: SeatMessages;
  /** workspaces-pocg.9 U13a: the open-rows reader behind GET /api/seat/queued/:seat; the composition root builds it, the route never builds one from a database handle.
   *  workspaces-pocg.9.11 review F001: the composition root, not the domain port, asks which connection the reader's adapter reads (the guard below), so the
   *  domain QueuedMessageReader carries no connection question; SqliteQueuedMessages answers it. */
  queuedMessages?: QueuedMessageReader;
  /** workspaces-gy8r: every live seat with the open task that represents it (GET /api/seat/representation). */
  seatRepresentation?: SeatRepresentationReader;
  /** workspaces-gy8r PR-B: the add_member gate's tracker (members and fork routes). Absent refuses every add (fail closed). */
  seatAdmission?: SeatAdmission | undefined;
  /** workspaces-rang: every live seat with where this host's Herdr app shows it (GET /api/seat/placement). */
  seatPlacement?: SeatPlacementReader;
  /** workspaces-fuenh: every live seat of a runtime grouped by its resolved login home (GET /api/seat/login-homes). */
  seatLoginHomes?: SeatLoginHomesReader;
  shadowCapture?: import("./domain/shadow-capture.js").ShadowCapture | undefined;
  shadowCaptureError?: string | undefined;
  projectClassifier?: ProjectClassifier;
  classifierLeaseManager?: ClassifierLeaseManager;
  /** 0.6.0 S02 P1: durable classification attempt ledger. */
  classificationAttemptLedger?: ClassificationAttemptLedger;
  viewProjector?: ViewProjector;
  watchdogJobsRepo?: WatchdogJobsRepository;
  watchdogSeatTranscripts?: Pick<import("./domain/seat/seat-reader.js").SeatReader, "transcriptOfOccupant">;
  watchdogHistoryLog?: WatchdogHistory;
  watchdogPolicyEngine?: WatchdogPolicyEngine;
  watchdogScheduler?: WatchdogScheduler;
  /** B8 / slice-07 A3 — the model-divergence monitor (effective-vs-pinned, four-channel proclaim). */
  modelDivergenceMonitor?: import("./domain/model-divergence/model-divergence-monitor.js").ModelDivergenceMonitor;
  /** S10 — the in-daemon gateway subsystem (amended M1 §3: in-process, no second deployable).
   *  Optional so test harnesses constructing AppDeps directly need not provide one; the health
   *  route reports honestly when absent. */
  gatewaySubsystem?: import("./domain/gateway/gateway-subsystem.js").GatewaySubsystem;
  periodicSnapshotScheduler?: import("./domain/periodic-snapshot-scheduler.js").PeriodicSnapshotScheduler;
  workflowRuntime?: WorkflowRuntime;
  edgWorkflowExecutor?: import("./domain/workflow/ports.js").EdgWorkflowExecutor;
  /**
   * Absolute path to the daemon's bundled built-in workflow-specs
   * directory. Used by `GET /api/workflow/specs` to
   * compute the per-row `isBuiltIn` flag (source_path under this dir
   * → built-in; otherwise → operator-authored). Optional: when unset,
   * the route returns isBuiltIn=false for every spec (graceful — the
   * surface still works, just without the indicator).
   */
  workflowBuiltinSpecsDir?: string;
  /** Slice 11 (workflow-spec-folder-discovery) — workspace workflows
   *  folder absolute path (typically `<workspace.specs_root>/workflows`).
   *  When set, GET /api/specs/library opportunistically scans this dir
   *  on each list request and surfaces valid + diagnostic rows. Unset
   *  → no folder scan (cache-only behavior). */
  workflowsFolderDir?: string;
  /** Slice 11 — WorkflowSpecCache instance for the folder scanner to
   *  read-through valid YAML and writeDiagnostic for invalid YAML.
   *  Same singleton as workflowRuntime.specCache. */
  workflowSpecCache?: import("./domain/workflow/workflow-spec-cache.js").WorkflowSpecCache;
  /** The stored workflow specs the spec library lists and reviews (the same store the spec cache reads). */
  workflowSpecs?: import("./domain/workflow/workflow-specs.js").WorkflowSpecs;
  /** workspaces-pocg.9 U9a: the workflow instance and step trail stores (the one pair startup built for the runtime). */
  workflowInstances?: import("./domain/workflow/workflow-instances.js").WorkflowInstances;
  workflowStepTrails?: import("./domain/workflow/workflow-step-trails.js").WorkflowStepTrails;
  missionControlReadLayer?: import("./domain/mission-control/mission-control-read-layer.js").MissionControlReadLayer;
  missionControlWriteContract?: import("./domain/mission-control/mission-control-write-contract.js").MissionControlWriteContract;
  missionControlActionLog?: import("./domain/mission-control/mission-control-action-log.js").MissionControlActionLog;
  missionControlFleetCliCapability?: import("./domain/mission-control/mission-control-fleet-cli-capability.js").MissionControlFleetCliCapability;
  // Slice Story View v0 — slice indexer + per-tab projector. Both
  // optional: when slicesRoot is unset, the routes return a clear
  // "slices_root_not_configured" 503 so the UI can surface a setup hint.
  sliceIndexer?: import("./domain/slices/slice-indexer.js").SliceIndexer;
  /** workspaces-pocg.32.1: the mission documents the missions route reads and completes; the node file system unless given. */
  missionStatusStore?: import("./domain/slices/mission-status.js").MissionStatusStore;
  reviewGatherer?: import("./domain/review/gather.js").ReviewGatherer;
  reviewFiles?: import("./domain/review/review-files.js").ReviewFiles;
  // OPR.0.4.6.02 C3 — the terminal-provider-ride composer (herdr views).
  terminalService?: import("./domain/terminal/terminal-service.js").TerminalService;
  sliceDetailProjector?: import("./domain/slices/slice-detail-projector.js").SliceDetailProjector;
  /** User Settings v0 — daemon-side settings store (env > file > default). */
  settingsStore?: import("./domain/user-settings/settings-store.js").SettingsStore;
  /** Preview Terminal v0 (PL-018) — per-session rate limiter for /preview. */
  previewRateLimiter?: import("./domain/preview/preview-rate-limiter.js").PreviewRateLimiter<{
    content: string;
    lines: number;
    sessionName: SessionName;
    capturedAt: string;
  }>;
  /** UI Enhancement Pack v0 — file allowlist + browser routes (item 3). */
  filesAllowlist?: import("./domain/files/path-safety.js").AllowlistRoot[];
  /** The files context's file system (workspaces-egy6.1 S2a), built once in startup.ts. */
  fileIo: FileIo;
  /** workspaces-lxf5 R5: the instance's credential files, which the file, plugin and skill routes refuse under every root; workspaces-oqgv:
   *  with the user's runtime logins, built at every check. */
  protectedPaths: import("./domain/files/path-safety.js").ProtectedPathsInput;
  /** UI Enhancement Pack v0 — atomic write service (item 4). */
  fileWriteService?: import("./domain/files/file-write-service.js").FileWriteService | null;
  /** UI Enhancement Pack v0 — workspace PROGRESS.md indexer (item 1B). */
  progressIndexer?: import("./domain/progress/progress-indexer.js").ProgressIndexer;
  /** Operator Surface Reconciliation v0 — steering composer (item 1). */
  steeringComposer?: import("./domain/steering/steering-composer.js").SteeringComposer;
  missionControlAuditBrowse?: import("./domain/mission-control/audit-browse.js").MissionControlAuditBrowse;
  /** workspaces-pocg.9.5: the sessions the destination picker offers. Absent: GET /api/mission-control/destinations answers an empty list. */
  missionControlDestinations?: import("./domain/mission-control/destinations.js").MissionControlDestinationSources;
  /** workspaces-pocg.9.5: what a node's last startup saved, for the whoami role orientation. Absent: the role is "unknown", never "no-record". */
  savedStartupContexts?: import("./domain/saved-startup-contexts.js").SavedStartupContexts;
  missionControlNotificationDispatcher?: import("./domain/mission-control/notification-dispatcher.js").MissionControlNotificationDispatcher;
  /** The seat host's core, for the terminal WebSocket. Absent only in tests of the tmux path. */
  hcTerminal?: HcTerminalDeps;
  enableNodeWebSocket?: boolean;
  /** `ui.enabled`: serve the web UI pages and its terminal WebSocket. Off unless true; /api routes are unaffected. */
  webUiEnabled?: boolean;
  /** This machine's own extra names for the /api browser boundary (createDaemon wires the
   *  Tailscale MagicDNS self-name lookup). Absent: loopback, IP literals and OS names only. */
  selfNameDiscovery?: () => Promise<string[]>;
  /** Test hook: one call per /api browser-boundary decision. */
  browserBoundaryObserver?: BrowserBoundaryOptions["onDecision"];
  specReviewService?: SpecReviewService;
  specLibraryService?: SpecLibraryService;
  /**
   * Phase 3a slice 3.3 — plugin discovery service (filesystem-scan over
   * vendored + claude-cache + codex-cache; reads agent.yaml for used-by).
   * Read-only; no SQL. SC-29 #8 verbatim declaration in routes/plugins.ts.
   */
  pluginDiscoveryService?: PluginDiscoveryService;
  /**
   * Slice 28 Checkpoint C-3 — skill-library discovery service.
   * Consolidates workspace + openrig-managed skill sources; resolves
   * shared-skills via daemon install path (independent of operator's
   * OPENRIG_FILES_ALLOWLIST). Read-only; no SQL. SC-29 #11.
   */
  skillLibraryDiscoveryService?: SkillLibraryDiscoveryService;
  /** Workflows in Spec Library v0 — active workflow lens persistence. */
  activeLensStore?: import("./domain/active-lens-store.js").ActiveLensStore;
  /** Rig Context / Composable Context Injection v0 (PL-014) — context_packs library service. */
  contextPackLibrary?: import("./domain/context-packs/context-pack-library-service.js").ContextPackLibraryService;
  /** Fork Primitive + Starter Agent Images v0 (PL-016) — agent_images library service. */
  agentImageLibrary?: import("./domain/agent-images/agent-image-library-service.js").AgentImageLibraryService;
  /** Fork Primitive + Starter Agent Images v0 (PL-016) — snapshot capturer. */
  snapshotCapturer?: import("./domain/agent-images/snapshot-capturer.js").SnapshotCapturer;
  /** PL-016 evidence-guard spec-roots (lazy supplier — recomputed
   *  per scan so newly-installed specs get picked up). */
  agentImageSpecRoots?: () => readonly string[];
  /** Where the agent-image evidence guard reads the spec library; absent, no spec file is read. */
  agentImageSpecLibrary?: import("./domain/agent-images/agent-image-ports.js").SpecLibrarySource;
  /** Where seat recaps are read and published; absent, the seat routes name the recap as unresolved. */
  seatRecapShelf?: import("./domain/context-packs/seat-recap-ports.js").SeatRecapShelf;
  /** The compaction seam's restore-pending markers; absent, no rebuild priming chain is resolved. */
  restorePendingMarkers?: import("./domain/context-packs/seat-recap-ports.js").RestorePendingMarkerSource;
  /** Where project, seat and mission profile sources are read; absent, a profile compose is refused as unavailable. */
  profileSourceShelf?: import("./domain/context-packs/profile-source-ports.js").ProfileSourceShelf;
  /** Where library profile sources are read: over the same ContextPackShelf the library service holds; absent, a profile compose is refused as unavailable. */
  libraryProfileSource?: import("./domain/context-packs/profile-source-ports.js").ProfileSourceShelf;
  whoamiService?: WhoamiService;
  /** W3 single-seat, read-only runtime-policy observer. */
  permissionDriftObserver?: PermissionDriftReader;
  contextUsageStore?: import("./domain/context-usage-store.js").ContextUsageStore;
  /** Per-seat Codex MCP servers: trusted --spec roots (and, in tests, the trust rule's reads). */
  mcpTrust?: import("./domain/seat-lifecycle-service.js").SeatLifecycleDeps["mcpTrust"];
  /** workspaces-j6qm: resolves this host's overlay selector (`host.name` + `self_host_identity`). */
  specHostSelector?: import("./domain/rigspec-host-overlay.js").SpecHostSelectorResolver;
  /** Optional override for the installed kernel specs directory (default: shipped specs/rigs/launch/kernel/). */
  kernelSpecRoot?: string;
  /** The file-system reads of the path trust rule, for the routes that judge an agents-release persona folder; absent, such a ref is refused. */
  pathJudgeIo?: import("./domain/provider/codex/codex-mcp-servers.js").PathJudgeIo;
  /** workspaces-o9o.8: seat leases (rig seat lease), read by a fresh launch's relaunch checks. */
  seatLeases?: import("./adapters/seat-lease-store.js").SeatLeaseStore;
  /** 0.5.10 S04 — one on-demand, read-only health projection shared by consumers. */
  healthProjection?: import("./domain/health/health-detectors.js").HealthProjectionService;
  healthDiagnosis?: HealthDiagnosisService;
  /** workspaces-o9o.11: the host rows of `rig doctor` (a seat-shaped probe shell, runtime paths, spec folders). */
  hostReadiness?: import("./domain/host-readiness.js").HostReadinessService;
  healthPolicy?: HealthPolicyStore;
  healthCheckpoints?: HealthCheckpointSource;
  contextMonitor?: { pollOnce(): Promise<void> };
  /**
   * OPR.0.4.3.14 — Claude compaction enforcer, exposed to routes for the manual
   * compaction trigger (POST /api/compaction/trigger). Constructed once in
   * startup.ts and shared with ContextMonitor (same instance, so manual +
   * auto share one back-half state machine — no second restore path).
   */
  compactionEnforcer?: ClaudeCompactionEnforcer | undefined;
  /**
   * GHOST-STAGE (e/Class-B) — the canonical OccupantInvalidator, constructed once in startup and
   * injected so SeatHandoverService.commit()'s re-key call actually FIRES (dev-driver's fold added
   * the optional call but no concrete impl was wired — the invalidation was dead until this).
   */
  occupantInvalidator?: import("./domain/occupant-invalidator.js").OccupantInvalidator;
  agentActivityStore?: AgentActivityStore;
  /** OF-278: the long-poll behind a seat's AskUserQuestion hook (routes/activity.ts). */
  seatQuestions?: import("./domain/seat-question-policy.js").SeatQuestionService;
  /** Native comms step 3: inbox endpoint registration and marker acks (routes/activity.ts). */
  claudeNativeInbox?: import("./domain/claude-native-inbox.js").ClaudeNativeInbox;
  seatAttentionReconciler?: import("./domain/seat-attention-reconciler.js").SeatAttentionReconciler;
  /** workspaces-pocg.9.3 (R1): the activity routes' questions about a seat's sessions and its rig, and the usage ledgers they post to (built per request, as the
   *  telemetry routes build theirs), so the routes read no raw database handle. Built at the composition root over the rig repository's connection. */
  seatLookup: import("./domain/seat-lookup.js").SeatLookup;
  piUsage: () => import("./domain/provider/pi/pi-usage-ledger.js").PiUsage;
  serviceOrchestrator?: import("./domain/service-orchestrator.js").ServiceOrchestrator;
  composeAdapter?: import("./adapters/compose-services-adapter.js").ComposeServicesAdapter;
  uiDistDir?: string | null;
  /** V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
   *  Tracker exposed via GET /api/kernel/status. Optional because tests
   *  + custom daemon compositions may construct AppDeps without auto-
   *  booting the kernel; the route returns 503 with a clear message
   *  when the tracker isn't wired. */
  kernelBootTracker?: import("./domain/kernel-boot-tracker.js").KernelBootTracker | undefined;
  /** Slice 09 (OPR.0.3.2.9) — operator-context-mode bindings store.
   *  Optional: when absent, the rig-policy routes return 503. */
  rigModeStore?: import("./domain/rig-mode/rig-mode-store.js").RigModeStore;
  operatingPosture?: import("./domain/rig-mode/operating-posture.js").OperatingPostureService;
  /**
   * OPR.0.4.3.21 — daemon event-loop health monitor. Optional: when absent
   * (e.g. direct-construction test harnesses) `/healthz` keeps its exact
   * `{ status: "ok" }` body. Constructed once per daemon in startup.ts and
   * surfaced on the enriched `/healthz` payload as the wedge-detection
   * evidence (loop lag / last-tick age / utilization / healthy verdict).
   */
  eventLoopMonitor?: import("./domain/event-loop-monitor.js").EventLoopMonitor | undefined;
  /** workspaces-bh7w0: records what held the main thread. Present only while daemon.record_blocks is on. */
  eventLoopBlockRecorder?: import("./domain/event-loop-block.js").EventLoopBlockRecorder | undefined;
  /**
   * OPR.0.4.3.21 — request-duration recorder for the expensive topology
   * routes. Optional (same rationale). When present, one timing middleware is
   * registered and the rolling last/max per route is surfaced on `/healthz`.
   */
  routeTimingRecorder?: import("./domain/route-timing-recorder.js").RouteTimingRecorder | undefined;
  /**
   * OPR.0.4.3.04 — OpenRig identity/activity env stamped onto a successor
   * tmux session created by the seat-handover full-cycle composer, mirroring
   * the env NodeLauncher uses at launch. Optional; the three core identity
   * vars are always derived internally by the composer.
   */
  sessionEnv?: Record<string, string | undefined>;
  /** Per-runtime launch env merged over sessionEnv (OMP's provider keys). */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
}

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function resolveDefaultUiDistDir(): string {
  return nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "..", "ui", "dist");
}

export const WEB_UI_OFF_MESSAGE =
  "The OpenRig web UI is off. To turn it on, run `rig config set ui.enabled true`, then ask the operator to restart the daemon (a seat does not restart it).\n";

function safeResolveUiPath(uiDistDir: string, requestPath: string): string | null {
  const relativePath = requestPath.replace(/^\/+/, "") || "index.html";
  const resolvedPath = nodePath.resolve(uiDistDir, relativePath);
  const normalizedRoot = uiDistDir.endsWith(nodePath.sep) ? uiDistDir : `${uiDistDir}${nodePath.sep}`;
  if (resolvedPath !== uiDistDir && !resolvedPath.startsWith(normalizedRoot)) {
    return null;
  }
  return resolvedPath;
}

function fileResponse(filePath: string): Response {
  const ext = nodePath.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const body = fs.readFileSync(filePath);
  return new Response(body, {
    headers: {
      "content-type": contentType,
    },
  });
}

function isUiAssetRequestPath(requestPath: string): boolean {
  const relativePath = requestPath.replace(/^\/+/, "");
  return relativePath.startsWith("assets/")
    || relativePath === "favicon.ico"
    || relativePath === "robots.txt"
    || relativePath === "manifest.webmanifest";
}

/**
 * What createApp and createAppWithWebSocket read (OF-134). The lifecycle store and boot epoch are AppDeps for
 * index.ts (heartbeat, clean stop); the routes never read the store and read the epoch as optional
 * (`/api/telemetry`, `deps.daemonBootEpoch ?? null`), so an app built without them is typed as it behaves.
 */
export type CreateAppDeps = Omit<AppDeps, "daemonLifecycleStore" | "daemonBootEpoch" | "rigRepo"> & { daemonBootEpoch?: BootEpoch; composedRigRepo: ComposedRigRepository };

export function createApp(deps: CreateAppDeps): Hono {
  // verify-sec2 F3, F4: the base's transport routes built their own message store over THE OUTBOX'S database, so a deps with an outbox and no
  // seatMessages still answered, on whichever connection that outbox had (createApp accepts a split composition, so it is reachable). Keep
  // that answer exactly: with no lane given, the lane is a store over the outbox's own connection. No outbox, no lane: the routes fail closed
  // (503) as they did. The composition root may read the handler's handle; a route never does (outbox-ports-census.test census).
  const seatMessages: SeatMessages | undefined = deps.seatMessages
    ?? (deps.outboxHandler instanceof OutboxHandler ? new MessageStore(deps.outboxHandler.db) : undefined);
  // The preview continuity reader is built on the rig repository's connection, taken from the event bus that the first check below
  // holds to it (workspaces-yn3o.1: server.ts reads no handle off the repository; a mismatch still refuses before any route is built).
  const rigDb = sqliteDbForEventLog(deps.eventBus.eventLog);
  if (!rigDb) {
    throw new Error("createApp: eventBus must be backed by a SqliteRigEventLog");
  }
  const continuityStates = new SqliteContinuityStates(rigDb);
  // The seat routes' native permission store, on the rig database the seat status read used before it was handed in (workspaces-pocg.15.4).
  const nativePermissions = new NativePermissionStore(new SqliteNativePermissionRecords(rigDb));
  // The seat routes' launch-observation store, on the rig database the seat status read built it on before it was handed in (workspaces-yn3o.1).
  const launchObservations = new SqliteAppliedLaunchObservations(rigDb);
  // The bundle routes' live topology, on the rig database the route built it on before it was handed in (workspaces-yn3o.1).
  const liveRigTopology = new SqliteLiveRigTopology(rigDb, deps.composedRigRepo.repository);
  const podRepo = new SqlitePodRepository(rigDb);
  if (deps.pendingRenewalRunner && (!deps.pendingRenewals || !deps.pendingRenewalRunner.servesStore(deps.pendingRenewals))) {
    throw new Error("createApp: pendingRenewalRunner must use the pendingRenewals store");
  }
  // The timer uses the same service composition as the route, but its final-check callback never crosses HTTP.
  const internalHandoverContext = {
    get: (key: string): unknown => {
      const vars: Record<string, unknown> = { ...deps, rigRepo: deps.composedRigRepo.repository, seatStatusService, restoreOrchestrator: deps.restoreOrchestrator.orchestrator, nativePermissions, launchObservations, startupReadPorts: deps.restoreOrchestrator.orchestrator.startupStore };
      return vars[key];
    },
  };
  deps.pendingRenewalRunner?.bind({
    hold: async (row) => {
      const judged = await seatLifecycleService(internalHandoverContext).judgeReplacement({ seatRef: row.seat, despite: [] });
      return renewalRelaunchHold(judged?.checks);
    },
    handover: async (row, beforeCutover) => {
      if (!deps.tmuxAdapter.deliveryGuard) return { ok: false, deferred: true, message: "The lifecycle guard is unavailable." };
      let deferred = false;
      const result = await seatHandoverService(internalHandoverContext).handover({ seatRef: row.seat, source: row.source, reason: row.reason, operator: row.requestedBy }, async () => {
        const allowed = await beforeCutover();
        deferred = !allowed;
        return allowed;
      });
      return renewalHandoverOutcome(result, deferred);
    },
  });
  // Hard runtime invariant: all domain services must share the same db handle.
  if (deps.pendingRenewals && !deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.pendingRenewals))) {
    throw new Error("createApp: pendingRenewals must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionForEventBus(deps.eventBus))) {
    throw new Error("createApp: rigRepo and eventBus must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.sessionRegistry.sessionRecords))) {
    throw new Error("createApp: rigRepo and sessionRegistry must share the same db handle");
  }
  if (deps.queueRepo !== undefined && !deps.queueRepo.isConnectionSharedBy(deps.attentionBoard)) {
    throw new Error("createApp: attentionBoard and queueRepo must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.snapshotRepo))) {
    throw new Error("createApp: snapshotRepo must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.snapshotCapture.captureStore))) {
    throw new Error("createApp: snapshotCapture must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(deps.restoreOrchestrator)) {
    throw new Error("createApp: restoreOrchestrator must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(deps.rigSpecExporter)) {
    throw new Error("createApp: rigSpecExporter must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(deps.rigSpecPreflight)) {
    throw new Error("createApp: rigSpecPreflight must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(deps.rigInstantiator)) {
    throw new Error("createApp: rigInstantiator must share the same db handle");
  }
  if (!deps.rigInstantiator.isConnectionSharedBy(sqliteConnectionOf(deps.packageRepo))) {
    throw new Error("createApp: packageRepo must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.installRepo))) {
    throw new Error("createApp: installRepo must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.bootstrapRepo.bootstrapRecords))) {
    throw new Error("createApp: bootstrapRepo must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.discoveryRepo))) {
    throw new Error("createApp: discoveryRepo must share the same db handle");
  }
  // workspaces-pocg.9 U12a-2 (verify-screen2): the rig routes write through rigRecords and broadcast through eventBus; a rigRecords on another
  // connection would commit one database and tell subscribers of another. Optional, as in createApp's other partial compositions: absent stays absent.
  if (deps.rigRecords !== undefined && !deps.composedRigRepo.connection.isConnectionSharedBy(deps.rigRecords)) {
    throw new Error("createApp: rigRecords must share the same db handle");
  }
  // workspaces-pocg.9.2: the seat routes match a guard row to an outbox row (held-messages, retire-held-message, status heldCount), so a guard and an outbox
  // on different connections would answer "none held" and "no such message" over rows that exist (measured, U13a D2: held 0, retire 404 against 200). Asked of
  // the guard's port, not read off a handle, so server.ts holds no new raw-db site. Optional like the other partial compositions: either one absent stays absent.
  // Not covered, by construction: a guard attached to the adapter AFTER createApp returns (the check runs here, once), and a seatRoutes mounted on a Hono
  // without createApp (several tests do; they never reach this check).
  const deliveryGuard = deps.tmuxAdapter.deliveryGuard;
  if (deliveryGuard !== undefined && deps.outboxHandler !== undefined && !sqliteConnectionOf(deliveryGuard.guardStorage).isConnectionSharedBy(sqliteConnectionOf(deps.outboxHandler))) {
    throw new Error("createApp: deliveryGuard and outboxHandler must share the same db handle");
  }
  // workspaces-pocg.9.12 (verify-sec review of pocg.9.2): SessionTransport.attempt builds its own OutboxHandler over its own connection, so a transport and the
  // route outbox on different connections commit a message in one database and look for it in the other (red row at base: create-app-transport-outbox-connection.test.ts, "a transport on one connection and an outbox on another is refused"). Asked of the transport's
  // port, not read off a handle. Optional like the guard check above: either one absent stays absent; a transport swapped in after createApp returns is not covered.
  if (deps.sessionTransport !== undefined && deps.outboxHandler !== undefined && !sqliteConnectionOf(deps.sessionTransport.outbox).isConnectionSharedBy(sqliteConnectionOf(deps.outboxHandler))) {
    throw new Error("createApp: sessionTransport and outboxHandler must share the same db handle");
  }
  // workspaces-pocg.9.11: the transport and seat routes join one message across these ports (cancel-message finds the row through the outbox and closes it
  // through the lane; the queued list reads the lane's open rows for the seat the send routes write), and all three are outbox_entries. A lane on another
  // connection read a live message as gone (red rows at base: create-app-message-lane-outbox-connection.test.ts, 409 "not open" and an empty queued list).
  // Asked of the ports, not read off a handle. Only a lane given in deps: the fallback above is built over the outbox's own connection. Either side absent stays absent.
  if (deps.seatMessages !== undefined && deps.outboxHandler !== undefined && !sqliteConnectionOf(deps.outboxHandler).isConnectionSharedBy(sqliteConnectionOf(deps.seatMessages))) {
    throw new Error("createApp: seatMessages and outboxHandler must share the same db handle");
  }
  if (deps.queuedMessages !== undefined && deps.outboxHandler !== undefined &&
      !sqliteConnectionOf(deps.outboxHandler).isConnectionSharedBy(sqliteConnectionOf(deps.queuedMessages))) {
    throw new Error("createApp: queuedMessages and outboxHandler must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.sessionReconciler.reconcilerStorage))) {
    throw new Error("createApp: sessionReconciler must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.psProjectionService.projectionFacts))) {
    throw new Error("createApp: psProjectionService must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(deps.teardownOrchestrator.teardownStorage))) {
    throw new Error("createApp: teardownOrchestrator must share the same db handle");
  }
  if (!deps.composedRigRepo.connection.isConnectionSharedBy(deps.podInstantiator)) {
    throw new Error("createApp: podInstantiator must share the same db handle");
  }

  const specHostSelector = deps.specHostSelector ?? (() => {
    const rawHostName = deps.settingsStore?.resolveOne("host.name").value;
    return {
      hostName: typeof rawHostName === "string" ? rawHostName : null,
      selfHostId: getSelfHostId(),
    };
  });
  const seatStatusService = composeSeatStatusService(deps.composedRigRepo, {
    eventLog: deps.eventBus.eventLog,
    inventory: deps.seatInventory,
    nativePermissions,
    launchObservations,
    livePersonaSkills: {
      expectedSkills: deps.podInstantiator,
      skillsFolder: deps.runtimeSkillsFolder ?? nodeRuntimeSkillsFolder,
      clock: deps.seatSkillsClock ?? systemClock,
    },
  });
  const rigSpecSourceService = deps.mcpTrust ? composeRigSpecSourceService(deps.composedRigRepo, {
    rigRecords: deps.rigRecords,
    eventBus: deps.eventBus,
    trust: specSourceTrustOf(nodeSpecSourceFiles, deps.mcpTrust, resolveSharedDocsRigsRoot),
    specHostSelector,
  }) : undefined;
  // Defer composing `OperatorResumeTokenService` until the resume-token write route
  // actually runs so split-`sessionRecords` compositions serving unrelated read routes
  // still start while any resume-token write fails closed on handle mismatch.
  let operatorResumeTokenService: OperatorResumeTokenService | undefined;
  const resolveOperatorResumeTokenService = (): OperatorResumeTokenService => {
    operatorResumeTokenService ??= composeOperatorResumeTokenService(deps.composedRigRepo, {
      sessionRecords: deps.sessionRecords,
      eventBus: deps.eventBus,
    });
    return operatorResumeTokenService;
  };

  const app = new Hono();
  // First, so it is outside every other middleware and route: no answer carries a message's native nonce (middleware/native-nonce-redaction.ts).
  installNativeNonceRedaction(app);
  if (deps.requestPhaseObserver) app.use("*", requestPhaseMiddleware(deps.requestPhaseObserver));
  // A malformed request body is a 400, not the default 500.
  app.use("*", trackJsonBodyParseErrors);
  app.onError(jsonBodyErrorHandler);
  // Outside every route and every route-level catch-all: a write that waited out SQLite's busy_timeout answers one named, retryable 503.
  app.use("*", upgradeBusyToRetryable);
  const permissionDriftObserver = deps.permissionDriftObserver
    ?? new PermissionDriftObserver({ facts: new SqlitePermissionDriftFacts(rigDb), fs: createNodePermissionDriftFs({ env: process.env }), clock: systemClock });

  // Inject dependencies into context for all routes
  app.use("*", async (c, next) => {
    c.set("rigRepo", deps.composedRigRepo.repository);
    c.set("composedRigRepo", deps.composedRigRepo);
    c.set("seatStatusService", seatStatusService);
    c.set("rigSpecSourceService", rigSpecSourceService);
    c.set("resolveOperatorResumeTokenService", resolveOperatorResumeTokenService);
    c.set("hostEnvironment", deps.hostEnvironment);
    c.set("listProcesses", deps.listProcesses);
    c.set("resolveHomeDirByPid", deps.resolveHomeDirByPid);
    c.set("generationCensus", deps.generationCensus);
    c.set("generationThreadIds", deps.generationThreadIds);
    c.set("authProbe", deps.authProbe);
    c.set("continuityStates", continuityStates);
    c.set("nativePermissions", nativePermissions);
    c.set("launchObservations", launchObservations);
    c.set("liveRigTopology", liveRigTopology);
    c.set("podRepo", podRepo);
    c.set("startupReadPorts", deps.restoreOrchestrator.orchestrator.startupStore);
    c.set("sessionRegistry", deps.sessionRegistry);
    c.set("sessionRecords", deps.sessionRecords);
    c.set("launchGenerations", deps.launchGenerations);
    c.set("seatCredentials", deps.seatCredentials ?? null);
    c.set("eventBus", deps.eventBus);
    c.set("rigRecords", deps.rigRecords);
    c.set("archivedRigReconciler", deps.archivedRigReconciler);
    c.set("rigEdges", deps.rigEdges);
    c.set("nodeLauncher", deps.nodeLauncher);
    c.set("startupOrchestrator", deps.startupOrchestrator);
    c.set("tmuxAdapter", deps.tmuxAdapter);
    c.set("tmuxOptionDefaults", deps.tmuxOptionDefaults);
    c.set("codexConfigWritePolicy", deps.codexConfigWritePolicy);
    c.set("sessionEnv", deps.sessionEnv);
    c.set("runtimeSessionEnv", deps.runtimeSessionEnv);
    // S10 — the in-daemon gateway subsystem handle (health surface + dispatch seam).
    c.set("gatewaySubsystem", deps.gatewaySubsystem);
    c.set("seatInventory", deps.seatInventory);
    c.set("attentionBoard", deps.attentionBoard);
    c.set("seatWriter", deps.seatWriter);
    c.set("snapshotCapture", deps.snapshotCapture);
    c.set("snapshotRepo", deps.snapshotRepo);
    c.set("providerService", deps.providerService);
    c.set("restoreOrchestrator", deps.restoreOrchestrator.orchestrator);
    c.set("resumeMetadataRefresher", deps.resumeMetadataRefresher);
    c.set("rigSpecExporter", deps.rigSpecExporter.service);
    c.set("rigSpecPreflight", deps.rigSpecPreflight.service);
    c.set("rigInstantiator", deps.rigInstantiator);
    c.set("packageRepo", deps.packageRepo);
    c.set("installRepo", deps.installRepo);
    c.set("installEngine", deps.installEngine);
    c.set("packageInstallService", deps.packageInstallService);
    c.set("bootstrapOrchestrator", deps.bootstrapOrchestrator);
    c.set("bootstrapRepo", deps.bootstrapRepo);
    c.set("discoveryRepo", deps.discoveryRepo);
    c.set("sessionReconciler", deps.sessionReconciler);
    c.set("rigExpansionService", deps.rigExpansionService);
    c.set("rigLifecycleService", deps.rigLifecycleService);
    c.set("simulatorLifecycle", deps.simulatorLifecycle);
    c.set("psProjectionService", deps.psProjectionService);
    c.set("upRouter", deps.upRouter);
    c.set("teardownOrchestrator", deps.teardownOrchestrator);
    c.set("podInstantiator", deps.podInstantiator);
    c.set("podBundleSourceResolver", deps.podBundleSourceResolver);
    c.set("bundleIo", deps.bundleIo);
    c.set("runtimeAdapters", deps.runtimeAdapters ?? {});
    c.set("transcriptStore", deps.transcriptStore);
    c.set("sessionTransport", deps.sessionTransport);
    c.set("askService", deps.askService);
    c.set("wakeResolveService", deps.wakeResolveService);
    c.set("chatRepo", deps.chatRepo);
    c.set("streamStore", deps.streamStore);
    c.set("classifierOccupants", deps.classifierOccupants);
    c.set("queueRepo", deps.queueRepo);
    c.set("edgGraphStore", deps.edgGraphStore);
    c.set("edgContinuationService", deps.edgContinuationService);
    c.set("inboxHandler", deps.inboxHandler);
    c.set("outboxHandler", deps.outboxHandler);
    c.set("seatMessages", seatMessages);
    c.set("queuedMessages", deps.queuedMessages);
    c.set("acceptSettingWatch", deps.acceptSettingWatch);
    c.set("seatRepresentation", deps.seatRepresentation);
    c.set("seatAdmission", deps.seatAdmission);
    c.set("seatPlacement", deps.seatPlacement);
    c.set("seatLoginHomes", deps.seatLoginHomes);
    c.set("shadowCapture", deps.shadowCapture);
    c.set("shadowCaptureError", deps.shadowCaptureError);
    c.set("projectClassifier", deps.projectClassifier);
    c.set("classifierLeaseManager", deps.classifierLeaseManager);
    c.set("classificationAttemptLedger", deps.classificationAttemptLedger);
    c.set("viewProjector", deps.viewProjector);
    c.set("watchdogJobsRepo", deps.watchdogJobsRepo);
    c.set("watchdogHistoryLog", deps.watchdogHistoryLog);
    c.set("watchdogPolicyEngine", deps.watchdogPolicyEngine);
    c.set("watchdogScheduler", deps.watchdogScheduler);
    c.set("workflowRuntime", deps.workflowRuntime);
    c.set("workflowBuiltinSpecsDir", deps.workflowBuiltinSpecsDir);
    c.set("workflowsFolderDir", deps.workflowsFolderDir);
    c.set("workflowSpecCache", deps.workflowSpecCache);
    c.set("workflowSpecs", deps.workflowSpecs);
    c.set("workflowInstances", deps.workflowInstances);
    c.set("workflowStepTrails", deps.workflowStepTrails);
    c.set("missionControlReadLayer", deps.missionControlReadLayer);
    c.set("missionControlWriteContract", deps.missionControlWriteContract);
    c.set("missionControlActionLog", deps.missionControlActionLog);
    c.set("missionControlFleetCliCapability", deps.missionControlFleetCliCapability);
    c.set("sliceIndexer", deps.sliceIndexer);
    c.set("missionStatusStore", deps.missionStatusStore ?? nodeMissionStatusStore);
    c.set("proofSourceWatch", deps.proofSourceWatch);
    c.set("sliceDetailProjector", deps.sliceDetailProjector);
    c.set("reviewGatherer", deps.reviewGatherer);
    c.set("terminalService", deps.terminalService);
    c.set("filesAllowlist", deps.filesAllowlist);
    c.set("fileIo", deps.fileIo);
    c.set("protectedPaths", deps.protectedPaths);
    c.set("settingsStore", deps.settingsStore);
    c.set("previewRateLimiter", deps.previewRateLimiter);
    c.set("fileWriteService", deps.fileWriteService);
    c.set("progressIndexer", deps.progressIndexer);
    c.set("steeringComposer", deps.steeringComposer);
    c.set("missionControlAuditBrowse", deps.missionControlAuditBrowse);
    c.set("missionControlDestinations", deps.missionControlDestinations);
    c.set("savedStartupContexts", deps.savedStartupContexts);
    c.set("missionControlNotificationDispatcher", deps.missionControlNotificationDispatcher);
    c.set("specReviewService", deps.specReviewService);
    c.set("specLibraryService", deps.specLibraryService);
    c.set("pluginDiscoveryService", deps.pluginDiscoveryService);
    c.set("skillLibraryDiscoveryService", deps.skillLibraryDiscoveryService);
    c.set("activeLensStore", deps.activeLensStore);
    c.set("contextPackLibrary", deps.contextPackLibrary);
    c.set("agentImageLibrary", deps.agentImageLibrary);
    c.set("snapshotCapturer", deps.snapshotCapturer);
    c.set("whoamiService", deps.whoamiService);
    c.set("permissionDriftObserver", permissionDriftObserver);
    c.set("contextUsageStore", deps.contextUsageStore);
    c.set("seatRecapShelf", deps.seatRecapShelf);
    c.set("restorePendingMarkers", deps.restorePendingMarkers);
    c.set("profileSourceShelf", deps.profileSourceShelf);
    c.set("libraryProfileSource", deps.libraryProfileSource);
    c.set("mcpTrust", deps.mcpTrust);
    c.set("specHostSelector", specHostSelector);
    c.set("kernelSpecRoot", deps.kernelSpecRoot);
    c.set("pathJudgeIo", deps.pathJudgeIo);
    c.set("seatLeases", deps.seatLeases);
    c.set("healthProjection", deps.healthProjection);
    c.set("healthDiagnosis", deps.healthDiagnosis);
    c.set("hostReadiness", deps.hostReadiness);
    c.set("healthPolicy", deps.healthPolicy);
    c.set("healthCheckpoints", deps.healthCheckpoints);
    c.set("contextMonitor", deps.contextMonitor);
    c.set("compactionEnforcer", deps.compactionEnforcer);
    c.set("seatHandoverPersistence", deps.seatHandoverPersistence);
    c.set("pendingRenewals", deps.pendingRenewals);
    c.set("seatLifecycleStore", deps.seatLifecycleStore);
    c.set("daemonStartedAt", deps.daemonStartedAt);
    c.set("occupantInvalidator", deps.occupantInvalidator);
    c.set("agentActivityStore", deps.agentActivityStore);
    c.set("seatQuestions", deps.seatQuestions);
    c.set("claudeNativeInbox", deps.claudeNativeInbox);
    c.set("seatAttentionReconciler", deps.seatAttentionReconciler);
    // Slice 15 — wire seatActivityService into request context so the
    // /api/rigs/:id/nodes route can enrich entries with terminalActive +
    // hasAssignedWork via attachTerminalActivityAndWork.
    c.set("seatActivityService", deps.seatActivityService);
    c.set("seatStructuralActivityService", deps.seatStructuralActivityService);
    c.set("seatTerminalStatus", deps.seatTerminalStatus);
    c.set("codexOpenCalls", deps.codexOpenCalls);
    c.set("seatLookup", deps.seatLookup);
    c.set("piUsage", deps.piUsage);
    c.set("serviceOrchestrator", deps.serviceOrchestrator);
    c.set("composeAdapter", deps.composeAdapter);
    c.set("kernelBootTracker", deps.kernelBootTracker);
    c.set("rigModeStore", deps.rigModeStore);
    c.set("operatingPosture", deps.operatingPosture);
    // workspaces-8en0: what the request's seat credential says (the seat it acts for, or why none), resolved once, for the identity helpers
    // (routes/require-sender-identity.ts). A presented credential without a resolver is unknown, never absent.
    c.set("seatCredentialEnforce", deps.seatCredentialEnforce ?? new Set());
    const presentedSeatCredential = c.req.header(SEAT_CREDENTIAL_HEADER);
    c.set("seatCredentialAnswer", deps.seatCredentials ? deps.seatCredentials.resolve(presentedSeatCredential) : { kind: presentedSeatCredential?.trim() ? "unknown" : "absent" });
    await next();
  });

  // OPR.0.4.3.21 — ONE request-duration middleware for the expensive topology
  // routes (rigs summary/graph, nodes, ps). Registered only when a recorder is
  // wired (production); the internal expensiveRouteLabel gate makes it a no-op
  // for every other path, so cheap routes pay nothing.
  if (deps.routeTimingRecorder) {
    app.use("*", createRouteTimingMiddleware(deps.routeTimingRecorder));
  }

  // The request-timing observer, wired via the exported seam (createSlowOpRequestMiddleware) so the
  // middleware contract is unit-tested hermetically and this line is the pinned enable path. Registered
  // only when a recorder is wired (production); measurement-only + isolated (a throw never becomes a 500).
  if (deps.slowOpRecorder?.recordRequest) {
    app.use("*", createSlowOpRequestMiddleware(deps.slowOpRecorder, nodeMonotonicClock));
  }

  // Browser boundary: target name and browser Origin, checked once per /api request
  // (WebSocket upgrades included), before the remote read-through and every route.
  app.use("/api/*", browserBoundary({
    webUiEnabled: deps.webUiEnabled === true,
    allowedOrigins: process.env["OPENRIG_ALLOWED_ORIGINS"],
    allowedHosts: process.env["OPENRIG_ALLOWED_HOSTS"],
    discoverSelfNames: deps.selfNameDiscovery,
    onDecision: deps.browserBoundaryObserver,
    clock: nodeMonotonicClock,
  }));

  // OPR.0.4.6.MH2 FR-2/FR-7 — the single-host READ-THROUGH edge (the read
  // twin of the mission-control remote-forward). Consumes a `?host=<id>`
  // envelope on allowlisted GET reads; refuses non-GET / non-allowlisted
  // requests carrying a remote envelope with a structured MH-3-boundary
  // error, never forwarding them. Absent/local host param falls through to
  // the existing handlers untouched (the FR-2 zero-regression negative).
  // workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token"): the one trust decision, for every path
  // (the API, /healthz and the web UI's files alike), before read-through and every route. A request from this host, another tailnet host
  // or in-process goes on; anything else, a proxy-marked request included, is refused. It reads the socket only, never a forwarded header.
  app.use("*", peerTrustGateMiddleware());
  app.use("/api/*", hostReadThrough(nodeCredentialFileReader, contextRemoteDaemonClient));

  app.get("/healthz", (c) => {
    // OPR.0.4.3.21 — enrich the health surface with event-loop wedge evidence
    // when the monitor is wired. Absent monitor keeps the exact legacy body so
    // existing probes / tests that assert `{ status: "ok" }` are unchanged.
    // OPR.0.4.4.11 FR-7 — a STAMPED build additionally carries
    // {semver, commit, dirty, builtAt}; dev runs add NOTHING (stampFields is
    // {} without a stamp — no invented identity, legacy bodies preserved).
    const stamp = stampFields();
    // 51-09 increment 3 (arch ruling 2e1b737f; local always-suffix rendering since
    // superseded by the 2026-08-27 root invariant) — expose the daemon's boot-reconciled
    // self-host id so the CLI edge can detect cross-host targets, self-resolve a
    // self-suffixed reply hint, and construct the origin triple at the FORWARDING
    // boundary (ONE identity source). ADDITIVE
    // on the FR-7 stamp precedent: ABSENT before the boot reconcile (getSelfHostId
    // is null → {} → no invented identity, legacy bodies byte-preserved). NEVER
    // ownName/host.name (display-only, DP4 — the conflation this slice kills).
    const self = getSelfHostId();
    // Slice 14 §2c — legibility BEFORE the cross-machine failure. A host running a generated id is
    // in a materially different state from one running its registered name (remote callers cannot
    // resolve it), and until now nothing said which state you were in until a message failed.
    const selfHost = self
      ? {
          selfHostId: self,
          selfHostIdSource: getSelfHostIdSource(),
        }
      : {};
    const monitor = deps.eventLoopMonitor;
    const slowOperations = deps.slowOpRecorder?.snapshot
      ? { slowOperations: deps.slowOpRecorder.snapshot() }
      : {};
    // S20 — bind provenance on the health surface (ADDITIVE; absent = legacy body):
    // adoption gates derive the REQUIRED listener set from this and then prove each
    // host by probing it — binding evidence, never config echo.
    const currentBind = deps.bindStatus?.() ?? deps.bindPlan;
    const bind = currentBind ? { bind: currentBind } : {};
    // S02 — quiet is cheap but observable: the standing stuck sweep's heartbeat rides
    // healthz (ADDITIVE; absent = legacy body), so a clean sweep needs no row and a
    // failing sweep is loud without one.
    const sqliteBusy = deps.sqliteBusyCounter ? { sqliteBusy: deps.sqliteBusyCounter.snapshot() } : {};
    const stuckSweep = deps.stuckSweepStatus ? { stuckSweep: deps.stuckSweepStatus.snapshot() } : {};
    // S01 — the wake ladder's heartbeat is half of the operator rung's honest delivery
    // floor (escalation view + daemon-health); same additive contract.
    const wakeLadder = deps.wakeLadderStatus ? { wakeLadder: deps.wakeLadderStatus.snapshot() } : {};
    // S4h: this daemon takes `/api/messages/accept` and its pump runs. Absent: an older build, or the pump is off (ADDITIVE; absent = legacy body).
    const messaging = deps.sessionTransport?.messageHandOff ? { messaging: MESSAGING_CAPABILITY } : {};
    // workspaces-d3a7: applied database schema version via the persistence port (ADDITIVE; absent = legacy body).
    const schema = deps.schemaVersion ? { schema: deps.schemaVersion.readAppliedSchema() } : {};
    if (!monitor) {
      return c.json({ status: "ok", pid: process.pid, ...stamp, ...selfHost, ...slowOperations, ...bind, ...stuckSweep, ...wakeLadder, ...messaging, ...sqliteBusy, ...schema });
    }
    const eventLoop = monitor.snapshot();
    return c.json({
      status: "ok",
      pid: process.pid,
      ...stamp,
      ...selfHost,
      eventLoop,
      routeTimings: deps.routeTimingRecorder?.snapshot() ?? {},
      ...slowOperations,
      ...bind,
      ...stuckSweep,
      ...wakeLadder,
      ...messaging,
      ...sqliteBusy,
      ...schema,
    });
  });

  app.route("/api/rigs", rigsRoutes);
  app.route("/api/rigs/:rigId/sessions", sessionsRoutes);
  app.route("/api/rigs/:rigId/nodes", nodesRoutes);
  app.route("/api/rigs/:rigId/spec-source", rigSpecSourceRoutes());
  app.route("/api/sessions", sessionAdminRoutes);
  app.route("/api/adapters", adaptersRoutes);
  app.route("/api/events", eventsRoute);
  app.route("/api/rigs/:rigId/snapshots", snapshotsRoutes);
  app.route("/api/rigs/:rigId/restore", restoreRoutes);
  app.route("/api/crash-cart", crashCartRoutes);
  app.route("/api/rigs/import", rigspecImportRoutes);
  app.get("/api/rigs/:rigId/spec", handleExportYaml);
  app.get("/api/rigs/:rigId/spec.json", handleExportJson);
  app.route("/api/packages", packagesRoutes);
  app.route("/api/agents", agentsRoutes);
  app.route("/api/bootstrap", bootstrapRoutes);
  app.route("/api/bundles", bundleRoutes);
  app.route("/api/ps", psRoutes);
  app.route("/api/up", upRoutes);
  app.route("/api/info", infoRoutes());
  app.route("/api/down", downRoutes);
  app.route("/api/kernel", kernelStatusRoutes);
  app.route("/api/startup", startupRoutes);
  app.route("/api/transcripts", transcriptRoutes(new SqliteTranscriptSessions(rigDb, deps.composedRigRepo.repository)));
  const hosts = deps.hostDirectory ?? new RegistryHostDirectory();
  app.route("/api/transport", transportRoutes({ hosts }));
  app.route("/api/messages", messageRoutes({ far: deps.farDaemons, hosts }));
  // OPR.0.4.3.14 — manual compaction trigger (it drives a send into the target seat).
  app.route("/api/compaction", compactionRoutes({ sessions: new SqliteManualCompactionSessions(rigDb, deps.sessionRecords) }));
  // The terminal WebSocket only serves the web UI, so it exists only while the web UI is on.
  if (deps.enableNodeWebSocket && deps.webUiEnabled === true) {
    // workspaces-o9o.125: @hono/node-server 2's own upgradeWebSocket; each listener gets its serve() options from listenerOptions:
    // its own WebSocketServer, and a server on which the boundary decides an upgrade the adapter cannot carry.
    listenerOptionsBox.last = () => newNodeListenerOptions(app.fetch);
    registerTerminalWs(app, upgradeWebSocket, { ...(deps.hcTerminal ? { hc: deps.hcTerminal } : {}) });
  }
  app.route("/api/activity", activityRoutes);
  app.route("/api/ask", askRoutes);
  app.route("/api/wake-resolve", wakeResolveRoutes);
  app.route("/api/specs/review", specReviewRoutes());
  app.route("/api/specs/library", specLibraryRoutes());
  app.route("/api/plugins", pluginsRoutes());
  // Slice 28 C-3 — skill-library + per-skill file endpoints (SC-29 #11).
  app.route("/api/skills", skillsRoutes());
  app.route("/api/config", configRoutes({ persistence: deps.gatewayPersistence }));
  app.route("/api/context-packs", contextPacksRoutes());
  app.route("/api/agent-images", agentImagesRoutes({
    forkSources: new SqliteForkSources(rigDb, deps.sessionRecords),
    specRoots: deps.agentImageSpecRoots ?? (() => []),
    specLibrary: deps.agentImageSpecLibrary ?? { yamlFiles: () => [] },
    // workspaces-gy8r: the rig a --keep-image fork admits its seat in, resolved as the add_member converge resolves it, with its seats
    // (workspaces-0zo6: whether a fork that failed after its capture created its seat).
    targetRig: (rigId) => {
      const rig = deps.composedRigRepo.repository.getRig(mintRigId(rigId));
      return rig ? { name: rig.rig.name, seats: new Set<string>(rig.nodes.map((node) => node.logicalId)) } : null;
    },
  }));
  // GC must use this daemon's complete seat inventory; absence or failure is never an empty inventory. workspaces-06u5: no token guards
  // it; the peer-trust gate refuses an outside peer every request, and this host and the tailnet read it like any other route.
  app.get("/api/worktree/seat-inventory", (c) => {
    if (!deps.worktreeSweep) return c.json({ error: "seat inventory unavailable" }, 503);
    try {
      const inventory = deps.worktreeSweep.existingSeatInventory();
      // workspaces-re00: certify the calling seat when it presents OPENRIG_SEAT_CREDENTIAL so `rig worktree gc --self`
      // fails closed on mismatched env or revoked/invalid credentials; omitted when no credential was presented.
      const cred = c.get("seatCredentialAnswer");
      const caller = cred.kind === "seat"
        ? { verified: true as const, session: cred.sessionName, nodeId: cred.seat }
        : cred.kind !== "absent"
          ? { verified: false as const, reason: cred.kind }
          : undefined;
      return c.json(caller ? { ...inventory, caller } : inventory);
    }
    catch { return c.json({ error: "seat inventory unavailable" }, 503); }
  });
  // workspaces-9rjou: the peer proof a seat's CLI asks for before it sends its seat credential (routes/peer-proof.ts).
  app.route(PEER_PROOF_PATH, peerProofRoutes());
  app.route("/api/whoami", whoamiRoutes());
  // Slice-04 OPR.0.5.0.4: registered so the endpoints exist and 503 honestly; the providerService
  // is not set in context until the collection/service seam (C) wires it (until then -> 503).
  app.route("/api/provider", providerRoutes());
  app.route("/api/seat", seatRoutes);
  app.route("/api/rigs/:rigId/chat", chatRoutes());
  app.route("/api/stream", streamRoutes());
  app.route("/api/queue", queueRoutes());
  app.route("/api/workspace", workspaceRoutes());
  app.route("/api/projects", projectsRoutes());
  app.route("/api/views", viewsRoutes());
  app.route("/api/watchdog", watchdogRoutes(deps.watchdogSeatTranscripts ? { seatTranscripts: deps.watchdogSeatTranscripts, sessionRecords: deps.sessionRecords } : undefined));
  app.route("/api/workflow", workflowRoutes());
  app.route(
    "/api/mission-control",
    missionControlRoutes(),
  );
  // OPR.0.4.6.MH1 FR-5 — THE narrow named host route family (arch P1: add only; pairing deleted, workspaces-06u5 D4).
  app.route(HOSTS_MOUNT, hostsRoutes());
  // Slice Story View v0 — slice indexer + per-tab payload routes.
  app.route("/api/slices", slicesRoutes());
  // Living Notes Packet 2 (OPR.0.4.4.20) — composed-review read contract.
  app.route("/api/review", reviewRoutes(deps.reviewFiles, nodeMonotonicClock));
  // OPR.0.4.6.02 C3 — the canonical non-rig-scoped terminal composer + the
  // rig-scoped thin alias (composes view=rig:<rigId>, delegates to the same
  // TerminalService; arch R1 / guard b1).
  app.route("/api/terminal", terminalRoutes());
  app.route("/api/rigs/:rigId/terminal", rigTerminalRoutes);
  // V0.3.1 slice 12 walk-item 1 — mission scope data layer
  // (aggregated mission metadata + slices filter; pairs with
  // useScopeMarkdown for README / PROGRESS content via /api/files/read).
  app.route("/api/missions", missionsRoutes());
  // UI Enhancement Pack v0 — files (item 3 + item 4) + progress (item 1B) routes.
  app.route("/api/files", filesRoutes());
  app.route("/api/progress", progressRoutes());
  app.route("/api/scope/audit", scopeAuditRoutes());
  // SCOPES VIEW (d64d2f5c): the store-direct TUI read.
  app.route("/api/scopes", scopesRoutes());
  // 51-08 A3 — usage series + top-N burn over usage_samples (one projection, CLI+HTTP).
  app.route("/api/graphs", graphRoutes(deps.edgGraphStore ?? new SqliteEdgGraphStore(rigDb), {
    clock: systemClock,
    resolveSessionCodeMode: (ownerSession) => resolveSessionCodeModeForEdg(rigDb, ownerSession),
    codeExecStore: deps.codeModeExecStore ?? new SqliteCodeModeExecStore(rigDb),
    codexNativeExecReader: deps.codexNativeExecReader,
    claudeNativeReplReader: deps.claudeNativeReplReader,
    resolveSeatRuntime: (nodeId) => resolveNodeRuntimeForCodeExec(rigDb, nodeId),
    resolveSessionRuntime: (ownerSession) => resolveSessionRuntimeForEdg(rigDb, ownerSession),
  }));
  app.route("/api/telemetry", telemetryRoutes({
    clock: systemClock,
    history: (queue) => { if (!deps.telemetryHistory) throw new Error("telemetry_history_unavailable"); return deps.telemetryHistory(queue); },
    usageSamples: () => { if (!deps.telemetryUsage) throw new Error("telemetry_usage_unavailable"); return deps.telemetryUsage.usageSamples(); },
    piUsage: () => { if (!deps.telemetryUsage) throw new Error("telemetry_usage_unavailable"); return deps.telemetryUsage.piUsage(); },
    queueTransitions: () => deps.queueRepo?.transitionTelemetry,
    source: { hostId: getSelfHostId(), bootEpoch: deps.daemonBootEpoch ?? null } }));
  // OPR.0.4.4.19 FR-9 — scope approve: frontmatter stamp + audit row.
  app.route("/api/scope/approve", scopeApproveRoutes());
  app.route("/api/proof", proofRoutes());
  // Operator Surface Reconciliation v0 — steering composition + health summary.
  app.route("/api/steering", steeringRoutes());
  app.route("/api/health-summary", healthSummaryRoutes());
  app.route("/api/health", healthRoutes());
  app.route("/api/attention", attentionRoutes());
  app.route("/api/health-diagnosis", healthDiagnosisRoutes());
  app.route("/api/doctor/host", hostReadinessRoutes());
  // S10 — gateway subsystem admin (slack enable/disable with the seeding rule preserved).
  app.route("/api/gateway", gatewayRoutes({ persistence: deps.gatewayPersistence }));
  app.route("/api/db", dbPruneRoutes(deps));
  app.route("/api/rigs/:rigId/env", envRoutes());
  app.route("/api/restore-check", restoreCheckRoutes);
  // Slice 09 (OPR.0.3.2.9) — rig-policy bindings (operator context mode).
  // HG-SAFE preserved.
  app.route(
    "/api/rig-mode",
    rigModeRoutes(),
  );

  app.all("/api/*", async (c, next) => {
    if (c.req.path === "/api") return next();
    return c.json({ error: "not_found", path: c.req.path }, 404);
  });

  const uiDistDir = deps.uiDistDir ?? resolveDefaultUiDistDir();
  const uiIndexPath = nodePath.join(uiDistDir, "index.html");
  const hasUiBundle = !!uiDistDir && fs.existsSync(uiIndexPath);

  app.get("*", (c) => {
    const requestPath = c.req.path;

    if (requestPath === "/healthz" || requestPath.startsWith("/api/")) {
      return c.notFound();
    }

    if (deps.webUiEnabled !== true) {
      c.header("X-OpenRig-Web-UI", "off");
      return c.text(WEB_UI_OFF_MESSAGE, 404);
    }

    if (!hasUiBundle) {
      return c.notFound();
    }

    const requestedFile = safeResolveUiPath(uiDistDir, requestPath);
    // The index and client-route deep links serve the same unauthenticated page.
    if (requestedFile && requestedFile !== uiIndexPath && fs.existsSync(requestedFile) && fs.statSync(requestedFile).isFile()) {
      return fileResponse(requestedFile);
    }

    if (isUiAssetRequestPath(requestPath)) {
      return c.notFound();
    }

    return c.html(fs.readFileSync(uiIndexPath, "utf-8"));
  });

  return app;
}

const listenerOptionsBox: { last: (() => NodeListenerOptions) | null } = { last: null };

function readLastListenerOptions(): (() => NodeListenerOptions) | undefined {
  return listenerOptionsBox.last ?? undefined;
}

/** The app, and when its terminal WebSocket is on (the web UI enabled) the options to give each `serve()` (`websocket` and
 *  `createServer`, fresh per listener). Without them a listener answers no upgrade, as before. */
export function createAppWithWebSocket(deps: CreateAppDeps): { app: Hono; listenerOptions?: () => NodeListenerOptions } {
  deps.enableNodeWebSocket = true;
  listenerOptionsBox.last = null;
  const app = createApp(deps);
  const listenerOptions = readLastListenerOptions();
  return { app, ...(listenerOptions ? { listenerOptions } : {}) };
}

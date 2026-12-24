import { collectAllowlistedProviderAuthEnv } from "./domain/provider/provider-credential-forwarding.js";
import { installedProcessStartClock } from "./domain/process-start-clock.js";
import { resolveRigReference } from "./domain/rig-ref.js";
import { nodeRequirementsProbe } from "./adapters/node-requirements-probe.js";
import { composeRestoreOrchestrator } from "./adapters/sqlite-restore-composition.js";
import { SqliteSchemaVersionReader } from "./adapters/sqlite-schema-version.js";
import { snapshotSchemaVersionReader } from "./domain/schema-version.js";
import { composeRigInstantiator, composePodRigInstantiator, composeBootstrapOrchestrator } from "./adapters/sqlite-running-name-composition.js";
import { assertNativeInboxConnections } from "./adapters/native-inbox-connections.js";
import { SqliteContextUsageRecords } from "./adapters/sqlite-context-usage-records.js";
import { NodeContextUsageSources } from "./adapters/node-context-usage-sources.js";
import { SqliteInboxEntries } from "./adapters/sqlite-inbox-entries.js";
import { SqliteRuntimeVerifications } from "./adapters/sqlite-runtime-verifications.js";
import { SqliteAppliedLaunchObservations } from "./adapters/sqlite-applied-launch-observations.js";
import { composeViewProjector } from "./adapters/sqlite-custom-views.js";
import { SqliteAgentActivitySessions } from "./adapters/sqlite-agent-activity-sessions.js";
import { readPersonaRoleBytes } from "./adapters/node-guarded-file-reader.js";
import { SqlitePermissionDriftFacts } from "./adapters/sqlite-permission-drift-facts.js";
import { SqliteResumeTokenFacts } from "./adapters/sqlite-resume-token-facts.js";
import { SqliteArchivedRigFacts } from "./adapters/sqlite-archived-rig-facts.js";
import { timeTextOf } from "./domain/time-values.js";
import { nodeClaudeExecutableFiles, nodeClaudeUsageFiles, nodeCodexAuthFiles } from "./adapters/node-provider-files.js";
import { nodeReviewFiles } from "./adapters/node-review-files.js";
import { nodeLifecycleFiles } from "./adapters/node-lifecycle-files.js";
import { SqliteLaunchedPersona } from "./adapters/sqlite-launched-persona.js";
import { SqlitePersonaLaunchWriter } from "./adapters/sqlite-persona-launch-writer.js";
import { NodeDeployedAgentsRelease } from "./adapters/node-deployed-agents-release.js";
import { NodePersonaDeliveryEvidence } from "./adapters/node-persona-delivery-evidence.js";
import { evaluatePersonaReleaseDrift } from "./domain/persona-release-drift.js";
import { SeatPersonaHealthSource } from "./domain/seat-persona-health.js";
import { SeatCodeModeDriftHealthSource } from "./domain/seat-code-mode-health.js";
import { SeatConversationHealthSource } from "./domain/seat-conversation-health.js";
import { NodeSeatConversationRecord } from "./adapters/node-seat-conversation-record.js";
import { currentClaudeConversation, currentCodexConversation, selectAgyConversation, selectClaudeConversation, selectCodexConversation, selectPiConversation, type ClaudeTranscriptSources, type CodexConversationSources } from "./domain/seat/ports.js";
import { configuredOperatorSeat } from "./domain/user-settings/ports.js";
import { nodeConnectionAuditLog } from "./adapters/node-connection-audit-log.js";
import { nodeHumanRegistryFiles } from "./adapters/node-human-registry-files.js";
import { nodeDispatchBufferFiles } from "./adapters/node-dispatch-buffer-files.js";
import { nodeStateFs } from "./adapters/node-slack-state-files.js";
import { createNodeSlackSocketPort } from "./adapters/node-slack-socket.js";
import { nodeSlackSocketTime } from "./adapters/node-slack-socket-time.js";
import { SqliteSeatHistoryFacts } from "./adapters/sqlite-seat-history-facts.js";
import { SqliteContinuityStates } from "./adapters/sqlite-continuity-states.js";
import { NativePermissionStore } from "./domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "./adapters/sqlite-native-permission-records.js";
import { resolveSharedCodexHome } from "./domain/shared-codex-home.js";
import { SqliteSliceIndexes } from "./adapters/sqlite-slice-indexes.js";
import { SqliteContextUsageSamples } from "./adapters/sqlite-context-usage-samples.js";
import { SqliteBundleInstallFacts } from "./adapters/sqlite-bundle-install-facts.js";
import { sqliteSeatHandoverPersistence } from "./adapters/sqlite-seat-handover-persistence.js";
import { sqliteSeatLifecycleStore } from "./adapters/sqlite-seat-lifecycle-ports.js";
import { osRealPath } from "./adapters/os-real-path.js";
import { nodeSlackConfigFiles } from "./adapters/node-slack-config-files.js";
import { defaultReadLocalImage } from "./adapters/node-slack-local-attachment.js";
import { nodeHealthCheckpointFiles, nodeHealthEvidenceFiles, nodeHealthPolicyFiles } from "./adapters/node-health-files.js";
import { nodeSlackInboundFiles } from "./adapters/node-slack-inbound-files.js";
import { sqliteStartupReadPorts } from "./adapters/sqlite-startup-read-ports.js";
import { SqliteSeatStartupFacts } from "./adapters/sqlite-seat-startup-facts.js";
// workspaces-o9o.151: the one production CredentialFileReader, handed to every domain service that reads hosts.yaml.
import { getDaemonVersion as readDaemonVersion } from "./adapters/node-daemon-version.js";
import { SEAT_ACTING_ROUTES, parseSeatCredentialEnforce } from "./domain/seat-identity/seat-acting-routes.js";
import { SeatCredentials } from "./domain/seat-identity/seat-credentials.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "./adapters/sqlite-seat-credentials.js";
import { restoreHeldSeatNotifier } from "./domain/restore-held-seat-notice.js";
import { SqliteRigTopologyFacts } from "./adapters/sqlite-rig-topology-facts.js";
import { SqliteSeatReader } from "./adapters/sqlite-seat-reader.js";
import { SqliteModelDivergencePopulationReader } from "./adapters/sqlite-model-divergence-population-reader.js";
import { ModelDivergencePopulation } from "./domain/model-divergence/population.js";
import { SqliteSeatWriter } from "./adapters/sqlite-seat-writer.js";
import { SqliteSeatInventoryFacts } from "./adapters/sqlite-seat-inventory-facts.js";
import { SeatInventoryService } from "./domain/node-inventory.js";
import { nodeCredentialFileReader } from "./adapters/node-credential-file-reader.js";
import { nodeCodexSeatHomeFs } from "./adapters/node-codex-seat-home-fs.js";
import { nodeCwdFs } from "./adapters/node-cwd-fs.js";
import { nodeProjectRigFiles } from "./adapters/node-project-rig-files.js";
import { nodeRemoteDaemonClient } from "./adapters/remote-daemon-http.js";
import { slackHttpTransport } from "./adapters/slack-http-transport.js";
import { fileURLToPath } from "node:url";
import { CodexRolloutOpenCalls } from "./adapters/codex-rollout-open-calls.js";
import { wirePostRestartPrompt, type PostRestartWiringOptions } from "./domain/post-restart-wiring.js";
import { sqlitePostRestartLookup } from "./adapters/sqlite-post-restart-lookup.js";
import { sqliteExternalInstallJournal } from "./adapters/sqlite-external-install-journal.js";
import { SqliteBootstrapRecords } from "./adapters/sqlite-bootstrap-records.js";
import { sqliteProviderSeatClaudeHome } from "./adapters/sqlite-provider-seat-homes.js";
import { nodeStarterSpecFiles } from "./adapters/node-starter-spec-files.js";
import { nodeEffectiveModelFileReader } from "./adapters/node-effective-model-files.js";
import { nodePluginDiscoveryFiles } from "./adapters/node-plugin-discovery-files.js";
import { nodeResumeMetadataFiles } from "./adapters/node-resume-metadata-files.js";
import { SqlitePsProjectionFacts } from "./adapters/sqlite-ps-projection-facts.js";
import { composeReconciler } from "./adapters/sqlite-reconciler-records.js";
import { nodeSpecLibraryFiles } from "./adapters/node-spec-library-files.js";
import { nodeCompactionEnforcerFiles } from "./adapters/node-compaction-enforcer-files.js";
import { nodeSkillLibraryFiles } from "./adapters/node-skill-library-files.js";
import { resolveSessionNodeId } from "./domain/queue-owner.js";
import { SqliteSessionNameLookup } from "./adapters/sqlite-session-name-lookup.js";
import { listWakeSessionsBySeat } from "./adapters/sqlite-wake-resolve-composition.js";
import { discoverTailscaleSelfNames } from "./middleware/browser-boundary.js";
import { configureShadowCapture } from "./domain/shadow-capture.js";
import { openPrivateShadowWriter } from "./adapters/node-shadow-writer.js";
import { nodeHistoryQueryFiles } from "./adapters/node-history-query-files.js";
import { nodeTranscriptSearch } from "./adapters/node-history-query-search.js";
import { nodeTerminalViewsFiles } from "./adapters/node-terminal-views-files.js";
import { nodeActiveLensFiles } from "./adapters/node-active-lens-files.js";
import { NodeDeliveryLeaseScope } from "./adapters/node-delivery-lease-scope.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "./adapters/sqlite-seat-delivery-guard.js";
import { SqliteGuardNodeTargets } from "./adapters/sqlite-guard-node-targets.js";
import { resolveStoredSeatName } from "./adapters/sqlite-seat-name-resolver.js";
import { WAKE_SUSPEND_OVERRIDE_ENV } from "./domain/queue-wake-ladder.js";
import { composeQueueRecoveryOwnsWake } from "./adapters/sqlite-wake-ladder-composition.js";
import { HealthPolicyStore } from "./domain/health/health-policy.js";
import { HealthCheckpointSource } from "./domain/health/health-checkpoints.js";
import { PassiveCeremonySource } from "./domain/health/health-passive-ceremony.js";
import { HealthDiagnosisService } from "./domain/health/health-diagnosis.js";
import { HostReadinessService } from "./domain/host-readiness.js";
import { readHealthArtifact, healthAuthority, healthHumanReadiness } from "./domain/health/health-context.js";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import type { ArgvExecFn, ExecFn } from "./adapters/tmux.js";
import { createDb, SqliteBusyCounter } from "./db/connection.js";
import { inspectPendingMigrations, migrate } from "./db/migrate.js";
import { PRE_MIGRATION_BACKUP_KEEP_ENV, runPreMigrationBackup, type PreMigrationBackupOutcome } from "./domain/db-migration-backup.js";
import { SqliteMigrationBackupAdapter } from "./adapters/sqlite-migration-backup.js";
// P8: apply the CANONICAL migration list — the single source of truth (db/all-migrations.ts),
// never an inline copy that can drift out of sync with the daemon's schema.
import { ALL_MIGRATIONS } from "./db/all-migrations.js";
import { composeRigRepository } from "./adapters/compose-rig-repository.js";
import { SessionRegistry } from "./domain/session-registry.js";
import { sessionName, type SessionName } from "./domain/session-name.js";
import { loadHumanRegistry } from "./domain/gateway/human-registry.js";
import { EventBus } from "./domain/event-bus.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "./adapters/sqlite-lifecycle-a-composition.js";
import { InMemoryLaunchLedger, LaunchGenerations } from "./domain/launch-ledger.js";
import { seatRestartEnv } from "./domain/seat-restart-env.js";
import { readStoredStartupContext } from "./domain/seat-startup-source.js";
import { createNodeFileIo } from "./adapters/node-file-io.js";
import { createNodeAgentImageShelf, createNodeSpecLibrarySource } from "./adapters/node-agent-image-shelf.js";
import { createNodeArtifactPoolSource, createNodeWatchedFileMeter } from "./adapters/node-policy-sources.js";
import { createNodeHostEnvironment } from "./adapters/node-host-environment.js";
import { createNodeProcessTable } from "./adapters/node-process-table.js";
import { createNodeCliProbe } from "./adapters/node-cli-probe.js";
import { createNodeWorkspaceRepository } from "./adapters/node-workspace-repository.js";
import { createNodeCodexAppServer } from "./adapters/node-codex-app-server.js";
import { nodeAuthProbe } from "./adapters/node-auth-probe.js";
import { nodeRunClaudeAuthStatus } from "./adapters/node-claude-auth-status.js";
import { createNodePreflightExec } from "./adapters/node-preflight-exec.js";
import { describeShimRefresh, refreshGitWorktreeShim } from "./domain/git-worktree-shim.js";
import { nodeShimFiles } from "./adapters/node-shim-files.js";
import { rewriteGuardedFile } from "./adapters/guarded-rewrite.js";
import { deployedAgentsReleaseRoot } from "./adapters/agents-release-root.js";
import { nodeTranscriptFiles } from "./adapters/node-transcript-files.js";
import { TmuxOptionDefaultsApplier } from "./adapters/tmux-option-defaults.js";
import { registeredPaneOf } from "./domain/binding-pane.js";
import { sweepHcUnsettled } from "./domain/terminal/hc-unsettled-sweep.js";
import { MessagePump } from "./domain/seat-messaging/message-pump.js";
import { SeatMessagingHealthSource } from "./domain/seat-messaging/message-health.js";
import { PumpHandOff } from "./domain/seat-messaging/hand-off.js";
import { messageId } from "./domain/seat-messaging/ports.js";
import { RuntimeSeatPorts } from "./adapters/runtime-seat-ports.js";
import { ComposedRetiredTargetHandler } from "./adapters/retired-target-handler.js";
import { FileRetiredEvidence } from "./adapters/retired-target-receipts.js";
import { RetiredReceiptJudge } from "./domain/seat-messaging/retired-target-receipts.js";
import { SqliteReplacementReturns } from "./adapters/sqlite-replacement-returns.js";
import { hcHopInput } from "./adapters/seat-hops.js";
import { piSeatRunner } from "./adapters/runner-seat-files.js";
import { MessageObligations, NO_SEAT_MESSAGING_PORTS } from "./domain/seat-messaging/pump-ports.js";
import { GuardHeldMessages, QueueBlockedSeatTeller, QueueRunnerHeldEscalationTeller, QueueSenderReturn } from "./domain/seat-messaging/seat-directory.js";
import { BlockedSeatNotices } from "./domain/seat-messaging/blocked-seat-notice.js";
import { AcceptSettingWatch } from "./domain/seat-messaging/accept-setting-watch.js";
import { SeatClaudeProcesses } from "./adapters/seat-claude-processes.js";
import { RunnerHeldEscalations } from "./domain/seat-messaging/runner-held-escalation.js";
import { LOCAL_HUMAN_INBOX_ADDRESS } from "./domain/gateway/destination-resolver.js";
import { DbSeatDirectory } from "./adapters/sqlite-seat-directory-repository.js";
import { watchdogWakeObligation } from "./domain/watchdog-delivery-status.js";
import { resolveOnPath } from "./adapters/tmux-exec.js";
import { createHerdrAppCli } from "./adapters/herdr-app-cli.js";
import { HcAdapter } from "./adapters/hc-adapter.js";
import { HcClient } from "./adapters/hc-client.js";
import { HcAttach } from "./adapters/hc-attach.js";
import { HcViewer } from "./adapters/hc-viewer.js";
import { HcClaudeComposerStyle } from "./adapters/hc-claude-composer-style.js";
import { connectHcCore, pinCallsToCore, type HcCoreWatch } from "./adapters/hc-core-watch.js";
import { HcDelivery } from "./adapters/hc-delivery.js";
import { createSeatTerminalStatusReader } from "./adapters/hc-seat-terminal-status.js";
import { TmuxAdapter } from "./adapters/tmux.js";
import { seatAttachCommand, setDaemonTmuxServer, tmuxServerArgs } from "./adapters/tmux-server.js";
import { execArgvCommand, execCommand } from "./adapters/tmux-exec.js";
import { boundedProbeExec } from "./adapters/bounded-probe-exec.js";
import { execPreflightCommand } from "./adapters/preflight-exec.js";
import { SqliteSnapshotRepository } from "./adapters/sqlite-snapshot-repository.js";
import { SqliteQueuedMessages } from "./adapters/sqlite-queued-messages.js";
import { SqliteCheckpointStore } from "./adapters/sqlite-checkpoint-store.js";
import { SqliteSeatRehydrateCapture } from "./adapters/sqlite-seat-rehydrate-capture.js";
import { composeClaudeManagedLaunch } from "./adapters/sqlite-claude-managed-launch.js";
import { ClaudeResumeAdapter } from "./adapters/claude-resume.js";
import { CodexResumeAdapter } from "./adapters/codex-resume.js";
import { reconcileCodexSeatGate } from "./adapters/codex-seat-gate.js";
import { lookUntilAnswered } from "./domain/seat-messaging/restart-settlement.js";
import { codexDaemonSupportProbe } from "./domain/provider/codex/codex-daemon-support.js";
import { codexVersionProbe } from "./adapters/hc-runtime-requirements.js";
import { codexNetworkDefaultReader } from "./domain/provider/codex/codex-network-default.js";
import { codexUsageReader } from "./domain/provider/codex-usage-reader.js";
import { CodexUsageWindows } from "./domain/provider/codex-usage-windows.js";
import { seatClaudeHomeReaders } from "./adapters/seat-claude-home-readers.js";
import { claudeAuthStatusReader } from "./domain/provider/claude-auth-status-reader.js";
import { ClaudeUsageWindows } from "./domain/provider/claude-usage-windows.js";
import { SqliteTelemetryHistoryFacts } from "./adapters/sqlite-telemetry-history-facts.js";
import { SqliteUsageSamples } from "./adapters/sqlite-usage-samples.js";
import { SqliteWorkflowSpecs } from "./adapters/sqlite-workflow-specs.js";
import { composeQueueRepositoryFromPorts, sqliteQueuePorts } from "./adapters/sqlite-queue-ports.js";
import { sourceWorkspacesFromRigs } from "./domain/queue/queue-target-repo.js";
import { occupantInvalidatorQueue, occupantInvalidatorWatchdog } from "./adapters/occupant-invalidator-ports.js";
import { WorkflowSpecCache } from "./domain/workflow/workflow-spec-cache.js";
import { SqlitePiUsage } from "./adapters/sqlite-pi-usage.js";
import { SqliteSeatLookup } from "./adapters/sqlite-seat-lookup.js";
import { prepareCodexTeamWorkspace } from "./domain/provider/codex/codex-team-workspace.js";
import { nodeMkdirRecursive } from "./adapters/node-codex-files.js";
import { PiResumeAdapter } from "./adapters/pi-resume.js";
import { AgyResumeAdapter } from "./adapters/agy-resume.js";
import { programOfNative } from "./domain/runtime.js";
import { paneComposerParsersFromAdapters, runnerSendReadinessFromAdapters, type RuntimeAdapter } from "./domain/runtime-adapter.js";
import { piSeatPaths } from "./adapters/pi-runner-protocol.js";
import { agySeatPaths } from "./adapters/agy-protocol.js";
import { parseAgySkillSourceDirs } from "./domain/provider/agy/agy-seat-home.js";
import { parseAgyPreToolUseGuardCommand, type AgyPreToolUseGuardSetting } from "./domain/provider/agy/agy-pre-tool-use-guard.js";
import { nodeAgyPreToolUseGuardBinaryProbe } from "./adapters/node-agy-pre-tool-use-guard-probe.js";
import { isCwdAgentsSharedByOtherRuntime } from "./domain/managed-blocks.js";
import { resolvePiLaunchMode } from "./domain/provider/pi/pi-launch-mode.js";
import { createSeatSelfReportReader, readAgySelfReportForRenewal } from "./adapters/runner-self-report.js";
import { createCodexHcSelfReportReader } from "./adapters/codex-hc-self-report.js";
import { createStubRunnerLivenessReader } from "./adapters/stub-runner-alive.js";
import { nodeSeatHomeAgentsFsOps } from "./adapters/node-seat-home-files.js";
import { composeRigSpecExporter, composeRigSpecPreflight } from "./adapters/sqlite-rigspec-composition.js";
import { SqlitePodRepository } from "./adapters/sqlite-pod-repository.js";
import { composeRigEdgeService, composeRigLifecycleService, composeRigTeardownOrchestrator } from "./adapters/sqlite-lifecycle-b-composition.js";
import { SqlitePackageRepository } from "./adapters/sqlite-package-repository.js";
import { composePackageInstallService, SqliteInstallRepository } from "./adapters/sqlite-install-repository.js";
import { InstallEngine } from "./domain/install-engine.js";
import { InstallVerifier } from "./domain/install-verifier.js";
import { BootstrapRepository } from "./domain/bootstrap-repository.js";
import { BootstrapRuns } from "./domain/bootstrap-runs.js";
import { RuntimeVerifier } from "./domain/runtime-verifier.js";
import { daemonRuntimeProbe, seatRuntimeProbe } from "./adapters/seat-runtime-probe.js";
import { describeRuntimeProbeFailure, nodeRuntimeProbeExec } from "./adapters/node-runtime-probe-failure.js";
import { createNodeCodexProfileProbe } from "./adapters/node-codex-profile-probe.js";
import { RequirementsProbeRegistry } from "./domain/requirements-probe.js";
import { ExternalInstallPlanner } from "./domain/external-install-planner.js";
import { ExternalInstallExecutor } from "./domain/external-install-executor.js";
import { routeBundleContents } from "./domain/bundle/bundle-content-routing.js";
import { SqliteDiscoveryRepository } from "./adapters/sqlite-discovery-repository.js";
import { composeSessionReconciler } from "./adapters/sqlite-session-reconciler-composition.js";
import { SqliteSessionReconcilerStorage } from "./adapters/sqlite-session-reconciler-storage.js";
import { SqliteSeatRotationStore, composeSeatAttentionReconciler } from "./adapters/sqlite-seat-attention-reconciler.js";
import { buildSimulatorLifecycle } from "./adapters/sqlite-simulator-lifecycle-composition.js";
import { RigExpansionService } from "./domain/rig-expansion-service.js";
// TODO: AS-T12 — migrate to pod-aware bundle source resolver
import { LegacyBundleSourceResolver as BundleSourceResolver } from "./domain/bundle/bundle-source-resolver.js";
import { createNodeBundleIo } from "./adapters/node-bundle-io.js";
import { PodBundleSourceResolver } from "./domain/bundle/bundle-source-resolver.js";
import { PsProjectionService } from "./domain/ps-projection.js";
import { SeatActivityService } from "./domain/seat-activity-service.js";
import { readClaudeSelfReportEvidence } from "./adapters/claude-code-adapter.js";
import { replaceFile } from "./adapters/replace-file.js";
import { makeOwnedTemp, removeOwnedTemp } from "./adapters/owned-temp.js";
import { writeFileAtomicWithMode } from "./adapters/write-file-atomic.js";
import { SeatStructuralActivityService } from "./domain/seat-structural-activity-service.js";
import { deriveSelfHostIdSource, SeatIdentityReconciler, reconcileSelfHostIdentity } from "./domain/seat-identity-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "./adapters/sqlite-seat-identity-reconciler.js";
import { SqliteSelfHostIdentityRecords } from "./adapters/sqlite-self-host-identity-records.js";
import { SqliteDaemonLifecycle } from "./adapters/sqlite-daemon-lifecycle.js";
import { instantOf, mintBootEpoch, type Clock } from "./domain/time-values.js";
import { randomBytes, randomUUID } from "node:crypto";
import { getSelfHostId, setSelfHostId, setSelfHostIdSource } from "./domain/hosts/fanout-contract.js";
import { FarDaemons, OriginPollsSenderReturn, FarSeatDirectory, withFarSeats } from "./domain/seat-messaging/far-daemon.js";
import { loadHostRegistry, hostRegistryPath } from "./domain/hosts/hosts-registry-reader.js";
import { CrossHostContinuationObserver } from "./domain/edg-continuation/ports.js";
import { UpCommandRouter } from "./domain/up-command-router.js";
import { ResumeMetadataRefresher } from "./domain/resume-metadata-refresher.js";
import { nativeProcessListerOf, observeClaudePaneStartedAt } from "./domain/native-process-lineage.js";
import { defaultListProcesses } from "./domain/resume-metadata-refresher.js";
import { CodexThreadIdResolver, codexHomeResolverOf, homeResolverOf } from "./domain/codex-thread-id.js";
import { sqliteCodexThreadLogStore } from "./adapters/sqlite-codex-thread-log-store.js";
import { ProcessCensus, censusListerOf } from "./domain/process-census.js";
import { TranscriptStore } from "./domain/transcript-store.js";
import { TranscriptRotator } from "./domain/transcript-rotation.js";
import { nodeSleep, nodeTimerPort } from "./adapters/node-timer.js";
import { resumeRunningTranscriptCaptures } from "./domain/transcript-capture.js";
import { findUnmatchedDestination } from "./domain/seat-destination.js";
import { admitQueueDestination } from "./domain/queue/ports.js";
import { enumerateSeatNameCandidates } from "./domain/seat-name-resolution.js";
import { SqliteLocalSeatDirectory } from "./adapters/sqlite-local-seat-directory.js";
import { composeSessionTransport } from "./adapters/sqlite-session-transport-composition.js";
import { AgentActivityStore } from "./domain/agent-activity-store.js";
import { HistoryQuery } from "./domain/history-query.js";
import { AskService } from "./domain/ask-service.js";
import { WakeResolveService } from "./domain/wake-resolve-service.js";
import { chatSearch, type ChatMessages } from "./domain/chat-repository.js";
import { SqliteChatMessages } from "./adapters/sqlite-chat-messages.js";
import { StreamStore } from "./domain/stream-store.js";
import { SqliteStreamItems } from "./adapters/sqlite-stream-items.js";
import { SlowOpRecorder, type SlowOperationInstrumentation } from "./domain/slow-op-recorder.js";
import { SlowOpWorkerSink } from "./adapters/slow-op-worker-sink.js";
import { nodeMonotonicClock } from "./adapters/node-monotonic-clock.js";
import { nodeProcessIdentity } from "./adapters/node-process-identity.js";
import { systemClock } from "./adapters/system-clock.js";
import { createNodeEventLoopProbe } from "./adapters/node-event-loop-probe.js";
import { nodeLoopYield } from "./adapters/node-loop-yield.js";
import { configureSyncSiteRecorder } from "./domain/sync-site-wrap.js";
import { RequestPhaseObserver } from "./domain/request-phase-observer.js";
import type { NudgeFailureEvidence } from "./domain/nudge-failure-class.js";
import { createWorkflowFrontierPredicate } from "./domain/workflow/workflow-frontier-guard.js";
import { SqliteWorkflowInstances } from "./adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "./adapters/sqlite-workflow-step-trails.js";
import { InboxHandler } from "./domain/inbox-handler.js";
import { SqliteCompactionStageStore } from "./adapters/sqlite-compaction-stage-store.js";
import { daemonOutboxIdAuthority, labelForTmuxSend } from "./domain/outbox-handler.js";
import { MessageStore, OutboxHandler } from "./adapters/sqlite-outbox-entries.js";
import type { OutboxPorts } from "./domain/outbox-ports.js";
import { ACCEPT_SETTING_ARGV_FRAGMENT, ClaudeNativeInbox } from "./domain/claude-native-inbox.js";
import { SqliteNativeEndpoints } from "./adapters/sqlite-native-endpoints.js";
import { nativeClaudeFlag } from "./domain/provider/claude/native-claude-setting.js";
import { settingsFileSignature } from "./adapters/node-settings-signature.js";
import { HookSeenStore, nativeSeatGate, seatGateRoot, transcriptHasPrompt, transcriptHasPromptInPieces } from "./adapters/hook-seen-store.js";
import { createNativeSettlementHandler, failOverToTmux, isNativeInboxAgentSender } from "./domain/native-inbox-settlement.js";
import { claudeOnPath, foregroundGroupProgramsOf, nativeInboxListerOf, processIsAlive, probeClaudeBinary, processStart, resolveClaudeExecPath, socketExists, transcriptRunningVersion, writeSocketLines } from "./adapters/native-inbox-os.js";
import { ProjectClassifier } from "./domain/project-classifier.js";
import { ClassifierLeaseManager } from "./domain/classifier-lease-manager.js";
import { SqliteClassifierLeases } from "./adapters/sqlite-classifier-leases.js";
import { SqliteClassificationAttempts } from "./adapters/sqlite-classification-attempts.js";
import { SqliteProjectClassifications } from "./adapters/sqlite-project-classifications.js";
import { SqliteClassifierOccupants } from "./adapters/sqlite-classifier-occupants.js";
import { ClassificationAttemptLedger } from "./domain/classification-attempts.js";
import { wireViewEventBridge } from "./domain/view-event-bridge.js";
import { SqliteWatchdogJobs } from "./adapters/sqlite-watchdog-jobs.js";
import type { WatchdogAutoRegistration } from "./domain/watchdog-auto-registration.js";
import { SqliteWatchdogHistory } from "./adapters/sqlite-watchdog-history.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "./adapters/sqlite-watchdog-unit-of-work.js";
import { composeWatchdogAutoRegistration } from "./adapters/sqlite-watchdog-registration-facts.js";
import {
  deliverWatchdogWake,
  guardReplayBody,
  WatchdogPolicyEngine,
} from "./domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "./domain/watchdog-scheduler.js";
import {
  ContinuityPolicyMaterializer,
  createContinuityCutoverBaton,
  findClaudeTranscriptByToken,
  recordManagedWidthReceipt,
} from "./domain/continuity-policy-materializer.js";
import type { WorkflowRuntime } from "./domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "./adapters/sqlite-workflow-composition.js";
import { SqliteEdgGraphStore, resolveSessionCodeModeForEdg } from "./adapters/sqlite-edg-graph-store.js";
import { SqliteCodeModeExecStore } from "./adapters/sqlite-code-mode-exec-store.js";
import { ClaudeTranscriptReplReader, claudeTranscriptTargetsOf } from "./adapters/claude-transcript-repl.js";
import { CodexRolloutExecCellsReader, codexRolloutTargetsOf } from "./adapters/codex-rollout-exec-cells.js";
import { CodeModeVacuityHealthSource } from "./domain/code-mode-vacuity-health.js";
import { composeEdgContinuationService } from "./adapters/sqlite-edg-continuation-composition.js";
import { NodeWorkflowSpecProvenanceReader } from "./adapters/node-workflow-provenance.js";
import { NodeGuardedExecutableResolver } from "./adapters/node-guarded-executable-resolver.js";
import { SettingsGuardedExecPolicyReader } from "./adapters/settings-guarded-exec-policy-reader.js";
import { NodeEdgProcessExecutor } from "./adapters/node-edg-process-executor.js";
import { EDG_PRE_TOOL_USE_GUARD_KEY, edgSeatGuard } from "./adapters/pre-tool-use-seat-guard.js";
import { NodeEdgSpillPaths, NodeEdgWorkingDirectory } from "./adapters/node-edg-working-directory.js";
import { SqliteWorkflowRigDirectory } from "./adapters/sqlite-workflow-rig-directory.js";
import { EdgWorkflowExecutor } from "./domain/workflow/ports.js";
import { resolveWorkflowHumanDestination } from "./domain/workflow/workflow-human-destination.js";
import { composeIdleGateQitemPolicy, composeWorkflowKeepalivePolicy } from "./adapters/sqlite-policy-composition.js";
import { appendParkedOwnerNote, makeParkedOwnerConsumerPolicy, openParkedOwnerIds } from "./domain/policies/parked-owner-consumer.js";
import { reconcileParkedOwnerJobs } from "./domain/policies/parked-owner-lifecycle.js";
import { listRunningSeatsOfRig, SqliteParkedOwnerRigSource } from "./adapters/sqlite-parked-owner-rigs.js";
import { diagnoseRigParked } from "./domain/parked-query.js";
import { SpecReviewService } from "./domain/spec-review-service.js";
import { SpecLibraryService } from "./domain/spec-library-service.js";
// Phase 3a slice 3.3 — plugin discovery service.
import { PluginDiscoveryService } from "./domain/plugin-discovery-service.js";
import { scanVendoredPluginFolders } from "./adapters/vendored-plugin-folders.js";
// Slice 28 Checkpoint C-3 — skill-library discovery (SC-29 #11 cumulative).
import { SkillLibraryDiscoveryService } from "./domain/skill/skill-library-discovery.js";
import { createNodeContextPackShelf } from "./adapters/node-context-pack-shelf.js";
import { createNodeProfileSourceShelf } from "./adapters/node-profile-source-shelf.js";
import { createLibraryProfileSource } from "./adapters/library-profile-source.js";
import { createNodeRestorePendingMarkerSource, createNodeSeatRecapShelf } from "./adapters/node-seat-recap-shelf.js";
import { ContextPackLibraryService } from "./domain/context-packs/context-pack-library-service.js";
import { openRigContextLibraryRoots } from "./domain/instance-initialization.js";
import { resolveSystemWorld } from "./domain/system-world.js";
import { nodeSystemWorldFiles } from "./adapters/node-system-world-files.js";
import { nodeClaudeTranscriptFiles } from "./adapters/node-claude-transcript-files.js";
import { createNodePermissionDriftFs } from "./adapters/node-permission-drift-fs.js";
import { AgentImageLibraryService } from "./domain/agent-images/agent-image-library-service.js";
import { composeSnapshotCapturer } from "./adapters/sqlite-snapshot-capturer-composition.js";
import { openSettingsStore } from "./adapters/node-settings-file.js";
import { resolveReadinessTimeoutMs } from "./domain/readiness-timeout.js";
import { WhoamiService } from "./domain/whoami-service.js";
import { nodeExecutionViewFiles } from "./adapters/node-execution-view-files.js";
import { SqliteExecutionViewSessions } from "./adapters/sqlite-execution-view-sessions.js";
import { SqliteWhoamiRecords } from "./adapters/sqlite-whoami-records.js";
import { createAppWithWebSocket, type AppDeps } from "./server.js";
import { SqliteAttentionBoard } from "./adapters/sqlite-attention-board.js";
import { ProviderServiceImpl } from "./domain/provider/provider-service-impl.js";
import { collectClaudeSignalsFromProviderUsageDirectory } from "./domain/provider/claude-usage-reader.js";
import { legacyProviderUsageDirectory, providerUsageDirectory } from "./domain/telemetry-state-paths.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
// Slice 11 (release-0.3.1 workflow-spec-folder-discovery) — adds
// status + error_message columns to workflow_specs so the scanner
// can record diagnostic rows. SC-29 #10 declared verbatim in commit body.
import { RigModeStore } from "./domain/rig-mode/rig-mode-store.js";
import { SqliteRigModeBindingStore } from "./adapters/sqlite-rig-mode-binding-store.js";
import { SqliteMissionControlActionStore } from "./adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "./adapters/sqlite-mission-control-write-store.js";
import { SqliteMissionControlAuditSearch } from "./adapters/sqlite-mission-control-audit-search.js";
import { SqliteMissionControlDestinations } from "./adapters/sqlite-mission-control-destinations.js";
import { SqliteSavedStartupContexts } from "./adapters/sqlite-saved-startup-contexts.js";
import { OperatingPostureService, configuredCatalogPath } from "./domain/rig-mode/operating-posture.js";
import { SqliteOperatingPostureRecords } from "./adapters/sqlite-operating-posture-records.js";
import { nodeOperatingPostureFiles } from "./adapters/node-operating-posture-files.js";
import { MissionControlActionLog } from "./domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "./domain/mission-control/mission-control-write-contract.js";
import { MissionControlReadLayer } from "./domain/mission-control/mission-control-read-layer.js";
import { makeLocalCliCapabilityProbe } from "./domain/mission-control/mission-control-fleet-cli-capability.js";
import { composeMissionControlFleetCliCapability } from "./adapters/sqlite-mission-control-fleet-composition.js";
import { MissionControlAuditBrowse } from "./domain/mission-control/audit-browse.js";
import { MissionControlNotificationDispatcher } from "./domain/mission-control/notification-dispatcher.js";
import { NtfyNotificationAdapter } from "./adapters/notification-adapter-ntfy.js";
import { WebhookNotificationAdapter } from "./adapters/notification-adapter-webhook.js";
import type { NotificationAdapter } from "./domain/mission-control/notification-adapter-types.js";
import type { BindingAttachmentType } from "./domain/types.js";
import { OPENRIG_HOME, getOpenRigHome, resolveSharedDocsRoot } from "./openrig-compat.js";
import { nodeRelaunchChecks, SeatLeaseStore } from "./adapters/seat-lease-store.js";
import { materializeBuiltinPolicyReference } from "./domain/builtin-policy-reference.js";
import { nodeBuiltinPolicyReferenceFiles } from "./adapters/node-builtin-policy-files.js";
import { deriveActivityUrl, seatDaemonUrlOfBindPlan } from "./domain/activity-endpoint.js";
import { readActivityEndpointFile, writeActivityEndpointFile } from "./adapters/activity-endpoint-file.js";
import { PI_STATE_FOLDER, instanceCredentialPaths } from "./domain/instance-credential-paths.js";
import { userLoginPaths } from "./domain/user-login-paths.js";
import { mergeProtectedPaths } from "./domain/files/path-safety.js";
import { TRANSCRIPTS_FOLDER } from "./domain/instance-privacy.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps, nodeSpecSourceFiles } from "./adapters/node-guarded-file-reader.js";
import { readSeatMcpServers } from "./adapters/sqlite-seat-mcp-servers.js";
import { nodePathJudgeIo } from "./adapters/node-path-judge-io.js";
import { codexConfigLayerFiles, codexConfigServerNames, mcpSpecRoots } from "./domain/provider/codex/codex-mcp-servers.js";
import { NODE_CATALOG_GIT_READS } from "./adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "./adapters/skill-catalog-tree-reads.js";
import { piRetainedFieldLookups } from "./adapters/pi-retained-field-lookups.js";
import { agySkillSourceLookup } from "./adapters/agy-skill-source-lookup.js";
import { specSourceTrustOf } from "./domain/recorded-spec-source-judge.js";
import { runningShippedSpecsRoot } from "./domain/builtin-startup-files.js";
import { redactPaneText } from "./domain/launch-failure-report.js";
import { codexSeatHomePath, codexSeatSocketPath } from "./domain/provider/codex/codex-seat-home.js";
import { CodexAppServerSocket } from "./adapters/codex-app-server-socket.js";
import { NodeCodexSeatSocketFiles } from "./adapters/codex-seat-socket-files.js";
import {
  getCompatibleOpenRigPath,
  getDefaultOpenRigPath,
  getLegacyRiggedHome,
  readOpenRigEnv,
} from "./openrig-compat.js";
import type { QitemId } from "./domain/qitem-id.js";
import type { LogicalId } from "./domain/logical-id.js";
import type { RigId } from "./domain/rig-id.js";
import type { NodeId } from "./domain/node-id.js";
import { SqliteRigEventLog } from "./adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "./adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "./adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "./adapters/sqlite-session-records.js";

interface DaemonOptions {
  /** Optional chat port for composed callers; defaults to SQLite. */
  chatMessages?: ChatMessages;
  dbPath?: string;
  /** Seat Messaging S3: the seats the pump may serve. Default: none. S2 and S4 wire real gates; a test passes a stub. */
  seatMessagingPorts?: import("./domain/seat-messaging/pump-ports.js").SeatMessagingPorts;
  /** Seat Messaging: a crash test's hold on the real ports, so it can hang an attempt at a named point. */
  wrapSeatMessagingPorts?: (ports: import("./domain/seat-messaging/pump-ports.js").SeatMessagingPorts) => import("./domain/seat-messaging/pump-ports.js").SeatMessagingPorts;
  /** Seat Messaging: gives a crash test the daemon's own inbox, so a new Claude process's registration is the real one. */
  onClaudeInboxReady?: (inbox: ClaudeNativeInbox) => void;
  /** Seat Messaging: gives a crash test the closure a Codex seat's restart runs, so the test runs that very closure. */
  onCodexReconcileReady?: (reconcile: (sessionName: SessionName, threadId: string | null) => Promise<void>) => void;
  /** Seat Messaging S3: a test's shorter schedule. */
  messagePumpTiming?: Partial<import("./domain/seat-messaging/message-pump.js").MessagePumpTiming> | undefined;
  /** Tests of how long a Codex rollout may lag a long message's gate record before the text is taken as lost (OF-229). Default: the gate's own. */
  seatGateBodyGraceMs?: number;
  /** S20 — the effective bind plan (mode/hosts/tailscaleDetected/ignoredRoutingHost),
   *  computed once in index.ts and exposed on /healthz so adoption gates verify
   *  listeners by binding evidence. Absent (tests/legacy) = healthz body unchanged. */
  bindPlan?: import("./domain/network/bind-plan.js").BindPlan;
  /** workspaces-annq: the bind plan as it is now, after a late tailnet listener (index.ts owns it); healthz reads it per request. */
  bindStatus?: () => import("./domain/network/bind-plan.js").BindPlan;
  /** workspaces-06u5: the port the daemon listens on (index.ts), for the URL seats reach it at. Absent: OPENRIG_PORT, else 7433. */
  listenPort?: number;
  tmuxExec?: ExecFn;
  /** Optional shell-free tmux executor; the default unless tmuxExec is injected. */
  argvExec?: ArgvExecFn;
  tmuxOptionPlatform?: NodeJS.Platform;
  slowOpRecorder?: SlowOperationInstrumentation;
  /** Where the default slow-operation recorder writes, and where the RSI slow-op source reads. */
  slowOpLogPath?: string;
  /** Overrides the `ui.enabled` setting (tests). */
  webUiEnabled?: boolean;
  /** Clock and delays of the post-restart prompt (tests); absent = 20 s first delay, 60 s retries, 30 min window. */
  postRestartTiming?: PostRestartWiringOptions["timing"];
  /** The client the plugin auto-fetch asks for the latest openrig-core release (tests); null turns the fetch off. Absent = a
   *  real fetch, unless OPENRIG_NO_PLUGIN_FETCH=1 (test runs set it, workspaces-xuy) turns it off. */
  pluginReleaseClient?: import("./domain/plugin-vendor-service.js").HttpClient | null;
  /** workspaces-vas2: override the number of pre-migration SQLite backups kept (defaults to OPENRIG_PRE_MIGRATION_BACKUP_KEEP or 5). */
  preMigrationBackupKeep?: number;
  /** workspaces-vas2: injectable clock for deterministic pre-migration backup timestamps in tests. */
  preMigrationBackupClock?: Clock;
}

interface DaemonResult {
  app: Hono;
  db: Database.Database;
  deps: AppDeps & { seatInventoryFacts: import("./domain/seat/seat-inventory-facts.js").SeatInventoryFacts };
  contextMonitor: import("./domain/context-monitor.js").ContextMonitor;
  // OPR.0.4.3.21 — returned so index.ts can stop() it on graceful shutdown.
  eventLoopMonitor: import("./domain/event-loop-monitor.js").EventLoopMonitor;
  /** The watch on the hc core (absent when an injected tmux exec keeps the tmux host); index.ts stops it on shutdown. */
  hcCoreWatch?: HcCoreWatch;
  /** The options for each listener's `serve()` (`websocket`, `createServer`), present while the terminal WebSocket is on (workspaces-o9o.125). */
  listenerOptions?: () => import("./adapters/node-websocket.js").NodeListenerOptions;
  /** workspaces-vas2: outcome of the pre-migration backup check run immediately before migrate(). */
  preMigrationBackup: PreMigrationBackupOutcome;
}

export { collectAllowlistedProviderAuthEnv } from "./domain/provider/provider-credential-forwarding.js";

/** Assemble the daemon services and runtime adapters using the selected installation assets. */
export function logStartupPhase(phase: string): void {
  console.log(`[startup] ${phase}`);
}

export async function createDaemon(opts?: DaemonOptions): Promise<DaemonResult> {
  logStartupPhase("create begin");
  let daemonProcessStartMs: number | undefined;
  try { daemonProcessStartMs = (await installedProcessStartClock()?.startedAtMs([process.pid]))?.get(process.pid); }
  catch { /* The host clock is unavailable; the process uptime estimate below remains usable. */ }
  const daemonStartedAt = new Date(daemonProcessStartMs ?? Date.now() - process.uptime() * 1000);
  const daemonHome = os.homedir();
  const nonEmptyEnv = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
  const configuredCodexHome = nonEmptyEnv(process.env["CODEX_HOME"]);
  const defaultCodexHome = resolveSharedCodexHome(undefined, daemonHome);
  const codexHome = resolveSharedCodexHome(configuredCodexHome, daemonHome);
  // Only the explicit selection overrides a pane rc or the legacy PID-home
  // reader. The resolved default remains the writer/network-reader/session root.
  const dbPath = opts?.dbPath ?? ":memory:";
  // The daemon's writable connection reports a busy lock to the request it ran for (middleware/sqlite-busy.ts answers it).
  const sqliteBusyCounter = new SqliteBusyCounter(systemClock);
  const db = createDb(dbPath, { observeBusy: true, busyCounter: sqliteBusyCounter });
  const sessionNameLookup = new SqliteSessionNameLookup(db);
  // workspaces-vas2: back up an existing migrated DB before applying any pending migration,
  // failing closed before schema mutation if the backup cannot be created or verified.
  let preMigrationBackup: PreMigrationBackupOutcome;
  try {
    const pendingState = inspectPendingMigrations(db, ALL_MIGRATIONS);
    preMigrationBackup = runPreMigrationBackup(
      {
        dbPath,
        appliedCount: pendingState.appliedCount,
        pendingNames: pendingState.pending.map((m) => m.name),
        now: new Date((opts?.preMigrationBackupClock ?? systemClock).now()),
        keep: opts?.preMigrationBackupKeep ?? process.env[PRE_MIGRATION_BACKUP_KEEP_ENV],
      },
      new SqliteMigrationBackupAdapter(db),
      (line) => { logStartupPhase(line); },
    );
  } catch (err) {
    try { db.close(); } catch { /* best-effort close on backup failure */ }
    throw err;
  }
  migrate(db, ALL_MIGRATIONS, {
    onApplied: (migration) => {
      logStartupPhase(`migration applied: ${migration.name}`);
    },
  });
  const schemaVersion = snapshotSchemaVersionReader(new SqliteSchemaVersionReader(db));
  // Where a running Claude conversation's own files are: the home its session was launched with (sessions.claude_config_dir),
  // else the daemon's own selection. Keyed on the launch, not the seat's current choice (set-claude-home restarts nothing).
  const defaultClaudeHome = nodePath.join(daemonHome, ".claude");
  const daemonClaudeHome = process.env["CLAUDE_CONFIG_DIR"] ?? defaultClaudeHome;
  const seatClaudeHomes = seatClaudeHomeReaders(db, daemonClaudeHome);

  // 51-09 increment 1 — establish the daemon's durable self-host identity at
  // boot (mint on first boot, reconcile thereafter). host.name is a display-only
  // CANDIDATE SEED (arch ruling cb19867f / DP4). Boot proceeds on a host.name
  // conflict (the stored id is kept and the conflict is surfaced loudly).
  const hostNameCandidate = openSettingsStore().resolveOne("host.name").value as string;
  const selfHost = reconcileSelfHostIdentity(new SqliteSelfHostIdentityRecords(db), {
    nowIso: instantOf(new Date()),
    hostNameCandidate,
  });
  // 51-09 increment 2 — publish the resolved self-host id so the read-through
  // (and, in increment 4, the queue-destination validator) resolve a request
  // addressed to THIS host's own id HOME, instead of dialing/validating it as a
  // remote/unknown host. Distinct spelling from the 'local' sentinel.
  setSelfHostId(selfHost.hostId);
  // Slice 14 §2c — derived from the SAME candidate the reconcile just used, so the two can never
  // disagree, and computed here rather than per request (see fanout-contract).
  setSelfHostIdSource(deriveSelfHostIdSource(selfHost.hostId, hostNameCandidate));

  // P7 — the daemon's LIFECYCLE record (distinct from the 059 identity record).
  // A new boot mints a fresh epoch, stamps started_at, and clears any prior run's
  // stopped_at/heartbeat. The heartbeat (index.ts post-bind) advances last-seen
  // while running; a clean shutdown (index.ts shutdown, AFTER stopping the timer)
  // stamps stopped_at for THIS epoch.
  const daemonLifecycleStore = new SqliteDaemonLifecycle(db);
  const daemonBootEpoch = mintBootEpoch(randomUUID());
  daemonLifecycleStore.recordBoot(daemonBootEpoch, instantOf(new Date()));

  const composedRigRepo = composeRigRepository(db);
  const rigRepo = composedRigRepo.repository;
  // The observer is built further down (its jobs repository reads these records), so the records are handed a thunk that answers undefined until then.
  const watchdogSlot: { observer?: WatchdogAutoRegistration } = {};
  const sessionRecords = new SqliteSessionRecords(db, () => watchdogSlot.observer);
  // U12d-3a: the seat inventory read model, built once over the daemon's connection and handed to every reader of it.
  const personaReleasePorts = { launched: new SqliteLaunchedPersona(db, sessionRecords), deployed: new NodeDeployedAgentsRelease(deployedAgentsReleaseRoot()) };
  const seatInventoryFacts = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
  // A Codex seat's conversation, read in its own seat home: one set of sources for the conversation record and the message gate (43k2.59 F430).
  const codexConversationSources: CodexConversationSources = {
    latest: (session) => sessionNameLookup.latest(session),
    latestSession: (seat) => sessionRecords.latestSessionOf(seat),
    resumeToken: (id) => sessionRecords.resumeTokenOf(id),
    // The seat's own home first, then the shared one (ContextUsageStore.readSeatCodexThread): a daemon started with its own CODEX_HOME
    // hands that home to its seats' codex (SeatLaunchEnvironment), so their records are there (43k2.59 merge-gate b197G11).
    transcriptPath: (token, session) => contextUsageStore.readSeatCodexTranscriptPath(token, sessionName(session)),
  };
  const claudeConversationSources: ClaudeTranscriptSources = {
    latest: (session) => sessionNameLookup.latest(session),
    endpoint: (seat) => claudeNativeInbox.endpointFor(seat),
    generation: (seat) => sessionRecords.currentTenureOf(seat)?.generationUuid,
    resumeToken: (id) => sessionRecords.resumeTokenOf(id),
  };
  const conversationRecord = new NodeSeatConversationRecord({
    codex: (name, node) => selectCodexConversation(name, node, codexConversationSources),
    claude: (name, node) => selectClaudeConversation(name, node, claudeConversationSources),
    pi: (name, node) => selectPiConversation(name, node, {
      latest: (session) => sessionNameLookup.latest(session),
      sessionFile: (session) => piAdapter.readSessionFile(sessionName(session)),
      resumeEvidence: (session) => sessionRecords.findResumeContextByName(session),
      resumeToken: (id) => sessionRecords.resumeTokenOf(id),
    }),
    agy: (name, node) => selectAgyConversation(name, node, {
      latest: (session) => sessionNameLookup.latest(session),
      transcriptPath: (session) => agyAdapter.readTranscriptPath(session),
    }),
  });
  // workspaces-siv6.5: late-bound read-only view of agentActivityStore (constructed below at ~1860)
  // so SeatInventoryService, RestoreOrchestrator, and StartupOrchestrator can see generation_mismatch.
  let liveActivityStore: import("./domain/agent-activity-store.js").SeatActivityReadPort | null = null;
  const activityStorePort: import("./domain/agent-activity-store.js").SeatActivityReadPort = {
    getLatestForNode: (query) => liveActivityStore?.getLatestForNode(query) ?? null,
  };
  const seatInventory = new SeatInventoryService({ facts: seatInventoryFacts,
    personaRelease: (node) => evaluatePersonaReleaseDrift(node, personaReleasePorts), conversationRecord, env: process.env, attachCommand: seatAttachCommand, activityStore: activityStorePort });
  const seatDirectory = new FarSeatDirectory(new DbSeatDirectory(db, sessionRecords));
  const sessionRegistry = new SessionRegistry(sessionRecords);
  // The seat context's one writer (workspaces-pocg.10.5.6): every class that records seat state through the port is handed this instance.
  const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  // The rig record's atomic writes (workspaces-pocg.9 U12a-1a): built here, on the connection the repository holds, and refused otherwise.
  const rigRecords = new SqliteRigRecords(db, composedRigRepo);
  const streamStore = new StreamStore(new SqliteStreamItems(db, eventBus, nodeMonotonicClock), eventBus);
  // Explicit source opt-in only. No sink I/O until a separate drain request.
  const shadow = configureShadowCapture(process.env["OPENRIG_SHADOW_CAPTURE"], openPrivateShadowWriter);
  const slowOpLogPath = opts?.slowOpLogPath ?? nodePath.join(OPENRIG_HOME, "logs", "slow-operations.jsonl");
  const slowOpRecorder = opts?.slowOpRecorder ?? (dbPath === ":memory:"
    ? undefined
    : new SlowOpRecorder({
        sink: new SlowOpWorkerSink({ logPath: slowOpLogPath }),
        clock: nodeMonotonicClock,
        wallClock: systemClock,
      }));
  configureSyncSiteRecorder(slowOpRecorder);
  // Instrumentation wiring is observe-only: neither a throwing registration
  // call nor a throwing callback body (streamStore.emit) may abort createDaemon
  // or later wrapped work. Guard both boundaries.
  try {
    slowOpRecorder?.setDegradedHandler?.(({ reason, site }) => {
      try {
        streamStore.emit({
          sourceSession: "daemon@kernel",
          body: `slow-operation instrumentation degraded: ${reason} at ${site}`,
          hintType: "observation",
          hintUrgency: "high",
          hintTags: ["daemon", "slow-operation", "observability-degraded"],
        });
      } catch (error) {
        console.error("[slow-operation] degradation notification failed", error);
      }
    });
  } catch (error) {
    console.error("[slow-operation] setDegradedHandler registration failed", error);
  }
  // PL-004 Phase A revision (R1): queue destination admission is the queue's rule (domain/queue/queue-destination-admission.ts,
  // workspaces-43k2.61 F414); the root wires only its ports: the human registry and the rig registry's names.
  const topologyValidateRig = (sessionRef: string): boolean => admitQueueDestination(sessionRef, {
    loadHumanRegistry: () => loadHumanRegistry(getOpenRigHome(), nodeHumanRegistryFiles),
    rigNamed: (name) => rigRepo.findRigsByName(name).length > 0,
  });
  // Seat absence in positively known local topology is advice, never admission authority. Keep every typed destination intact,
  // including adopted aliases. The decision is the domain's (domain/seat-destination.ts); this only wires its port.
  const topologyDestinationAdvisory = (sessionRef: string) => findUnmatchedDestination(sessionRef, new SqliteLocalSeatDirectory(db, rigRepo));
  // PL-004 Phase A — shared coordination services. Constructed early so
  // both the queueRepo dep slot and inboxHandler can share one instance.
  // Transport is wired after SessionTransport instantiation below via
  // attachTransport().
  // workspaces-6ul: the daemon's settings, passed to every domain object that reads them (the domain's own fallback,
  // DEFAULT_SETTINGS, reads nothing).
  // workspaces-pocg.9 U9a: the one pair of workflow stores on the daemon's connection, shared by the runtime, the routes, the views and the queue's frontier guard.
  const workflowInstancesStore = new SqliteWorkflowInstances(db);
  const workflowStepTrailsStore = new SqliteWorkflowStepTrails(db);
  const daemonSettings = openSettingsStore();
  // pocg.9.10 Q1: the Queue aggregate's persistence ports, one pair over the daemon's connection.
  const queuePorts = sqliteQueuePorts(db);
  const queueRepoInstance = composeQueueRepositoryFromPorts(db, eventBus, queuePorts, {
    clock: systemClock,
    monotonicClock: nodeMonotonicClock,
    settings: daemonSettings,
    loadHumanRegistry: () => loadHumanRegistry(getOpenRigHome(), nodeHumanRegistryFiles),
    wakeSuspendOverride: process.env[WAKE_SUSPEND_OVERRIDE_ENV],
    validateRig: topologyValidateRig,
    destinationAdvisory: topologyDestinationAdvisory,
    // PL-007 (workspaces-pocg.34 F602): the target_repo rule is the queue's; startup gives it the rigs' declared workspaces.
    sourceWorkspaces: sourceWorkspacesFromRigs(rigRepo),
    // OPR.0.4.6.WF3 FR-6 — the frontier close-path guard's predicate,
    // INJECTED here (arch layering pin: the queue never imports the
    // workflow domain; startup wires them — the validateRig precedent).
    workflowFrontierPredicate: createWorkflowFrontierPredicate(workflowInstancesStore),
    // GHOST-STAGE (h): resolve the source seat's atom-B generation for the handoff-nudge Sent: line
    // (same injected-predicate layering — the queue never imports the session domain).
    resolveOccupantGeneration: (sessionName) => sessionRecords.currentGenerationOfSessionName(sessionName),
  });
  // W1 (transactional closure): ONE OutboxHandler shared between the deps slot
  // (sender-side audit surface) and the queue repo's durable wake-intent
  // staging. Same `db`, so a stageWakeIntent() call inside a terminal
  // db.transaction commits atomically with the close + successor create.
  const outboxHandlerInstance = new OutboxHandler(db);
  queueRepoInstance.attachOutbox(outboxHandlerInstance, seatDirectory);
  // PL-004 Phase B — classifier lease manager. Constructed early so both
  // the leaseManager dep slot and project-classifier can share one instance.
  // isAlive is post-attached after whoami-service is constructed.
  const classifierLeasesStore = new SqliteClassifierLeases(db, eventBus);
  const classifierOccupantsInstance = new SqliteClassifierOccupants(db);
  const classifierLeaseManagerInstance = new ClassifierLeaseManager(classifierLeasesStore, eventBus, { occupants: classifierOccupantsInstance, clock: systemClock });
  const classificationAttemptsStore = new SqliteClassificationAttempts(db, classifierLeasesStore);
  // PL-004 Phase B — view-projector. Constructed early so both the
  // viewProjector dep slot and the view-event-bridge can share one instance.
  const viewProjectorInstance = composeViewProjector(db, queuePorts.transitions, queuePorts.items, { clock: systemClock, settings: daemonSettings, includeFixtures: process.env["OPENRIG_VIEW_INCLUDE_FIXTURES"] === "1" });
  // PL-004 Phase B R1 (closes guard BLOCKER 2): wire the view event bridge
  // so queue/inbox/project mutations emit view.changed for affected built-in
  // views. SSE consumers on /api/views/:name/sse now receive change events
  // when underlying state mutates.
  wireViewEventBridge(eventBus, viewProjectorInstance);

  // PL-004 Phase C — watchdog supervision tree. Repository + history-log
  // are constructed early; the policy engine + scheduler are constructed
  // after SessionTransport is available so the engine can wire delivery.
  const watchdogJobsRepoInstance = new SqliteWatchdogJobs(
    db,
    systemClock,
    // GHOST-STAGE (e/Class-B): stamp the arming occupant's generation so a swap can drop its armed jobs.
    (sessionName) => sessionRecords.currentGenerationOfSessionName(sessionName),
  );
  queueRepoInstance.attachWatchdogJobsRepository(watchdogJobsRepoInstance);
  const watchdogAutoRegistration = composeWatchdogAutoRegistration(db, {
    jobsRepo: watchdogJobsRepoInstance,
    settingsStore: openSettingsStore(),
    warn: (message) => { console.warn(message); },
  });
  watchdogSlot.observer = watchdogAutoRegistration;
  // Existing sessions predate the structural mint hook. Audit them at every
  // boot without creating jobs: additive coverage stays loud, core boot stays live.
  watchdogAutoRegistration.assertLiveSeatCoverage();
  const watchdogHistoryLogInstance = new SqliteWatchdogHistory(db);

  // An injected string exec keeps the shell path, so its fake sees every command. OPENRIG_TMUX_SHELL=1 keeps it too.
  const argvExec = opts?.argvExec
    ?? (opts?.tmuxExec || (process.env["OPENRIG_TMUX_SHELL"] === "1" && process.platform !== "win32") ? undefined : execArgvCommand);
  // The seat host is hc. An injected exec keeps the tmux adapter only for the suites not converted yet: no runtime path
  // passes one, so there is no dual host.
  const hcClient = opts?.tmuxExec || opts?.argvExec ? undefined : new HcClient();
  /** The version of the hc core the watch last connected to; `rig health` says so when it is accepted but not the tested one. */
  let hcCoreVersion: string | null = null;
  /** Why the latest core start was refused or failed (connectHcCore), null while starts go through; `rig health` shows it. */
  let hcCoreStartFailure: string | null = null;
  // OF-281: a relaunched seat's Herdr space and tab names are put back through `herdr-app` (rename only; each call bounded to 2 s; no app or no window is a no-op).
  const hcAdapter = hcClient ? new HcAdapter(hcClient, { app: createHerdrAppCli(resolveOnPath("herdr-app", process.env["PATH"]) ?? "herdr-app", undefined, 2000), clock: systemClock, monotonicClock: nodeMonotonicClock }) : undefined;
  // A wrong generation or version throws here: the daemon must not start against a core it can't speak to.
  // Kept, not discarded: stopped at shutdown (index.ts), and a refusal after the first attempt refuses the client's calls.
  const hcCoreWatch = hcClient ? await connectHcCore({ socketPath: hcClient.socketPath, client: hcClient, onCoreVersion: (version) => { hcCoreVersion = version; }, onCoreStartFailure: (why) => { hcCoreStartFailure = why; } }) : undefined;
  // Not a startup gate only: every later call, attach and size watch to this core passes the same pin.
  if (hcClient && hcCoreWatch) pinCallsToCore(hcClient.socketPath, hcCoreWatch);
  const hcDelivery = hcAdapter ? new HcDelivery(hcAdapter.client, hcAdapter, { clock: systemClock }) : undefined;
  // In-process delivery custody cannot survive a daemon restart. Preserve the uncertainty before any sender can run.
  outboxHandlerInstance.reconcileAbandonedDirect(hcDelivery ? "hc" : "tmux");
  // OF-267 (B): the busy report reads a Pi seat's terminal status from the same core the seats run on.
  const seatTerminalStatus = hcClient ? createSeatTerminalStatusReader(hcClient, { clock: nodeMonotonicClock }) : undefined;
  const tmuxAdapter: TmuxAdapter = hcAdapter ?? new TmuxAdapter(opts?.tmuxExec ?? execCommand, undefined, argvExec);
  const hostEnvironment = createNodeHostEnvironment(() => tmuxAdapter.hostKind);
  // The MCP path judgement's file-system reads, naming this host's temp directory as sandbox-writable (never TMPDIR, TMP or TEMP read in the domain); every consumer is handed this one.
  const pathJudgeIo = nodePathJudgeIo(hostEnvironment);
  const cliProbe = createNodeCliProbe();
  const workspaceRepository = createNodeWorkspaceRepository();
  const codexAppServer = createNodeCodexAppServer();
  const authProbe = nodeAuthProbe;
  // The host's process table (domain/process-table.ts), built once and HANDED to each reader as a lister or a home resolver; no reader finds it anywhere else
  // (test/process-table-wiring.test.ts proves each production construction names its dependency).
  const processTable = createNodeProcessTable();
  const nativeListProcesses = nativeProcessListerOf(processTable);
  const listProcessArguments = nativeInboxListerOf(processTable);
  const lenientListProcesses = () => defaultListProcesses(processTable);
  const resolveHomeByPid = homeResolverOf(processTable);
  // 43k2.68: a Codex process's own Codex home (its CODEX_HOME, else its HOME/.codex), for every read of its thread by pid.
  const resolveCodexHomeByPid = codexHomeResolverOf(processTable);
  // The generation receipts' census (coalesces concurrent receipts, rechecks each later read) and thread-id resolver (its cache outlives a request; CODEX_HOME is read once, as it was at load).
  const generationCensus = new ProcessCensus({ freshnessMs: 0, list: censusListerOf(processTable), clock: nodeMonotonicClock });
  const generationThreadIds = new CodexThreadIdResolver({ host: hostEnvironment, codexHome: nonEmptyEnv(process.env["CODEX_HOME"]), resolveHomeDirByPid: resolveHomeByPid, resolveCodexHomeByPid, logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock });
  // The real tmux runs with this process's environment, so its server is the one $TMUX names.
  // An injected exec has no server of its own: printed attach commands stay in the default form.
  setDaemonTmuxServer(opts?.tmuxExec || hcAdapter ? [] : tmuxServerArgs(process.env));
  const guardNodeTargets = new SqliteGuardNodeTargets(db, sessionRecords);
  const deliveryGuard = composeSeatDeliveryGuard(
    db,
    target => db.transaction(() => resolveGuardTarget(db, target, resolveStoredSeatName(db, target)))(),
    id => guardNodeTargets.targetOfNode(id),
    (id, address) => guardNodeTargets.terminalAddressIsUnique(id, address),
    new NodeDeliveryLeaseScope(),
    systemClock,
  );
  deliveryGuard.recoverActivation();
  tmuxAdapter.deliveryGuard = deliveryGuard;

  // Slice 15 — Seat-activity service for the `terminal-active` primitive.
  // Lives at module scope so the projection chain (PsProjectionService,
  // node-inventory enrichment) reads from one source. Default silence
  // window: 3s per slice 15 README. Per-seat silenceWindowSeconds from
  // AgentSpec.profile.activity is currently inert (the poller uses the
  // global default; per-seat windows are not wired to the live poll).
  const seatRuntimeQuery = db.prepare<[string], { runtime: string | null }>("SELECT runtime FROM nodes WHERE id = ?");
  // workspaces-oqvx: a Codex seat reads hc status only through the terminal its current binding names.
  const seatBindingQuery = db.prepare<[string], { attachment_type: string; terminal_address: string | null }>(
    "SELECT attachment_type, terminal_address FROM bindings WHERE node_id = ?");
  const seatCwdQuery = db.prepare<[string], { cwd: string | null }>("SELECT cwd FROM nodes WHERE id = ?");
  const seatActivityService = new SeatActivityService({
    clock: systemClock,
    tmux: tmuxAdapter,
    defaultWindowSeconds: 3,
    eventBus,
    // S19 — the self-report rung, consulted per sweep for seats whose declared inventory staffs
    // it; unreadable = null = the ladder falls, never errors. Claude: its pid.json. workspaces-adn:
    // pi and omp: their runner's sidecar (runner-state.json under the runtime's state root).
    selfReportReader: createSeatSelfReportReader({
      openrigHome: OPENRIG_HOME,
      clock: systemClock,
      runtimeOf: (seatNodeId) => seatRuntimeQuery.get(seatNodeId)?.runtime ?? null,
      readFile: (path) => fs.readFileSync(path, "utf-8"),
      claude: (sessionName, seatNodeId) => {
        const sessionsDir = nodePath.join(seatClaudeHomes.homeOfRunningNode(seatNodeId), "sessions");
        return readClaudeSelfReportEvidence({ sessionsDir, sessionName, seatNodeId });
      },
      // workspaces-oqvx: a Codex seat's own hc status, read from the watch's view (no RPC). No hc core: no answer.
      // workspaces-ljrm: bounded by when the watch last heard the core, since the view outlives a dead stream.
      ...(hcCoreWatch ? { codex: createCodexHcSelfReportReader(() => hcCoreWatch.view(), (seatNodeId) => {
        const row = seatBindingQuery.get(seatNodeId);
        return row ? { attachmentType: row.attachment_type, terminalAddress: row.terminal_address } : null;
      }, () => hcCoreWatch.heardAt()) } : {}),
    }),
    // workspaces-knd: the stub's hooks hold while its runner's alive stamp (its own alive record in the seat's folder) is fresh.
    runnerLivenessReader: createStubRunnerLivenessReader({
      cwdOf: (seatNodeId) => seatCwdQuery.get(seatNodeId)?.cwd ?? null,
      readFile: (path) => fs.readFileSync(path, "utf-8"),
    }),
  });
  // 5b82324b — the STRUCTURAL activity cache (sibling of SeatActivityService). Captures pane TEXT once
  // per running seat per tick + classifies motion STRUCTURALLY, so the `rig ps` ACTIVITY column reflects
  // real liveness for hook-less / stale-hook / turn-boundary seats WITHOUT a per-request capture storm.
  const seatStructuralActivityService = new SeatStructuralActivityService(tmuxAdapter, systemClock);
  // OPR.0.4.3.19 — SeatIdentityReconciler owns the liveness identity verdict
  // (the THIRD axis). Reconciles each running seat's pane PID/command against
  // the registered binding and persists the verdict so node-inventory can gate
  // the running/active green derivations. Started post-bind in index.ts.
  const readinessSettings = openSettingsStore();
  const seatIdentityReconciler = new SeatIdentityReconciler({ listProcesses: nativeListProcesses,
    clock: systemClock,
    runningSeats: new SqliteSeatIdentityRunningSeats(db),
    seatWriter,
    tmux: tmuxAdapter,
    host: hostEnvironment,
    // OF-235: a seat a lifecycle operation holds is not reported lost while the operation runs.
    lifecycleHeld: (nodeId) => deliveryGuard.lifecycleHeld(nodeId),
    lifecycleHeldCount: () => deliveryGuard.lifecycleHeldCount(),
    // OF-247 (a): the ceiling's per-seat term includes the readiness window a seat's launch waits, as the launch resolves it.
    readinessTimeoutMs: () => resolveReadinessTimeoutMs(undefined, readinessSettings, (message) => { process.stderr.write(message); }),
  });

  // Read transcript config from env (passed by CLI via PNS-T02 config surface)
  const transcriptsEnabled = readOpenRigEnv("OPENRIG_TRANSCRIPTS_ENABLED", "RIGGED_TRANSCRIPTS_ENABLED") !== "false";
  const transcriptsPath = nonEmptyEnv(readOpenRigEnv("OPENRIG_TRANSCRIPTS_PATH", "RIGGED_TRANSCRIPTS_PATH"));
  const activityHookUrl = nonEmptyEnv(readOpenRigEnv("OPENRIG_URL", "RIGGED_URL"));
  const openRigPort = nonEmptyEnv(readOpenRigEnv("OPENRIG_PORT", "RIGGED_PORT"));
  const openRigHost = nonEmptyEnv(readOpenRigEnv("OPENRIG_HOST", "RIGGED_HOST"));
  // OPR.0.4.3.28 B2 — self-provision the activity URL so launched seats reach the ingest endpoint without operator shell seeding (the
  // confirmed live break); snapshotted to activity-endpoint.json for the relay file-discovery fallback used by reconcile/restored seats
  // (B3). workspaces-06u5 D3: no activity token; the daemon trusts a report by the address it came from.
  // Derive from the daemon's OWN bound host+port (honors an explicit OPENRIG_HOST
  // single-host bind; wildcard/absent → loopback) so seats post to a reachable
  // address — a hardcoded 127.0.0.1 breaks an explicit tailnet/hostname bind.
  // workspaces-06u5: with a bind plan (every daemon index.ts starts) the URL is the daemon's own listener, the tailnet address; while a
  // default bind waits for that address there is none, so seats get no OPENRIG_URL and no endpoint file is written for this boot.
  const resolvedActivityHookUrl = activityHookUrl ?? (opts?.bindPlan
    ? seatDaemonUrlOfBindPlan(opts.bindPlan, opts.listenPort ?? parseInt(openRigPort ?? "7433", 10))
    : deriveActivityUrl(openRigHost, openRigPort));
  if (resolvedActivityHookUrl !== undefined) writeActivityEndpointFile(OPENRIG_HOME, { baseUrl: resolvedActivityHookUrl });
  const startupSettings = openSettingsStore().resolveConfig();
  const providerAuthEnv = collectAllowlistedProviderAuthEnv(
    startupSettings.recoveryProviderAuthEnvAllowlistRaw,
    process.env,
  );
  const runtimeSessionEnv: Record<string, Record<string, string | undefined>> = {};
  // workspaces-70be: the transcripts folders are resolved once here, to absolute paths against this process's working directory (the
  // one a relative path already meant to the store), and given to the store, to history and to the file routes' protected list, so
  // the folder the file routes refuse is the one the store writes to (review F001).
  const compatibleTranscriptsRoot = nodePath.resolve(hostEnvironment.statePath(TRANSCRIPTS_FOLDER));
  const transcriptsRoot = transcriptsPath === undefined ? compatibleTranscriptsRoot : nodePath.resolve(transcriptsPath);
  const transcriptRotator = new TranscriptRotator({ timers: nodeTimerPort });
  const transcriptStore = new TranscriptStore({
    processIdentity: nodeProcessIdentity,
    clock: systemClock,
    monotonicClock: nodeMonotonicClock,
    settings: daemonSettings,
    files: nodeTranscriptFiles(),
    loopYield: nodeLoopYield,
    enabled: transcriptsEnabled,
    transcriptsRoot,
    rotator: transcriptRotator,
  });
  // workspaces-lxf5 R5: the instance's credential files and its database, refused by the file, plugin and skill routes under every root;
  // workspaces-70be: with every folder the transcripts are written to or read from.
  // The home and the database by absolute path: a relative one meant this process's working directory, as it does to every other
  // reader of OPENRIG_HOME here (relative only when the launch folder was gone before daemon-cwd-anchor could rebase it).
  const instancePaths = instanceCredentialPaths(nodePath.resolve(OPENRIG_HOME), {
    dbPath: dbPath === ":memory:" ? null : nodePath.isAbsolute(dbPath) ? dbPath : `${process.cwd()}${nodePath.sep}${dbPath}`,
    transcriptsRoots: [transcriptsRoot, compatibleTranscriptsRoot],
    legacyRiggedHome: getLegacyRiggedHome(),
  });

  // Shared launch identity/activity env — used by NodeLauncher at launch AND
  // by the seat-handover full-cycle composer when it creates a successor
  // session (OPR.0.4.3.04), so a handed-over successor self-identifies +
  // reports activity exactly like a launched seat.
  const { inheritedGitConfig } = await import("./domain/seat-launch-environment.js");
  const launchSessionEnv: Record<string, string | undefined> = {
    PATH: process.env["PATH"],
    OPENRIG_HOME,
    OPENRIG_PORT: openRigPort,
    OPENRIG_HOST: openRigHost,
    OPENRIG_URL: resolvedActivityHookUrl,
    ...providerAuthEnv,
    HOME: daemonHome,
    USER: process.env["USER"],
    LOGNAME: process.env["LOGNAME"],
    CODEX_HOME: codexHome,
    // workspaces-f286 review F2: the git config a seat inherits from this process, so the seat's git hook override appends after it.
    ...inheritedGitConfig(process.env),
  };
  // workspaces-o9o.50: the rig-bin git shim is refreshed at every daemon start, not only at a seat launch. Running seats
  // exec <OPENRIG_HOME>/rig-bin/git on every git call, so without this a deploy reaches them only when some seat launches
  // on that host (stu and mbp ran the pre-o9o.2 shim after releases 1 and 2). Same OPENRIG_HOME the seats get.
  try {
    const shimHome = launchSessionEnv["OPENRIG_HOME"];
    if (shimHome === undefined) throw new Error("launchSessionEnv.OPENRIG_HOME is missing");
    const shimRefresh = await refreshGitWorktreeShim(shimHome, nodeShimFiles);
    if (shimRefresh.kind === "refused") {
      console.error(`[openrig] ${describeShimRefresh(shimRefresh)}; running seats keep whatever is there`);
    } else {
      console.log(`[openrig] ${describeShimRefresh(shimRefresh)}`);
    }
  } catch (err) {
    console.error(`[openrig] git worktree shim: refresh failed (${(err as Error).message}); running seats keep whatever is there`);
  }
  // OPR.0.4.6.02 S1 — ONE shared tmux option-defaults applier, injected into
  // BOTH NodeLauncher and (via AppDeps → the seat-handover route) the fresh
  // successor launcher, so every fresh seat gets the same mouse/status/
  // clipboard defaults and the server-scope defaults assert once per daemon
  // lifetime (shared memo). The status-bar read resolves `terminal.status_bar`
  // FRESH per launch (resolveOne re-reads the config file) so an operator flip
  // applies to the NEXT launch without a daemon restart; a resolution failure
  // falls back to off (bar hidden).
  const tmuxOptionSettings = openSettingsStore();
  const tmuxOptionDefaults = new TmuxOptionDefaultsApplier({
    hasCommand: (bin) => cliProbe.toolPresent(bin),
    tmuxAdapter,
    terminalOptions: { supported: tmuxAdapter.terminalOptionDefaultsSupported },
    platform: opts?.tmuxOptionPlatform,
    readTmuxOptionDefaults: () => {
      try {
        return { statusBar: tmuxOptionSettings.resolveOne("terminal.status_bar").value === true };
      } catch {
        return { statusBar: false };
      }
    },
  });
  const { SeatLaunchEnvironment } = await import("./domain/seat-launch-environment.js");
  // OF-200 review F3: a seat respawned after this daemon restarted keeps the daemon URL and the shim PATH, which a label cannot hold.
  // OF-205 (a): the runtime that picks the extra env layer is the node record's, found by the seat's node id AND session name together, not the label's.
  const seatRuntimeStmt = db.prepare("SELECT n.runtime AS runtime FROM nodes n JOIN sessions s ON s.node_id = n.id WHERE n.id = ? AND s.session_name = ? LIMIT 1");
  hcAdapter?.rebuildSeatEnvFrom((identity) => seatRestartEnv(identity, {
    sessionEnv: launchSessionEnv,
    runtimeSessionEnv,
    host: hostEnvironment,
    runtimeOf: (labels) => {
      const nodeId = labels["OPENRIG_NODE_ID"], sessionName = labels["OPENRIG_SESSION_NAME"];
      if (!nodeId || !sessionName) return undefined;
      return (seatRuntimeStmt.get(nodeId, sessionName) as { runtime: string | null } | undefined)?.runtime ?? undefined;
    },
  }));
  const { nodeSeatLaunchEnvironmentFiles } = await import("./adapters/node-seat-launch-environment-files.js");
  const seatLaunchEnvironment = new SeatLaunchEnvironment(tmuxAdapter, launchSessionEnv, nodeMonotonicClock, process.cwd(), nodeSeatLaunchEnvironmentFiles, undefined, configuredCodexHome);
  // OF-183: only the host's installed daemon may change the shared ~/.codex/config.toml (see codex-config-write-policy.ts).
  const { startupCodexConfigWritePolicy } = await import("./adapters/node-codex-config-write-policy-files.js");
  const codexConfigWritePolicy = startupCodexConfigWritePolicy(import.meta.dirname, OPENRIG_HOME, hostEnvironment);
  // U12c-4c: the in-flight launch ledger, built ONCE here and shared by NodeLauncher, SeatHandoverService (through the seat route) and the hook route (workspaces-pocg.9.7).
  const launchGenerations = new LaunchGenerations({ records: sessionRecords, ledger: new InMemoryLaunchLedger(), ids: { next: () => randomUUID() } });
  // workspaces-8en0: the per-seat launch credentials, one instance: NodeLauncher and the handover mint at launch, both terminal adapters mint
  // at a respawn, and the request middleware resolves (server.ts).
  // workspaces-8en0 §8.3: the acting routes that enforce the credential. Read once at start (a change needs a daemon restart, like any other setting);
  // an id that names no acting route enforces nothing and is said loudly, never guessed into a route.
  const seatCredentialEnforce = parseSeatCredentialEnforce(String(daemonSettings.resolveOne("identity.seat_credential.enforce").value));
  const seatCredentials = new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records: sessionRecords, enforcementEnabled: seatCredentialEnforce.routes.size > 0 });
  try { seatCredentials.pruneExpiredRevocations(); } catch { console.warn("[seat-credentials] expired credential records could not be pruned."); }
  tmuxAdapter.issueSeatCredentialsWith(seatCredentials.respawnIssuer());
  if (seatCredentialEnforce.unknown.length > 0) {
    console.error(`[openrig] identity.seat_credential.enforce names no acting route: ${seatCredentialEnforce.unknown.join(", ")} (ignored). Acting routes: ${SEAT_ACTING_ROUTES.join(", ")}`);
  }
  if (seatCredentialEnforce.routes.size > 0) console.log(`[openrig] seat credential enforced on: ${[...seatCredentialEnforce.routes].join(", ")}`);
  const personaLaunchWriter = new SqlitePersonaLaunchWriter(db);
  const personaDeliveryEvidence = new NodePersonaDeliveryEvidence(deployedAgentsReleaseRoot());
  const nodeLauncher = composeNodeLauncher(composedRigRepo, { seatWriter, workspaceRepository, launchGenerations, seatCredentials, personaLaunchWriter,
    host: hostEnvironment,
    credentialFiles: nodeCredentialFileReader, // workspaces-o9o.151: judges a codex seat's auth.json link
    codexSeatHomeFs: nodeCodexSeatHomeFs,
    cwdFs: nodeCwdFs,
    projectRigFiles: nodeProjectRigFiles,
    db,
    sessionRegistry, sessionRecords,
    eventBus,
    tmuxAdapter,
    transcriptStore,
    sessionEnv: launchSessionEnv,
    runtimeSessionEnv,
    tmuxOptionDefaults,
    // workspaces-o9o.10: read-only, for the warning when a seat's own Claude home sets no model.
    claudeHomeRead: { exists: (p) => fs.existsSync(p), isDirectory: (p) => fs.statSync(p).isDirectory(), readFile: (p) => fs.readFileSync(p, "utf8") },
    // workspaces-o9o.50: the git worktree shim's file port (the same adapter as the daemon-start refresh above).
    shimFiles: nodeShimFiles,
    clock: systemClock,
    codexConfigWritePolicy,
  });

  const snapshotRepo = new SqliteSnapshotRepository(db);
  const checkpointStore = new SqliteCheckpointStore(db);
  const podRepo = new SqlitePodRepository(db);
  const snapshotCapture = new SqliteSeatRehydrateCapture({ db, composedRigRepo, sessionRegistry, sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db), podRepo });
  const claudeManagedLaunch = composeClaudeManagedLaunch(db, { ...launchSessionEnv, CLAUDE_CONFIG_DIR: process.env["CLAUDE_CONFIG_DIR"] }, {
    OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN: process.env["OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN"],
  }, () => seatLaunchEnvironment.pathHead(), cliProbe);
  // Native comms step 3: `transport.native_claude`, read at every launch and every send decision (a changed setting
  // reaches the next launch and the next send; seats need a relaunch to carry the inbox setting).
  // OF-180 N4: the answer is kept until the settings file or the env override changes (one stat per decision, no parse).
  const nativeClaudeEnabled = nativeClaudeFlag(openSettingsStore(), hostEnvironment, settingsFileSignature);
  // workspaces-o9o.123: the launch adapter (built below) records Code Mode's one-time answer for a code_mode seat's restore too; this
  // runs only at restore time, after it exists.
  const claudeMcpConfigRoot = nodePath.join(OPENRIG_HOME, "state", "claude-mcp");
  const claudeLspWrapperRoot = nodePath.join(OPENRIG_HOME, "state", "claude-lsp");
  const readSeatMcpBySession = (sessionName: SessionName) => {
    const current = sessionNameLookup.latest(sessionName);
    return current ? readSeatMcpServers(db, current.nodeId) : { ok: true as const, servers: [] };
  };
  const claudeResume = new ClaudeResumeAdapter(tmuxAdapter, { listProcesses: nativeListProcesses, claudeManagedLaunch, seatLaunchEnvironment, nativeInboxEnabled: nativeClaudeEnabled,
    prepareCodeMode: (binding) => claudeAdapter.ensureCodeModeAccepted(binding),
    prepareGlobalSkills: (binding) => claudeAdapter.ensureGlobalSkillSeeds(binding),
    readSeatMcpServers: (nodeId: NodeId) => readSeatMcpServers(db, nodeId),
    mcpTrustIo: pathJudgeIo,
    mcpConfigRoot: claudeMcpConfigRoot,
    lspWrapperRoot: claudeLspWrapperRoot });
  // #275: one reader for both Codex launch adapters, with the PATH, HOME and CODEX_HOME a seat session gets.
  const readCodexNetworkDefault = codexNetworkDefaultReader(codexAppServer, { monotonicClock: nodeMonotonicClock, launchPath: process.env["PATH"], home: daemonHome, codexHome });
  // Per-seat Codex MCP servers: the server NAMES the other Codex config layers define for a launch (the shared
  // config every seat home links to, the seat's selected profile copy, project .codex layers), which a
  // `-c mcp_servers.<name>` override would merge with. Read only for a seat with a switched-on server.
  const existingMcpServerNames = (launch: { cwd: string; sessionName: string; profile: string | null }) => codexConfigServerNames(codexConfigLayerFiles({
    sharedCodexHome: codexHome, seatCwd: launch.cwd,
    profileFile: launch.profile ? nodePath.join(codexSeatHomePath(OPENRIG_HOME, launch.sessionName), `${launch.profile}.config.toml`) : null,
  }), pathJudgeIo);
  // workspaces-o9o.46: resolved once at boot, which is also where a tree left at ~/.openrig/shared-docs by a non-default home is
  // reported (once; nothing is moved).
  const sharedDocsRootPath = resolveSharedDocsRoot();
  const prepareTeamWorkspace = (sessionName: string) => prepareCodexTeamWorkspace(sessionName,
    openSettingsStore().resolveConfig().workspaceRoot, sharedDocsRootPath, daemonHome, osRealPath, nodeMkdirRecursive);
  // S2: a Codex seat's restart settles its seen store against the thread's rollout. `contextUsageStore` is read at the restart, not here.
  const messagePumpEnabled = openSettingsStore().resolveOne("transport.message_pump").value === true;
  const seatMessages = new MessageStore(db);
  // workspaces-pocg.9 U11a-3: the outbox row's two lifecycles, built once here (the composition root) and injected down the chain: RestoreOrchestrator -> StartupOrchestrator -> SessionTransport.
  const outboxPorts: OutboxPorts = { outbox: outboxHandlerInstance, seatMessages, seatDirectory };
  // OF-278: the questions seats put to the human, and the messages that wait behind them.
  const { SqliteSeatQuestionStore } = await import("./adapters/seat-question-store.js");
  const { heldMessagesOf, lacksSettingNote } = await import("./domain/seat-messaging/held-messages.js");
  const seatQuestionStore = new SqliteSeatQuestionStore(db);
  // Each consumer registers its own (S4), before the pump starts.
  const messageObligations = new MessageObligations();
  const seenRetention = { isMessageOpen: (id: string) => outboxHandlerInstance.hasOpenMessage(id) };
  const reconcileCodexSeat = async (sessionName: SessionName, threadId: string | null): Promise<void> => {
    const settle = (thread: Parameters<typeof reconcileCodexSeatGate>[2]): void => {
      const { cleared } = reconcileCodexSeatGate(new HookSeenStore(seatGateRoot(OPENRIG_HOME), systemClock), sessionName, thread, seenRetention);
      // Rows in `cleared` did not arrive: the pump resends them.
      if (messagePumpEnabled) for (const marker of cleared) seatMessages.reopenCleared(messageId(marker.id), marker.nonce);
    };
    if (threadId === null) { settle(null); return; }
    const lookNow = () => contextUsageStore.lookForSeatCodexRollout(threadId, sessionName);
    const look = lookNow();
    settle({ id: threadId, look });
    // Settled as unknown before the wait, so that the pump is not told seen meanwhile.
    if (look.kind === "held") settle({ id: threadId, look: await lookUntilAnswered(lookNow, { clock: nodeMonotonicClock, sleep: nodeSleep }) });
  };
  opts?.onCodexReconcileReady?.(reconcileCodexSeat);
  const codexResume = new CodexResumeAdapter(tmuxAdapter, { mcpTrustIo: pathJudgeIo, listProcesses: nativeListProcesses, reconcileSeatGate: reconcileCodexSeat, prepareTeamWorkspace, seatLaunchEnvironment, codexHome: configuredCodexHome, launchPath: process.env["PATH"], detectDaemonSupport: codexDaemonSupportProbe(cliProbe, process.env["PATH"], undefined, configuredCodexHome), detectVersion: codexVersionProbe(process.env["PATH"], undefined, configuredCodexHome), readNetworkDefault: readCodexNetworkDefault, existingMcpServerNames });
  // OPR.0.4.6.PI1 — the Pi seat-state root + the compiled runner entry (daemon
  // dist). Shared by the Pi runtime adapter, the resume adapter, and the
  // resume-token capture sidecar reader.
  const piStateRoot = nodePath.join(OPENRIG_HOME, PI_STATE_FOLDER);
  const piRunnerEntryPath = nodePath.resolve(import.meta.dirname, "./adapters/pi-runner.js");
  // OPR.0.7.0.2: Pi seats report cost facts from persisted entries only while usage.pi_cost_facts is on;
  // read at each launch and resume, so the switch takes effect at the next one.
  // A Pi or OMP seat's extra environment names (spec env_passthrough), by session name, for every launch and resume.
  // The three retained spec fields (env_passthrough, model_overrides, pi.link_operator_models) are read from the node, by session name,
  // at every launch and resume (OF-283: see adapters/pi-retained-field-lookups.ts); no launch path reads the spec for them.
  const piRetained = piRetainedFieldLookups(db, rigRepo);
  const piEnvPassthroughFor = (...args: Parameters<typeof piRetained.envPassthroughFor>) => piRetained.envPassthroughFor(...args);
  // A Pi seat's model overrides (spec model_overrides, OF-270), by session name, for every launch and resume. A stored value
  // that is no longer valid throws, so that launch refuses instead of starting with a window the spec did not state.
  const piModelOverridesFor = (...args: Parameters<typeof piRetained.modelOverridesFor>) => piRetained.modelOverridesFor(...args);
  // OF-279: the host's operator Pi login folder (pi.operator_login_dir; "" = unset = no link), read at each launch and resume.
  // An invalid stored value (the setting validates on write, so this is a hand-edited file) reads as unset: nothing is linked.
  const piOperatorLoginDir = (): string | undefined => {
    try {
      const value = openSettingsStore().resolveOne("pi.operator_login_dir").value;
      return typeof value === "string" && value.trim() ? value : undefined;
    } catch { return undefined; }
  };
  // workspaces-oqgv / workspaces-mm6ov: the protected list's read of pi.operator_login_dir. Unlike piOperatorLoginDir above,
  // read strictly without silent fallback so an unreadable file or invalid value throws and the file routes fail closed.
  const piOperatorLoginDirOrThrow = (): string | null => {
    const { source, raw } = openSettingsStore().resolveRawStrict("pi.operator_login_dir");
    if (source === "unset") return null;
    if (typeof raw !== "string") throw new Error("Invalid pi.operator_login_dir: expected a path string");
    if (raw !== raw.trim() || raw.includes("\0")) throw new Error(`Invalid pi.operator_login_dir: got ${JSON.stringify(raw)}`);
    return raw;
  };
  // OF-279: the member's pi.link_operator_models, by session name, for every launch and resume (like the model overrides).
  const piLinkOperatorModelsFor = (...args: Parameters<typeof piRetained.linkOperatorModelsFor>) => piRetained.linkOperatorModelsFor(...args);
  // workspaces-sgwi: the member's pi.skills, by session name, for provisioning, launch, and resume.
  const piSkillsFor = (...args: Parameters<typeof piRetained.piSkillsFor>) => piRetained.piSkillsFor(...args);
  const piUsageFactsEnabled = (): boolean => {
    try { return openSettingsStore().resolveOne("usage.pi_cost_facts").value === true; } catch { return false; }
  };
  // OPR.0.7.0.2 K4: Pi seats look up OpenRouter's actual charge only while usage.pi_openrouter_charge is on (and
  // only alongside usage.pi_cost_facts); read at each launch and resume.
  const piOpenRouterChargeEnabled = (): boolean => {
    try { return openSettingsStore().resolveOne("usage.pi_openrouter_charge").value === true; } catch { return false; }
  };
  const piLaunchMode = resolvePiLaunchMode({ env: process.env });
  const piResume = new PiResumeAdapter(
    tmuxAdapter,
    { readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }) },
    { stateRoot: piStateRoot, runnerEntryPath: piRunnerEntryPath },
    { seatLaunchEnvironment, usageFactsEnabled: piUsageFactsEnabled, openRouterChargeEnabled: piOpenRouterChargeEnabled, envPassthroughFor: piEnvPassthroughFor, modelOverridesFor: piModelOverridesFor, operatorLoginDirFor: piOperatorLoginDir, linkOperatorModelsFor: piLinkOperatorModelsFor, piSkillsFor, launchMode: piLaunchMode, readSeatMcpServersFor: readSeatMcpBySession, mcpTrustIo: pathJudgeIo },
  );
  // workspaces-o9o.25 / workspaces-oc6z: what a path is on disk without following a symlink.
  const lstatKind = (p: string): "file" | "directory" | "symlink" | "other" | null => {
    try { const st = fs.lstatSync(p); return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other"; }
    catch { return null; }
  };
  // workspaces-dlno.5 F1: rmdir only (never recursive) for directories the agy explicit-skill reconcile emptied; a directory that
  // still holds anything answers false and is kept.
  const removeEmptyAgySkillDir = (p: string): boolean => {
    try {
      fs.rmdirSync(p);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return false;
      throw err;
    }
  };
  const mkdir0700 = (p: string): void => {
    fs.mkdirSync(p, { mode: 0o700 });
    fs.chmodSync(p, 0o700);
  };
  const writeFileAtomic0600 = (p: string, c: string | Uint8Array, mode = 0o600): void => { writeFileAtomicWithMode(p, c, mode); };
  const agyStateRoot = nodePath.join(OPENRIG_HOME, "state", "agy");
  const agyStatusHookPath = nodePath.resolve(import.meta.dirname, "../assets/agy-status-hook.mjs");
  const agyPreToolUseGuardBridgePath = nodePath.resolve(import.meta.dirname, "../assets/agy-pre-tool-use-guard.mjs");
  const readAgyPreToolUseGuardSetting = (): AgyPreToolUseGuardSetting => {
    try {
      return parseAgyPreToolUseGuardCommand(openSettingsStore().resolveRawStrict("runtime.agy.pre_tool_use_guard").raw);
    } catch (err) {
      return { kind: "invalid", error: err instanceof Error ? err.message : String(err) };
    }
  };
  const operatorGeminiConfigDir = nodePath.join(daemonHome, ".gemini", "config");
  const agyEnvSkillSources = parseAgySkillSourceDirs(process.env["OPENRIG_AGY_SKILL_SOURCES"]);
  // workspaces-dlno.5 F1: resolve rig-declared `skill_sources` from the rig's recorded `spec_source`
  // at preflight/launch/resume time (zero DB column or migration), bounded by mcpTrust + specTreeRoot;
  // additive OPENRIG_AGY_SKILL_SOURCES still works for tests/operator overrides.
  const agyExplicitSkillSources = agySkillSourceLookup(db, rigRepo, {
    trustedSpecRoots: () => mcpTrust.specRoots(),
    io: pathJudgeIo,
    recordedExactDepthRoot: () => mcpTrust.exactDepthRoot(),
    runningInstall: () => mcpTrust.runningInstall(),
    hostSelector: () => specHostSelector(),
    envSources: agyEnvSkillSources,
  });
  const isSharedCwdAgents = (cwdAgentsPath: string): boolean => isCwdAgentsSharedByOtherRuntime(rigRepo, cwdAgentsPath);
  const agyResume = new AgyResumeAdapter(
    tmuxAdapter,
    { readFile: (p: string) => fs.readFileSync(p, "utf-8"), readFileBytes: (p: string) => fs.readFileSync(p), writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }), readdir: (dir: string) => fs.readdirSync(dir), removeFile: (p: string) => { fs.unlinkSync(p); }, removeEmptyDir: removeEmptyAgySkillDir, realpath: (p: string) => fs.realpathSync(p), statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => { fs.chmodSync(p, m); }, lstat: lstatKind, mkdir0700, writeFileAtomic: writeFileAtomic0600, writeFileBytesAtomic: writeFileAtomic0600, guardedRead: nodeGuardedReadOps },
    { stateRoot: agyStateRoot, statusHookPath: agyStatusHookPath },
    { seatLaunchEnvironment, operatorGeminiConfigDir, daemonHome, daemonXdgConfigHome: process.env["XDG_CONFIG_HOME"], explicitSkillSources: agyExplicitSkillSources, preToolUseGuardBridgePath: agyPreToolUseGuardBridgePath, preToolUseGuard: readAgyPreToolUseGuardSetting, preToolUseGuardProbe: nodeAgyPreToolUseGuardBinaryProbe, workspaceRepository, isSharedCwdAgents },
  );
  // Services infrastructure (RigEnv) — created early so restore/bootstrap can use it
  const { ComposeServicesAdapter } = await import("./adapters/compose-services-adapter.js");
  const { ServiceOrchestrator } = await import("./domain/service-orchestrator.js");
  const composeAdapter = new ComposeServicesAdapter(opts?.tmuxExec ?? execCommand);
  const serviceOrchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter, clock: systemClock, monotonicClock: nodeMonotonicClock });

  // workspaces-o9o.8/o9o.71: one seat lease store, read by the seat routes (rig seat lease, rig seat launch) and by restore.
  const seatLeaseStore = new SeatLeaseStore(nodePath.join(OPENRIG_HOME, "state", "seat-leases"));
  const startupStore = sqliteStartupReadPorts(db);
  const { startupRecords } = startupStore;
  const seatHistory = new SqliteSeatHistoryFacts(db);
  const launchObservations = new SqliteAppliedLaunchObservations(db);
  const seatHomeAgentsPath = (runtime: string, sessionName: SessionName): string | null =>
    runtime === "codex"
      ? nodePath.join(codexSeatHomePath(OPENRIG_HOME, sessionName), "AGENTS.md")
      : runtime === "pi"
        ? nodePath.join(piSeatPaths(nodePath.join(OPENRIG_HOME, "state", "pi"), sessionName).agentDir, "AGENTS.md")
        : runtime === "agy"
          ? agySeatPaths(agyStateRoot, sessionName).agentsMdPath
          : null;
  const rigTopologyFacts = new SqliteRigTopologyFacts(db);
  const composedRestore = composeRestoreOrchestrator({ clock: systemClock, launchObservations, seatEffortReads: new SqliteSeatReader(db), seatInventoryFacts, seatHistory, startupStore, continuityStates: new SqliteContinuityStates(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter, outboxPorts, workspaceRepository, listProcesses: nativeListProcesses, personaLaunchWriter, personaDeliveryEvidence, activityStore: activityStorePort,
    settings: daemonSettings,
    // workspaces-l6g3: a restore that leaves a seat failed, awaiting a decision or parked tells the rig's Chief of Staff and the operator.
    notifyHeldSeats: restoreHeldSeatNotifier({ topology: rigTopologyFacts, queue: queueRepoInstance, rigNameOf: (rigId) => rigRepo.getRig(rigId)?.rig.name ?? null, log: (line) => { console.log(line); } }),
    db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
    checkpointStore, nodeLauncher, tmuxAdapter, host: hostEnvironment, launchLines: tmuxAdapter, claudeResume, codexResume, piResume, agyResume,
    piIdentityReader: (sessionName) => piAdapter.readLiveIdentity(sessionName),
    seatHomeAgentsPath,
    seatHomeFs: nodeSeatHomeAgentsFsOps,
    transcriptStore, serviceOrchestrator,
    seatLeases: nodeRelaunchChecks(seatLeaseStore),
    // OF-32: a seat restored fresh re-reads its rig's spec through the same reader `rig seat launch --fresh` uses.
    // The instantiator is built further down; a restore only runs once the daemon is serving.
    seatStartupSource: {
      readSeatStartupFromSpec: (input) => podInstantiator.readSeatStartupFromSpec(input),
      projectSeatSkills: (skills) => podInstantiator.projectSeatSkills(skills),
    },
  });
  const restoreOrchestrator = composedRestore.orchestrator;

  // Reconcile all managed rigs — marks stale sessions as detached.
  // Capture aggregate counts and log a compact summary so cold-start truth
  // repair is visible in daemon output instead of silently swallowed.
  logStartupPhase("reconcile begin");
  const reconciler = composeReconciler(db, { sessionRecords, eventBus, tmuxAdapter });
  const rigs = rigRepo.listRigs();
  let reconcileChecked = 0;
  let reconcileDetached = 0;
  let reconcileErrors = 0;
  for (const rig of rigs) {
    try {
      const result = await reconciler.reconcile(rig.id);
      reconcileChecked += result.checked;
      reconcileDetached += result.detached;
      reconcileErrors += result.errors.length;
      for (const e of result.errors) {
        try {
          console.warn(`startup reconcile warning: rig=${rig.id} session=${e.sessionId} error=${e.error}`);
        } catch { /* logging must never throw */ }
      }
    } catch (err) {
      reconcileErrors += 1;
      try {
        console.warn(`startup reconcile warning: rig=${rig.id} error=${err instanceof Error ? err.message : String(err)}`);
      } catch { /* logging must never throw */ }
    }
  }
  // OF-177: listRigs() above hides archived rigs, so their stale 'running' rows were never reconciled.
  try {
    const archived = await reconciler.reconcileArchivedRigs();
    reconcileChecked += archived.checked;
    reconcileDetached += archived.detached;
    reconcileErrors += archived.errors.length;
    for (const e of archived.errors) {
      try {
        console.warn(`startup reconcile warning: archived session=${e.sessionId} error=${e.error}`);
      } catch { /* logging must never throw */ }
    }
  } catch (err) {
    reconcileErrors += 1;
    try {
      console.warn(`startup reconcile warning: archived rigs error=${err instanceof Error ? err.message : String(err)}`);
    } catch { /* logging must never throw */ }
  }
  try {
    console.log(`startup reconcile: rigs=${String(rigs.length)} checked=${String(reconcileChecked)} detached=${String(reconcileDetached)} errors=${String(reconcileErrors)}`);
  } catch { /* logging must never throw */ }

  logStartupPhase("reconcile end");
  // Transcript rotators are process-local. Reattach them after lifecycle
  // reconciliation so surviving tmux sessions keep ingesting across daemon
  // restarts while genuinely detached sessions stay excluded.
  try {
    await resumeRunningTranscriptCaptures(sessionRecords, tmuxAdapter, transcriptStore);
  } catch (err) {
    try {
      console.warn(`startup transcript capture warning: ${err instanceof Error ? err.message : String(err)}`);
    } catch { /* logging must never throw */ }
  }

  const rigSpecExporter = composeRigSpecExporter(composedRigRepo, { sessionRegistry, sessionRecords, podRepo });
  // workspaces-o9o.65, reconciled in o9o.11: the Pi a seat launches, resolved on the PATH of a login shell started the way a seat's is
  // (hostReadiness's probe terminal, defined below; read only when a preflight runs). A test that injects its own exec gets no probe
  // (the daemon-PATH notice, which says so).
  const probeSeatRuntime = opts?.tmuxExec ? undefined : seatRuntimeProbe({ seatPath: () => hostReadiness.seatPath() });
  const rigSpecPreflight = composeRigSpecPreflight(composedRigRepo, {
    tmuxAdapter, host: hostEnvironment, cwdFs: nodeCwdFs, probeExec: nodeRuntimeProbeExec(opts?.tmuxExec ?? execPreflightCommand), probeSeatRuntime,
  });
  const rigInstantiator = composeRigInstantiator({
    db, inventory: seatInventory, composedRigRepo, sessionRegistry, sessionRecords, eventBus, nodeLauncher, preflight: rigSpecPreflight, tmuxAdapter,
  });

  logStartupPhase("transcript resume complete");
  // Phase 4: Package install services
  const packageRepo = new SqlitePackageRepository(db);
  const installRepo = new SqliteInstallRepository(db);
  const engineFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, content: string) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src: string, dest: string) => { fs.copyFileSync(src, dest); },
    deleteFile: (p: string) => { fs.unlinkSync(p); },
  };
  const installEngine = new InstallEngine(installRepo, engineFsOps, eventBus);
  const verifierFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
  };
  const installVerifier = new InstallVerifier(installRepo, packageRepo, verifierFsOps);

  // Phase 5: Bootstrap services
  const bootstrapRepo = new BootstrapRepository(new SqliteBootstrapRecords(db));
  const exec = opts?.tmuxExec ?? execCommand;
  // Runtime --version/--help probes are bounded and end their process group: startup awaits the Codex probe
  // before it listens (fresh DB), so a hung binary must not hold it. An injected test exec keeps probing as given.
  const runtimeVerifications = new SqliteRuntimeVerifications(db);
  const runtimeVerifier = new RuntimeVerifier({ clock: systemClock, exec, verifications: runtimeVerifications, hcHello: () => new HcClient().hello(), ...(opts?.tmuxExec ? {} : { probeExec: boundedProbeExec() }) });
  const probeRegistry = new RequirementsProbeRegistry(nodeRequirementsProbe(exec));
  const externalInstallPlanner = new ExternalInstallPlanner();
  const externalInstallExecutor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: nodeMonotonicClock });
  const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier, eventBus });
  const resolverFsOps = {
    ...guardedAgentRefFsOps,
    agentsReleaseRoot: deployedAgentsReleaseRoot(),
    pathJudgeIo,
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
    listFiles: (dirPath: string) => {
      const results: string[] = [];
      /** Walk installation files and collect their relative paths. */
      function walk(dir: string, prefix: string) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) walk(nodePath.join(dir, entry.name), nodePath.join(prefix, entry.name));
          else results.push(prefix ? nodePath.join(prefix, entry.name) : entry.name);
        }
      }
      walk(dirPath, "");
      return results;
    },
  };
  // The bundle context's file and archive I/O is built here, once (workspaces-egy6.1).
  const bundleIo = createNodeBundleIo(hostEnvironment);
  const bundleSourceResolver = new BundleSourceResolver({ fsOps: resolverFsOps, host: hostEnvironment, archive: bundleIo.archive, reader: bundleIo.reader, writer: bundleIo.writer, clock: systemClock });
  // Pod-aware instantiator (AgentSpec reboot)
  const { reconcileSkillLoadout } = await import("./domain/skill/skill-catalog.js");
  const { ClaudeCodeAdapter } = await import("./adapters/claude-code-adapter.js");
  // P20 — the projection manifest: record-at-apply so the projector can later
  // discriminate a stale re-projection (safe overwrite) from an operator edit (protect).
  const { SqliteProjectionManifest } = await import("./adapters/sqlite-projection-manifest.js");
  const { hashContent } = await import("./domain/conflict-detector.js");
  const projectionManifestStore = new SqliteProjectionManifest(db);
  // workspaces-o9o.25: which seats still project each file of a seat plugin copy (plugin_copy_claims, migration 132).
  const { SqlitePluginCopyClaims } = await import("./adapters/sqlite-plugin-copy-claims.js");
  const pluginCopyClaims = new SqlitePluginCopyClaims(db);
  // atom-4b — probe the manifest's readability AT BOOT. A rare per-lookup throw protects that one
  // target (conflict-detector: broken≠absent → operator_conflict); but a WHOLE-TABLE-unreadable
  // manifest degrades EVERY projection to protect — no overwrite ever applies — a safe but otherwise
  // SILENT systemic degrade. Warn loudly at boot so the operator knows projections are held pending a
  // DB repair, rather than silently discovering nothing projects.
  if (!projectionManifestStore.isReadable()) {
    console.warn(
      "projection-manifest UNREADABLE at boot — every projection will degrade to PROTECT (no overwrites apply) until the DB is repaired; investigate projection_manifest (migration 064).",
    );
  }
  const { CodexRuntimeAdapter } = await import("./adapters/codex-runtime-adapter.js");
  const { PiRuntimeAdapter } = await import("./adapters/pi-runtime-adapter.js");
  const { AgyRuntimeAdapter } = await import("./adapters/agy-runtime-adapter.js");

  const startupOrchestrator = composeStartupOrchestrator(composedRigRepo, { clock: systemClock, monotonicClock: nodeMonotonicClock, sleep: nodeSleep, launchObservations, seatInventoryFacts, seatHistory, seatWriter, outboxPorts, listProcesses: nativeListProcesses, readinessSettings: daemonSettings, readinessWarning: (message) => { process.stderr.write(message); }, db, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), sessionRecords, eventBus, tmuxAdapter, host: hostEnvironment, launchLines: tmuxAdapter, readFile: (p: string) => fs.readFileSync(p, "utf-8"), guardedRead: nodeGuardedReadOps, personaLaunchWriter, personaDeliveryEvidence, activityStore: activityStorePort });
  const runtimeSettings = openSettingsStore().resolveConfig();
  // workspaces-vj3vg: OpenRig's global skill seeds for a seat launched or restored on its own Claude home. The plugin setup below
  // sets it; until it has run (or when it failed), a launch is told its home was not seeded and goes ahead.
  const globalSkillSeeding: { seedClaudeHome: ((claudeHome: string) => string[]) | null } = { seedClaudeHome: null };
  const seedSeatClaudeHome = (claudeHome: string): string[] =>
    globalSkillSeeding.seedClaudeHome?.(claudeHome) ?? [`global skills: not seeded into ${claudeHome}: the daemon's plugin setup has not completed`];
  const claudeAdapter = new ClaudeCodeAdapter({ workspaceRepository, listProcesses: nativeListProcesses, tmux: tmuxAdapter, seatLaunchEnvironment, claudeManagedLaunch, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), readFileBytes: (p: string) => fs.readFileSync(p), readPersonaRole: readPersonaRoleBytes, writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, rewriteGuarded: (p: string, policy, mutate, options) => rewriteGuardedFile(p, policy, mutate, options), exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), copyFile: replaceFile, listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, readdir: (dir: string) => fs.readdirSync(dir), statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => { fs.chmodSync(p, m); }, homedir: os.homedir(), lstat: lstatKind, removeFile: (p: string) => { fs.unlinkSync(p); } }, stateDir: OPENRIG_HOME, collectorAssetPath: nodePath.resolve(import.meta.dirname, "../assets/claude-statusline-context.cjs"), autoDriveProviderPrompts: runtimeSettings.recoveryAutoDriveProviderPrompts, nativeInboxEnabled: nativeClaudeEnabled, activityRelayPath: nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs"), claudeHooksManifestPath: nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/claude.json"), recordProjection: (targetPath: string, content: string) => { projectionManifestStore.record({ targetPath, lastHash: hashContent(content), writtenAt: timeTextOf(new Date().toISOString()) }); }, projectionLedger: projectionManifestStore, pluginCopyClaims, readSeatMcpServers: (nodeId: NodeId) => readSeatMcpServers(db, nodeId), mcpTrustIo: pathJudgeIo, mcpConfigRoot: claudeMcpConfigRoot, lspWrapperRoot: claudeLspWrapperRoot, seedGlobalSkills: seedSeatClaudeHome });
  // workspaces-hfdb.3: codexSocket is `transport.codex_socket`, read at each launch (a changed setting reaches the next launch).
  const codexAdapter = new CodexRuntimeAdapter({ codexSocket: { enabled: () => openSettingsStore().resolveOne("transport.codex_socket").value === true, files: new NodeCodexSeatSocketFiles(OPENRIG_HOME) }, mcpTrustIo: pathJudgeIo, workspaceRepository, resolveHomeDirByPid: resolveHomeByPid, resolveCodexHomeByPid, listProcesses: nativeListProcesses, reconcileSeatGate: reconcileCodexSeat, prepareTeamWorkspace, tmux: tmuxAdapter, seatLaunchEnvironment, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), readFileBytes: (p: string) => fs.readFileSync(p), readPersonaRole: readPersonaRoleBytes, writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => { fs.chmodSync(p, m); }, homedir: daemonHome, lstat: lstatKind, removeFile: (p: string) => { fs.unlinkSync(p); }, writeFileAtomic: writeFileAtomicWithMode, rewriteGuarded: (p, policy, mutate, options) => rewriteGuardedFile(p, policy, mutate, options) }, codexHome: configuredCodexHome, stateDir: OPENRIG_HOME, launchPath: process.env["PATH"], detectDaemonSupport: codexDaemonSupportProbe(cliProbe, process.env["PATH"], undefined, configuredCodexHome), detectVersion: codexVersionProbe(process.env["PATH"], undefined, configuredCodexHome), readNetworkDefault: readCodexNetworkDefault, readSeatMcpServers: (nodeId: NodeId) => readSeatMcpServers(db, nodeId), existingMcpServerNames, activityRelayPath: nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs"), configWritePolicy: codexConfigWritePolicy, projectionLedger: projectionManifestStore, pluginCopyClaims,
    recordProjection: (targetPath: string, content: string) => { projectionManifestStore.record({ targetPath, lastHash: hashContent(content), writtenAt: timeTextOf(new Date().toISOString()) }); } });
  // OPR.0.4.6.PI1 — the RPC-first Pi adapter (runner-in-a-pane). Same fsOps
  // shape as the Codex adapter; seat isolation roots under piStateRoot.
  const piAdapter = new PiRuntimeAdapter({ workspaceRepository, tmux: tmuxAdapter, seatLaunchEnvironment, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), readFileBytes: (p: string) => fs.readFileSync(p), readPersonaRole: readPersonaRoleBytes, writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => { fs.chmodSync(p, m); } }, stateRoot: piStateRoot, runnerEntryPath: piRunnerEntryPath, usageFactsEnabled: piUsageFactsEnabled, openRouterChargeEnabled: piOpenRouterChargeEnabled, envPassthroughFor: piEnvPassthroughFor, modelOverridesFor: piModelOverridesFor, operatorLoginDirFor: piOperatorLoginDir, linkOperatorModelsFor: piLinkOperatorModelsFor, piSkillsFor, launchMode: piLaunchMode, readSeatMcpServers: (nodeId: NodeId) => readSeatMcpServers(db, nodeId), mcpTrustIo: pathJudgeIo, clock: systemClock });
  const agyAdapter = new AgyRuntimeAdapter({ workspaceRepository, tmux: tmuxAdapter, seatLaunchEnvironment, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), readFileBytes: (p: string) => fs.readFileSync(p), readPersonaRole: readPersonaRoleBytes, writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }), readdir: (dir: string) => fs.readdirSync(dir), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, removeFile: (p: string) => { fs.unlinkSync(p); }, removeEmptyDir: removeEmptyAgySkillDir, realpath: (p: string) => fs.realpathSync(p), statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => { fs.chmodSync(p, m); }, lstat: lstatKind, mkdir0700, writeFileAtomic: writeFileAtomic0600, writeFileBytesAtomic: writeFileAtomic0600, guardedRead: nodeGuardedReadOps }, stateRoot: agyStateRoot, statusHookPath: agyStatusHookPath, preToolUseGuardBridgePath: agyPreToolUseGuardBridgePath, preToolUseGuard: readAgyPreToolUseGuardSetting, preToolUseGuardProbe: nodeAgyPreToolUseGuardBinaryProbe, operatorGeminiConfigDir, daemonHome, daemonXdgConfigHome: process.env["XDG_CONFIG_HOME"], explicitSkillSources: agyExplicitSkillSources, clock: systemClock, isSharedCwdAgents });
  // OPR.0.5.1.1 — the stub runtime adapter (Pi-shaped node-script runner in a pane).
  // Same fsOps shape as Pi; the compiled runner entry lives in the daemon dist.
  const { StubRuntimeAdapter } = await import("./adapters/stub-runtime-adapter.js");
  const stubRunnerEntryPath = nodePath.resolve(import.meta.dirname, "./adapters/stub-runner.js");
  // workspaces-o9o.136: the stub preseeds under the same daemonHome every seat is given as HOME (launchSessionEnv).
  const stubAdapter = new StubRuntimeAdapter({ workspaceRepository, daemonHome, tmux: tmuxAdapter, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), readPersonaRole: readPersonaRoleBytes, writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); }, exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; } }, runnerEntryPath: stubRunnerEntryPath });
  const runtimeAdapterMap: Record<string, RuntimeAdapter> = { "claude-code": claudeAdapter, "codex": codexAdapter, "pi": piAdapter, "agy": agyAdapter, "stub": stubAdapter, "terminal": new (await import("./adapters/terminal-adapter.js")).TerminalAdapter() };

  // plugin-primitive Phase 3a slice 3.5 — ensure Codex feature flag
  // codex_hooks = true is set in ~/.codex/config.toml so plugin-shipped
  // hooks fire on Codex runtime. Slice 27 also creates the default
  // user-owned Claude compaction extra-instructions placeholder.
  // Operator can disable Codex hooks via OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED
  // or rig config set runtime.codex.hooks_enabled false.
  try {
    const { openSettingsStore: openStore, ensureDefaultClaudeCompactionFiles } = await import("./adapters/node-settings-file.js");
    ensureDefaultClaudeCompactionFiles(OPENRIG_HOME);
    const settingsStore = openStore();
    const enabled = settingsStore.resolveOne("runtime.codex.hooks_enabled").value as boolean;
    let codexVersion: string | undefined;
    const storedCodexVersion = runtimeVerifications.latestVersion("codex");
    if (storedCodexVersion) {
      codexVersion = storedCodexVersion;
    } else {
      try {
        logStartupPhase("codex version probe begin");
        const verifyResult = await runtimeVerifier.verifyCodex();
        codexVersion = verifyResult.version ?? undefined;
      } catch { /* codex not available — skip feature flag */ }
    }
    logStartupPhase("codex version resolved");
    codexAdapter.ensureCodexFeatureFlag(enabled, { codexVersion });
    // OPR.0.4.1.10 FR-A — project the OpenRig activity hooks into the Codex config
    // layer so Codex seats are hook-PRIMARY for the rig-send prompt guard (and gain
    // SessionStart/UserPromptSubmit/Stop observability) from clean shipped config.
    // Same enable gate as the feature flag; trust is auto-cleared at launch.
    if (enabled) {
      codexAdapter.ensureCodexActivityHooks();
    } else {
      // OPR.0.4.1.10 B3 — durable disable: strip any previously-written managed [hooks] block.
      codexAdapter.removeCodexActivityHooks();
    }
  } catch (err) {
    console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
  }

  // plugin-primitive Phase 3a slice 3.2 — vendor openrig-core plugin to
  // ~/.openrig/plugins/openrig-core/ on first launch. Auto-fetch from
  // github.com/mvschwarz/openrig-plugins is best-effort + 404-tolerant
  // (repo currently empty as of 2026-05-10; vendored
  // copy is the source of truth at v0).
  try {
    const { PluginVendorService, refreshPluginAndSeeds, seedPluginSkills, globalSkillSeedRoots, seatHomeSeedRoot } = await import("./domain/plugin-vendor-service.js");
    const vendoredAssetsDir = nodePath.resolve(import.meta.dirname, "../assets/plugins");
    const userPluginsDir = getDefaultOpenRigPath("plugins");
    const { nodePluginVendorFs } = await import("./adapters/plugin-vendor-fs.js");
    const realFs = nodePluginVendorFs();
    const fetchClient = async (url: string, opts?: { timeoutMs?: number }) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => { ctrl.abort(); }, opts?.timeoutMs ?? 5000);
      try {
        const resp = await fetch(url, { signal: ctrl.signal });
        return { ok: resp.ok, status: resp.status };
      } finally {
        clearTimeout(timer);
      }
    };
    // workspaces-xuy: a test run's daemons never ask GitHub (OPENRIG_NO_PLUGIN_FETCH=1, set by the test setup and by the
    // helpers that spawn test daemons); an injected client wins over both.
    const httpClient = opts?.pluginReleaseClient !== undefined
      ? opts.pluginReleaseClient
      : process.env["OPENRIG_NO_PLUGIN_FETCH"] === "1" ? null : fetchClient;
    const vendorService = new PluginVendorService({
      processIdentity: { pid: process.pid, now: () => Date.now() },
      vendoredAssetsDir,
      userPluginsDir,
      fs: realFs,
      httpClient,
      logger: (...args) => { console.log("[openrig]", ...args); },
      errorLogger: (...args) => { console.error("[openrig]", ...args); },
    });
    // workspaces-o9o.55: a failed plugin refresh leaves the installed copy as it was and does not skip the seeds.
    // workspaces-vj3vg: the user's default roots, the daemon's own Claude home and every seat's own Claude home.
    const globalPluginSeeds = ["openrig-skills", "refocusing"] as const;
    const seedRoots = globalSkillSeedRoots({ userHome: os.homedir(), daemonClaudeHome, seatClaudeHomes: seatClaudeHomes.seatHomes() });
    await refreshPluginAndSeeds(vendorService, "openrig-core", globalPluginSeeds, seedRoots,
      (message) => { console.error(`[openrig] ${message}`); });
    // `rigs` is the person-facing guide (skills/rigs, the skills.sh front door), for a session that isn't on a
    // team yet, so it isn't a plugin skill: that would put it in every seat's loadout. Its packaged copy
    // installs under OpenRig's own version, so each upgrade refreshes it; a copy installed another way has no
    // OpenRig marker and is left as it is.
    const rigsGuide = nodePath.resolve(import.meta.dirname, "../assets/skills/rigs");
    const { getDaemonVersion } = await import("./adapters/node-daemon-version.js");
    const seedRigsGuide = (roots: readonly import("./domain/plugin-vendor-service.js").GlobalSkillRoot[], warn: (message: string) => void): void => {
      try {
        vendorService.ensureSkillDirGlobally(rigsGuide, "rigs", getDaemonVersion(), roots, (message) => { warn(`global rigs skill setup warning: ${message}`); });
      } catch (err) {
        warn(`global rigs skill setup warning: ${(err as Error).message}`);
      }
    };
    seedRigsGuide(seedRoots, (message) => { console.error(`[openrig] ${message}`); });
    // A seat launched (or restored) on its own Claude home after start, a home set by rig seat set-claude-home included.
    globalSkillSeeding.seedClaudeHome = (claudeHome) => {
      const warnings: string[] = [];
      const roots = [seatHomeSeedRoot(claudeHome, os.homedir())];
      seedPluginSkills(vendorService, "openrig-core", globalPluginSeeds, roots, (message) => { warnings.push(message); });
      seedRigsGuide(roots, (message) => { warnings.push(message); });
      return warnings;
    };
  } catch (err) {
    console.error(`[openrig] plugin vendor setup warning: ${(err as Error).message}`);
  }

  // PL-014: one daemon-scoped ContextPackLibraryService backs the
  // delivery-free /api/context-packs list/sync/compose/read/delete/preview/pieces
  // routes. Startup context-pack expansion is intentionally unsupported;
  // dedicated send/broadcast/walk/queue verbs own delivery.
  logStartupPhase("context pack assembly");
  // One context-pack shelf: the library service and the profile composer's library source read the same store (egy6.1 S3b N1).
  const contextPackShelf = createNodeContextPackShelf();
  const contextPackLibrary = (() => {
    // OPR.0.5.9.5 Wave B — config-resolved canonical context library. The
    // shared instance initializer normally creates both roots; the mkdirs keep
    // direct createDaemon test harnesses compatible.
    const userPacksRoot = openSettingsStore().resolveOne("context.root").value as string;
    const [contextRoot, systemPacksRoot] = openRigContextLibraryRoots(userPacksRoot);
    try { fs.mkdirSync(systemPacksRoot, { recursive: true }); } catch { /* best-effort */ }
    const roots: { path: string; sourceType: "builtin" | "user_file" | "workspace" }[] = [
      { path: contextRoot, sourceType: "user_file" },
      { path: systemPacksRoot, sourceType: "user_file" },
    ];
    try {
      const settingsStore = openSettingsStore();
      const cfg = settingsStore.resolveConfig();
      const workspacePacksRoot = nodePath.join(cfg.workspaceRoot, ".openrig", "context-packs");
      // Registered even before it exists: scan() skips a missing root, so a
      // folder created after startup is found by the next sync, not a restart.
      if (workspacePacksRoot !== userPacksRoot && workspacePacksRoot !== systemPacksRoot) {
        roots.push({ path: workspacePacksRoot, sourceType: "workspace" });
      }
    } catch { /* settings unavailable; fall through with user-file root only */ }
    const builtinPacksRoot = nodePath.resolve(import.meta.dirname, "../context-packs");
    if (fs.existsSync(builtinPacksRoot)) {
      roots.unshift({ path: builtinPacksRoot, sourceType: "builtin" });
    }
    const lib = new ContextPackLibraryService({ roots, shelf: contextPackShelf, clock: systemClock });
    lib.scan();
    return lib;
  })();

  // PL-016 Item 2 + Item 4: hoist AgentImageLibraryService construction
  // so the PodRigInstantiator can resolve `session_source: mode:
  // agent_image` at materialize time. Same instance returned to deps
  // below so /api/agent-images/* + the SnapshotCapturer share it.
  const agentImageRootBuilder = () => {
    const userImagesRoot = getDefaultOpenRigPath("agent-images");
    try { fs.mkdirSync(userImagesRoot, { recursive: true }); } catch { /* best-effort */ }
    const roots: { path: string; sourceType: "builtin" | "user_file" | "workspace" }[] = [
      { path: userImagesRoot, sourceType: "user_file" },
    ];
    try {
      const settingsStore = openSettingsStore();
      const cfg = settingsStore.resolveConfig();
      const workspaceImagesRoot = nodePath.join(cfg.workspaceRoot, ".openrig", "agent-images");
      if (workspaceImagesRoot !== userImagesRoot && fs.existsSync(workspaceImagesRoot)) {
        roots.push({ path: workspaceImagesRoot, sourceType: "workspace" });
      }
    } catch { /* settings unavailable */ }
    return { userImagesRoot, roots };
  };
  const agentImageLibrary = (() => {
    const { roots } = agentImageRootBuilder();
    const lib = new AgentImageLibraryService({ roots, shelf: createNodeAgentImageShelf(), clock: systemClock });
    lib.scan();
    return lib;
  })();
  const snapshotCapturer = composeSnapshotCapturer({
    db,
    sessionNames: sessionRecords.sessionNameLookup,
    resumeFacts: new SqliteResumeTokenFacts(db, sessionRecords.sessionNameLookup),
    agentImageLibrary,
    targetRoot: getDefaultOpenRigPath("agent-images"),
    clock: systemClock,
  });

  const continuityPolicyMaterializer = new ContinuityPolicyMaterializer(
    watchdogJobsRepoInstance,
    ({ sessionId }) => {
      const row = db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as
        | { resume_token: string | null }
        | undefined;
      const token = row?.resume_token;
      if (!token) return null;
      // A seat on its own Claude config home writes its transcript there.
      const claudeRoot = seatClaudeHomes.homeOfSession(sessionId);
      return findClaudeTranscriptByToken(nodePath.join(claudeRoot, "projects"), token, nodeClaudeTranscriptFiles);
    },
  );

  // workspaces-j6qm: canonical host-overlay selector shared across all daemon spec readers (never os.hostname()).
  const specHostSelector = (): { hostName: string | null; selfHostId: string | null } => {
    const rawHostName = openSettingsStore().resolveOne("host.name").value;
    return {
      hostName: typeof rawHostName === "string" ? rawHostName : null,
      selfHostId: getSelfHostId(),
    };
  };

  const podInstantiator = composePodRigInstantiator({ seatEffortReads: new SqliteSeatReader(db), host: hostEnvironment, catalogPathJudgeIo: pathJudgeIo, mcpTrustIo: pathJudgeIo, env: process.env, specHostSelector,
    // workspaces-7qaq: a replaced generation's archive is completed with the root's archived-rig reconcile, as `rig archive` is.
    archivedRigReconciler: { reconcile: (rigId) => reconciler.reconcileArchivedRigs(rigId) },
    db, projectionManifest: projectionManifestStore, inventory: seatInventory, composedRigRepo, podRepo,
    // OF-103: a recorded spec source is judged again at every fresh-launch read, against the same roots as MCP (lazy:
    // the spec library roots are captured further down, before the library initializer runs).
    specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { specRoots: () => mcpTrust.specRoots(), io: pathJudgeIo, runningInstall: () => mcpTrust.runningInstall() }, () => hostEnvironment.sharedDocsRigsRoot()),
    sessionRegistry, sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
    // workspaces-th5v (verify-qa N2): rig add's cutover note asks the stored-replay rule over the context its launch saved.
    storedStartupContext: (nodeId, cwd) => readStoredStartupContext(startupRecords, nodeId, cwd, fs.existsSync),
    fsOps: { ...guardedAgentRefFsOps, agentsReleaseRoot: deployedAgentsReleaseRoot(), pathJudgeIo, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) },
    adapters: { "claude-code": claudeAdapter, "codex": codexAdapter, "pi": piAdapter, "agy": agyAdapter, "stub": stubAdapter, "terminal": new (await import("./adapters/terminal-adapter.js")).TerminalAdapter() },
    tmuxAdapter,
    agentImageLibrary,
    continuityPolicyMaterializer,
    probeExec: nodeRuntimeProbeExec(opts?.tmuxExec ?? execPreflightCommand),
    probeCodexProfile: createNodeCodexProfileProbe(opts?.tmuxExec ?? execPreflightCommand),
    probeSeatRuntime,
    // OPR.0.5.3.6 — shipped topology chain-file defaults install under the
    // typed topology.root at materialization (copy-if-absent).
    topologyRootResolver: () => String(openSettingsStore().resolveOne("topology.root").value),
    onboardingEnabledResolver: () =>
      openSettingsStore().resolveOne("onboarding.default_pack.enabled").value === true,
    skillsRootResolver: () =>
      String(openSettingsStore().resolveOne("skills.root").value),
    // workspaces-n31: a catalog root that resolves inside the OpenRig home is not judged (instance-privacy keeps the home private).
    openrigHome: OPENRIG_HOME,
    // workspaces-7c2: the catalog git judgement reads git and the tree only through this adapter.
    catalogGitReads: NODE_CATALOG_GIT_READS,
    catalogTreeReads: NODE_CATALOG_TREE_READS,
    systemWorldResolver: () => {
      const settings = openSettingsStore();
      const cfg = settings.resolveConfig();
      const selected = settings.resolveOne("context.system_world");
      return resolveSystemWorld({
        contextRoot: cfg.contextRoot,
        selection: String(selected.value),
        source: selected.source,
        files: nodeSystemWorldFiles,
      });
    },
    // workspaces-vo33: the projection's git-ignore planning asks git through the same node adapter the judgement uses.
    skillReconciler: (input) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }),
  });

  const podBundleSourceResolver = new PodBundleSourceResolver({ host: hostEnvironment, archive: bundleIo.archive, reader: bundleIo.reader, writer: bundleIo.writer });

  const bootstrapOrchestrator = composeBootstrapOrchestrator({ bundleInstallFacts: new SqliteBundleInstallFacts(db, seatInventory), workspaceRepository, inventory: seatInventory, daemonVersion: readDaemonVersion,
    preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
    preflightCodexProfileProbe: createNodeCodexProfileProbe(createNodePreflightExec("bootstrap.plan.preflight")),
    settings: daemonSettings,
    host: hostEnvironment,
    db, bootstrapRepo, bootstrapRuns: new BootstrapRuns(bootstrapRepo, eventBus), runtimeVerifier, probeRegistry,
    installPlanner: externalInstallPlanner, installExecutor: externalInstallExecutor,
    packageInstallService, rigInstantiator, fsOps: resolverFsOps,
    bundleSourceResolver, podInstantiator, podBundleSourceResolver, bundleIo,
    serviceOrchestrator, composedRigRepo,
    // A bundle's packs land in context.root before its seats launch; rescan
    // so the live library serves them on the first turn.
    routeBundleContents: (bundlePath) => routeBundleContents(bundlePath, {
      onContextPacksRouted: () => contextPackLibrary.scan(),
      settings: openSettingsStore(),
      host: hostEnvironment,
      ...bundleIo,
      fileIo,
    }),
  });

  // V0.3.1 slice 05 kernel-rig-as-default — auto-boot the kernel rig
  // on daemon-start. Forward-fix #3 architectural: the bootstrap is
  // FIRED in the background, not awaited. createDaemon completes as
  // soon as the tracker is created so server.ts can bind healthz
  // independent of kernel-agent readiness. A broken kernel agent no
  // longer keeps the daemon HTTP surface from starting.
  //
  // Tracker state is exposed via /api/kernel/status (route below) and
  // the CLI's `rig daemon start --wait-for-kernel` flag polls it.
  // After the configurable degraded-timer window (default 90s; env
  // override OPENRIG_KERNEL_DEGRADED_MS for ops + test fixtures), the
  // tracker emits a single `kernel.agent.degraded` event for
  // observability. The kernel rig is still the only rig the daemon
  // auto-boots; other rigs require explicit operator-initiated
  // `rig up` / `rig restore` per amended IMPL-PRD §16.2.
  let kernelBootTracker: import("./domain/kernel-boot-tracker.js").KernelBootTracker | undefined;
  try {
    const { bootKernelIfNeeded } = await import("./domain/kernel-boot.js");
    const degradedRaw = readOpenRigEnv("OPENRIG_KERNEL_DEGRADED_MS");
    const degradedTimeoutMs = degradedRaw && /^\d+$/.test(degradedRaw)
      ? parseInt(degradedRaw, 10)
      : undefined;
    kernelBootTracker = await bootKernelIfNeeded({
      clock: systemClock,
      host: hostEnvironment,
      env: process.env,
      files: nodeLifecycleFiles,
      credentialFiles: nodeCredentialFileReader,
      authStatus: authProbe,
      rigRepo,
      sessionRecords,
      eventBus,
      bootstrapOrchestrator,
      specsDir: nodePath.resolve(nodePath.dirname(fileURLToPath(new URL(import.meta.url))), "..", "specs"),
      // V0.3.1 slice 05 — kernel members run against the operator's
      // workspace, not the daemon installation tree. Without this
      // cwdOverride, BootstrapOrchestrator refuses with
      // "cwd is inside the OpenRig installation". Use the resolved
      // workspace.root setting as the per-operator default.
      cwdOverride: runtimeSettings.workspaceRoot,
      degradedTimeoutMs,
    });
    try {
      console.log(`kernel-boot: tracker-state=${kernelBootTracker.getStatus().kernelState}`);
    } catch { /* logging must never throw */ }
  } catch (err) {
    try {
      console.warn(`kernel-boot: skipped due to error: ${err instanceof Error ? err.message : String(err)}`);
    } catch { /* logging must never throw */ }
  }

  // The discovery record store: seat handover keeps its successor candidate there, and rig release reads it.
  const discoveryRepo = new SqliteDiscoveryRepository(db);
  // Context usage store — constructed ahead of the refresher + SessionReconciler so the
  // Claude status-line sidecar reader can be injected into BOTH: FR-3
  // adoption-boundary capture (SessionReconciler) and FR-4 snapshot null-fill (refresher).
  // Also threaded through WhoamiService + routes below (same single instance).
  const { ContextUsageStore } = await import("./domain/context-usage-store.js");
  const contextUsageOpts = {
    clock: systemClock,
    healthSamples: new SqliteContextUsageSamples(db),
    host: hostEnvironment,
    stateDir: OPENRIG_HOME,
    codexHome: configuredCodexHome,
    // GHOST-STAGE (c-id): reject context readings from before the live occupant booted (prior
    // generation) so a frozen pre-handover sample can't drive the threshold. null = UNKNOWN (inert).
    resolveOccupantBootAt: (nodeId: NodeId) => sessionRecords.currentTenureOf(nodeId)?.bootAt.text ?? null,
  };
  const contextUsageStore = new ContextUsageStore(new SqliteContextUsageRecords(db), contextUsageOpts, new NodeContextUsageSources(contextUsageOpts));
  // workspaces-pocg.9 U6a: the usage series port, one adapter for the detectors, the provider windows, the context monitor and (in server.ts) the telemetry reads.
  const usageSamples = new SqliteUsageSamples(db);
  const { HealthProjectionService, LiveContextHealthSource } = await import("./domain/health/health-detectors.js");
  const healthSettingsStore = openSettingsStore();
  const contextHealthSource = new LiveContextHealthSource({
    usageSamples,
    rigRepo,
    sessionRecords,
    contextUsageStore,
    resolveContextPressurePolicy: () => healthSettingsStore.resolveContextPressurePolicy(),
    clock: systemClock,
  });
  const healthPolicy = new HealthPolicyStore(() => healthSettingsStore.resolveContextPressurePolicy(), nodeHealthPolicyFiles(OPENRIG_HOME), systemClock);
  // The instance's own credential files (instancePaths, above); workspaces-oqgv: and the user's runtime logins, at the locations the adapters resolve, built at every check, so a seat added or a
  // setting changed after startup is covered. Any read that fails, or a location it cannot place, refuses the path (PathSafety).
  // Each location with its default beside it: a login left at the default after the setting moved is still the user's login.
  const protectedPaths = { current: () => {
      return mergeProtectedPaths(instancePaths, userLoginPaths({
        userHome: daemonHome,
        codexHomes: [codexHome, defaultCodexHome],
        claudeHomes: [daemonClaudeHome, defaultClaudeHome, ...seatClaudeHomes.seatHomes()],
        piOperatorLoginDir: piOperatorLoginDirOrThrow(),
        piRuntimeAgentDir: process.env["PI_CODING_AGENT_DIR"],
        xdgConfigHome: process.env["XDG_CONFIG_HOME"],
      }));
    } };
  const healthEvidenceFiles = nodeHealthEvidenceFiles(protectedPaths);
  const healthCheckpoints = new HealthCheckpointSource(nodeHealthCheckpointFiles(OPENRIG_HOME), healthEvidenceFiles, OPENRIG_HOME, queueRepoInstance, healthPolicy, systemClock, healthSettingsStore.resolveOne("workspace.root").value as string);
  const rigModeStore = new RigModeStore(new SqliteRigModeBindingStore(db), systemClock);
  logStartupPhase("files context assembly");
  // The files context's file system, built once for the posture service now and for the routes and indexers below.
  const fileIo = createNodeFileIo();
  const operatingPostureRecords = new SqliteOperatingPostureRecords(db, {
    sessionNames: sessionRecords.sessionNameLookup,
    items: queuePorts.items,
    workflowInstances: workflowInstancesStore,
  });
  const operatingPosture = new OperatingPostureService(operatingPostureRecords, workflowInstancesStore, queuePorts.items, rigModeStore, fileIo.reader,
    () => healthSettingsStore.resolveOne("workspace.root").value as string, sessionRecords.sessionNameLookup,
    nodeOperatingPostureFiles, configuredCatalogPath(healthSettingsStore));
  const passiveCeremony = new PassiveCeremonySource(healthEvidenceFiles, healthSettingsStore.resolveOne("workspace.root").value as string, queueRepoInstance, healthPolicy, startupStore.ceremonyEvidence, systemClock, healthCheckpoints, { reader: operatingPosture, instanceId: OPENRIG_HOME });
  const { buildDaemonRetentionPolicy } = await import("./domain/retention/retention-policy.js");
  const { RetentionSweepService } = await import("./domain/retention/retention-sweep-service.js");
  const { SqliteStorageRetentionAdapter } = await import("./adapters/sqlite-storage-retention.js");
  const retentionSweepService = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
  const retentionDryRun = () => {
    const policy = buildDaemonRetentionPolicy((key, fallback) => {
      const v = healthSettingsStore.resolveOne(key).value;
      return typeof v === "number" ? v : fallback;
    });
    return retentionSweepService.dryRun(policy, new Date().toISOString());
  };
  // Coverage-only, read-only: says so in `rig health` when an item addressed to human@kernel has waited over 24 h.
  const humanInboxWaiting = await import("./domain/health/human-inbox-waiting-health.js");
  const { sqliteInboxWaitingRows } = await import("./adapters/sqlite-human-inbox-waiting-rows.js");
  const humanInboxWaitingHealth = new humanInboxWaiting.HumanInboxWaitingHealthSource(sqliteInboxWaitingRows(db), systemClock);
  // Coverage-only, read-only: says so in `rig health` when a send to an hc seat has stayed unsettled for over 15 minutes (it is never resent).
  const { HcUnsettledHealthSource, outboxHcUnsettledRows } = await import("./domain/terminal/hc-unsettled-health.js");
  const hcUnsettledHealth = new HcUnsettledHealthSource(outboxHcUnsettledRows(outboxHandlerInstance), systemClock);
  // Coverage-only: says so in `rig health` when the core watch refused the core (the client then fails every call, closed, until a restart).
  const { HcCoreRefusalHealthSource } = await import("./domain/terminal/hc-core-refusal-health.js");
  const hcCoreRefusalHealth = new HcCoreRefusalHealthSource(() => hcClient?.refusedBecause ?? null, systemClock, () => hcCoreStartFailure);
  const { HcLaunchBlockedHealthSource } = await import("./domain/terminal/hc-launch-blocked-health.js");
  const hcLaunchBlockedHealth = new HcLaunchBlockedHealthSource(() => hcClient?.launchBlockedBecause ?? null, systemClock);
  const { HcUntestedVersionHealthSource } = await import("./domain/terminal/hc-untested-version-health.js");
  const hcUntestedVersionHealth = new HcUntestedVersionHealthSource(() => hcCoreVersion, systemClock);
  /** A Codex seat's rollout: its current conversation (seat-conversation-selection.ts currentCodexConversation), the one lookup for the seat's
   *  message gate, which then falls back to the gate.json its current occupant declared, and for its open-call read (o9o.31, o9o.87, 43k2.59). */
  const currentSessionCodexRollout = (seat: string): string | null => currentCodexConversation(seat, codexConversationSources);
  /** workspaces-o9o.31: Codex relays no tool hook, so a Codex seat's running tool is read from its rollout. */
  const codexOpenCalls = new CodexRolloutOpenCalls(currentSessionCodexRollout);
  // Seat Messaging: one setting, read at boot, default on. Off, no pump and no health source exist, and every path is as it was.
  const localSeatMessagingPorts = opts?.seatMessagingPorts ?? (hcClient && hcAdapter ? new RuntimeSeatPorts({
    db, eventLog: eventBus.eventLog, rows: seatMessages, hookStore: new HookSeenStore(seatGateRoot(OPENRIG_HOME), systemClock), stateRoots: { pi: piStateRoot }, piRunner: piSeatRunner,
    foregroundGroup: foregroundGroupProgramsOf(processTable), client: hcClient, guard: deliveryGuard, inbox: () => claudeNativeInbox, fileIncludes: transcriptHasPromptInPieces,
    bodyGraceMs: opts?.seatGateBodyGraceMs,
    codexSocket: new CodexAppServerSocket((seat) => codexSeatSocketPath(OPENRIG_HOME, seat)),
    rolloutOfThread: (seat, threadId) => contextUsageStore.lookForSeatCodexRollout(threadId, sessionName(seat)),
    rolloutOf: currentSessionCodexRollout,
    input: hcHopInput(hcAdapter),
    // workspaces-6lw1: an observer of its own, with no input, so this read can never type into a seat.
    claudeComposerStyle: new HcClaudeComposerStyle(new HcViewer({ client: hcClient, opener: new HcAttach(hcClient.socketPath) })),
    clock: systemClock,
  }) : NO_SEAT_MESSAGING_PORTS);
  const farDaemons = new FarDaemons({ selfHost: getSelfHostId, credentialFiles: nodeCredentialFileReader, hostRegistryPath: () => hostRegistryPath(hostEnvironment), remoteDaemons: nodeRemoteDaemonClient(), clock: nodeMonotonicClock });
  const realSeatMessagingPorts = withFarSeats(localSeatMessagingPorts, farDaemons, (id) => seatMessages.senderOf(id), systemClock);
  const seatMessagingPorts = opts?.wrapSeatMessagingPorts?.(realSeatMessagingPorts) ?? realSeatMessagingPorts;
  const heldMessages = new GuardHeldMessages(deliveryGuard);
  const { SeatLostHealthSource, inventoryOfLiveRigs, inventoryOfLiveRigsLookingAt } = await import("./domain/seat-lost-health.js");
  const archivedRigFacts = new SqliteArchivedRigFacts(db);
  const seatMessagingSeatRef = (seat: string) => {
    // The restart command and rig CoS lookup for a stuck hold need the seat's rig id and logical id from the live node inventory.
    const entry = inventoryOfLiveRigs(archivedRigFacts, seatInventory).find((e) => e.canonicalSessionName === seat);
    return entry ? { rigId: entry.rigId, logicalId: entry.logicalId } : null;
  };
  const seatMessagingHealth = messagePumpEnabled ? [new SeatMessagingHealthSource(seatMessages, seatMessagingPorts, systemClock, seatMessagingSeatRef)] : [];
  // OF-243: a long message's part the gate stopped resending, because its text never showed on the agent's file.
  const { GateUnconfirmedHealthSource } = await import("./domain/seat-messaging/gate-unconfirmed-health.js");
  const gateUnconfirmedHealth = messagePumpEnabled ? [new GateUnconfirmedHealthSource(new HookSeenStore(seatGateRoot(OPENRIG_HOME), systemClock), systemClock)] : [];
  // OF-200: a seat whose agent ended its terminal is a finding (read-only; it restarts nothing).
  const seatLostHealth = new SeatLostHealthSource({
    clock: systemClock,
    inventory: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory),
    waiting: (seat) => { const open = seatMessages.openFor(seat); return open ? { open: open.open, headId: seatMessages.headOf(seat)?.id ?? null } : null; },
  });
  const { SeatCredentialHealthSource, missingSeatCredentials, failedSeatCredentialRevocations } = await import("./domain/seat-identity/seat-credential-health.js");
  const seatCredentialHealth = new SeatCredentialHealthSource(() => missingSeatCredentials(
    seatCredentialEnforce.routes.size > 0, () => inventoryOfLiveRigs(archivedRigFacts, seatInventory), (id) => seatCredentials.ready(id),
  ), systemClock, () => {
    const failed = seatCredentials.failedRespawnRevocations();
    return failedSeatCredentialRevocations(inventoryOfLiveRigs(archivedRigFacts, seatInventory), failed);
  });
  // OF-286: a Pi or OMP seat looping on model errors (3 failed requests in 15 min), read from the runner's sidecar; read-only.
  const { SeatModelErrorLoopHealthSource } = await import("./domain/seat-model-error-loop-health.js");
  const seatModelErrorLoopHealth = new SeatModelErrorLoopHealthSource({
    clock: systemClock,
    inventory: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory),
    modelErrorLoop: (_runtime, session) => piAdapter.modelErrorLoop(session),
  });
  // OF-286: the rig's Chief of Staff is told once when such a seat starts looping and once when it stops (OF-221's queue notice path; started post-bind by index.ts).
  const { SeatModelErrorLoopNotifier } = await import("./domain/seat-model-error-loop-notice.js");
  const seatModelErrorLoopNotifier = new SeatModelErrorLoopNotifier({
    topology: rigTopologyFacts, queue: queueRepoInstance, inventory: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory),
    read: (_runtime, session) => piAdapter.readModelErrorLoop(session),
  });
  const codeModeExecStore = new SqliteCodeModeExecStore(db);
  const codexNativeExecReader = new CodexRolloutExecCellsReader({
    targets: () => codexRolloutTargetsOf(inventoryOfLiveRigs(archivedRigFacts, seatInventory), {
      rolloutPathOf: (seat) => currentSessionCodexRollout(seat),
      allowedRootsOf: (seat) => [codexSeatHomePath(OPENRIG_HOME, sessionName(seat)), codexHome],
    }),
  });
  const claudeNativeReplReader = new ClaudeTranscriptReplReader({
    targets: () => claudeTranscriptTargetsOf(inventoryOfLiveRigs(archivedRigFacts, seatInventory), {
      conversationOf: (seat) => currentClaudeConversation(seat, claudeConversationSources),
      allowedRootsOf: (entry) => [nodePath.join(seatClaudeHomes.homeOfRunningNode(entry.nodeId), "projects")],
    }),
  });
  const codeModeVacuityHealth = new CodeModeVacuityHealthSource({
    seats: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory)
      .filter((entry) => entry.canonicalSessionName !== null)
      .map((entry) => ({
        sessionName: String(entry.canonicalSessionName),
        runtime: entry.runtime,
        sessionStatus: entry.sessionStatus,
        sessionCodeMode: resolveSessionCodeModeForEdg(db, String(entry.canonicalSessionName)) === true,
      })),
    usageSamples: () => usageSamples,
    codeExecStore: codeModeExecStore,
    codexNativeExecReader,
    clock: systemClock,
  });
  const healthProjection = new HealthProjectionService([contextHealthSource, healthCheckpoints, passiveCeremony, humanInboxWaitingHealth, hcUnsettledHealth, hcCoreRefusalHealth, hcLaunchBlockedHealth, hcUntestedVersionHealth, seatLostHealth, seatCredentialHealth, seatModelErrorLoopHealth, new SeatCodeModeDriftHealthSource(() => inventoryOfLiveRigs(archivedRigFacts, seatInventory), systemClock), new SeatPersonaHealthSource(() => inventoryOfLiveRigsLookingAt("personaRelease", archivedRigFacts, seatInventory), systemClock), new SeatConversationHealthSource(() => inventoryOfLiveRigsLookingAt("conversationSize", archivedRigFacts, seatInventory), () => healthSettingsStore.resolveOne("health.conversation_size.large_bytes").value as number, systemClock), codeModeVacuityHealth, ...seatMessagingHealth, ...gateUnconfirmedHealth, new (await import("./domain/seat-question-health.js")).SeatQuestionHealthSource(seatQuestionStore, (sessionName, now) => heldMessagesOf(seatMessages, sessionName, now.getTime()), systemClock)], () => healthPolicy.read(), (record) => operatingPosture.forHealth(record), systemClock);
  const healthDiagnosis = new HealthDiagnosisService({ queue: queueRepoInstance, projection: healthProjection, policy: healthPolicy, clock: systemClock,
    authority: (record) => healthAuthority(healthEvidenceFiles, healthSettingsStore.resolveOne("workspace.root").value as string, healthCheckpoints, record),
    resolveEvidence: (path, finding) => readHealthArtifact(healthEvidenceFiles, finding.operatingPosture?.context?.paths?.project ?? healthSettingsStore.resolveOne("workspace.root").value as string, path),
    humanReadiness: async (address) => healthHumanReadiness(nodeHumanRegistryFiles, OPENRIG_HOME, address, deps.gatewaySubsystem?.status().state === "active", (await import("./domain/gateway/human-readiness-query.js")).makeHumanReadinessQuery({ clock: systemClock, home: OPENRIG_HOME, configFiles: nodeSlackConfigFiles, credentialFiles: nodeCredentialFileReader, env: process.env, slackTransport: slackHttpTransport })),
  });
  // OPR.0.4.3.20 FR-4 — inject contextUsageStore so refresh() can null-fill a
  // Claude token from the sidecar during periodic/manual snapshot refresh.
  // #421 — the pane's current Claude process start time; a sidecar sampled earlier is not this
  // process's, so capture and null-fill skip it.
  const claudeProcessStartedAt = (sessionName: string) => observeClaudePaneStartedAt({ target: sessionName, tmux: tmuxAdapter, listProcesses: nativeListProcesses });
  const resumeMetadataRefresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), files: nodeResumeMetadataFiles, codexThreadLogStore: sqliteCodexThreadLogStore, claudeConfigDir: process.env["CLAUDE_CONFIG_DIR"], listProcesses: lenientListProcesses, listClaudeProcesses: nativeListProcesses, resolveHomeDirByPid: resolveHomeByPid, resolveCodexHomeByPid, host: hostEnvironment, sessionRecords, tmuxAdapter, contextUsageStore, claudeProcessStartedAt, codexHome: configuredCodexHome, clock: systemClock, monotonicClock: nodeMonotonicClock,
    seatClaudeConfigDir: (session) => seatClaudeHomes.launchedHomeOfSession(session.sessionId),
    // workspaces-o9o.123: a code_mode seat's probe resume sets CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1.
    sessionCodeMode: (session) => sessionRecords.sessionCodeModeOf(session.sessionId) });
  const sessionReconciler = composeSessionReconciler(composedRigRepo, { seatWriter, sessionNames: sessionNameLookup,
    storage: new SqliteSessionReconcilerStorage(db), sessionRecords, eventBus, tmuxAdapter, host: hostEnvironment, transcriptStore,
    // OPR.0.4.3.20 FR-3 — adoption-boundary resume-token capture deps
    // (Claude sidecar reader + Codex thread-id capturer, both reuse).
    contextUsageStore,
    claudeProcessStartedAt,
    resumeTokenCapturer: resumeMetadataRefresher,
    // OPR.0.4.6.PI1 FR-6 — pi-runner sidecar reader (the adapter exposes it).
    piRunnerStateStore: piAdapter,
    agyStateStore: agyAdapter,
    clock: systemClock,
  });
  // OF-208: iOS simulator lifecycle. The cap is read fresh from the settings store on every sweep.
  // OF-221: the rig's Chief of Staff is told, once per rig per erase run, in its queue (no wake; the wake ladder escalates a long-pending item).
  const { makeSimulatorErasedNotifier } = await import("./domain/simulator-erased-notice.js");
  const simulatorLifecycle = buildSimulatorLifecycle({ db, eventBus, clock: systemClock, settings: () => openSettingsStore(), notifyErased: makeSimulatorErasedNotifier({ topology: rigTopologyFacts, queue: queueRepoInstance }) });
  const { nodeWorktreeInventory } = await import("./adapters/node-worktree-inventory.js");
  const { hostProcessCwds } = await import("./adapters/host-process-cwds.js");
  const { seatWorktreeWarnings } = await import("./domain/seat-worktree-processes.js");
  const openrigSeatRootPids = async (): Promise<ReadonlySet<number>> => {
    const pids: Set<number> = new Set([process.pid]);
    const panes = await tmuxAdapter.readAllPaneProcesses();
    if (panes) {
      for (const entry of panes.values()) pids.add(entry.pid);
    }
    return pids;
  };
  const rigLifecycleService = composeRigLifecycleService(composedRigRepo, {
    db, sessionRecords, discoveryRepo, eventBus, rigRecords, rigDirectory: new SqliteRigDirectory(db), queueRepo: queueRepoInstance, tmuxAdapter, host: hostEnvironment, simulatorLifecycle,
    worktreeWarnings: (rigId, nodeId, sessionNames) => {
      const nodes = rigRepo.getRig(rigId)?.nodes ?? [];
      const cwd = nodes.find((n) => n.id === nodeId)?.cwd;
      let seatCwd = cwd;
      if (cwd) { try { seatCwd = fs.realpathSync(cwd); } catch { /* the unresolved path is still useful if canonical */ } }
      return seatWorktreeWarnings({ cwds: nodes.map((n) => n.cwd).filter((c): c is string => Boolean(c)),
        seatCwd, nodeId, sessionNames, inventory: nodeWorktreeInventory(), processCwds: hostProcessCwds(undefined, { openrigRootPids: openrigSeatRootPids }) });
    },
  });

  const specReviewService = new SpecReviewService();

  // (ContextUsageStore is constructed above, ahead of SessionReconciler, for FR-3.)
  const whoamiRecords = new SqliteWhoamiRecords(db, { sessionNames: sessionNameLookup, podRepo });
  const whoamiService = new WhoamiService({ sessionNames: sessionNameLookup, env: process.env, records: whoamiRecords, rigRepo, podRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db), contextUsageStore });
  // W2a-1 — producer wiring: the live occupant generation resolves synchronously from the shipped
  // occupant-tenure ledger. generation_uuid CHANGES for a new occupant and persists only within one
  // tenure (a same-session relaunch is a continuation with no new generation); node_id is the stable-
  // across-handover key, not this. null = UNKNOWN, honored by the store as abstain (never a stale claim
  // rendered live). No tmux exec — a better-sqlite3 read on the hot path.
  // OF-278: the questions seats put to the human. The store settles them from the seat's own activity (an AskUserQuestion
  // PostToolUse is an answer; the end of the turn abandons what waited).
  const { SeatQuestionService, activityBackedPorts, queueTeller, settleQuestionsOnActivity } = await import("./domain/seat-question-policy.js");
  // workspaces-9oyay: a running Claude seat launched without the accept setting is found by looking, not by the first message to it; index.ts starts it
  // after bind and stops it on shutdown.
  const acceptSettingWatch = new AcceptSettingWatch({
    claudes: new SeatClaudeProcesses({
      inventory: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory), tmux: tmuxAdapter,
      listProcesses: nativeListProcesses, listArguments: listProcessArguments,
    }),
    enabled: nativeClaudeEnabled, accepts: (launchArguments) => launchArguments.includes(ACCEPT_SETTING_ARGV_FRAGMENT),
    teller: new QueueBlockedSeatTeller(queueRepoInstance), human: LOCAL_HUMAN_INBOX_ADDRESS, timers: nodeTimerPort,
    chiefOfStaff: (rigId) => {
      const chief = rigChiefOfStaff(rigTopologyFacts, rigId);
      return chief.ok ? chief.session : null;
    },
    log: (line) => { console.warn("[seat-messaging] " + line); },
  });
  const agentActivityStore = new AgentActivityStore({
    sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
    clock: systemClock,
    eventBus,
    resolveOccupantGeneration: (nodeId) => sessionRecords.currentTenureOf(nodeId)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (nodeId, generation) =>
      sessionRecords.generationRegisteredOn(nodeId, generation),
    heldMessages: (sessionName, now) => heldMessagesOf(seatMessages, sessionName, now.getTime()),
    lacksSetting: (sessionName, now) => acceptSettingWatch.lacksSetting(sessionName) ? lacksSettingNote(sessionName, heldMessagesOf(seatMessages, sessionName, now.getTime())) : null,
    // OF-286: the model-error flag a Pi or OMP seat's runner publishes (its sidecar), for the `rig ps` marker. Each runtime reads its own state root.
    modelErrorLoop: (sessionName) => piAdapter.modelErrorLoop(sessionName),
    onActivityRecorded: settleQuestionsOnActivity(seatQuestionStore, systemClock),
  });
  liveActivityStore = agentActivityStore;
  // workspaces-gy8r: which open task represents each live seat. Sources: OpenRig's own open queue rows always, and the host's tracker command when
  // `seat_tasks.command` is set (read per call). A source that cannot answer makes a seat UNKNOWN, never unrepresented.
  const { queueSeatTasks, sqliteOpenQueueRows } = await import("./adapters/queue-seat-tasks.js");
  const { commandSeatTasks } = await import("./adapters/command-seat-tasks.js");
  const { parseSeatTasksCommand } = await import("./domain/seat-tasks/seat-tasks-command.js");
  const { seatRepresentationReader } = await import("./domain/seat-tasks/seat-tasks.js");
  const seatTasksCommand = (): ReturnType<typeof parseSeatTasksCommand> => {
    try {
      return parseSeatTasksCommand(openSettingsStore().resolveRawStrict("seat_tasks.command").raw);
    } catch (err) {
      return { kind: "invalid", error: err instanceof Error ? err.message : String(err) };
    }
  };
  const queueTasks = queueSeatTasks(sqliteOpenQueueRows(db, seatDirectory));
  const commandTasks = commandSeatTasks({ setting: seatTasksCommand });
  const seatRepresentation = seatRepresentationReader({
    seats: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory).flatMap((e) => (e.canonicalSessionName ? [{ rigName: e.rigName, logicalId: e.logicalId, sessionName: e.canonicalSessionName, nodeId: e.nodeId }] : [])),
    sources: () => (seatTasksCommand().kind === "off" ? [queueTasks] : [queueTasks, commandTasks]),
  });
  // workspaces-gy8r PR-C (Jim, 2026-11-30: "Act: prompt the CoS"): a live seat these same sources read unrepresented for `seat_tasks.prompt_minutes`
  // is reported once, by a queue item, to its rig's Chief of Staff; OpenRig removes nothing (started post-bind by index.ts; 0 = off, read each pass).
  const { UnrepresentedSeatPromptNotifier } = await import("./adapters/unrepresented-seat-prompt-notice.js");
  const unrepresentedSeatPromptNotifier = new UnrepresentedSeatPromptNotifier({
    topology: rigTopologyFacts,
    queue: queueRepoInstance,
    inventory: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory),
    sources: () => (seatTasksCommand().kind === "off" ? [queueTasks] : [queueTasks, commandTasks]),
    config: () => ({ minutes: Number(openSettingsStore().resolveOne("seat_tasks.prompt_minutes").value) }),
    clock: systemClock,
  });
  // workspaces-gy8r PR-B: the add_member gate asks the configured tracker (the command source) whether the named task is open for the new seat;
  // with none configured, the task reference's shape is the whole check. OpenRig's own queue is not asked: an added seat names a tracker task.
  const seatAdmission = { tracker: () => (seatTasksCommand().kind === "off" ? null : commandTasks) };
  // workspaces-gy8r: an expansion admits every seat it adds through the same admission as add_member.
  const rigExpansionService = new RigExpansionService({ rigRepo, eventBus, nodeLauncher, podInstantiator, sessionRegistry, seatAdmission });
  // workspaces-rang: where this host's own Herdr app shows each live seat (Jim, 2026-11-30: each host's own app is the view that must show every seat).
  // The app is read through `herdr-app ls` (bounded to 5 s, never started), the seats' terminals through this daemon's hc core; either failing makes a
  // seat UNKNOWN, never unplaced.
  const { herdrAppSeatView } = await import("./adapters/herdr-app-seat-view.js");
  const { hcSeatTerminals } = await import("./adapters/hc-seat-terminals.js");
  const { seatPlacementReader } = await import("./domain/seat-placement/seat-placement.js");
  const seatPlacement = seatPlacementReader({
    seats: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory).flatMap((e) => (e.canonicalSessionName ? [{ rigName: e.rigName, logicalId: e.logicalId, sessionName: e.canonicalSessionName }] : [])),
    app: herdrAppSeatView(createHerdrAppCli(resolveOnPath("herdr-app", process.env["PATH"]) ?? "herdr-app", undefined, 5000)),
    terminals: hcSeatTerminals(hcClient),
  });
  // workspaces-fuenh: every seat of a runtime (claude or codex) in live rigs, grouped by the login home it actually launches with,
  // with exact login commands and optional exit-code-only local status probing. Never reads auth file contents.
  const { seatLoginHomesReader } = await import("./domain/seat-login-homes/seat-login-homes.js");
  const { nodeCodexSeatAuthLocation } = await import("./adapters/node-codex-seat-auth-location.js");
  const { makeNodeLoginHomeStatusProbe } = await import("./adapters/node-login-home-status-probe.js");
  const { deriveCanonicalFromEntry } = await import("./domain/node-inventory.js");
  const { composeSeatName: composeLoginSeatName } = await import("./domain/session-name.js");
  const { isNativeRuntime: isLoginNativeRuntime } = await import("./domain/runtime.js");
  const loginSeatClaudeHome = sqliteProviderSeatClaudeHome(db);
  const seatLoginHomes = seatLoginHomesReader({
    seats: () => inventoryOfLiveRigs(archivedRigFacts, seatInventory).flatMap((e) => {
      if (!isLoginNativeRuntime(e.runtime)) return [];
      const resolvedSession = e.canonicalSessionName ?? deriveCanonicalFromEntry(e) ?? composeLoginSeatName(e.logicalId, e.rigName);
      return [{
        rigName: e.rigName,
        logicalId: e.logicalId,
        sessionName: String(resolvedSession),
        runtime: e.runtime,
        lifecycleState: e.lifecycleState,
        claudeConfigDir: e.runtime === "claude-code" ? loginSeatClaudeHome(e.nodeId) : null,
      }];
    }),
    hostInfo: () => {
      const envNow = hostEnvironment.environment();
      let configuredName: unknown;
      try {
        configuredName = openSettingsStore().resolveOne("host.name").value;
      } catch {
        configuredName = undefined;
      }
      const hostName = typeof configuredName === "string" && configuredName.trim().length > 0 && configuredName.trim() !== "localhost"
        ? configuredName.trim()
        : os.hostname();
      return {
        id: getSelfHostId(),
        name: hostName,
        platform: process.platform,
        homeDir: hostEnvironment.homeDir(),
        openrigHome: hostEnvironment.openrigHome(),
        daemonClaudeConfigDir: nonEmptyEnv(envNow["CLAUDE_CONFIG_DIR"]),
        daemonCodexHome: nonEmptyEnv(envNow["CODEX_HOME"]),
      };
    },
    codexAuthLocation: nodeCodexSeatAuthLocation,
    probe: makeNodeLoginHomeStatusProbe({ host: hostEnvironment }),
  });
  // workspaces-ja6y: the rig's Chief of Staff is told once when a watched seat has been idle with no work for N minutes (the OF-286 notice path;
  // started post-bind by index.ts). Off until `idle_alert.minutes` and `idle_alert.seats` are set; both are read fresh each pass.
  const { IdleSeatAlertNotifier } = await import("./domain/idle-seat-alert-notice.js");
  const { parseIdleAlertSeats } = await import("./domain/idle-seat-alert.js");
  const { inventoryOfLiveRigsWithActivity } = await import("./domain/seat-lost-health.js");
  const idleSeatAlertNotifier = new IdleSeatAlertNotifier({
    clock: systemClock,
    topology: rigTopologyFacts, queue: queueRepoInstance,
    // The live-state veto reads each seat's activity as `rig ps` does (hooks, pane motion, background jobs): the same enrichment, capture-free.
    inventory: () => inventoryOfLiveRigsWithActivity(archivedRigFacts, seatInventory, {
      tmuxAdapter, host: hostEnvironment, activityStore: agentActivityStore, structuralActivity: seatStructuralActivityService, seatActivity: seatActivityService,
      seatTerminalStatus, codexOpenCalls,
    }, systemClock),
    recentActivity: (nodeId) => agentActivityStore.recentRecorded(nodeId),
    ownedWork: (session, nodeId) => queueRepoInstance.countOpenFor(session, nodeId),
    tmux: tmuxAdapter,
    listProcesses: nativeListProcesses,
    config: () => {
      const settings = openSettingsStore();
      return { minutes: Number(settings.resolveOne("idle_alert.minutes").value), seatPrefixes: parseIdleAlertSeats(settings.resolveOne("idle_alert.seats").value) };
    },
  });
  // Deferred handovers read the same idle evidence as the supervision alert, with fail-closed renewal-specific rules.
  const { SqlitePendingRenewal } = await import("./adapters/sqlite-pending-renewal.js");
  const { PendingRenewalRunner } = await import("./adapters/pending-renewal-runner.js");
  const { liveStateOf } = await import("./domain/idle-seat-alert-notice.js");
  const { claudeSeatBackgroundJobs } = await import("./domain/seat-background-jobs.js");
  const { renewalBackgroundJobs, renewalSeatIsRunning, renewalNeedsSelfReport } = await import("./domain/seat-pending-renewal.js");
  const { rigChiefOfStaff: renewalChiefOfStaff } = await import("./domain/rig-chief-of-staff.js");
  const pendingRenewals = new SqlitePendingRenewal(db);
  const pendingRenewalRunner = new PendingRenewalRunner(pendingRenewals, async (row) => {
    const inventory = await inventoryOfLiveRigsWithActivity(archivedRigFacts, seatInventory, {
      tmuxAdapter, host: hostEnvironment, activityStore: agentActivityStore, structuralActivity: seatStructuralActivityService, seatActivity: seatActivityService,
      seatTerminalStatus, codexOpenCalls,
    }, systemClock);
    const e = inventory.find((entry) => entry.canonicalSessionName === row.seat);
    if (!e?.canonicalSessionName) return null;
    const target = e.canonicalSessionName;
    const registered = e.runtime !== null && Object.hasOwn(runtimeAdapterMap, e.runtime);
    const { jobs, backgroundEvidence } = await renewalBackgroundJobs(e.runtime, registered, async () =>
      claudeSeatBackgroundJobs({ target, tmux: tmuxAdapter, rows: await nativeListProcesses() }));
    const chief = renewalChiefOfStaff(rigTopologyFacts, e.rigId);
    const now = new Date();
    return {
      facts: {
        seat: { sessionName: e.canonicalSessionName, logicalId: e.logicalId, runtime: e.runtime, running: renewalSeatIsRunning(e) },
        history: agentActivityStore.recentRecorded(e.nodeId), ownedWork: queueRepoInstance.countOpenFor(e.canonicalSessionName, e.nodeId),
        liveState: liveStateOf(e.agentActivity), backgroundJobs: jobs, orchestrator: chief.ok ? chief.session : null, now, thresholdMinutes: 0,
      },
      backgroundEvidence,
      historyProvenance: agentActivityStore.historyProvenance(e.nodeId),
      ...(renewalNeedsSelfReport(e.runtime) ? { selfReport: readAgySelfReportForRenewal(getOpenRigHome(), e.canonicalSessionName, now.getTime()) } : {}),
    };
  });
  // workspaces-o2ic U2: when a rig comes back, sweep its repos' worktrees and file one notice to its Chief of Staff listing those that need a look
  // (report only; started post-bind by index.ts). The core judges; these adapters read git, the process cwds (/proc on Linux, lsof on macOS) and the ledger file.
  const { WorktreeSweepService, WORKTREE_SWEEP_SOURCE, WORKTREE_SWEEP_TAG } = await import("./domain/worktree-sweep-service.js");
  const { rigChiefOfStaff } = await import("./domain/rig-chief-of-staff.js");
  const { fileWorktreeSweepLedger } = await import("./adapters/file-worktree-sweep-ledger.js");
  const { assessSweepRemoval } = await import("./adapters/node-worktree-sweep-safety.js");
  const sweepRigOf = (rigId: RigId) => {
    const rig = rigRepo.getRig(rigId);
    if (!rig) return null;
    const seatCwds = rig.nodes.map((n) => n.cwd).filter((c): c is string => typeof c === "string" && c.length > 0);
    return { rigId: rig.rig.id, rigName: rig.rig.name, seatCwds };
  };
  const worktreeSweep = new WorktreeSweepService({
    rigs: () => rigRepo.listRigs().flatMap((r) => sweepRigOf(r.id) ?? []),
    rig: sweepRigOf,
    liveSeats: () => {
      const rigs = rigRepo.listRigs();
      const live = rigs.flatMap((r) => sessionRecords.latestLiveSessionsOfRig(r.id));
      const sessions = new Set(live.map((s) => String(s.sessionName)));
      const nodeIds = new Set(live.map((s) => String(s.nodeId)));
      // These names protect worktrees, so a possible alias is kept even when
      // another node also matches it; ambiguity must never imply absence.
      for (const rig of rigs) {
        const detail = rigRepo.getRig(rig.id);
        if (!detail) throw new Error(`rig ${rig.id} disappeared while listing seats`);
        for (const node of detail.nodes) {
          if (!nodeIds.has(String(node.id))) continue;
          const names = enumerateSeatNameCandidates({ logicalId: node.logicalId, rigName: rig.name,
            bound: node.binding?.tmuxSession ?? null, recordedNames: sessionRecords.sessionsOfSeat(node.id, "creation").map((session) => String(session.sessionName)) });
          for (const name of names.protecting) sessions.add(name);
        }
      }
      return { sessions, nodeIds };
    },
    existingSeats: () => {
      const sessions: Set<string> = new Set();
      const nodeIds: Set<string> = new Set();
      // workspaces-cbpmh: the names a seat of a non-archived rig answers; listRigs() with no filter leaves archived rigs out.
      const activeRigSessions: Set<string> = new Set();
      const activeRigIds = new Set(rigRepo.listRigs().map((rig) => String(rig.id)));
      for (const rig of rigRepo.listRigs({ includeArchived: true })) {
        const detail = rigRepo.getRig(rig.id);
        if (!detail) throw new Error(`rig ${rig.id} disappeared while listing seats`);
        for (const node of detail.nodes) {
          nodeIds.add(String(node.id));
          const names = enumerateSeatNameCandidates({ logicalId: node.logicalId, rigName: rig.name,
            bound: node.binding?.tmuxSession ?? null, recordedNames: sessionRecords.sessionsOfSeat(node.id, "creation").map((session) => String(session.sessionName)) });
          for (const name of names.protecting) sessions.add(name);
          if (activeRigIds.has(String(rig.id))) for (const name of names.protecting) activeRigSessions.add(name);
        }
      }
      return { sessions, nodeIds, activeRigSessions };
    },
    inventory: nodeWorktreeInventory(),
    processCwds: hostProcessCwds(undefined, { openrigRootPids: openrigSeatRootPids }),
    assessRemoval: assessSweepRemoval,
    recipient: (rigId) => {
      const cos = rigChiefOfStaff(rigTopologyFacts, rigId);
      return cos.ok ? { ok: true, session: cos.session, basis: cos.basis } : { ok: false, reason: cos.reason };
    },
    ledger: fileWorktreeSweepLedger(OPENRIG_HOME),
    closedNoticeBodies: (destination) =>
      queueRepoInstance
        .list({ destinationSession: destination, sourceSession: WORKTREE_SWEEP_SOURCE, tag: WORKTREE_SWEEP_TAG, state: ["done", "canceled"], limit: 50 })
        .map((item) => item.body),
    file: async (notice) => { await queueRepoInstance.create(notice); },
    subscribe: (listener) => eventBus.subscribe((event) => { listener({
      type: event.type, rigId: "rigId" in event ? event.rigId : undefined, ...(event.type === "node.removed" && event.cwd ? { cwd: event.cwd } : {}),
    }); }),
    defer: (run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return { cancel: () => { clearTimeout(timer); } };
    },
    clock: systemClock,
    log: (line) => { console.warn(line); },
  });
  // workspaces-goc1 U1+U2: host-wide memory/swap watch (load + hourly; narrow kill authority on by default, OPENRIG_HOST_MEMORY_WATCH_KILL=0 disables).
  // Reuses processTable, hostProcessCwds, nodeWorktreeInventory, and rigChiefOfStaff; started post-bind by index.ts.
  const { HostMemoryWatchService } = await import("./domain/host-memory-watch-service.js");
  const { HOST_MEMORY_WATCH_KILL_ENV, isHostMemoryKillEnabled } = await import("./domain/host-memory-kill.js");
  const { composeSeatName } = await import("./domain/session-name.js");
  const { parseOwnerMarker } = await import("./domain/worktree-sweep.js");
  const { createNodeHostMemoryReader } = await import("./adapters/node-host-memory-reader.js");
  const { createNodeProcessMemoryHeldReader } = await import("./adapters/node-process-memory-held.js");
  const { createNodeVerifiedProcessSignaler } = await import("./adapters/node-verified-process-signaler.js");
  const { fileHostMemoryAlertLedger, fileHostMemoryWatchLog } = await import("./adapters/file-host-memory-watch-log.js");
  const memoryWatchInventory = nodeWorktreeInventory();
  const hostOwnerLookup: import("./domain/host-memory-watch.js").HostMemoryOwnerLookup = {
    async snapshot() {
      const seats: import("./domain/host-memory-watch.js").SeatOwnerRecord[] = [];
      const worktrees: import("./domain/host-memory-watch.js").WorktreeOwnerRecord[] = [];
      const repoRoots: import("./domain/host-memory-watch.js").RigRepoRootRecord[] = [];
      const seenRepos: Set<string> = new Set();
      for (const rigSummary of rigRepo.listRigs()) {
        const detail = rigRepo.getRig(rigSummary.id);
        if (!detail) continue;
        const liveByNode = new Map(
          sessionRecords.latestLiveSessionsOfRig(detail.rig.id).map((s) => [String(s.nodeId), String(s.sessionName)]),
        );
        for (const node of detail.nodes) {
          const liveSession = liveByNode.get(String(node.id)) ?? null;
          const seatName = liveSession ?? node.binding?.tmuxSession ?? String(composeSeatName(String(node.logicalId), detail.rig.name));
          let panePid: number | null = null;
          if (liveSession) {
            try {
              panePid = await tmuxAdapter.getPanePid(liveSession);
            } catch {
              panePid = null;
            }
          }
          seats.push({
            rigId: detail.rig.id,
            rigName: detail.rig.name,
            seat: seatName,
            cwd: node.cwd ?? null,
            panePid,
          });
          if (node.cwd) {
            try {
              const repo = await memoryWatchInventory.repoOf(node.cwd);
              const repoKey = repo ? `${detail.rig.id}:${repo.commonDir}` : null;
              if (repo && repoKey && !seenRepos.has(repoKey)) {
                seenRepos.add(repoKey);
                repoRoots.push({ rigId: detail.rig.id, rigName: detail.rig.name, repoRoot: repo.mainWorktree });
                const listing = await memoryWatchInventory.list(repo);
                for (const tree of listing.trees) {
                  const owner = tree.ownerMarker ? parseOwnerMarker(tree.ownerMarker) : null;
                  worktrees.push({
                    path: tree.path,
                    rigId: detail.rig.id,
                    rigName: detail.rig.name,
                    seat: owner?.session ?? null,
                  });
                }
              }
            } catch {
              // Non-git cwd or unreadable worktree list degrades attribution honestly without failing the sweep.
            }
          }
        }
      }
      return { seats, worktrees, repoRoots };
    },
    chiefOfStaff: (rigId) => {
      const cos = rigChiefOfStaff(rigTopologyFacts, rigId);
      return cos.ok ? { ok: true, session: cos.session, basis: cos.basis } : { ok: false, reason: cos.reason };
    },
  };
  const hostMemoryWatch = new HostMemoryWatchService({
    hostname: os.hostname(),
    platform: process.platform,
    processTable,
    memoryReader: createNodeHostMemoryReader(),
    memoryHeldReader: createNodeProcessMemoryHeldReader(),
    processCwds: hostProcessCwds(),
    ownerLookup: hostOwnerLookup,
    watchLog: fileHostMemoryWatchLog(getOpenRigHome()),
    alertLedger: fileHostMemoryAlertLedger(getOpenRigHome()),
    alertSink: { file: async (notice) => { await queueRepoInstance.create(notice); } },
    signaler: createNodeVerifiedProcessSignaler({
      executablePathsOf: (pids) => processTable.executablePathsOf(pids),
    }),
    killEnabled: isHostMemoryKillEnabled(process.env[HOST_MEMORY_WATCH_KILL_ENV]),
    currentUid: typeof process.getuid === "function" ? process.getuid() : null,
    daemonPid: process.pid,
    defer: (run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return { cancel: () => { clearTimeout(timer); } };
    },
    scheduleInterval: (run, ms) => {
      const timer = setInterval(run, ms);
      timer.unref();
      return { cancel: () => { clearInterval(timer); } };
    },
    clock: systemClock,
    monotonicClock: nodeMonotonicClock,
    log: (line) => { console.warn(line); },
  });
  // workspaces-rpg53: host inotify WATCH headroom (load + every 5 min, report-only): warns the top holders' seats and their rigs'
  // Chief of Staff at 70% / 85% of fs.inotify.max_user_watches. Shares the memory watch's owner lookup and queue sink.
  const { HostInotifyWatchService } = await import("./domain/host-inotify-watch-service.js");
  const { createNodeInotifyWatchReader } = await import("./adapters/node-inotify-watch-reader.js");
  const { fileHostInotifyAlertLedger } = await import("./adapters/file-host-memory-watch-log.js");
  const hostInotifyWatch = new HostInotifyWatchService({
    hostname: os.hostname(),
    reader: createNodeInotifyWatchReader(),
    processTable,
    processCwds: hostProcessCwds(),
    ownerLookup: hostOwnerLookup,
    alertLedger: fileHostInotifyAlertLedger(getOpenRigHome()),
    alertSink: { file: async (notice) => { await queueRepoInstance.create(notice); } },
    defer: (run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return { cancel: () => { clearTimeout(timer); } };
    },
    scheduleInterval: (run, ms) => {
      const timer = setInterval(run, ms);
      timer.unref();
      return { cancel: () => { clearInterval(timer); } };
    },
    clock: systemClock,
    log: (line) => { console.warn(line); },
  });
  // workspaces-l6g3 (b): the rig's Chief of Staff and the operator are told once when a seat's pane is gone and a Claude background session holds a conversation in
  // its folder (a restart is refused while it runs). It runs `claude agents --json` only when a pane has read gone on two passes; started post-bind by index.ts.
  const { BackgroundHeldSeatNotifier, isWatchableHeldClaudeSeat } = await import("./domain/background-held-seat-notice.js");
  const { claudeAgentsListing } = await import("./adapters/claude-agents-listing.js");
  const { classifyClaudePane } = await import("./domain/native-process-lineage.js");
  const backgroundHeldSeatNotifier = new BackgroundHeldSeatNotifier({
    topology: rigTopologyFacts, queue: queueRepoInstance,
    seats: async () => {
      let table: Promise<import("./domain/native-process-lineage.js").NativeProcessRow[]> | null = null;
      const listProcesses = () => (table ??= Promise.resolve(nativeListProcesses()));
      const seats: import("./domain/background-held-seat.js").WatchedSeat[] = [];
      for (const entry of inventoryOfLiveRigs(archivedRigFacts, seatInventory)) {
        if (!isWatchableHeldClaudeSeat(entry)) continue;
        seats.push({
          sessionName: entry.canonicalSessionName, logicalId: entry.logicalId, rigId: entry.rigId, rigName: entry.rigName, cwd: entry.cwd,
          home: seatClaudeHomes.homeOfRunningNode(entry.nodeId),
          pane: await classifyClaudePane({ target: entry.canonicalSessionName, tmux: tmuxAdapter, listProcesses }),
        });
      }
      return seats;
    },
    listing: claudeAgentsListing({ binary: programOfNative("claude-code") }),
    canonicalPath: (p) => { try { return fs.realpathSync(p); } catch { return nodePath.resolve(p); } },
  });
  const seatQuestions = new SeatQuestionService({
    store: seatQuestionStore,
    clock: systemClock,
    monotonicClock: nodeMonotonicClock,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    resolveSeat: (input) => agentActivityStore.resolveSession(input),
    ...activityBackedPorts(agentActivityStore),
    emit: (event) => { eventBus.emit(event); },
    tell: queueTeller(queueRepoInstance),
    howToOverride: (seat) => `the model has the answer as the user's; correct it with rig send ${seat} "<what you actually want>".`,
  });
  // #763 — Codex usage-limit banner detector. The reactive tap only accepts a
  // typed at_limit hook row and no hook producer emits one for Codex, so the
  // structural sweep reports what the seat itself shows. Attached late (rather
  // than constructed with) so service construction order is untouched.
  {
    const { recordCodexLimitBanner } = await import("./domain/provider/codex-limit-banner.js");
    seatStructuralActivityService.attachCodexLimitBanner((sessionName, banner, observedAt) => {
      recordCodexLimitBanner({
        store: agentActivityStore,
        resolveGeneration: (s) => sessionRecords.currentGenerationOfSessionName(s),
        sessionName,
        banner,
        clock: { now: () => instantOf(observedAt) },
      });
    });
  }
  const seatAttentionReconciler = composeSeatAttentionReconciler({ seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter, listProcesses: nativeListProcesses,
    clock: systemClock,
    sessionRegistry, sessionRecords, eventBus, agentActivityStore, rotationStore: new SqliteSeatRotationStore(db), tmux: tmuxAdapter,
    reconcileRestoreOutcome: (rigId, nodeId) => restoreOrchestrator.reconcileNodeRuntimeTruth(rigId, nodeId),
    sendVerify: async (session, text, opts) => {
      const transport = deps.sessionTransport;
      if (!transport) return { ok: false, outcome: "failed" };
      return transport.send(session, text, { verify: opts?.verify });
    },
    capture: async (session, opts) => {
      const transport = deps.sessionTransport;
      if (!transport) return { ok: false, sessionName: session, error: "transport_unavailable" };
      return transport.capture(session, opts);
    },
  });

  // Capture compatibility before the spec-library initializer creates the primary directory.
  const userSpecLibraryRoot = getDefaultOpenRigPath("specs");
  const compatibleSpecLibraryRoot = getCompatibleOpenRigPath("specs");
  // Per-seat Codex MCP servers: an operator-named spec (rig seat set-mcp --spec) must lie under the released spec
  // copies (~/.agents-release) or a spec library root; the rig's recorded spec directory is added per request. The
  // same roots judge a rig's recorded spec source at every read (OF-103).
  // The running install's bundled specs, and (o9o.91) its daemon folder: an enclosing git tree (Homebrew's prefix is one) does
  // not make the install's own specs untrusted, since it encloses the code this daemon runs too.
  logStartupPhase("spec roots assembly");
  // One definition of the running install, shared with shipped: refs and re-anchoring (builtin-startup-files.ts).
  const runningSpecs = runningShippedSpecsRoot();
  const mcpTrust = {
    specRoots: () => mcpSpecRoots({ home: daemonHome, specLibraryRoots: [userSpecLibraryRoot, compatibleSpecLibraryRoot, runningSpecs] }),
    runningInstall: () => nodePath.dirname(runningSpecs),
    exactDepthRoot: () => hostEnvironment.sharedDocsRigsRoot(),
    io: pathJudgeIo,
  };
  // workspaces-o9o.11: `rig doctor`'s host rows. The probe terminal is the metadata probe's door (a seat-shaped login shell);
  // spec folders are judged against the same trust a fresh launch applies to a recorded spec source.
  const hostReadiness = new HostReadinessService({
    terminal: tmuxAdapter,
    specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { specRoots: () => mcpTrust.specRoots(), io: pathJudgeIo, runningInstall: () => mcpTrust.runningInstall() }, () => hostEnvironment.sharedDocsRigsRoot()),
    catalogRoot: () => String(openSettingsStore().resolveOne("skills.root").value),
    openrigHome: OPENRIG_HOME,
    pathJudgeIo,
    catalogGitReads: NODE_CATALOG_GIT_READS,  // workspaces-7c2
    catalogTreeReads: NODE_CATALOG_TREE_READS,
    homeDir: daemonHome,
    seatRuntimeProbeOn: (path: string) => seatRuntimeProbe({ seatPath: () => Promise.resolve(path) }),
    daemonRuntimeProbe: daemonRuntimeProbe(),
    describeProbeFailure: describeRuntimeProbeFailure,
    io: {
      makeResultDir: () => makeOwnedTemp(nodePath.join(os.tmpdir(), "openrig-doctor-")),  // workspaces-42t: removeDir takes only this
      nonce: () => randomBytes(16).toString("hex"),
      readText: (p: string) => { try { return fs.readFileSync(p, "utf-8"); } catch { return null; } },
      removeDir: (p: string) => { removeOwnedTemp(p); },
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      clock: nodeMonotonicClock,
      shell: () => nonEmptyEnv(process.env["SHELL"]) ?? "/bin/sh",
      redact: redactPaneText,
    },
  });

  logStartupPhase("runtime map assembly");
  // The runtime adapter map the routes see, and the one map used for runner send readiness.
  // runnerSendReadinessFromAdapters asks only a runtime whose adapter declares sendReadiness, so a
  // mis-wired source can never touch another runtime's send.
  const paneComposerParsers = paneComposerParsersFromAdapters(runtimeAdapterMap);
  seatStructuralActivityService.attachPaneComposerParsers(paneComposerParsers);
  startupOrchestrator.attachPaneComposerParsers(paneComposerParsers);
  // Native comms step 3 (review R3/F3): the queue write-back and the sender notice (domain/native-inbox-settlement.ts).
  // The notice goes through tmux once the transport exists (bound below).
  const nativeNotice: { send?: (to: string, text: string) => Promise<unknown> } = {};
  const nativeSettlementDeps = {
    recordNudgeAttempt: (qitemId: QitemId, result: string, failure?: NudgeFailureEvidence) => { queueRepoInstance.recordNudgeAttempt(qitemId, result, failure); },
    recordNativeTargetReplaced: (qitemId: QitemId) => { queueRepoInstance.recordNativeTargetReplaced(qitemId); },
    sendNotice: (to: string, text: string) => nativeNotice.send?.(to, text) ?? Promise.resolve(undefined),
    isAgentSeat: (sender: string) => isNativeInboxAgentSender(sender, (name) => claudeNativeInbox.isNativeSender(name)),
  };
  assertNativeInboxConnections(db, { sessionNames: sessionRecords.sessionNameLookup, eventLog: eventBus.eventLog, outbox: outboxHandlerInstance });
  const claudeNativeInbox: ClaudeNativeInbox = new ClaudeNativeInbox({ clock: systemClock, monotonicClock: nodeMonotonicClock,
    endpoints: new SqliteNativeEndpoints(db),
    sessionNames: sessionRecords.sessionNameLookup,
    seatDirectory,
    eventLog: eventBus.eventLog,
    gate: nativeSeatGate(new HookSeenStore(seatGateRoot(OPENRIG_HOME), systemClock), processIsAlive, seenRetention),
    onGateCleared: (_seat, marker) => { if (messagePumpEnabled) seatMessages.reopenCleared(messageId(marker.id), marker.nonce); },
    onSettled: createNativeSettlementHandler(nativeSettlementDeps),
    // OF-180 N2: a row unacked past the deadline with no prompt boundary since is named in the daemon log, once.
    onStalled: (row, ageMs) => { console.warn(`[native-inbox] ${row.outboxId} to ${row.destinationSession} was written natively ${String(Math.round(ageMs / 1000))}s ago and the seat has had no prompt boundary since. The seat may be busy, or it may be holding the message behind a prompt (for example a managed or policy setting that overrides crossSessionInbound; not measured).`); },
    outbox: outboxHandlerInstance,
    enabled: nativeClaudeEnabled,
    panePid: async (session) => {
      const pane = (await tmuxAdapter.listPanes(session))[0];
      return pane ? tmuxAdapter.getPanePid(pane.id) : null;
    },
    listProcesses: listProcessArguments,
    socketExists,
    write: (path, lines) => writeSocketLines(path, lines),
    fileIncludes: (path, needle) => transcriptHasPrompt(path, needle) === true,
    probeBinary: probeClaudeBinary,
    resolveExecPath: resolveClaudeExecPath,
    processStartedAt: processStart,
    fallbackExecPath: () => claudeOnPath(),
    runningVersion: transcriptRunningVersion,
    liveGeneration: (nodeId) => sessionRecords.currentTenureOf(nodeId)?.generationUuid ?? null,
  });
  const deps: AppDeps = {
    hostEnvironment,
    listProcesses: nativeListProcesses, resolveHomeDirByPid: resolveHomeByPid, generationCensus, generationThreadIds,
    seatInventory,
    seatWriter,
    daemonStartedAt,
    attentionBoard: new SqliteAttentionBoard(db),
    reviewFiles: nodeReviewFiles,
    gatewayPersistence: { audit: nodeConnectionAuditLog, humans: nodeHumanRegistryFiles, buffer: nodeDispatchBufferFiles, state: nodeStateFs },
    seatHandoverPersistence: sqliteSeatHandoverPersistence(db),
    seatLifecycleStore: sqliteSeatLifecycleStore(db, { composedRigRepo, sessionRecords, eventBus, seatWriter, activityStore: agentActivityStore }),
    fileIo,
    protectedPaths,
    authProbe,
    sessionRecords,
    launchGenerations,
    seatCredentials,
    seatCredentialEnforce: seatCredentialEnforce.routes,
    rigRepo,
    telemetryHistory: (queue) => new SqliteTelemetryHistoryFacts(db, queue),
    telemetryUsage: { usageSamples: () => new SqliteUsageSamples(db), piUsage: () => new SqlitePiUsage(db) },
    sessionRegistry,
    daemonLifecycleStore,
    daemonBootEpoch,
    eventBus,
    nodeLauncher,
    startupOrchestrator,
    tmuxAdapter,
    // pocg.9.20: archive's reconcile and the edge-add route take these, built here once, never from a route's db handle.
    archivedRigReconciler: { reconcile: (rigId) => reconciler.reconcileArchivedRigs(rigId) },
    rigEdges: composeRigEdgeService({ db, rigRepo, eventBus, rigRecords }),
    tmuxOptionDefaults,
    codexConfigWritePolicy,
    sessionEnv: launchSessionEnv,
    runtimeSessionEnv,
    snapshotCapture,
    snapshotRepo,
    // Slice-04 OPR.0.5.0.4: production provider service — getReadModel over the codex-auth reader
    // + node-inventory across rigs; precheck via the pure gate; switch honest-interim (D seam).
    // C3: the Claude statusline provider_usage cache lane. Cache files are seat-keyed and the
    // reader normalizes valid subscription windows. Live-seat fallback is owned by provider-collect.
    providerService: new ProviderServiceImpl({
      codexAuthFiles: nodeCodexAuthFiles,
      seatClaudeHome: sqliteProviderSeatClaudeHome(db), inventory: seatInventory,
      host: hostEnvironment,
      env: process.env,
      sharedCodexHome: codexHome,
      clock: systemClock,
      listRigs: () => rigRepo.listRigs(),
      collectClaudeSignals: () => collectClaudeSignalsFromProviderUsageDirectory(
        nodeClaudeUsageFiles,
        providerUsageDirectory(OPENRIG_HOME),
        systemClock,
        legacyProviderUsageDirectory(OPENRIG_HOME),
      ),
      agentActivityStore,
      // Slice 01: Codex and Claude usage windows, off unless provider.usage_windows is on (read per call). The native
      // readers (Codex's app-server; Claude's auth status, for identity) run only on an explicit refresh, with the
      // PATH, HOME, CODEX_HOME and CLAUDE_CONFIG_DIR a seat session gets. Claude's windows are the seats' status-line
      // samples (usage_samples), read on every view.
      usageWindows: {
        enabled: () => openSettingsStore().resolveOne("provider.usage_windows").value === true,
        windows: new CodexUsageWindows({
          read: codexUsageReader(codexAppServer, { launchPath: process.env["PATH"], home: daemonHome, codexHome, clock: systemClock }),
          clock: systemClock,
        }),
        claude: new ClaudeUsageWindows({
          readIdentity: claudeAuthStatusReader(nodeRunClaudeAuthStatus, hostEnvironment, nodeClaudeExecutableFiles, { launchPath: process.env["PATH"], home: daemonHome, claudeConfigDir: process.env["CLAUDE_CONFIG_DIR"], clock: systemClock }),
          listSamples: () => usageSamples.latestWindowSamples(),
          clock: systemClock,
        }),
      },
      // A seat on its own Claude config home has its own login: the same bounded read, with that home selected.
      readClaudeHomeIdentity: (home: string) => claudeAuthStatusReader(nodeRunClaudeAuthStatus, hostEnvironment, nodeClaudeExecutableFiles, { launchPath: process.env["PATH"], home: daemonHome, claudeConfigDir: home, clock: systemClock })(),
    }),
    restoreOrchestrator: composedRestore,
    resumeMetadataRefresher, // OPR.0.4.3.20 FR-4 — manual snapshot refresh-before-serialize
    rigSpecExporter,
    rigSpecPreflight,
    rigInstantiator,
    packageRepo,
    installRepo,
    installEngine,
    packageInstallService,
    bootstrapOrchestrator,
    bootstrapRepo,
    discoveryRepo,
    sessionReconciler,
    rigLifecycleService,
    simulatorLifecycle,
    rigExpansionService,
    // Slice 15 — SeatActivityService owns the `terminal-active` primitive
    // (tmux byte-stream). Wired into PsProjectionService so `rig ps`
    // + UI surfaces read the latest observation per seat. NEVER reads
    // queue/assignment state (non-inference contract; see slice 15 IMPL-PRD §2.3).
    seatActivityService,
    seatStructuralActivityService,
    seatTerminalStatus,
    codexOpenCalls,
    seatIdentityReconciler,
    // OF-286: told when a Pi or OMP seat starts and stops looping on model errors; index.ts starts and stops it.
    seatModelErrorLoopNotifier,
    // workspaces-ja6y: told when a watched seat has been idle with no work for N minutes; index.ts starts and stops it.
    idleSeatAlertNotifier,
    pendingRenewals,
    pendingRenewalRunner,
    // workspaces-gy8r PR-C: tells a rig's CoS once when a live seat has had no open task for N minutes; index.ts starts and stops it.
    unrepresentedSeatPromptNotifier,
    // workspaces-o2ic U2: the report-only worktree sweep; index.ts starts and stops it.
    worktreeSweep,
    // workspaces-goc1 U1: host-wide memory/swap watch (load + hourly, report & alert only in U1); index.ts starts and stops it.
    hostMemoryWatch,
    hostInotifyWatch,
    // workspaces-l6g3 (b): told when a seat's conversation moved to a Claude background session; index.ts starts and stops it.
    backgroundHeldSeatNotifier,
    acceptSettingWatch,
    // OPR.0.4.4.21 — agentActivity feeds the rig-rollup attention
    // predicate's needs_input signal (synchronous events lookup only).
    psProjectionService: new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: seatInventory, seatActivity: seatActivityService, agentActivity: agentActivityStore }),
    upRouter: new UpCommandRouter({
      fsOps: {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readHead: (p: string, bytes: number) => { const fd = fs.openSync(p, "r"); const buf = Buffer.alloc(bytes); fs.readSync(fd, buf, 0, bytes, 0); fs.closeSync(fd); return buf; },
      },
    }),
    teardownOrchestrator: composeRigTeardownOrchestrator(composedRigRepo, {
      db, sessionRecords, tmuxAdapter, snapshotCapture, eventBus, rigRecords, resumeMetadataRefresher, serviceOrchestrator, simulatorLifecycle, seatHomeAgentsPath, seatHomeFs: nodeSeatHomeAgentsFsOps, platform: process.platform,
      stopTranscriptRotation: (sessionName) => { transcriptRotator.stop(sessionName); },
    }),
    podInstantiator,
    podBundleSourceResolver,
    bundleIo,
    runtimeAdapters: runtimeAdapterMap,
    transcriptStore,
    sessionTransport: (() => {
      const t = composeSessionTransport(composedRigRepo, { seatInventoryFacts, seatWriter, listProcesses: nativeListProcesses, clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
        outboxPorts,
        sessionRecords,
        tmuxAdapter,
        host: hostEnvironment,
        agentActivityStore,
        eventBus,
        slowOpRecorder,
        activityEndpointFile: () => readActivityEndpointFile(OPENRIG_HOME),
        nativeInbox: claudeNativeInbox,
        ...(hcDelivery ? { hcDelivery } : {}),
        ...(seatTerminalStatus ? { seatTerminalStatus } : {}),
        codexOpenCalls,
        captureObserver: shadow.capture?.observer,
        runnerSendReadiness: runnerSendReadinessFromAdapters(runtimeAdapterMap),
        paneComposerParsers,
        seatHistory,
      });
      // PL-004 Phase A revision (R1): wire QueueRepository's wake-path so
      // create / handoff / handoff-and-complete nudge by default.
      queueRepoInstance.attachTransport(t);
      // PL-004 Phase B: wire classifier-lease-manager liveness check from
      // the sessions table. Lease holder is "alive" iff there is at least
      // one row in `sessions` with session_name == classifierSession AND
      // status == 'running'.
      classifierLeaseManagerInstance.attachIsAlive((classifierSession: string): boolean => {
        try {
          return sessionNameLookup.running(classifierSession);
        } catch {
          // Conservative: on lookup error, treat as alive (do not falsely
          // trigger deadness-based lease expiry).
          return true;
        }
      });
      return t;
    })(),
    chatRepo: opts?.chatMessages ?? new SqliteChatMessages(db),
    streamStore,
    slowOpRecorder,
    queueRepo: queueRepoInstance,
    inboxHandler: new InboxHandler(new SqliteInboxEntries(db, eventBus, queueRepoInstance), systemClock),
    outboxHandler: outboxHandlerInstance,
    seatMessages,
    queuedMessages: new SqliteQueuedMessages(db),
    seatRepresentation,
    seatAdmission,
    seatPlacement,
    seatLoginHomes,
    shadowCapture: shadow.capture,
    shadowCaptureError: shadow.error,
    classifierLeaseManager: classifierLeaseManagerInstance,
    projectClassifier: new ProjectClassifier(new SqliteProjectClassifications(db, eventBus, classifierLeasesStore, classificationAttemptsStore), eventBus, classifierLeaseManagerInstance, { clock: systemClock }),
    classificationAttemptLedger: new ClassificationAttemptLedger(classificationAttemptsStore, classifierLeaseManagerInstance, { clock: systemClock }),
    classifierOccupants: classifierOccupantsInstance,
    viewProjector: viewProjectorInstance,
    watchdogJobsRepo: watchdogJobsRepoInstance,
    watchdogSeatTranscripts: new SqliteSeatReader(db, sessionRecords),
    watchdogHistoryLog: watchdogHistoryLogInstance,
    wakeResolveService: new WakeResolveService({
      listSessionsBySeat: (seat: string) => listWakeSessionsBySeat(db, sessionNameLookup, seat),
    }),
    askService: (() => {
      // P19 A5 (finding graduated): inject seatActivity like the attention path
      // (line ~919) — one terminalActive truth, never two divergent projections.
      const psProjectionService = new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: seatInventory, seatActivity: seatActivityService, agentActivity: agentActivityStore });
      const chatRepoForAsk = opts?.chatMessages ?? new SqliteChatMessages(db);
      const historyQuery = new HistoryQuery({
        host: hostEnvironment,
        transcriptsRoot: transcriptStore.enabled ? transcriptsRoot : compatibleTranscriptsRoot,
        search: nodeTranscriptSearch,
        files: nodeHistoryQueryFiles,
        // Seats on their own Claude config home keep their conversations under <home>/projects.
        seatClaudeProjectsRoots: () => seatClaudeHomes.seatProjectsRoots(),
        chatSearchFn: chatSearch(chatRepoForAsk),
      });
      return new AskService({
        psProjectionService,
        rigRepo,
        historyQuery,
        transcriptsEnabled: transcriptStore.enabled,
        whoamiService,
      });
    })(),
    whoamiService,
    agentActivityStore,
    seatQuestions,
    claudeNativeInbox,
    seatAttentionReconciler,
    seatLookup: new SqliteSeatLookup(db),
    piUsage: () => new SqlitePiUsage(db),
    contextUsageStore,
    healthProjection,
    healthDiagnosis,
    hostReadiness,
    healthPolicy,
    healthCheckpoints,
    serviceOrchestrator,
    composeAdapter,
    kernelBootTracker,
    specReviewService,
    mcpTrust,
    specHostSelector,
    pathJudgeIo,
    // workspaces-o9o.8: what `rig seat lease` registers and a fresh launch's relaunch checks read.
    seatLeases: seatLeaseStore,
    specLibraryService: (() => {
      const userSpecsRoot = userSpecLibraryRoot;
      const legacySpecsRoot = compatibleSpecLibraryRoot;
      try { fs.mkdirSync(userSpecsRoot, { recursive: true }); } catch { /* best-effort */ }
      // From src/ or dist/, ../specs points to packages/daemon/specs/
      const builtinSpecsRoot = nodePath.resolve(import.meta.dirname, "../specs");
      const roots: { path: string; sourceType: "builtin" | "user_file" }[] = [
        { path: userSpecsRoot, sourceType: "user_file" },
      ];
      if (legacySpecsRoot !== userSpecsRoot && fs.existsSync(legacySpecsRoot)) {
        roots.push({ path: legacySpecsRoot, sourceType: "user_file" });
      }
      // Only add builtin root if it exists
      if (fs.existsSync(builtinSpecsRoot)) {
        roots.unshift({ path: builtinSpecsRoot, sourceType: "builtin" });
      }
      const lib = new SpecLibraryService({ roots, specReviewService, guardedRead: nodeGuardedReadOps, files: nodeSpecLibraryFiles });
      lib.scan();
      return lib;
    })(),
    // Plugin reverse usage must cover the same built-in, user, and legacy roots as the spec library.
    // bug-fix slice plugin-discovery-respects-openrig-home: route the
    // openrigPluginsDir through the OPENRIG_HOME-aware resolver so
    // discovery + vendor (which already uses the helper at line 428)
    // resolve to the same root. Operator-level test isolation + the
    // slice 22 populated-VM-env story both depend on this symmetry.
    // Provider caches belong to their selected provider homes, not OPENRIG_HOME.
    pluginDiscoveryService: new PluginDiscoveryService({
      processIdentity: { pid: process.pid, now: () => Date.now() },
      files: nodePluginDiscoveryFiles,
      guardedRead: nodeGuardedReadOps,
      openrigPluginsDir: getDefaultOpenRigPath("plugins"),
      scanVendoredPluginFolders,
      claudeCacheDir: nodePath.join(os.homedir(), ".claude", "plugins", "cache"),
      codexCacheDir: nodePath.join(codexHome, "plugins", "cache"),
      specLibraryDir: userSpecLibraryRoot,
      additionalSpecLibraryDirs: [
        nodePath.resolve(import.meta.dirname, "../specs"),
        compatibleSpecLibraryRoot,
      ],
    }),
    // Slice 28 Checkpoint C-3 — skillLibraryDiscoveryService is constructed
    // AFTER filesAllowlist resolution below (deps.skillLibraryDiscoveryService
    // assignment near filesAllowlist binding).
    // Shared context library backing the delivery-free context routes.
    contextPackLibrary,
    // PL-016 — agent_image typed primitive. Shared library + capturer
    // + spec-roots supplier across /api/agent-images/* and the
    // PodRigInstantiator's session_source: mode: agent_image dispatch.
    agentImageLibrary,
    snapshotCapturer,
    // Slice 09 (OPR.0.3.2.9) — operator-context-mode bindings store
    // (typed primitive on the shared db handle; HG-5: no parallel store).
    rigModeStore,
    operatingPosture,
    agentImageSpecLibrary: createNodeSpecLibrarySource(),
    seatRecapShelf: createNodeSeatRecapShelf(),
    restorePendingMarkers: createNodeRestorePendingMarkerSource(),
    profileSourceShelf: createNodeProfileSourceShelf(),
    libraryProfileSource: createLibraryProfileSource(contextPackShelf),
    agentImageSpecRoots: () => {
      // Spec-library roots scanned by the evidence guard. v0: user
      // specs under ~/.openrig/specs + workspace-local specs root
      // (from the SettingsStore-resolved workspace.specsRoot).
      const userSpecsRoot = getDefaultOpenRigPath("specs");
      const roots: string[] = [userSpecsRoot];
      try {
        const settingsStore = openSettingsStore();
        const cfg = settingsStore.resolveConfig();
        if (cfg.workspaceSpecsRoot && cfg.workspaceSpecsRoot !== userSpecsRoot) {
          roots.push(cfg.workspaceSpecsRoot);
        }
      } catch { /* settings unavailable */ }
      return roots;
    },
  };
  Object.assign(deps, { watchdogAutoRegistration });

  // Copy bundled reference docs to ~/.openrig/reference/ so agents can find them at a stable path
  try {
    const bundledDocsDir = nodePath.resolve(import.meta.dirname, "../docs/reference");
    if (fs.existsSync(bundledDocsDir)) {
      const referenceDir = getDefaultOpenRigPath("reference");
      fs.mkdirSync(referenceDir, { recursive: true });
      for (const file of fs.readdirSync(bundledDocsDir)) {
        if (file.endsWith(".md")) {
          fs.copyFileSync(nodePath.join(bundledDocsDir, file), nodePath.join(referenceDir, file));
        }
      }
    }
  } catch { /* best-effort — reference docs are not critical to daemon operation */ }

  // OPR.0.4.8.3 — materialize the packaged built-in policies as read-only
  // inspection copies at $OPENRIG_HOME/reference/policies/builtin/ (same
  // best-effort posture as the reference docs above; ../policies/builtin
  // resolves from the compiled dist in BOTH the repo-run and assembled layouts)
  try {
    materializeBuiltinPolicyReference({
      bundledDir: nodePath.resolve(import.meta.dirname, "../policies/builtin"),
      targetDir: getDefaultOpenRigPath(nodePath.join("reference", "policies", "builtin")),
      files: nodeBuiltinPolicyReferenceFiles,
    });
  } catch { /* best-effort — inspection copies are not critical to daemon operation */ }

  logStartupPhase("watchdog assembly");
  // PL-004 Phase C — watchdog policy engine + scheduler. Wired here
  // (after deps construction) so the engine can dispatch deliveries
  // through the live SessionTransport. Scheduler is started by
  // index.ts after listen() so the daemon's HTTP surface is ready
  // before the scheduler's first tick.
  // PL-004 Phase D — workflow runtime + workflow-keepalive policy.
  // Workflow runtime is constructed first; then the watchdog policy
  // engine is constructed with workflow-keepalive injected via
  // additionalPolicies (orch-ratified Phase D extension point per
  // slice IMPL § Write Set / § Driver Handoff Contract).
  const queueRepoForWorkflow = deps.queueRepo;
  // The stored workflow specs: one store, over the daemon's connection, for the runtime's spec cache and the spec library routes.
  const workflowSpecs = new SqliteWorkflowSpecs(db);
  deps.workflowSpecs = workflowSpecs;
  const edgGraphStore = new SqliteEdgGraphStore(db);
  deps.edgGraphStore = edgGraphStore;
  deps.codeModeExecStore = codeModeExecStore;
  deps.codexNativeExecReader = codexNativeExecReader;
  deps.claudeNativeReplReader = claudeNativeReplReader;
  let workflowRuntime: WorkflowRuntime | undefined;
  let workflowExceptionEnsurer:
    | import("./domain/workflow/workflow-exception-escalation.js").EnsureStuckExceptionItem
    | undefined;
  if (queueRepoForWorkflow) {
    const { loadStarterWorkflowSpecs, defaultBuiltinSpecsDir } = await import(
      "./domain/workflow/starter-spec-loader.js"
    );
    const builtinSpecsDir = defaultBuiltinSpecsDir();
    const guardedExecPolicy = new SettingsGuardedExecPolicyReader(() => openSettingsStore());
    const guardedExecResolver = new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? "");
    const guardedExecProvenance = new NodeWorkflowSpecProvenanceReader({
      builtinSpecsDir,
      workspaceSpecsRoot: () => {
        try {
          return openSettingsStore().resolveConfig().workspaceSpecsRoot;
        } catch {
          return null;
        }
      },
    });
    workflowRuntime = composeWorkflowRuntime({ clock: systemClock, workspaceRepository, inventory: seatInventory, sessionNames: sessionRecords.sessionNameLookup,
      credentialFiles: nodeCredentialFileReader, hostRegistryPath: () => hostRegistryPath(hostEnvironment),
      guidanceLibrary: contextPackLibrary,
      // The process environment, read once here and handed to the workflow domain (workspaces-egy6.13).
      ambient: { openrigHome: process.env["OPENRIG_HOME"], txnHoldMs: Number(process.env["OPENRIG_TEST_WF_TXN_HOLD_MS"] ?? 0) },
      workflowInstances: workflowInstancesStore,
      workflowStepTrails: workflowStepTrailsStore,
      db,
      workflowSpecs,
      edgGraphStore,
      eventBus,
      queueRepo: queueRepoForWorkflow,
      // OPR.0.4.6.WF1 FR-3: instantiate/handoff auto-arm the
      // per-instance workflow-keepalive job in-txn; terminal disarms.
      watchdogJobsRepo: watchdogJobsRepoInstance,
      // OPR.0.4.6.WF5 FR-2: the maturity dial — host default read LIVE
      // per exception from the settings twin (dial flips affect future
      // items only, never retroactive re-routing).
      exceptionDial: {
        hostDefault: () => {
          const v = openSettingsStore().resolveOne("workflow.exception_routing")
            .value as string | undefined;
          return v === "orchestrator" || v === "human_only" ? v : null;
        },
        humanFallbackSeat: () => resolveWorkflowHumanDestination(openSettingsStore(), () => loadHumanRegistry(getOpenRigHome(), nodeHumanRegistryFiles)),
      },
      // workspaces-q0ygw.3.2 (EDG P3b): wire live operator-owned guarded_exec policy, tracked-spec provenance, and OS-truth executable resolver.
      guardedExecPolicy,
      guardedExecResolver,
      guardedExecProvenance,
    });
    const wiredWorkflowRuntime = workflowRuntime;
    const edgWorkflowExecutor = new EdgWorkflowExecutor({ clock: systemClock,
      specCache: wiredWorkflowRuntime.specCache,
      specFiles: nodeLifecycleFiles,
      provenanceReader: guardedExecProvenance,
      policyReader: guardedExecPolicy,
      executableResolver: guardedExecResolver,
      rigDirectory: new SqliteWorkflowRigDirectory(db),
      workingDirectoryFactory: (workspaceRoot) => new NodeEdgWorkingDirectory(workspaceRoot),
      processExecutor: new NodeEdgProcessExecutor({ envSource: () => process.env }),
      spillPaths: new NodeEdgSpillPaths(getOpenRigHome()),
      // workspaces-q0ygw.7: guarded_exec steps also pass the seat's rig-body guard (fails closed when it cannot load).
      // workspaces-vqugr: and then the operator's policies.edg.pre_tool_use_guard, read as set on every step.
      seatGuard: edgSeatGuard({ readSetting: () => openSettingsStore().resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY).raw }),
      completeStep: async (completion) => {
        await wiredWorkflowRuntime.completeGuardedExecStep(completion);
      },
      onError: (err, req) => {
        console.warn(
          `[edg] guarded_exec completion failed for ${req.instanceId}/${req.stepId} (${req.packetId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });
    wiredWorkflowRuntime.attachGuardedExecExecutor(edgWorkflowExecutor);
    deps.edgWorkflowExecutor = edgWorkflowExecutor;
    deps.workflowRuntime = workflowRuntime;

    // workspaces-q0ygw.3.3 & workspaces-q0ygw.3.4 (EDG P3d/P3e): wire local & cross-host --on-receipt continuation service and bounded origin poller on the shared SqliteEdgGraphStore.
    const edgRemoteClient = nodeRemoteDaemonClient();
    const edgHostRegistry = () => loadHostRegistry(nodeCredentialFileReader, hostRegistryPath(hostEnvironment));
    const edgContinuationService = composeEdgContinuationService({
      clock: systemClock,
      db,
      queueRepo: queueRepoForWorkflow,
      edgGraphStore,
      workflowStepTrails: workflowStepTrailsStore,
      workflowRuntime,
      sessionTransport: deps.sessionTransport,
      eventBus,
      remoteClient: edgRemoteClient,
      hostRegistry: edgHostRegistry,
    });
    deps.edgContinuationService = edgContinuationService;
    deps.edgCrossHostContinuationObserver = new CrossHostContinuationObserver({ clock: systemClock,
      continuationService: edgContinuationService,
      remoteClient: edgRemoteClient,
      hostRegistry: edgHostRegistry,
    });

    // OPR.0.4.6.WF5 FR-2 class (b): the shared detection-time exception
    // ensurer — sweep + keepalive both call it; dedup by occurrence tags.
    {
      const { composeEnsureStuckExceptionItem } = await import(
        "./adapters/sqlite-workflow-exception-composition.js"
      );
      workflowExceptionEnsurer = composeEnsureStuckExceptionItem({
        db,
        workflowInstances: workflowInstancesStore,
        queueRepo: queueRepoForWorkflow,
        resolveRoute: (name, version, cls, boundRig) =>
          wiredWorkflowRuntime.resolveExceptionRouteFor(name, version, cls, boundRig),
        humanFallbackSeat: () => resolveWorkflowHumanDestination(openSettingsStore(), () => loadHumanRegistry(getOpenRigHome(), nodeHumanRegistryFiles)),
        log: (line) => { console.log(line); },
      });
    }

    // Seed built-in starter workflow_specs into the cache. Idempotent
    // + workspace-surface-respecting — operator
    // overrides at workspace paths are preserved (skip-if-cached).
    // Errors are collected into the result for diagnostic logging but
    // do NOT block startup; a malformed bundled spec should not bring
    // the daemon down.
    const starterResult = loadStarterWorkflowSpecs({
      cache: workflowRuntime.specCache,
      builtinDir: builtinSpecsDir,
      files: nodeStarterSpecFiles,
    });
    // Surface the resolved path to the routes layer so
    // GET /api/workflow/specs can compute the per-row isBuiltIn flag.
    deps.workflowBuiltinSpecsDir = builtinSpecsDir;

    // Slice 11 (workflow-spec-folder-discovery) — expose the shared
    // WorkflowSpecCache + the resolved workspace workflows folder so
    // GET /api/specs/library can opportunistically discover operator-
    // dropped YAML on each list request. Folder path is
    // `<workspace.specs_root>/workflows`; SettingsStore resolves
    // workspaceSpecsRoot from env > config > workspace-default.
    deps.workflowSpecCache = workflowRuntime.specCache;
    deps.workflowInstances = workflowInstancesStore;
    deps.workflowStepTrails = workflowStepTrailsStore;

    // OPR.0.3.2.22 Bug 4 — one-time prune of cache rows whose source_path
    // lives in noise directories (.worktrees, node_modules, etc.). The
    // post-Bug-4 walkYamlFiles SKIP_DIRS guard prevents NEW rows from
    // those locations, but legacy rows from prior daemon versions (or
    // operators who hand-imported a spec via path-form before SKIP_DIRS
    // shipped) would persist without this prune. Cheap (single DELETE
    // with bounded LIKE patterns) and safe (matches only the same
    // directories the walker now refuses to enter).
    //
    // installRoot guard: shipped built-in workflow specs live at
    // `<pkg>/dist/builtins/workflow-specs/` in production. Without the
    // install-root preservation clause, the `%/dist/%` pattern would
    // delete them on every boot (then loadStarterWorkflowSpecs re-seeds
    // — wasteful at best, broken if the loader ever skips re-seeding).
    // Pass the resolved install root so rows under it are preserved.
    const { getOpenRigInstallRoot } = await import("./domain/cwd-resolution.js");
    workflowRuntime.specCache.pruneNoiseDirRows(getOpenRigInstallRoot());

    try {
      const settingsStore = openSettingsStore();
      const cfg = settingsStore.resolveConfig();
      if (cfg.workspaceSpecsRoot) {
        deps.workflowsFolderDir = nodePath.join(cfg.workspaceSpecsRoot, "workflows");
      }
    } catch { /* settings unavailable — folder scan stays disabled */ }

    if (starterResult.errors.length > 0) {
      console.warn(
        `[starter-spec-loader] ${String(starterResult.errors.length)} spec(s) failed to load:`,
        starterResult.errors,
      );
    }
  }

  // PL-005 Phase A: Mission Control / Queue Observability services.
  // Wired AFTER WorkflowRuntime so all PL-004 daemon-backed coordination
  // surfaces are available. Mission Control reads from queue/view/stream
  // surfaces and writes through the atomic 7-verb contract.
  if (deps.queueRepo && deps.viewProjector) {
    const mcActionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    const mcWriteContract = new MissionControlWriteContract({ clock: systemClock, store: new SqliteMissionControlWriteStore({
      db,
      eventBus,
      queueRepo: deps.queueRepo,
      actionLog: mcActionLog,
    }), queueRepo: deps.queueRepo });
    const mcFleetCliCapability = composeMissionControlFleetCliCapability({ clock: systemClock,
      db,
      queueItems: queuePorts.items,
      eventBus,
      rigRepo,
      // This projection observes the daemon registry and queue, not a CLI.
      // Leave CLI version/capabilities unknown until actually observed.
      probeRig: makeLocalCliCapabilityProbe(),
    });
    // V0.3.1 slice 05 kernel-rig-as-default — cascade the resolved
    // workspace.operator_seat_name setting into the mission-control
    // read layer so my-queue routes to the operator's configured seat
    // (default `operator-${USER}@kernel`) instead of the legacy
    // hardcoded constant. The setting reads OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME
    // env var first, then ~/.openrig/config.json, then the derived
    // default — same cascade as every other typed setting.
    const mcReadLayer = new MissionControlReadLayer({ clock: systemClock,
      queueRepo: deps.queueRepo,
      viewProjector: deps.viewProjector,
      streamStore: deps.streamStore,
      fleetCliCapability: mcFleetCliCapability,
      defaultOperatorSession: runtimeSettings.workspaceOperatorSeatName,
      loadHumanRegistry: () => loadHumanRegistry(getOpenRigHome(), nodeHumanRegistryFiles),
    });
    deps.missionControlActionLog = mcActionLog;
    deps.missionControlWriteContract = mcWriteContract;
    deps.missionControlFleetCliCapability = mcFleetCliCapability;
    deps.missionControlReadLayer = mcReadLayer;

    // PL-005 Phase B: audit-history browse layer (read-only) + notification dispatcher.
    const mcAuditBrowse = new MissionControlAuditBrowse(new SqliteMissionControlAuditSearch(db));
    deps.missionControlAuditBrowse = mcAuditBrowse;
    deps.missionControlDestinations = new SqliteMissionControlDestinations(db);
    deps.savedStartupContexts = new SqliteSavedStartupContexts(db);

    // Notification dispatcher: chosen mechanism via env config.
    // OPENRIG_NOTIFICATIONS_MECHANISM=ntfy|webhook|none (default none).
    // OPENRIG_NOTIFICATIONS_TARGET=<topic url | webhook url>.
    // OPENRIG_NOTIFICATIONS_INCLUDE_VERB_COMPLETION=1 to opt into the
    // verb-completion trigger (default off; only human-gate arrivals
    // trigger by default per planner brief).
    // No legacy alias for these env vars (new in Phase B).
    const mechanism = process.env["OPENRIG_NOTIFICATIONS_MECHANISM"] ?? "none";
    const target = process.env["OPENRIG_NOTIFICATIONS_TARGET"] ?? "";
    const missionControlBaseUrl =
      process.env["OPENRIG_MISSION_CONTROL_BASE_URL"] ??
      process.env["OPENRIG_URL"] ??
      process.env["RIGGED_URL"];
    const includeVerbCompletion =
      process.env["OPENRIG_NOTIFICATIONS_INCLUDE_VERB_COMPLETION"] === "1";
    if (mechanism !== "none" && target.length > 0) {
      let adapter: NotificationAdapter;
      if (mechanism === "ntfy") {
        adapter = new NtfyNotificationAdapter({ topicUrl: target });
      } else if (mechanism === "webhook") {
        adapter = new WebhookNotificationAdapter({ endpointUrl: target });
      } else {
        throw new Error(
          `OPENRIG_NOTIFICATIONS_MECHANISM='${mechanism}' is not recognized; supported: ntfy | webhook | none`,
        );
      }
      if (adapter.disabled) {
        // Target URL failed validation; warning was logged and daemon starts with notifications disabled.
      } else {
        const dispatcher = new MissionControlNotificationDispatcher({ clock: systemClock,
          queueItems: queuePorts.items,
          eventBus,
          adapter,
          includeVerbCompletion,
          missionControlBaseUrl,
        });
        dispatcher.start();
        deps.missionControlNotificationDispatcher = dispatcher;
      }
    }
  }

  // Slice Story View v0 — slice indexer + per-tab projector.
  //
  // Slices live where the settings store's one rule says (workspaces-43k2.62): `workspace.slices_root` from
  // OPENRIG_WORKSPACE_SLICES_ROOT, then the retired names OPENRIG_SLICES_ROOT and RIGGED_SLICES_ROOT, then
  // ~/.openrig/config.json, then `<workspace.root>/missions`. The index also reads the default and legacy
  // (`<workspace.root>/slices`) folders where they differ, and the workspace doctor, context packs and queue ask the
  // same store, so a daemon never serves slices from one folder while checking another.
  //
  //   OPENRIG_DOGFOOD_EVIDENCE_ROOT   legacy proof-packet relocation override
  //
  // When the resolved slicesRoot path doesn't exist on disk, the indexer
  // is still constructed but isReady() returns false — the routes return
  // a clear "slices_root_not_configured" 503 with a setup hint.
  {
    // The SettingsStore is constructed locally here so the slices block doesn't depend on the User Settings v0 wiring
    // block ordering further below.
    let slicesRoot = "";
    let additionalSliceRoots: string[] = [];
    let resolvedWorkspaceRoot = "";
    try {
      const { openSettingsStore: openStore } = await import("./adapters/node-settings-file.js");
      const store = openStore();
      ({ slicesRoot, otherSliceRoots: additionalSliceRoots } = store.resolveSliceRoots());
      resolvedWorkspaceRoot = store.resolveConfig().workspaceRoot;
    } catch {
      // SettingsStore unavailable — keep roots empty; routes return 503.
    }
    // `workspace.dogfood_evidence_root` was retired with the eager legacy
    // scaffold. Keep the existing proof-packet reader usable for old
    // workspaces and explicit legacy relocations without exposing a second
    // project-workspace setting.
    const resolvedDogfoodRoot = nonEmptyEnv(readOpenRigEnv("OPENRIG_DOGFOOD_EVIDENCE_ROOT"))
      ?? (resolvedWorkspaceRoot ? nodePath.join(resolvedWorkspaceRoot, "dogfood-evidence") : "");
    // S27 (OPR.0.5.6.27) — wire the execution view once the slices root is
    // resolved; the thunk re-reads nothing (path resolution stays startup's).
    viewProjectorInstance.setExecutionDeps({
      rigsRoot: () => hostEnvironment.sharedDocsRigsRoot(),
      clock: systemClock,
      settings: daemonSettings,
      repository: workspaceRepository,
      sessions: new SqliteExecutionViewSessions(db),
      files: nodeExecutionViewFiles,
      watchdogJobs: watchdogJobsRepoInstance,
      queueItems: queuePorts.items,
      queueWakes: queuePorts.wakes,
      queueTransitions: queuePorts.transitions,
      specCache: workflowRuntime?.specCache ?? new WorkflowSpecCache(workflowSpecs, nodeLifecycleFiles, systemClock),
      workflowInstances: workflowInstancesStore,
      slicesRoot: () => slicesRoot || null,
      // S19's locked one-oracle contract: the ARBITRATED seat-keyed read every
      // surface (rig ps, node inventory, parked-query) consumes — never
      // sessions.status, never the parallel AgentActivityStore ingest.
      seatActivity: seatActivityService,
    });
    const { SliceIndexer } = await import("./domain/slices/slice-indexer.js");
    const { nodeSliceIndexerFiles } = await import("./adapters/node-slice-indexer-files.js");
    const { SliceDetailProjector } = await import("./domain/slices/slice-detail-projector.js");
    const { SqliteSliceDetailRigs } = await import("./adapters/sqlite-slice-detail-rigs.js");
    const sliceIndexes = new SqliteSliceIndexes(db, { queueItems: queuePorts.items });
    const sliceIndexer = new SliceIndexer({
      queueItems: queuePorts.items,
      files: nodeSliceIndexerFiles,
      indexes: sliceIndexes,
      slicesRoot,
      additionalSliceRoots,
      dogfoodEvidenceRoot: resolvedDogfoodRoot || null,
      clock: nodeMonotonicClock,
    });
    // Slice Story View v1: pass workflowRuntime.specCache so the
    // projector can resolve a bound workflow_instance's spec for
    // spec-graph + phase + current-step projection. When the workflow
    // runtime is not constructed (queueRepo absent — same condition
    // already guards the workflowRuntime block above), the projector
    // silently degrades to v0 behavior (workflowBinding=null,
    // specGraph=null, phaseDefinitions=null, currentStep=null).
    const sliceDetailRigs = new SqliteSliceDetailRigs(db, {
      workflowInstances: workflowInstancesStore,
      workflowStepTrails: workflowStepTrailsStore,
      items: queuePorts.items,
    });
    const sliceDetailProjector = new SliceDetailProjector({
      reviewFiles: nodeReviewFiles,
      rigs: sliceDetailRigs,
      items: queuePorts.items,
      indexer: sliceIndexer,
      actionQuestions: new SqliteMissionControlAuditSearch(db),
      transitions: queuePorts.transitions,
      workflowSpecCache: workflowRuntime?.specCache,
      workflowInstances: workflowInstancesStore,
      workflowStepTrails: workflowStepTrailsStore,
    });
    deps.sliceIndexer = sliceIndexer;
    if (sliceIndexer.isReady()) {
      const { watchProofSources } = await import("./domain/proof/source-watch.js");
      const { nodeSourceTreeWatcher } = await import("./adapters/proof-source-watcher.js");
      deps.proofSourceWatch = watchProofSources(sliceIndexer.slicesRoot, () => { sliceIndexer.invalidate(); }, eventBus, {
        watcher: nodeSourceTreeWatcher(),
        log: (message) => { console.error("[openrig]", message); },
      });
    }
    deps.sliceDetailProjector = sliceDetailProjector;
    // Living Notes Packet 2 (OPR.0.4.4.20): the composed-review gatherer.
    // Git lineage facts come from OPENRIG_REVIEW_GIT_REPO when set; else
    // lineage degrades honestly to unknown.
    const { ReviewGatherer } = await import("./domain/review/gather.js");
    const { SqliteReviewRecords } = await import("./adapters/sqlite-review-records.js");
    const reviewRecords = new SqliteReviewRecords(db, { queueItems: queuePorts.items, queueTransitions: queuePorts.transitions });
    deps.reviewGatherer = new ReviewGatherer({
      files: nodeReviewFiles,
      records: reviewRecords,
      queueItems: queuePorts.items,
      queueTransitions: queuePorts.transitions,
      indexer: sliceIndexer,
      actionQuestions: new SqliteMissionControlAuditSearch(db),
      gitRepoPath: process.env["OPENRIG_REVIEW_GIT_REPO"] ?? null,
      repository: workspaceRepository,
      // OPR.0.4.4.22 FR-2: the agent state glyph reads recorded hook
      // activity (honest-unknown when absent) - synchronous, never polls.
      activityStore: agentActivityStore,
      clock: systemClock,
    });
  }

  // OPR.0.4.6.02 C3 — the terminal-provider-ride service (ONE composer for
  // every view kind). Built here (post-hoc) so it can read the lazily-built
  // reviewGatherer for derived mission/slice views; if the gatherer never
  // built, those scopes honestly return not-found rather than throwing.
  {
    const { TerminalService } = await import("./domain/terminal/terminal-service.js");
    const { HerdrAppProvider } = await import("./domain/terminal/herdr-app-provider.js");
    const { createHerdrAppCli } = await import("./adapters/herdr-app-cli.js");
    const { hcViewPaneCommands } = await import("./adapters/hc-view-pane-commands.js");
    const { TerminalViewsStore } = await import("./domain/terminal/terminal-views-store.js");
    const { loadHostRegistry, resolveHost: resolveHostInRegistry } = await import(
      "./domain/hosts/hosts-registry-reader.js"
    );

    // NodeInventoryEntry → the composer's minimal LiveSeatRow (single-host
    // inventory: the canonical session name IS the tmux session; no host field).
    const toLiveSeatRow = (e: {
      canonicalSessionName: SessionName | null;
      attachmentType?: BindingAttachmentType | null;
      runtime?: string | null;
      rigName: string;
      logicalId: LogicalId;
    }) => ({
      canonicalSessionName: e.canonicalSessionName,
      attachmentType: e.attachmentType ?? null,
      runtime: e.runtime ?? null,
      tmuxSession: e.canonicalSessionName,
      rigName: e.rigName,
      logicalId: e.logicalId,
    });

    // hc cutover W37: `rig terminal open` opens viewers in the Herdr desktop app through `herdr-app`, never the old multiplexer's
    // socket. The daemon never starts the app: with no window open the open is refused by name.
    const herdrProvider = new HerdrAppProvider(createHerdrAppCli(resolveOnPath("herdr-app", process.env["PATH"]) ?? "herdr-app"), hcViewPaneCommands);
    const providerMap: Record<string, typeof herdrProvider> = {
      herdr: herdrProvider,
    };

    deps.terminalService = new TerminalService({
      resolveProvider: (name) => providerMap[name] ?? null,
      resolveLocalHc: () => resolveOnPath("hc", process.env["PATH"]),
      paneCommands: hcViewPaneCommands,
      viewsStore: new TerminalViewsStore(nodePath.join(hostEnvironment.openrigHome(), "terminal-views.yaml"), nodeTerminalViewsFiles),
      listRigSeatsBatch: (names) => {
        const selected = new Map(names.flatMap(name => {
          const reference = resolveRigReference(rigRepo, name);
          return reference.kind === "found" ? [[name, reference.rig] as const] : [];
        }));
        const inventory = seatInventory.ofRigs(new Set([...selected.values()].map(rig => rig.id)));
        return new Map([...selected].map(([name, rig]) => [name, (inventory.get(rig.id) ?? []).map(toLiveSeatRow)]));
      },
      listRigSeats: (rigArg) => {
        const reference = resolveRigReference(rigRepo, rigArg);
        if (reference.kind !== "found") return null;
        const rig = reference.rig;
        return seatInventory.ofRig(rig.id).map(toLiveSeatRow);
      },
      listPodSeats: (rigArg, pod) => {
        const reference = resolveRigReference(rigRepo, rigArg);
        if (reference.kind !== "found") return null;
        const rig = reference.rig;
        const rows = seatInventory.ofRig(rig.id)
          .filter((e) => e.podNamespace === pod)
          .map(toLiveSeatRow);
        // No node carries that pod namespace → an unknown pod (not an empty view).
        return rows.length > 0 ? rows : null;
      },
      listScopeSeats: (scope) => {
        const gatherer = deps.reviewGatherer;
        if (!gatherer) return null;
        // N1 (dev44-driver2 pre-guard): cast to the real AgentsScope union (not
        // `never`) so the compile guard on the scope grammar is restored.
        const band = gatherer.composeAgents(scope as import("./domain/review/types.js").AgentsScope);
        if (!band) return null;
        const wanted = new Set(band.rows.map((r) => r.sessionName));
        const rows: ReturnType<typeof toLiveSeatRow>[] = [];
        for (const rig of rigRepo.listRigs()) {
          for (const e of seatInventory.ofRig(rig.id)) {
            if (e.canonicalSessionName && wanted.has(e.canonicalSessionName)) rows.push(toLiveSeatRow(e));
          }
        }
        return rows;
      },
      listRigNames: () => rigRepo.listRigs().map((r) => r.name),
      resolveHost: (id) => {
        const res = loadHostRegistry(nodeCredentialFileReader, hostRegistryPath(hostEnvironment));
        if (!res.ok) return null;
        const r = resolveHostInRegistry(res.registry, id);
        return r.ok ? r.host : null;
      },
      hasSession: (session) => tmuxAdapter.hasSession(session),
    });
  }

  // UI Enhancement Pack v0:
  //   - file allowlist (item 3) from OPENRIG_FILES_ALLOWLIST
  //   - atomic write service (item 4) wired only when allowlist non-empty
  //   - progress scan-roots (item 1B) from OPENRIG_PROGRESS_SCAN_ROOTS
  //
  // Empty env → empty allowlist / no-roots indexer; routes return 503
  // with structured config hints so the UI can surface a setup message
  // instead of a generic error.
  {
    const { PathSafety } = await import("./domain/files/path-safety.js");
    const { FileWriteService } = await import("./domain/files/file-write-service.js");
    const { ProgressIndexer, decodeProgressScanRoots } = await import("./domain/progress/progress-indexer.js");
    // User Settings v0 — UEP env-vars graduated to typed settings.
    // Resolution: env > settings file > empty. SettingsStore handles
    // the env > file > default precedence; we just decode the raw
    // string into structured roots.
    const { openSettingsStore: openStore } = await import("./adapters/node-settings-file.js");
    const settingsStore = openStore();
    deps.settingsStore = settingsStore;
    const cfg = settingsStore.resolveConfig();

    // Preview Terminal v0 (PL-018) — per-session rate limiter for the
    // /preview route. 1-second window per (session, lines) cache key:
    // short enough that legitimate polling at the operator's refresh
    // interval (`ui.preview.refresh_interval_seconds`, default 3s) always
    // sees fresh content, but multiple pinned-pane requests for the same
    // seat within a single second collapse to one tmux capture.
    const { PreviewRateLimiter } = await import("./domain/preview/preview-rate-limiter.js");
    deps.previewRateLimiter = new PreviewRateLimiter(1000, nodeMonotonicClock);
    const pathSafety = PathSafety.fromRaw(cfg.filesAllowlistRaw, fileIo.reader, deps.protectedPaths);
    const filesAllowlist = pathSafety.allowlist;
    deps.filesAllowlist = filesAllowlist;
    deps.fileWriteService = filesAllowlist.length > 0
      ? new FileWriteService({
          pathSafety,
          io: fileIo,
          auditFilePath: nodePath.join(OPENRIG_HOME, "file-edit-audit.jsonl"),
          clock: systemClock,
        })
      : null;
    // Slice 28 Checkpoint C-3 — SkillLibraryDiscoveryService. sharedSkillsDir
    // resolves to the daemon's bundled `specs/agents/shared/skills/`
    // directory via import.meta.url (independent of operator allowlist
    // configuration; closes HG-5 on the founder-walk VM where the operator
    // allowlist doesn't include the daemon source tree). filesAllowlist
    // is also passed so workspace `.openrig/skills/` skills surface via
    // the same daemon endpoint.
    deps.skillLibraryDiscoveryService = new SkillLibraryDiscoveryService({
      files: nodeSkillLibraryFiles,
      sharedSkillsDir: nodePath.resolve(
        nodePath.dirname(fileURLToPath(new URL(import.meta.url))),
        "..",
        "specs",
        "agents",
        "shared",
        "skills",
      ),
      filesAllowlist,
    });
    deps.progressIndexer = new ProgressIndexer({ reader: fileIo.reader, roots: decodeProgressScanRoots(cfg.progressScanRootsRaw, fileIo.reader) });

    // Operator Surface Reconciliation v0 — steering composer (item 1).
    // Reads typed workspace settings by default while preserving the
    // OPENRIG_STEERING_* env override family for non-canonical layouts.
    const { SteeringComposer, steeringOptsFromSettings } = await import("./domain/steering/steering-composer.js");
    deps.steeringComposer = new SteeringComposer(steeringOptsFromSettings({
      workspaceRoot: cfg.workspaceRoot,
      workspaceSteeringPath: cfg.workspaceSteeringPath,
    }, fileIo.reader, process.env));

    // Workflows in Spec Library + Activation Lens v0 — active lens
    // persistence under OPENRIG_HOME/active-workflow-lens.json. Same
    // file-backed pattern as UI Enhancement Pack v0's audit JSONL —
    // honors OPENRIG_HOME so isolated test/dogfood daemons keep their
    // own lens state instead of bleeding into the operator's host.
    const { ActiveLensStore } = await import("./domain/active-lens-store.js");
    deps.activeLensStore = new ActiveLensStore({
      filePath: nodePath.join(OPENRIG_HOME, "active-workflow-lens.json"),
      files: nodeActiveLensFiles,
      clock: systemClock,
    });
  }

  // OPR.0.5.6.1 — late-bound gateway dispatch for the delivery policies (the
  // gateway subsystem is constructed after the watchdog engine; the ref fills
  // at activation below, which is OUTSIDE the sessionTransport block — hence
  // function scope). Registry loads through the shipped loader.
  const lateGatewayDispatch: { fn?: (op: string, ref: string, payload: unknown, opts?: { decisionId?: string }) => { ok: boolean; error?: string } } = {};
  const { loadHumanRegistry: loadHumanRegistryForDelivery } = await import("./domain/gateway/human-registry.js");
  // loadHumanRegistryForDelivery is consumed inside the sessionTransport block below

  const sessionTransport = deps.sessionTransport;
  if (sessionTransport) {
    // OF-182: a seat whose conversation a restore resumed is told it was restarted and its background work was killed.
    // A daemon restart inside the 30-minute window must not lose the prompt: restores still inside it are re-derived
    // from the event log (the outbox row under the fixed delivery id keeps a delivered one from being sent twice).
    const postRestart = wirePostRestartPrompt({
      lookup: sqlitePostRestartLookup(db),
      eventBus,
      readSwitch: () => openSettingsStore().resolveOne("recovery.post_restart_prompt").value === true,
      send: (sessionName, text, opts) => sessionTransport.send(sessionName, text, opts),
      outbox: outboxHandlerInstance,
      handOff: () => tmuxAdapter.messageHandOff ?? null,
      occupantGenerationOf: (s) => sessionRecords.currentGenerationOfSessionName(s),
      log: (line) => { console.warn(line); },
      timing: opts?.postRestartTiming ?? { clock: systemClock },
    });
    messageObligations.register("post-restart-", postRestart.notifier.whyNoLongerWanted);
    messageObligations.register("guard-watchdog-", watchdogWakeObligation({
      outbox: outboxHandlerInstance, liveGenerationOf: (s) => sessionRecords.currentGenerationOfSessionName(s),
      targetGenerationOf: (jobId) => watchdogJobsRepoInstance.getById(jobId)?.targetGeneration ?? null,
    }));
    // Native comms step 3: the deadline sweeper (§8.1 R3). It reads the database, so rows a restart left `sending` are
    // settled too: delivered when the marker is in the seat's transcript, failed over to tmux after a proven non-take,
    // indeterminate (never re-sent) when no boundary came by the hard deadline. One sweep at a time.
    let nativeSweepRunning = false;
    const nativeSweep = async () => {
      if (nativeSweepRunning) return;
      nativeSweepRunning = true;
      try {
        const { fallbacks } = claudeNativeInbox.sweep();
        // OF-180 N7: a wake group goes out once, as the one text it was written as; every row of it settles on the result.
        await failOverToTmux(nativeSettlementDeps, {
          reportHandlerError: (id, error) => { console.warn(`[native-inbox] settlement handler failed for ${id}`, error); },
          seatDirectory,
          send: (f) => sessionTransport.send(f.sessionName, f.body, { forceTmux: true, ownsOutboxRow: true, verify: true, actorSession: f.senderSession, auditPointer: f.auditPointer ?? undefined, expectedNodeId: f.expectedNodeId }),
          labelFor: labelForTmuxSend,
          settleFallback: (id, state, label) => outboxHandlerInstance.settleFallback(id, state, label),
          getById: (id) => outboxHandlerInstance.getById(id),
        }, fallbacks);
      } catch (err) {
        console.warn(`[native-inbox] sweep failed: ${(err as Error).message}`);
      } finally {
        nativeSweepRunning = false;
      }
    };
    claudeNativeInbox.reconcileAtBoot();
    // Wire the pump without starting it. Recovery owns every abandoned wake
    // before the pump, native sweep or any other sender is allowed to run.
    let messagePump: MessagePump | undefined;
    const replacementReturns = new SqliteReplacementReturns(db);
    queueRepoInstance.attachReplacementReturns(replacementReturns);
    const retiredTargets = new ComposedRetiredTargetHandler(seatMessages, new RetiredReceiptJudge(new FileRetiredEvidence(new HookSeenStore(seatGateRoot(OPENRIG_HOME), systemClock), piStateRoot), systemClock), replacementReturns, queueRepoInstance);
    // workspaces-pocg.34 Q605: a cancel settles the message's replacement return whether or not the pump runs (the pump's hand-off cancels through
    // the same handler); without this, the pump-off cancel routes ended the row and left its cohort unsealed until the next boot's sweep.
    tmuxAdapter.messageCancel = (id, reason, actor) => retiredTargets.cancel(id, reason, instantOf(new Date()), actor);
    if (messagePumpEnabled) {
      messagePump = new MessagePump({
        store: seatMessages, ports: seatMessagingPorts, directory: seatDirectory, held: heldMessages,
        senders: new OriginPollsSenderReturn(new QueueSenderReturn(queueRepoInstance), () => farDaemons.selfHost, queueRepoInstance), obligations: messageObligations, timing: opts?.messagePumpTiming,
        retiredTargets,
        clock: systemClock,
        sleep: nodeSleep,
        timers: nodeTimerPort,
      });
      tmuxAdapter.messageHandOff = new PumpHandOff(seatMessages, messagePump, seatMessagingPorts);
      queueRepoInstance.attachMessagePump(tmuxAdapter.messageHandOff, messageObligations, () => new OutboxHandler(db));
    } else retiredTargets.sweep();
    // Fail startup if this cannot complete: starting senders would leave
    // abandoned claims ambiguous while other work is already in flight.
    const reconciledWakeClaims = queueRepoInstance.reconcileAbandonedWakeIntents(hcDelivery ? "hc" : "tmux", { deferPump: true });
    opts?.onClaudeInboxReady?.(claudeNativeInbox);
    nativeNotice.send = (to, text) => sessionTransport.send(to, text, { forceTmux: true, actorSession: "daemon@kernel" }).catch(() => undefined);
    void nativeSweep();
    const nativeSweepTimer = setInterval(() => { void nativeSweep(); }, 15_000);
    // hc: sends with no confirmation yet settle only on evidence, at boot and on this timer. Nothing here sends.
    if (hcDelivery) {
      const hcSweepCursor = { offset: 0 };  // walks the window along the list, so rows that never settle cannot starve newer ones
      const hcSweep = () => sweepHcUnsettled({
        outbox: outboxHandlerInstance, verify: (pending) => hcDelivery.verify(pending),
        recordNudgeAttempt: (qitemId, result) => { queueRepoInstance.recordNudgeAttempt(qitemId, result); },
      }, 200, hcSweepCursor).catch((err: unknown) => { console.warn(`[hc-delivery] sweep failed: ${(err as Error).message}`); });
      void hcSweep();
      setInterval(() => { void hcSweep(); }, 15_000).unref();
    }
    nativeSweepTimer.unref();
    // Started at boot and driven by the database. It serves seats with a gate; SessionTransport hands it their messages.
    if (messagePump) {
      messagePump.start();
      // workspaces-7w59 (c): a seat held by a pause only someone can end is pushed to its senders and the human inbox, once per head.
      const blockedSeatNotices = new BlockedSeatNotices({
        store: seatMessages, teller: new QueueBlockedSeatTeller(queueRepoInstance), human: LOCAL_HUMAN_INBOX_ADDRESS,
        clock: systemClock,
        log: (line) => { console.warn(`[seat-messaging] ${line}`); },
      });
      setInterval(() => { blockedSeatNotices.pass().catch((err: unknown) => { console.warn(`[seat-messaging] blocked-seat notices: ${err instanceof Error ? err.message : String(err)}`); }); }, 60_000).unref();
      // workspaces-1ozn: a Pi/OMP seat holding messages behind a hung tool call (runner_held) escalates proactively to its rig Chief of Staff.
      const runnerHeldEscalations = new RunnerHeldEscalations({
        store: seatMessages, teller: new QueueRunnerHeldEscalationTeller(queueRepoInstance),
        seatRef: seatMessagingSeatRef, chiefOfStaff: (rigId) => rigChiefOfStaff(rigTopologyFacts, rigId),
        human: LOCAL_HUMAN_INBOX_ADDRESS, clock: systemClock, log: (line) => { console.warn(`[seat-messaging] ${line}`); },
      });
      setInterval(() => { runnerHeldEscalations.pass().catch((err: unknown) => { console.warn(`[seat-messaging] runner-held escalations: ${err instanceof Error ? err.message : String(err)}`); }); }, 60_000).unref();
    }
    // After the hand-off is wired, so a gated seat's prompt is re-accepted on the pump's path and never takes the ungated loop.
    void postRestart.rederiveFromLog().catch((err: unknown) => { console.warn(`[post-restart] ${err instanceof Error ? err.message : String(err)}`); });
    queueRepoInstance.attachActivityReader((session) => {
      const nodeId = resolveSessionNodeId(sessionNameLookup, session);
      return nodeId ? seatActivityService.getSeatState(nodeId) : null;
    });
    const watchdogEvaluationUnitOfWork = new SqliteWatchdogEvaluationUnitOfWork(db, {
      jobsRepo: watchdogJobsRepoInstance,
      historyLog: watchdogHistoryLogInstance,
      eventBus,
    });
    const watchdogPolicyEngine = new WatchdogPolicyEngine({ clock: systemClock,
      seatTranscripts: new SqliteSeatReader(db, sessionRecords),
      policySources: { artifactPools: createNodeArtifactPoolSource(), watchedFileMeter: createNodeWatchedFileMeter() },
      jobsRepo: watchdogJobsRepoInstance,
      historyLog: watchdogHistoryLogInstance,
      evaluationUnitOfWork: watchdogEvaluationUnitOfWork,
      pumpCarries: (session) => tmuxAdapter.messageHandOff?.takes(session) === true,
      deliver: (request, source) => deliverWatchdogWake(request, source, {
        createBaton: (action) => createContinuityCutoverBaton(action, queueRepoInstance),
        previous: (id) => outboxHandlerInstance.getById(id),
        generationOf: (target) => sessionRecords.currentGenerationOfSessionName(target),
        send: (target, payload, options) => sessionTransport.send(target, payload, options),
      }),
      // (i-c) fire-time target-generation gate: resolve the target's LIVE occupant-generation (P12
      // occupant_tenures) so a generation-bound wake is refused once the target has handed over.
      // UNKNOWN (null) fails open → deliver. A drop of this line disables the gate silently (gen-bound
      // wakes would fire at the successor) — pinned in watchdog-target-gen-wiring.test.ts.
      resolveTargetGeneration: (s) => sessionRecords.currentGenerationOfSessionName(s),
      resolvePreDeliveryTerminalReason: ({ jobId }) =>
        queueRepoInstance.resolveWatchdogPreDeliveryTerminalReason(jobId),
      resolveQueueWait: (input) => queueRepoInstance.evaluateWaitReminder(input),
      isParkGeneratedTimer: ({ jobId }) => queueRepoInstance.isParkGeneratedTimer(jobId),
      onWakeAttempt: ({ jobId, deliveryStatus }) => {
        queueRepoInstance.recordWatchdogWakeAttempt(jobId, deliveryStatus);
      },
      // PL-004 Phase D: register workflow-keepalive policy alongside
      // Phase C's three built-in policies. workflow-keepalive reads
      // SQLite workflow_instances directly via the new Phase D tables
      // (audit row 18: SQLite-source-only, no markdown read).
      // OPR.0.4.3.16: register idle-gate-qitem — joins pending gate:*
      // qitems (queue_items) with the shared arbitrated activity verdict
      // rendered by public surfaces
      // into one bounded wake. Wakes/flags only; cooldown via engine throttle.
      additionalPolicies: [
        composeWorkflowKeepalivePolicy({
          clock: systemClock,
          queueItems: queuePorts.items,
          watchdogJobs: watchdogJobsRepoInstance,
          db,
          workflowInstances: workflowInstancesStore,
          // OPR.0.4.6.WF5 FR-2 class (b): detection-time exception items,
          // dedup by occurrence; dial resolved via the runtime's cached
          // spec (registered-human selection inside the helper).
          ensureStuckExceptionItem: workflowExceptionEnsurer,
          reconcileStuckExceptions: (id) => workflowRuntime?.reconcileStuckExceptions(id) ?? 0,
        }),
        composeIdleGateQitemPolicy({ db, queueItems: queuePorts.items, queueTransitions: queuePorts.transitions, watchdogJobs: watchdogJobsRepoInstance, seatActivity: seatActivityService, seatDirectory }),
        // OPR.0.5.6.24 F-14: the parked-owner consumer — the WHOLE shipped
        // parked diagnosis (diagnoseRigParked over the arbitrated oracle +
        // destination-scoped obligations + wake status; the same derivation
        // `rig parked` serves) consumed by one rig-level supervisor job.
        // Episode receipts are TRANSITIONS on the obligation row, written
        // reserve-before-deliver (the retention active-frontier invariant is
        // the durability proof); watchdog history is telemetry only.
        makeParkedOwnerConsumerPolicy({
          diagnoseRig: (rigName) => {
            const seats = listRunningSeatsOfRig(db, rigName);
            const parkedDeps = {
              getSeatState: (seatNodeId: NodeId) => seatActivityService.getSeatState(seatNodeId),
              getStructuralActivity: (session: SessionName) => seatStructuralActivityService.getStructuralActivity(session),
              listOpenObligations: (destinationSession: string, limit: number) => {
                const listed = queueRepoInstance.list({ destinationSession, state: ["pending", "in-progress", "blocked"], limit });
                const destTargets = queueRepoInstance.destinationTargetsByIds(listed.map((r) => r.qitemId));
                return {
                  rows: listed.map((r) => ({
                    qitemId: r.qitemId,
                    state: r.state as "pending" | "in-progress" | "blocked",
                    summary: r.summary ?? null,
                    destinationTarget: destTargets.get(r.qitemId),
                  })),
                  limit,
                };
              },
              getParkWake: (qitemId: QitemId) => queueRepoInstance.getParkWakeStatus(qitemId),
            };
            const diagnosis = diagnoseRigParked(
              parkedDeps,
              seats.map((s) => ({ seatNodeId: s.node_id, sessionName: s.session_name })),
            );
            return {
              seats: diagnosis.seats.map((seat) => ({
                ...seat,
                obligations: {
                  ...seat.obligations,
                  items: seat.obligations.items.map((item) => ({
                    qitemId: item.qitemId,
                    state: item.state,
                    summary: item.summary ?? null,
                  })),
                },
              })),
            };
          },
          history: {
            listForJob: (jobId, limit) => watchdogHistoryLogInstance.listForJob(jobId, limit),
            countForJob: (jobId) => watchdogHistoryLogInstance.countForJob(jobId),
          },
          // R2 repair: the durable row-side surfaces. Receipts are transitions on
          // the obligation row (reserve-before-deliver); failures land in the
          // ladder's native last_nudge_result vocabulary.
          rows: {
            recoveryOwnsWake: (qitemId) => composeQueueRecoveryOwnsWake(db, queueRepoInstance.transitionLog, queueRepoInstance.itemReads, queueRepoInstance.getById(qitemId)),
            listTransitions: (qitemId: QitemId) =>
              queueRepoInstance
                .listTransitions(qitemId)
                .map((t) => ({ ts: t.tsText, transitionNote: t.transitionNote ?? null, actorSession: t.actorSession, state: t.state, transitionId: t.transitionId })),
            appendNote: (qitemId: QitemId, note: string) => appendParkedOwnerNote(queueRepoInstance, qitemId, note),
            recordNudgeResult: (qitemId: QitemId, result: string, failure: NudgeFailureEvidence) => { queueRepoInstance.recordNudgeAttempt(qitemId, result, failure); },
            listOpenIds: (destinationSession: string) => openParkedOwnerIds(queueRepoInstance, destinationSession),
          },
          occupantGeneration: (sessionName) => sessionRecords.currentGenerationOfSessionName(sessionName),
        }),
        // OPR.0.5.6.1 AM-F1 — the delivery engine's two timing legs on THIS
        // substrate. The gateway dispatch binds late (the subsystem is built
        // after this engine): the ref below is populated at gateway activation.
        (await import("./domain/policies/delivery-deferral.js")).makeDeliveryDeferralPolicy({
          clock: systemClock,
          jobsRepo: watchdogJobsRepoInstance,
          queueRepo: queueRepoInstance,
          deliverInterrupt: async (qitemId: QitemId, notificationKey: string) => {
            const dispatch = lateGatewayDispatch.fn;
            const row = queueRepoInstance.getById(qitemId);
            if (!dispatch || !row) return { ok: false };
            // R2/R1 B-1+B-3: the ADVERTISED op, the shared payload builder, and
            // the EPISODE key riding through to the Slice 14 receipt.
            const { buildDeferralFirePayload } = await import("./domain/gateway/operator-delivery-engine.js");
            const { OUTBOUND_OP } = await import("./domain/gateway/slack/outbound-driver.js");
            const payload = buildDeferralFirePayload(row, notificationKey);
            // v3: durable episode-stable identity — replay and re-dispatch converge.
            const destinationSession = typeof payload["destinationSession"] === "string" ? payload["destinationSession"] : "";
            const res = dispatch(OUTBOUND_OP, destinationSession, payload, { decisionId: `deferral:${notificationKey}` });
            return { ok: res.ok };
          },
        }),
        (await import("./domain/policies/delivery-digest-flush.js")).makeDeliveryDigestFlushPolicy({
          digestMemberships: (await import("./domain/gateway/digest-memberships.js")).makePendingDigestMemberships(OPENRIG_HOME, nodeDispatchBufferFiles),
          queueRepo: queueRepoInstance,
          registry: { loadHumanRegistry: (home: string) => loadHumanRegistryForDelivery(home, nodeHumanRegistryFiles) },
          home: OPENRIG_HOME,
          // v3: the digest posts THROUGH THE GATEWAY on its stable decision id —
          // one transport, one redrive/reconcile machinery, receipts after truth.
          dispatch: (op: string, ref: string, payload: unknown, opts?: { decisionId?: string }) => {
            const fn = lateGatewayDispatch.fn;
            if (!fn) return { ok: false, error: "gateway not yet active" };
            return fn(op, ref, payload, opts);
          },
        }),
      ],
    });
    queueRepoInstance.startWaitReminders();
    // workspaces-k5id — keep parked-owner-consumer jobs armed ONLY for unarchived rigs with at least
    // one running seat: reconcile on boot, on rig/seat lifecycle events, and before every scheduler tick
    // so stopped, empty, archived, and deleted rigs are never polled every 120 s.
    const parkedOwnerRigSource = new SqliteParkedOwnerRigSource(db);
    const reconcileParkedOwner = () => reconcileParkedOwnerJobs(watchdogJobsRepoInstance, parkedOwnerRigSource);
    const watchdogScheduler = new WatchdogScheduler({ clock: systemClock,
      jobsRepo: watchdogJobsRepoInstance,
      policyEngine: watchdogPolicyEngine,
      beforeTick: () => {
        queueRepoInstance.reconcileWaitReminders();
        reconcileParkedOwner();
      },
    });
    deps.watchdogPolicyEngine = watchdogPolicyEngine;
    deps.watchdogScheduler = watchdogScheduler;

    reconcileParkedOwner();
    eventBus.subscribe((event) => {
      if (event.type === "rig.stopped" || event.type === "rig.stop_partial" || event.type === "rig.archived" || event.type === "rig.deleted" || event.type === "node.launched") {
        reconcileParkedOwner();
      }
    });

    // OPR.0.5.6.1 — the two digest windows as idempotent watchdog jobs (AM-F1:
    // the flush rides the same named substrate; restart-durable by the same
    // SQLite schedule; a daemon down across a window flushes on the next tick).
    {
      const { ensureDeliveryDigestSchedule } = await import("./domain/policies/delivery-digest-schedule.js");
      ensureDeliveryDigestSchedule(watchdogJobsRepoInstance);
    }

    // B8 / slice-07 A3 — the MODEL-DIVERGENCE MONITOR: cause-agnostic effective-vs-pinned
    // comparison at the earliest reliable per-runtime read, one verdict per occupant generation,
    // LOUD four-channel proclamation on divergence (orch seats + operator + oversight + the named
    // Slack deferral per DS2). Channel targets per the desk ruling 2026-08-21: orch = the seat's
    // own rig's orch.* seats; operator = derived from workspace.operator_seat_name (never
    // hardcoded); oversight = the fleet judgment seat, locally resolvable or a NAMED deferral
    // (no daemon-side cross-host send seam exists yet — the deferral names that, never silence).
    {
      const { ModelDivergenceMonitor, oversightSeatForModelDivergence } = await import("./domain/model-divergence/model-divergence-monitor.js");
      const { readCurrentGenerationEffectiveModel } = await import("./domain/model-divergence/current-generation-effective-model.js");
      const { readCodexRolloutHeader } = await import("./adapters/node-codex-rollout-header.js");
      const nodeFs = await import("node:fs");
      const seatReader = new SqliteSeatReader(db);
      const population = new ModelDivergencePopulation(new SqliteModelDivergencePopulationReader(
        db, (name) => sessionRecords.currentGenerationOfSessionName(name),
      ));
      // OPR.0.5.3.10 — ONE shared census + ONE PID-home resolver for the whole
      // divergence surface: no more `ps -Ao` per seat per poll, no more `ps eww`
      // per pid (default-home-first + bounded PID cache).
      const divergenceCensus = new ProcessCensus({ list: censusListerOf(processTable), clock: nodeMonotonicClock });
      const codexThreadIdResolver = new CodexThreadIdResolver({ host: hostEnvironment, defaultHome: hostEnvironment.homeDir(), codexHome: configuredCodexHome, resolveHomeDirByPid: resolveHomeByPid, resolveCodexHomeByPid, logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock });
      const currentGenDeps = {
        getPanePid: async (sessionTarget: string) => tmuxAdapter.getPanePid(sessionTarget),
        listProcesses: () => divergenceCensus.list(),
        // S10 follow-on: identity REQUIRED on resolve(); the identity-less case routes EXPLICITLY
        // through the named ungated escape hatch — never a silent fallback (r1 owed item 3).
        readThreadIdByPid: (pid: number, identity?: string) =>
          identity === undefined ? codexThreadIdResolver.resolveUngatedLegacy(pid) : codexThreadIdResolver.resolve(pid, identity),
      };
      const modelDivergenceMonitor = new ModelDivergenceMonitor({
        processCensus: divergenceCensus,
        listPinnedSeats: () => population.pinnedSeats(),
        populationSnapshot: () => population.snapshot(),
        // D-a / OPR.0.5.9.13 — the CURRENT GENERATION's record through the canonical binding and
        // verified pane identity, never a name, registry token, or transcript recency lookup. A
        // retained predecessor may keep writing under the canonical launch-time name forever.
        // Every missing or ambiguous identity join is an explicit no-answer.
        readEffectiveModel: (seat, cycle) => readCurrentGenerationEffectiveModel(seat, cycle, {
          process: currentGenDeps,
          bootAtOf: (nodeId) => sessionRecords.currentTenureOf(nodeId)?.bootAt.text ?? null,
          generationOf: (nodeId) => sessionRecords.currentTenureOf(nodeId)?.generationUuid ?? null,
          bindingOf: (nodeId) => {
            const binding = sessionRecords.bindingOf(nodeId);
            return binding ? { tmuxSession: binding.tmuxSession, tmuxPane: registeredPaneOf(binding) } : null;
          },
          paneOf: (nodeId) => registeredPaneOf(sessionRecords.bindingOf(nodeId)),
          identityOf: (nodeId) => seatReader.identityForNode(nodeId),
          sidecarOf: (sessionName) => {
            const sidecar = contextUsageStore.readSidecar(sessionName);
            return sidecar.ok ? sidecar.data : null;
          },
          codexPath: (threadId, sessionName) => contextUsageStore.readCodexAndNormalize({ threadId, sessionName }).transcriptPath,
          readCodexHeader: readCodexRolloutHeader,
          fileExists: (path) => { try { return nodeFs.statSync(path).isFile(); } catch { return false; } },
          files: nodeEffectiveModelFileReader,
        }),
        sendToSession: async (target, message, deliveryId) => {
          try {
            const previous = deliveryId ? outboxHandlerInstance.getById(deliveryId) : null;
            const payload = guardReplayBody(previous, () => message);
            const result = await sessionTransport.send(target, payload, { deliveryId, ...(deliveryId ? { daemonIdAuthority: daemonOutboxIdAuthority(deliveryId) } : {}), actorSession: "model-monitor@system", auditPointer: deliveryId, freezeBody: true });
            return result.ok ? { ok: true, outcome: result.outcome } : { ok: false, error: result.error };
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        },
        resolveOrchSeats: (rigName) => population.orchestratorSeats(rigName),
        resolveOperatorSeat: () => deps.settingsStore ? configuredOperatorSeat(deps.settingsStore) : null,
        resolveOversightSeat: () => {
          return oversightSeatForModelDivergence((name) => sessionNameLookup.runningSeat(name));
        },
        recordProclamation: (proclamation) => {
          eventBus.emit({
            type: "seat.model_divergence",
            rigId: proclamation.rigId,
            nodeId: proclamation.nodeId,
            sessionName: proclamation.sessionName,
            runtime: proclamation.runtime,
            pinnedModel: proclamation.pinnedModel,
            effectiveModel: proclamation.effectiveModel,
            diagnosis: proclamation.diagnosis,
            channels: proclamation.channels,
          });
        },
        clock: systemClock,
      });
      modelDivergenceMonitor.startPolling(60_000);
      deps.modelDivergenceMonitor = modelDivergenceMonitor;
    }

    // OPR.0.4.6.WF1 FR-4: the workflow startup resume sweep — re-arm
    // keepalives, reissue lost post-commit nudges (pending frontier
    // packets never nudged), surface stuck instances. Runs after the
    // watchdog + transport are wired so re-nudges actually deliver.
    // Failures are logged, never fatal: a sweep problem must not
    // bring the daemon down.
    if (workflowRuntime && queueRepoForWorkflow) {
      try {
        const { runWorkflowBootSweep } = await import("./domain/workflow/workflow-boot-sweep.js");
        await runWorkflowBootSweep({ clock: systemClock,
          instanceStore: workflowRuntime.instanceStore,
          queueRepo: queueRepoForWorkflow,
          watchdogJobsRepo: watchdogJobsRepoInstance,
          log: (line) => { console.log(line); },
          // OPR.0.4.6.WF5 FR-2 class (b): the sweep leg of detection.
          ensureStuckExceptionItem: workflowExceptionEnsurer,
          reconcileStuckExceptions: () => workflowRuntime.reconcileStuckExceptions(),
          // workspaces-q0ygw.3.5 (EDG P3c BR-2): recover orphaned daemon:edg packets fail-closed via project() without re-execution.
          specCache: workflowRuntime.specCache,
          projectStep: (input) => workflowRuntime.project(input),
        });
      } catch (err) {
        console.warn(
          `workflow boot sweep: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // workspaces-q0ygw.3.3 (EDG P3d): reconcile interrupted async claims + missed closed qitems BEFORE subscribing to live EventBus events (DDD-004).
    if (deps.edgContinuationService) {
      try {
        await deps.edgContinuationService.reconcileActiveContinuations();
      } catch (err) {
        console.warn(
          `edg continuation boot reconciliation: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      deps.edgContinuationService.subscribeToEventBus(eventBus);
    }

    // W1 (transactional closure) FR — the wake-intent RECOVERY SWEEP. Deliver
    // any wake intents a crash left committed-but-undelivered (the terminal txn
    // committed, so the intent is durable, but the process died before the
    // post-commit deliver). Runs after transport is wired so the re-deliveries
    // actually land. Non-fatal — a sweep failure must not bring the daemon down.
    // No periodic timer (ruled out of scope): a transient failure lands the row
    // in a VISIBLE state and is retried on the next start.
    try {
      // Abandoned claims were reconciled before any sender started; this later
      // step drains the committed pending intents without reconciling live claims.
      const drained = await queueRepoInstance.drainPendingWakeIntents();
      if (drained.delivered || drained.indeterminate || drained.failed || reconciledWakeClaims) {
        console.log(
          `wake-intent recovery sweep: delivered=${String(drained.delivered)} indeterminate=${String(drained.indeterminate)} failed=${String(drained.failed)} reconciled=${String(reconciledWakeClaims)}`,
        );
      }
    } catch (err) {
      console.warn(
        `wake-intent recovery sweep: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  logStartupPhase("context monitor assembly");
  // Context monitor — constructed before createApp so routes can access pollOnce for refresh.
  // Caller (index.ts) starts polling after listen.
  // Slice 27: wire ClaudeCompactionEnforcer when sessionTransport is
  // available (it always is in the assembled deps; the conditional keeps
  // the type narrow for downstream consumers).
  const { composeContextMonitor } = await import("./adapters/sqlite-context-monitor-composition.js");
  const { ClaudeCompactionEnforcer } = await import("./domain/claude-compaction-enforcer.js");
  const compactionEnforcer = deps.sessionTransport
    ? new ClaudeCompactionEnforcer(
        openSettingsStore(),
        deps.sessionTransport,
        hostEnvironment,
        // GHOST-STAGE (b): resolve the LIVE occupant generation (atom-B tenure ledger) for a session
        // so a stage minted by a retired generation is refused for the successor. null = UNKNOWN → the
        // gate is inert (never compares a stale generation as if live).
        {
          clock: systemClock,
          monotonicClock: nodeMonotonicClock,
          resolveOccupantGeneration: (sessionName) =>
            sessionRecords.currentGenerationOfSessionName(sessionName),
          stageStore: new SqliteCompactionStageStore(db),
          files: nodeCompactionEnforcerFiles,
          onPostRestoreComplete: (receipt) => {
            recordManagedWidthReceipt(
              receipt,
              watchdogJobsRepoInstance,
              watchdogHistoryLogInstance,
              systemClock,
            );
          },
        },
      )
    : undefined;
  // 51-08 A1 — the over-time series rides the SAME 30s tick (PM decision 1):
  // context lane appends beside the existing persist; the provider-window lane
  // drains the same statusline cache directory the read model scans.
  const { providerWindowSamplesFromSignals } = await import("./domain/provider/ports.js");
  const contextMonitor = composeContextMonitor(db, contextUsageStore, seatWriter, eventBus.eventLog, new SqliteSeatStartupFacts(db), systemClock, claudeAdapter, compactionEnforcer, {
    "claude-code": claudeAdapter,
    codex: codexAdapter,
    pi: piAdapter,
    agy: agyAdapter,
  }, usageSamples, () => providerWindowSamplesFromSignals(
    collectClaudeSignalsFromProviderUsageDirectory(
      nodeClaudeUsageFiles,
      providerUsageDirectory(OPENRIG_HOME),
      systemClock,
      legacyProviderUsageDirectory(OPENRIG_HOME),
    ),
  ));
  deps.contextMonitor = contextMonitor;
  // OPR.0.4.3.14 — expose the SAME enforcer instance to routes for the manual
  // compaction trigger. Sharing one instance with ContextMonitor is what makes
  // the manual back-half drain through the auto poll loop (no second path).
  deps.compactionEnforcer = compactionEnforcer;

  // GHOST-STAGE (e/Class-B) — construct the canonical OccupantInvalidator now that both Class-A deps
  // exist (the enforcer's in-mem maps 1a-1f + the context sidecar 2a). Injected into SeatHandoverService
  // via the app context so commit()'s re-key call FIRES (it was a no-op until wired). An absent enforcer
  // (degraded boot, no sessionTransport) falls back to a sidecar-only invalidator — never throws.
  const { DefaultOccupantInvalidator } = await import("./domain/occupant-invalidator.js");
  const noopInvalidateOccupant = (): void => undefined;
  deps.occupantInvalidator = new DefaultOccupantInvalidator({
    enforcer: compactionEnforcer ?? { invalidateOccupant: noopInvalidateOccupant },
    contextUsage: contextUsageStore,
    // (e/Class-B) watchdog store — armed jobs registered by the retiring generation stop at swap.
    watchdog: occupantInvalidatorWatchdog(watchdogJobsRepoInstance),
    // (e/Class-B) queue store — in-progress items claimed by the retiring generation release to pending.
    queue: occupantInvalidatorQueue(queueRepoInstance),
    log: (msg) => { console.warn(msg); },
  });

  // OPR.0.3.4.9 — periodic snapshot scheduler (crash-insurance floor).
  const { PeriodicSnapshotScheduler } = await import("./domain/periodic-snapshot-scheduler.js");
  // OPR.0.5.3.10 — the snapshot tick shares ONE census across all rigs/seats.
  const snapshotProcessCensus = new ProcessCensus({ list: censusListerOf(processTable), clock: nodeMonotonicClock });
  const periodicSnapshotScheduler = new PeriodicSnapshotScheduler({
    snapshotTargets: sessionRecords, snapshotCapture, snapshotRepo,
    // OPR.0.4.3.20 FR-4 — refresh live tokens before each periodic snapshot serializes.
    sessionRecords, resumeMetadataRefresher,
    processCensus: snapshotProcessCensus,
  });
  deps.periodicSnapshotScheduler = periodicSnapshotScheduler;

  // OPR.0.4.3.21 — daemon event-loop health instrumentation. Constructed once
  // per daemon and wired into deps so `/healthz` can surface wedge evidence
  // (loop lag / last-tick age) and the expensive topology routes are timed.
  const { EventLoopMonitor } = await import("./domain/event-loop-monitor.js");
  const { RouteTimingRecorder } = await import("./domain/route-timing-recorder.js");
  const requestPhaseObserver = slowOpRecorder?.recordDiagnostic
    ? new RequestPhaseObserver(slowOpRecorder, nodeMonotonicClock, systemClock)
    : undefined;
  deps.requestPhaseObserver = requestPhaseObserver;
  // workspaces-bh7w0: daemon.record_blocks, read once at start. Off (the default): no witness is loaded and no thread is started.
  if (slowOpRecorder?.recordDiagnostic && openSettingsStore().resolveOne("daemon.record_blocks").value === true) {
    const { EventLoopBlockRecorder } = await import("./domain/event-loop-block.js");
    const { NodeLoopBlockWitness } = await import("./adapters/node-loop-block-witness.js");
    deps.eventLoopBlockRecorder = new EventLoopBlockRecorder({
      witness: new NodeLoopBlockWitness(), sink: slowOpRecorder, clock: systemClock, log: (line) => { console.warn(line); },
    });
    deps.eventLoopBlockRecorder.start();
  }
  const eventLoopMonitor = new EventLoopMonitor({
    probe: createNodeEventLoopProbe(),
    monotonicClock: nodeMonotonicClock,
    clock: systemClock,
    onTick: (at, previous) => {
      deps.eventLoopBlockRecorder?.beat();
      requestPhaseObserver?.tick(at, previous);
    },
  });
  const routeTimingRecorder = new RouteTimingRecorder();
  deps.eventLoopMonitor = eventLoopMonitor;
  deps.sqliteBusyCounter = sqliteBusyCounter;
  deps.rigRecords = rigRecords;
  deps.routeTimingRecorder = routeTimingRecorder;
  // S20 — bind provenance rides the health surface (absent = legacy healthz body).
  deps.bindPlan = opts?.bindPlan;
  deps.bindStatus = opts?.bindStatus;
  deps.schemaVersion = schemaVersion;

  // Hermeticity (hotfix qitem-20260822230440-da0d2ad6 FIX 2): the REAL daemon
  // constructs the drift observer here with an eagerly-warmed mode cache — the
  // boot-time warm the observer's constructor used to do. Constructing it at
  // the boot boundary (not inside createApp) is what keeps test-built apps
  // from ever shelling `claude --help`.
  const { PermissionDriftObserver, ClaudePermissionModeCache, loadClaudePermissionModes } = await import("./domain/permission-drift-observer.js");
  const permissionModes = new ClaudePermissionModeCache(() => loadClaudePermissionModes(cliProbe), nodeMonotonicClock);
  permissionModes.warm();
  deps.permissionDriftObserver = new PermissionDriftObserver({ facts: new SqlitePermissionDriftFacts(db), fs: createNodePermissionDriftFs({ env: process.env, permissionModes }), clock: systemClock });

  // S10 (OPR.0.5.5.10) — activate the gateway as an IN-DAEMON SUBSYSTEM at boot (M1 §3 as
  // amended: no child process, no connector wire — the shipped dispatcher + durable buffer
  // composed in-process, the Slack delivery/inbound services wired from config + secrets).
  // start() never throws: a wiring failure surfaces as state=failed on the health surface and
  // boot proceeds. An unconfigured connector is an INERT wire (honest refusal class, no ops,
  // no drivers) — `rig slack status` names what is missing.
  const { GatewaySubsystem } = await import("./domain/gateway/gateway-subsystem.js");
  const { buildSlackGatewayWire, makeHumanReplyResolver } = await import("./domain/gateway/slack/slack-subsystem.js");
  const { SqliteThreadSeatMappings } = await import("./adapters/sqlite-thread-seat-mappings.js");
  const slackSocketPort = createNodeSlackSocketPort();
  const gatewaySubsystem = new GatewaySubsystem({ clock: systemClock,
    bufferFiles: nodeDispatchBufferFiles,
    home: OPENRIG_HOME,
    wire: () => buildSlackGatewayWire({ clock: systemClock,
      humanFiles: nodeHumanRegistryFiles,
      bufferFiles: nodeDispatchBufferFiles,
      home: OPENRIG_HOME,
      queueRepo: queueRepoInstance,
      threadSeatMappings: new SqliteThreadSeatMappings(db),
      credentialFiles: nodeCredentialFileReader,
      slackFiles: nodeSlackConfigFiles,
      stateFiles: nodeStateFs,
      readLocalImage: (refPath) => defaultReadLocalImage(refPath, deps.protectedPaths),
      inboundFiles: nodeSlackInboundFiles,
      env: process.env,
      transport: slackHttpTransport,
      socket: slackSocketPort,
      socketTime: nodeSlackSocketTime,
      monotonicClock: nodeMonotonicClock,
      resolveHumanReply: makeHumanReplyResolver(queueRepoInstance, deps.missionControlWriteContract),
      log: (m) => { console.log(`[gateway] ${m}`); },
    }),
    log: (m) => { console.log(`[gateway] ${m}`); },
  });
  gatewaySubsystem.start();
  deps.gatewaySubsystem = gatewaySubsystem;
  // OPR.0.5.6.1 — bind the delivery policies' late gateway ref.
  lateGatewayDispatch.fn = (op, ref, payload, opts) => gatewaySubsystem.dispatch(op, ref, payload, opts);

  // `ui.enabled` (default off): the web UI pages and its terminal WebSocket. Read once at start.
  deps.webUiEnabled = opts?.webUiEnabled ?? openSettingsStore().resolveOne("ui.enabled").value === true;
  deps.retentionDryRun = retentionDryRun;
  // /api browser boundary: this machine's exact Tailscale MagicDNS name, looked up on demand.
  deps.selfNameDiscovery = () => discoverTailscaleSelfNames({ timeoutMs: 1500 });
  deps.farDaemons = farDaemons;
  if (hcAdapter) deps.hcTerminal = { client: hcAdapter.client, guard: deliveryGuard };
  logStartupPhase("app creation begin");
  const { app, listenerOptions } = createAppWithWebSocket({ ...deps, composedRigRepo });
  logStartupPhase("create complete");

  const startupDeps = Object.assign(deps, { seatInventoryFacts });
  return { app, db, deps: startupDeps, contextMonitor, eventLoopMonitor, preMigrationBackup, ...(listenerOptions ? { listenerOptions } : {}), ...(hcCoreWatch ? { hcCoreWatch } : {}) };
}

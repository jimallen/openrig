import { nodeProcessIdentity } from "../../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./transcript-test-clock.js";
import { c5MonotonicClock, c5ClockFromDate } from "./c5-real-clocks.js";
import { nodeRequirementsProbe } from "../../src/adapters/node-requirements-probe.js";
import { nodeLoopYield } from "../../src/adapters/node-loop-yield.js";
import { SqliteStartupContextWriter } from "../../src/adapters/sqlite-startup-context.js";
import { SqliteSessionReconcilerStorage } from "../../src/adapters/sqlite-session-reconciler-storage.js";
import { SqliteSeatRotationStore } from "../../src/adapters/sqlite-seat-attention-reconciler.js";
import { composeRigLifecycleService } from "../../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeReconciler } from "../../src/adapters/sqlite-reconciler-records.js";
import { SqlitePsProjectionFacts } from "../../src/adapters/sqlite-ps-projection-facts.js";
import { composeRestoreOrchestrator } from "../../src/adapters/sqlite-restore-composition.js";
import { SqliteRunningNameFacts } from "../../src/adapters/sqlite-running-name-facts.js";
import { testContextUsageStore } from "./context-usage-store.js";
import { withSeatEffortReads } from "./seat-effort-reads.js";
import { SqliteRuntimeVerifications } from "../../src/adapters/sqlite-runtime-verifications.js";
import { SqliteAppliedLaunchObservations } from "../../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteAgentActivitySessions } from "../../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./seat-history.js";
import { testSeatInventoryFacts } from "./seat-inventory-facts.js";
import { SqliteContinuityStates } from "../../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../../src/domain/native-permission-store.js";
import { SqliteSessionNameLookup } from "../../src/adapters/sqlite-session-name-lookup.js";
import type { SeatAdmission } from "../../src/domain/seat-tasks/seat-admission.js";
import { SqliteContextUsageSamples } from "../../src/adapters/sqlite-context-usage-samples.js";
import { SqliteBundleInstallFacts } from "../../src/adapters/sqlite-bundle-install-facts.js";
import { seatPersistence } from "./seat-persistence.js";
import { testSeatStartupPorts } from "./seat-startup-ports.js";
import { SqliteSeatStartupFacts } from "../../src/adapters/sqlite-seat-startup-facts.js";
import { senderAlias, submitAlias } from "./sender-alias.js";
import type { ProtectedPaths } from "../../src/domain/files/path-safety.js";
import { instanceCredentialPaths } from "../../src/domain/instance-credential-paths.js";
import { getLegacyRiggedHome, getOpenRigHome } from "../../src/openrig-compat.js";
import { getDaemonVersion } from "../../src/adapters/node-daemon-version.js";
import { createNodeFileIo } from "../../src/adapters/node-file-io.js";
import { SqliteSeatReader } from "../../src/adapters/sqlite-seat-reader.js";
import { hostOfAdapter, launchHostOf } from "./host-environment.js";
import { nodeGuardedReadOps } from "../../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./credential-files.js";
import { nodeCodexSeatHomeFs } from "../../src/adapters/node-codex-seat-home-fs.js";
import { nodeCwdFs } from "../../src/adapters/node-cwd-fs.js";
import { nodeProjectRigFiles } from "../../src/adapters/node-project-rig-files.js";
import { rigInstallRootSchema } from "../../src/db/migrations/096_rig_install_root.js";
import { threadPartMapSchema } from "../../src/db/migrations/097_thread_part_map.js";
import { queueTransitionsQitemIdOrderSchema } from "../../src/db/migrations/098_queue_transitions_qitem_id_order.js";
import { queueItemsRecoveryTagsSchema } from "../../src/db/migrations/099_queue_items_recovery_tags.js";
import { resumeRotationSchema } from "../../src/db/migrations/101_claude_resume_rotation.js";
import { nodeRemoteControlSchema } from "../../src/db/migrations/102_node_remote_control.js";
import { sessionStopIntentSchema } from "../../src/db/migrations/103_session_stop_intent.js";
import { nodeEffortChoiceSchema } from "../../src/db/migrations/104_node_effort_choice.js";
import { sessionRestorePolicyBackfillSchema } from "../../src/db/migrations/109_session_restore_policy_backfill.js";
import { sessionFreshStartSchema } from "../../src/db/migrations/110_session_fresh_start.js";
import { rigSpecSourceSchema } from "../../src/db/migrations/111_rig_spec_source.js";
import { nodeCodexMcpServersSchema } from "../../src/db/migrations/112_node_codex_mcp_servers.js";
import { rsiWakeStateSchema } from "../../src/db/migrations/113_rsi_wake_state.js";
import { nodePdaBindingSchema } from "../../src/db/migrations/115_node_pda_binding.js";
import { nodeEnvPassthroughSchema } from "../../src/db/migrations/120_node_env_passthrough.js";
import { bindingTerminalAddressSchema } from "../../src/db/migrations/121_binding_terminal_address.js";
import { rigNonInterruptiveSchema } from "../../src/db/migrations/095_rig_non_interruptive.js";
import { mockShellCommand } from "./shell-command-mock.js";
import { stubOf } from "./tmux-stub.js";
import { vi, type Mock } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../../src/db/connection.js";
import { SqliteAttentionBoard } from "../../src/adapters/sqlite-attention-board.js";
import { migrate, type Migration } from "../../src/db/migrate.js";
import { coreSchema } from "../../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../../src/db/migrations/007_node_spec_fields.js";
import { packagesSchema } from "../../src/db/migrations/008_packages.js";
import { installJournalSchema } from "../../src/db/migrations/009_install_journal.js";
import { journalSeqSchema } from "../../src/db/migrations/010_journal_seq.js";
import { bootstrapSchema } from "../../src/db/migrations/011_bootstrap.js";
import { bootstrapRunSettlementSchema } from "../../src/db/migrations/153_bootstrap_run_settlement.js";
import { edgGraphsAndCertificatesSchema } from "../../src/db/migrations/154_edg_graphs_and_certificates.js";
import { queueNudgeFailureClassSchema } from "../../src/db/migrations/155_queue_nudge_failure_class.js";
import { edgGraphsCodeModeSchema } from "../../src/db/migrations/156_edg_graphs_code_mode.js";
import { edgGraphsFallbackCauseSchema } from "../../src/db/migrations/157_edg_graphs_fallback_cause.js";
import { codeModeExecInvocationsSchema } from "../../src/db/migrations/158_code_mode_exec_invocations.js";
import { queueSweepFindingLinksSchema } from "../../src/db/migrations/159_queue_sweep_finding_links.js";
import { queueRecoveryLinkOrderSchema } from "../../src/db/migrations/160_queue_recovery_link_order.js";
import { discoverySchema } from "../../src/db/migrations/012_discovery.js";
import { discoveryFkFix } from "../../src/db/migrations/013_discovery_fk_fix.js";
import { agentspecRebootSchema } from "../../src/db/migrations/014_agentspec_reboot.js";
import { startupContextSchema } from "../../src/db/migrations/015_startup_context.js";
import { chatMessagesSchema } from "../../src/db/migrations/016_chat_messages.js";
import { podNamespaceSchema } from "../../src/db/migrations/017_pod_namespace.js";
import { contextUsageSchema } from "../../src/db/migrations/018_context_usage.js";
import { externalCliAttachmentSchema } from "../../src/db/migrations/019_external_cli_attachment.js";
import { rigServicesSchema } from "../../src/db/migrations/020_rig_services.js";
import { seatHandoverObservabilitySchema } from "../../src/db/migrations/021_seat_handover_observability.js";
import { nodePermissionPolicySchema } from "../../src/db/migrations/055_node_permission_policy.js";
import { rigPermissionPolicySchema } from "../../src/db/migrations/056_rig_permission_policy.js";
import { nodePolicyProvenanceSchema } from "../../src/db/migrations/057_node_policy_provenance.js";
import { rigPolicyProvenanceSchema } from "../../src/db/migrations/058_rig_policy_provenance.js";
import { selfHostIdentitySchema } from "../../src/db/migrations/059_self_host_identity.js";
import { occupantTenuresSchema } from "../../src/db/migrations/060_occupant_tenures.js";
import { daemonLifecycleSchema } from "../../src/db/migrations/061_daemon_lifecycle.js";
import { watchdogJobsSchema } from "../../src/db/migrations/031_watchdog_jobs.js";
import { occupantGenerationStampsSchema } from "../../src/db/migrations/063_occupant_generation_stamps.js";
import { occupantConversationSchema } from "../../src/db/migrations/125_occupant_conversation.js";
import { nodeModelOverridesSchema } from "../../src/db/migrations/126_node_model_overrides.js";
import { nodePiLinkOperatorModelsSchema } from "../../src/db/migrations/127_node_pi_link_operator_models.js";
import { seatQuestionsSchema } from "../../src/db/migrations/128_seat_questions.js";
import { nodeClaudeConfigDirSchema } from "../../src/db/migrations/129_node_claude_config_dir.js";
import { sessionClaudeConfigDirSchema } from "../../src/db/migrations/130_session_claude_config_dir.js";
import { nodeAskInModalSchema } from "../../src/db/migrations/131_node_ask_in_modal.js";
import { pluginCopyClaimsSchema } from "../../src/db/migrations/132_plugin_copy_claims.js";
import { nodeCodeModeSchema } from "../../src/db/migrations/133_node_code_mode.js";
import { seatCredentialsSchema } from "../../src/db/migrations/137_seat_credentials.js";
import { projectionManifestSchema } from "../../src/db/migrations/064_projection_manifest.js";
import { watchdogTargetGenerationSchema } from "../../src/db/migrations/066_watchdog_target_generation.js";
import { appliedLaunchObservationsSchema } from "../../src/db/migrations/069_applied_launch_observations.js";
import { appliedLaunchObservationInvalidationsSchema } from "../../src/db/migrations/070_applied_launch_observation_invalidations.js";
import { threadSeatMapSchema } from "../../src/db/migrations/072_thread_seat_map.js";
import { queueTransitionWakesSchema } from "../../src/db/migrations/073_queue_transition_wakes.js";
import { nodeCodexConfigProfileSchema } from "../../src/db/migrations/022_node_codex_config_profile.js";
import { nodeSessionSourceSchema } from "../../src/db/migrations/077_node_session_source.js";
// PL-019: GET /api/rigs/:id/graph + GET /api/rigs/:rigId/nodes/:logicalId
// now perform a read-side join over queue_items (in-progress qitem
// ownership per session). The route returns 500 if the table is absent,
// so the integration harness needs the queue migrations through 025.
import { streamItemsSchema } from "../../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../../src/db/migrations/024_queue_items.js";
import { queueItemsCreatedIndexSchema } from "../../src/db/migrations/138_queue_items_created_index.js";
import { nodeTaskRefSchema } from "../../src/db/migrations/139_node_task_ref.js";
import { personaLaunchProvenanceSchema } from "../../src/db/migrations/141_persona_launch_provenance.js";
import { pendingRenewalSchema } from "../../src/db/migrations/143_pending_renewal.js";
import { rigManagedBlockDestinationsSchema } from "../../src/db/migrations/144_rig_managed_block_destinations.js";
import { nodeSeatMcpServersSchema } from "../../src/db/migrations/145_node_seat_mcp_servers.js";
import { watchdogDeliveryRetrySchema } from "../../src/db/migrations/146_watchdog_delivery_retry.js";
import { nodePiSkillsSchema } from "../../src/db/migrations/147_node_pi_skills.js";
import { queueItemsDestinationNodeSchema } from "../../src/db/migrations/149_queue_items_destination_node.js";
import { queueRecoveryLinksSchema } from "../../src/db/migrations/150_queue_recovery_links.js";
import { nodeChromeSchema } from "../../src/db/migrations/151_node_chrome.js";
import { queueTransitionsSchema } from "../../src/db/migrations/025_queue_transitions.js";
import { scopedOperatingPostureSchema } from "../../src/db/migrations/080_scoped_operating_posture.js";
import { humanNotificationIntentSchema } from "../../src/db/migrations/081_human_notification_intent.js";
import type { AuthProbe } from "../../src/domain/auth-status-command.js";

const testAuthProbe: AuthProbe = {
  claude: () => Promise.resolve({ kind: "unknown", reason: "probe_failed" }),
  codex: () => Promise.resolve({ kind: "unknown", reason: "probe_failed" }),
  codexExecutableAvailable: () => Promise.resolve(false),
};
import { fixedHostEnvironment } from "./host-environment.js";
import { createNodeHostEnvironment } from "../../src/adapters/node-host-environment.js";
import type { HostEnvironment } from "../../src/domain/host-environment.js";
import { reviewReadIndexesSchema } from "../../src/db/migrations/083_review_read_indexes.js";
import { inventoryEventIndexesSchema } from "../../src/db/migrations/084_inventory_event_indexes.js";
import { rigClaudeManagedBlockFileSchema } from "../../src/db/migrations/085_rig_claude_managed_block_file.js";
import { nodePermissionSelectionsSchema } from "../../src/db/migrations/088_node_permission_selections.js";
import { humanReplyToSchema } from "../../src/db/migrations/090_human_reply_to.js";
import { humanQuestionsSchema } from "../../src/db/migrations/091_human_questions.js";
import { nodeEffortSchema } from "../../src/db/migrations/092_node_effort.js";
import { rigPolicySchema } from "../../src/db/migrations/041_rig_policy.js";
import { createNodePreflightExec } from "../../src/adapters/node-preflight-exec.js";
import { rigArchiveSchema } from "../../src/db/migrations/042_rig_archive.js";
import { resumeProvenanceSchema } from "../../src/db/migrations/043_resume_provenance.js";
import { resumeVerificationSchema } from "../../src/db/migrations/045_resume_verification.js";
import { seatIdentityVerdictsSchema } from "../../src/db/migrations/046_seat_identity_verdicts.js";
import { BootstrapRepository } from "../../src/domain/bootstrap-repository.js";
import { BootstrapRuns } from "../../src/domain/bootstrap-runs.js";
import { SqliteBootstrapRecords } from "../../src/adapters/sqlite-bootstrap-records.js";
import { RuntimeVerifier } from "../../src/domain/runtime-verifier.js";
import { RequirementsProbeRegistry } from "../../src/domain/requirements-probe.js";
import { ExternalInstallPlanner } from "../../src/domain/external-install-planner.js";
import { ExternalInstallExecutor } from "../../src/domain/external-install-executor.js";
import { sqliteExternalInstallJournal } from "../../src/adapters/sqlite-external-install-journal.js";
import { BootstrapOrchestrator } from "../../src/domain/bootstrap-orchestrator.js";
import { SqliteDiscoveryRepository } from "../../src/adapters/sqlite-discovery-repository.js";
import { PsProjectionService } from "../../src/domain/ps-projection.js";
import { UpCommandRouter } from "../../src/domain/up-command-router.js";
import { RigTeardownOrchestrator } from "../../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../../src/adapters/sqlite-rig-teardown.js";
import { composeSessionReconciler } from "../../src/adapters/sqlite-session-reconciler-composition.js";
import { RigExpansionService } from "../../src/domain/rig-expansion-service.js";
import { HealthProjectionService, LiveContextHealthSource } from "../../src/domain/health/health-detectors.js";
import { SeatCodeModeDriftHealthSource } from "../../src/domain/seat-code-mode-health.js";
import { WhoamiService } from "../../src/domain/whoami-service.js";
import { SqliteWhoamiRecords } from "../../src/adapters/sqlite-whoami-records.js";
import { TranscriptStore } from "../../src/domain/transcript-store.js";
import { TranscriptRotator } from "../../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../../src/adapters/node-transcript-files.js";
import { RigRepository } from "../../src/domain/rig-repository.js";
import { composeRigRepository } from "../../src/adapters/compose-rig-repository.js";
import { SessionRegistry } from "../../src/domain/session-registry.js";
import { EventBus } from "../../src/domain/event-bus.js";
import { composeQueueRepository } from "../../src/adapters/sqlite-queue-ports.js";
import { sourceWorkspacesFromRigs } from "../../src/domain/queue/queue-target-repo.js";
import { SqliteSeatRehydrateCapture } from "../../src/adapters/sqlite-seat-rehydrate-capture.js";
import { composeRigSpecExporter, composeRigSpecPreflight } from "../../src/adapters/sqlite-rigspec-composition.js";
import { rigInstantiatorOverSqlite } from "./rig-instantiator.js";
import { podRigInstantiatorOverSqlite } from "./pod-instantiator.js";
import { FIXTURE_SPEC_SOURCE_TRUST } from "./spec-source-trust.js";
import { SqlitePodRepository } from "../../src/adapters/sqlite-pod-repository.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../../src/adapters/sqlite-lifecycle-a-composition.js";
import type { RuntimeAdapter } from "../../src/domain/runtime-adapter.js";
import { ClaudeResumeAdapter } from "../../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../../src/adapters/tmux.js";
import type { ExecFn } from "../../src/adapters/tmux.js";
import { probeSessionFromHasSession } from "./probe-from-has-session.js";
import { SqlitePackageRepository as PackageRepository } from "../../src/adapters/sqlite-package-repository.js";
import { composePackageInstallService, SqliteInstallRepository as InstallRepository } from "../../src/adapters/sqlite-install-repository.js";
import { InstallEngine } from "../../src/domain/install-engine.js";
import { InstallVerifier } from "../../src/domain/install-verifier.js";
import { PodBundleSourceResolver } from "../../src/domain/bundle/bundle-source-resolver.js";
import { AgentActivityStore } from "../../src/domain/agent-activity-store.js";
import { SeatAttentionReconciler } from "../../src/domain/seat-attention-reconciler.js";
import { createApp, createAppWithWebSocket, type CreateAppDeps } from "../../src/server.js";
import { SqliteMissionControlDestinations } from "../../src/adapters/sqlite-mission-control-destinations.js";
import { SqliteSavedStartupContexts } from "../../src/adapters/sqlite-saved-startup-contexts.js";
import fs from "node:fs";
import { lexicalAgentFs } from "./lexical-agent-fs.js";
import { openSettingsStore } from "../../src/adapters/node-settings-file.js";
import { NODE_CATALOG_GIT_READS } from "../../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../../src/adapters/skill-catalog-tree-reads.js";
import { nodeRuntimeProbeExec } from "../../src/adapters/node-runtime-probe-failure.js";
import { SqliteCheckpointStore } from "../../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../../src/adapters/sqlite-snapshot-repository.js";
import { SqliteRigEventLog } from "../../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../../src/adapters/sqlite-rig-records.js";
import { RigEdgeService } from "../../src/domain/rig-edge-service.js";
import { SqliteRigDirectory } from "../../src/adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import { SqliteTelemetryHistoryFacts } from "../../src/adapters/sqlite-telemetry-history-facts.js";
import type { QueueTransitionTelemetry } from "../../src/domain/finite-telemetry.js";
import { SqliteUsageSamples } from "../../src/adapters/sqlite-usage-samples.js";
import { SqliteCodeModeExecStore } from "../../src/adapters/sqlite-code-mode-exec-store.js";
import { resolveSessionCodeModeForEdg } from "../../src/adapters/sqlite-edg-graph-store.js";
import { CodeModeVacuityHealthSource } from "../../src/domain/code-mode-vacuity-health.js";
import { SqlitePiUsage } from "../../src/adapters/sqlite-pi-usage.js";
import { SqliteSeatLookup } from "../../src/adapters/sqlite-seat-lookup.js";
import { createNodeProcessTable } from "../../src/adapters/node-process-table.js";
import { nativeProcessListerOf } from "../../src/domain/native-process-lineage.js";
import { CodexThreadIdResolver, homeResolverOf } from "../../src/domain/codex-thread-id.js";
import { sqliteCodexThreadLogStore } from "../../src/adapters/sqlite-codex-thread-log-store.js";
import { ProcessCensus, censusListerOf } from "../../src/domain/process-census.js";
import { nodeMonotonicClock } from "../../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../../src/adapters/system-clock.js";
import { createNodeWorkspaceRepository } from "../../src/adapters/node-workspace-repository.js";
import { testOutboxPorts } from "./outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./node-path-judge-io.js";
import { inventoryOver } from "./seat-inventory.js";
import { SqliteSeatWriter } from "../../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./launch-generations.js";
import { bundleIo, resolverIo } from "./bundle-io.js";
import { routeBundleContents } from "../../src/domain/bundle/bundle-content-routing.js";
import { SqliteRigRepositoryRecords } from "../../src/adapters/sqlite-rig-repository-records.js";
import { nodeBootstrapSpecFile } from "../../src/adapters/node-bootstrap-spec-file.js";
import type { ComposedRestore } from "../../src/adapters/sqlite-restore-composition.js";
import type { ComposedRigRepository } from "../../src/adapters/compose-rig-repository.js";
import type { ComposedQueueRepository } from "../../src/adapters/sqlite-queue-ports.js";
import type { ComposedNodeLauncher } from "../../src/adapters/sqlite-lifecycle-a-composition.js";
import type { ComposedPackageInstallService } from "../../src/adapters/sqlite-install-repository.js";
import type { ComposedAttentionBoard } from "../../src/adapters/sqlite-attention-board.js";
import type { ComposedRigSpecExporter, ComposedRigSpecPreflight } from "../../src/adapters/sqlite-rigspec-composition.js";
import type { ComposedPodRigInstantiator, ComposedRigInstantiator } from "../../src/adapters/sqlite-running-name-composition.js";
import type { NodeListenerOptions } from "../../src/adapters/node-websocket.js";
import type { RigId } from "../../src/domain/rig-id.js";
import type { ReconcileResult } from "../../src/domain/reconciler.js";
import type { SeatDelivery, TerminalResult } from "../../src/domain/seat-terminal.js";

/** Seam B R6: the canonical full-fixture migration list, exported so file-backed
 *  DB-reopen tests migrate IDENTICALLY to createFullTestDb. */
export const migrationsForFullTestDb: Migration[] = [coreSchema, bindingsSessionsSchema, eventsSchema, snapshotsSchema, checkpointsSchema, resumeMetadataSchema, nodeSpecFieldsSchema, packagesSchema, installJournalSchema, journalSeqSchema, bootstrapSchema, discoverySchema, discoveryFkFix, agentspecRebootSchema, startupContextSchema, chatMessagesSchema, podNamespaceSchema, contextUsageSchema, externalCliAttachmentSchema, rigServicesSchema, seatHandoverObservabilitySchema, nodeCodexConfigProfileSchema, nodePermissionPolicySchema, rigPermissionPolicySchema, nodePolicyProvenanceSchema, rigPolicyProvenanceSchema, streamItemsSchema, queueItemsSchema, queueTransitionsSchema, rigPolicySchema, rigArchiveSchema, resumeProvenanceSchema, resumeVerificationSchema, seatIdentityVerdictsSchema, selfHostIdentitySchema, occupantTenuresSchema, daemonLifecycleSchema, watchdogJobsSchema, occupantGenerationStampsSchema, projectionManifestSchema, watchdogTargetGenerationSchema, appliedLaunchObservationsSchema, appliedLaunchObservationInvalidationsSchema, threadSeatMapSchema, queueTransitionWakesSchema, nodeSessionSourceSchema, scopedOperatingPostureSchema, humanNotificationIntentSchema, reviewReadIndexesSchema, inventoryEventIndexesSchema, rigClaudeManagedBlockFileSchema, nodePermissionSelectionsSchema, humanReplyToSchema, humanQuestionsSchema, nodeEffortSchema, rigNonInterruptiveSchema, rigInstallRootSchema, threadPartMapSchema, queueTransitionsQitemIdOrderSchema, queueItemsRecoveryTagsSchema, resumeRotationSchema, nodeRemoteControlSchema, sessionStopIntentSchema, nodeEffortChoiceSchema, sessionRestorePolicyBackfillSchema, sessionFreshStartSchema, rigSpecSourceSchema, nodeCodexMcpServersSchema, rsiWakeStateSchema, nodePdaBindingSchema, nodeEnvPassthroughSchema, bindingTerminalAddressSchema, occupantConversationSchema, nodeModelOverridesSchema, nodePiLinkOperatorModelsSchema, seatQuestionsSchema, nodeClaudeConfigDirSchema, sessionClaudeConfigDirSchema, nodeAskInModalSchema, pluginCopyClaimsSchema, nodeCodeModeSchema, seatCredentialsSchema, queueItemsCreatedIndexSchema, nodeTaskRefSchema, personaLaunchProvenanceSchema, pendingRenewalSchema, rigManagedBlockDestinationsSchema, nodeSeatMcpServersSchema, watchdogDeliveryRetrySchema, nodePiSkillsSchema, queueItemsDestinationNodeSchema, queueRecoveryLinksSchema, nodeChromeSchema, bootstrapRunSettlementSchema, edgGraphsAndCertificatesSchema, queueNudgeFailureClassSchema, edgGraphsCodeModeSchema, edgGraphsFallbackCauseSchema, codeModeExecInvocationsSchema, queueSweepFindingLinksSchema, queueRecoveryLinkOrderSchema];

/**
 * P24 — the DECLARED exclusions for {@link migrationsForFullTestDb}. That list is deliberately a
 * schema-MINIMAL core-topology DB (node / rig / session / pod / discovery / stream / queue items+
 * transitions / projection) shared by ~135 suites; each per-subsystem table below is a shipped
 * migration intentionally omitted so the shared fixture stays lean. The exclusion is SAFE evidence,
 * not a guess: the fixture omits these AND all ~135 consumers pass, which proves no createFullTestDb
 * consumer reads them — a subsystem that needs its table migrates that migration in its own suite's
 * inline list. The P24 guard (migration-fixture-parity.test.ts) fails LOUD if a shipped migration is
 * neither in the list above nor declared here (the 064/066/067 silent-omission tax).
 *
 * TO RE-EVALUATE any entry: check whether a createFullTestDb consumer now reads that table/column
 * (e.g. a new shared read). If one does, the migration must MOVE INTO migrationsForFullTestDb (delete
 * its exclusion); the guard's redundant-exclusion check then keeps the two in sync.
 */
export const migrationsForFullTestDbExclusions: Record<string, string> = {
  "152_replacement_returns.sql": "alters outbox_entries (027 is excluded) and adds replacement-return tables; replacement-return suites use ALL_MIGRATIONS. Revisit when this fixture includes outbox or replacement returns.",
  "140_outbox_no_socket_wait.sql": "this list has no outbox_entries (027 is not on it), and 140 alters that table",
  "122_seat_message.sql": "this list has no outbox_entries (027 is not on it), and 122 alters that table",
  "123_seat_message_state.sql": "this list has no outbox_entries (027 is not on it), and 123 alters that table",
  "124_seat_message_group.sql": "this list has no outbox_entries (027 is not on it), and 124 alters that table",
  "134_outbox_redelivery_of.sql": "this list has no outbox_entries (027 is not on it), and 134 alters that table",
  "135_outbox_target_node.sql": "this list has no outbox_entries (027 is not on it), and 135 alters that table",
  "136_outbox_far_binding.sql": "this list has no outbox_entries (027 is not on it), and 136 alters that table",
  "142_outbox_replace_key.sql": "this list has no outbox_entries (027 is not on it), and 142 alters that table",
  "082_archive_identity_provenance.sql": "archive extension; 054 is excluded from this core fixture. Archive identity regressions use ALL_MIGRATIONS.",
  "026_inbox_entries.sql": "inbox subsystem table — not on the shared core edge (inbox suites migrate it inline).",
  "027_outbox_entries.sql": "outbox subsystem table — not on the shared core edge (outbox suites migrate it inline).",
  "028_project_classifications.sql": "project-classification subsystem table — classifier suites migrate it inline.",
  "029_classifier_leases.sql": "project-classification subsystem table — classifier-lease suites migrate it inline.",
  "086_classification_fields_and_attempts.sql": "extends 028 (excluded here) and adds the S02 attempt ledger — classifier suites migrate it inline.",
  "087_seat_delivery_guard.sql": "extends outbox_entries (027 is excluded); delivery-guard suites use ALL_MIGRATIONS. Revisit if a core-fixture consumer uses retained delivery.",
  "117_outbox_outcome_label.sql": "extends outbox_entries (027 is excluded); outbox-label suites use ALL_MIGRATIONS.",
  "118_native_inbox.sql": "extends outbox_entries (027 is excluded) and adds the native endpoint table; native-inbox suites use ALL_MIGRATIONS.",
  "119_native_name_envelope.sql": "extends the native endpoint table (118 is excluded); native-inbox suites use ALL_MIGRATIONS.",
  "089_classification_identity_provenance.sql": "extends project_classifications (028 is excluded); classifier fixtures migrate it inline.",
  "030_views_custom.sql": "custom-views subsystem table — views suites migrate it inline.",
  "032_watchdog_history.sql": "watchdog history table — watchdog suites migrate it inline (watchdog_jobs is the only watchdog base the core edge carries).",
  "033_workflow_specs.sql": "workflow subsystem table — workflow-* suites migrate the workflow schema inline.",
  "034_workflow_instances.sql": "workflow subsystem table — workflow-* suites migrate the workflow schema inline.",
  "035_workflow_step_trails.sql": "workflow subsystem table — workflow-* suites migrate the workflow schema inline.",
  "036_watchdog_policy_enum_extension.sql": "watchdog policy extension — watchdog suites migrate it inline.",
  "037_mission_control_actions.sql": "mission-control subsystem table — mission-control + review-freeze suites migrate it inline.",
  "038_workspace_primitive.sql": "workspace subsystem table — workspace suites migrate it inline.",
  "039_queue_target_repo.sql": "queue-spine EXTENSION beyond core items+transitions — suites needing target_repo (queue-routes, queue-target-repo) migrate it inline.",
  "040_workflow_specs_diagnostic.sql": "workflow subsystem table — workflow-* suites migrate the workflow schema inline.",
  "044_queue_item_summary.sql": "queue-spine EXTENSION column — suites needing the summary column migrate it inline.",
  "047_events_node_type_index.sql": "events perf index — index/perf suites add it inline; the core edge uses the base events table.",
  "048_queue_item_evidence_ref.sql": "queue-spine EXTENSION column — suites needing evidence_ref migrate it inline.",
  "049_workflow_instance_version.sql": "workflow subsystem column — workflow-* suites migrate the workflow schema inline.",
  "050_workflow_spec_json.sql": "workflow subsystem column — workflow-* suites migrate the workflow schema inline.",
  "051_workflow_resume.sql": "workflow subsystem column — workflow-* suites migrate the workflow schema inline.",
  "052_workflow_instance_bound_rig.sql": "workflow subsystem column — workflow-* suites migrate the workflow schema inline.",
  "053_sessions_node_id_index.sql": "sessions perf index — index/perf suites add it inline; the core edge uses the base sessions table.",
  "054_queue_transitions_archive.sql": "queue-retention EXTENSION table — queue-retention suites migrate it inline.",
  "062_usage_samples.sql": "usage-metering subsystem table — usage suites migrate it inline.",
  "094_usage_samples_latest_indexes.sql": "indexes usage_samples (062 is excluded); usage index tests migrate the canonical full schema.",
  "114_events_and_usage_samples_indexes.sql": "also indexes usage_samples (062 is excluded), so it cannot ride this fixture; its events index idx_events_type_created_at is therefore absent here too, and a test that asserts an events query plan or row order must migrate ALL_MIGRATIONS (as 047's entry does). The RSI A2b tests migrate the canonical full schema.",
  "105_usage_samples_client_cost.sql": "adds cost columns to usage_samples (062 is excluded); cost tests migrate the canonical full schema.",
  "107_pi_usage_entries.sql": "Pi usage-facts table for the cost view; its tests migrate the canonical full schema.",
  "108_pi_usage_charges.sql": "OpenRouter charges for Pi entries, for the cost view; its tests migrate the canonical full schema.",
  "116_pda_usage_entries.sql": "pda usage-facts table for the cost view (a sibling of 107, not a column on it); its tests migrate the canonical full schema.",
  "065_identity_provenance.sql": "P21 additive era-stamp column on 037_mission_control_actions (itself excluded) — mission-control / review-freeze / scope suites migrate it inline where they assert provenance.",
  "067_i3_identity_provenance.sql": "P21 additive era-stamp columns; it ALTERs inbox_entries + outbox_entries (both excluded from the core edge) alongside queue_transitions/stream_items, so it cannot ride the core-edge list — queue / inbox / outbox / stream suites asserting provenance migrate it inline.",
  "068_enforcer_decisions.sql": "W4 compaction-enforcement decision table — the suite was unbuilt and 071 drops the table forward; 068 stays as applied history. No consumer reads it, and 071 is IF EXISTS so it is a no-op on this fixture.",
  "071_drop_enforcer_decisions.sql": "The forward drop of 068, excluded above — this fixture never creates enforcer_decisions, so applying its drop would be a no-op (the DROP is IF EXISTS). Re-check together with 068: if 068 is ever added to the core edge, add this one too or the fixture keeps a table the shipped schema has dropped.",
  "074_context_usage_watchdog.sql": "watchdog extension migrated inline by context-usage watchdog suites.",
  "075_context_usage_watchdog_generation.sql": "context watchdog generation-binding extension migrated inline by context-usage watchdog suites.",
  "076_owner_notification_levels.sql": "owner-notification columns extend queue transitions plus the archive table (054 is excluded); focused S14 suites use the canonical full migration list.",
  "078_idle_gate_fired_condition.sql": "idle-gate watchdog extension migrated inline by the idle-gate policy suite.",
  "079_workflow_lifecycle_parallel.sql": "workflow lifecycle identity, frontier, and failure tables — workflow suites migrate the canonical workflow schema inline; the shared core fixture does not read them.",
  "148_workflow_identity_provenance.sql": "workspaces-81xl additive provenance columns on workflow_instances and workflow_step_trails (both excluded above) — workflow suites migrate the canonical workflow schema inline.",
};

export function createFullTestDb(): Database.Database {
  const db = createDb();
  migrate(db, migrationsForFullTestDb);
  return db;
}

/** Plain own members of the tmux fixture, for tests that build a modified fake. */
type OkMock = Mock<() => Promise<{ ok: true }>>;
type EmptyListMock = Mock<() => Promise<never[]>>;

export interface MockTmuxAdapterMembers {
  terminalOptionDefaultsSupported: true;
  createSession: OkMock;
  killSession: OkMock;
  listSessions: EmptyListMock;
  listWindows: EmptyListMock;
  listPanes: () => Promise<never[]>;
  listClients: EmptyListMock;
  switchClient: OkMock;
  switchClientWindow: OkMock;
  probeSession: typeof probeSessionFromHasSession;
  hasSession: Mock<() => Promise<boolean>>;
  readonly sendMessage: SeatDelivery["sendMessage"];
  sendText: OkMock;
  readonly submitInput: SeatDelivery["submitInput"];
  sendKeys: OkMock;
  startPipePane: OkMock;
  setSessionOption: OkMock;
  markSeatIdentity: Mock<() => Promise<void>>;
  clearSeatIdentity: Mock<() => Promise<void>>;
  getSessionOption: Mock<() => Promise<null>>;
  sendShellCommand: Mock<(target: string, command: string) => Promise<TerminalResult>>;
}

export function mockTmuxAdapterMembers(): MockTmuxAdapterMembers {
  const members = {
    terminalOptionDefaultsSupported: true,
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: () => Promise.resolve([]),
    listClients: vi.fn(() => Promise.resolve([])),
    switchClient: vi.fn(() => Promise.resolve({ ok: true as const })),
    switchClientWindow: vi.fn(() => Promise.resolve({ ok: true as const })),
    probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    startPipePane: vi.fn(() => Promise.resolve({ ok: true as const })),
    setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    markSeatIdentity: vi.fn(() => Promise.resolve()),
    clearSeatIdentity: vi.fn(() => Promise.resolve()),
    getSessionOption: vi.fn(() => Promise.resolve(null)),
  } satisfies Partial<TmuxAdapter>;
  const adapter = mockShellCommand(stubOf<TmuxAdapter>(members));
  const shellCommand = adapter.sendShellCommand.bind(adapter);
  return Object.assign(members, {
    sendShellCommand: vi.fn((target: string, command: string) => shellCommand(target, command)),
  });
}

export function mockTmuxAdapter(): TmuxAdapter {
  return stubOf<TmuxAdapter>(mockTmuxAdapterMembers());
}

/**
 * mockTmuxAdapter() plus a `hasSession` answering one fixed state
 * for every session (restore-check's tmux liveness probe, shared with the restore orchestrator). Kept separate so the
 * default double stays exactly as the lifecycle tests rely on it.
 */
export function mockTmuxAdapterProbing(state: "present" | "absent"): TmuxAdapter {
  return stubOf<TmuxAdapter>({ ...mockTmuxAdapterMembers(), probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(state === "present")) });
}

function readyRuntimeAdapter(runtime: string): RuntimeAdapter {
  return {
    runtime,
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
    launchHarness: () => Promise.resolve({ ok: true }),
    checkReady: () => Promise.resolve({ ready: true }),
  };
}

/** What createTestApp hands a test: the app, the dependencies it was built from, and the services behind them on the same connection. */
export interface TestApp {
  /** rigRepo beside them: createApp takes the composed repository, tests read this one. */
  appDependencies: CreateAppDeps & { rigRepo: RigRepository };
  composedRigRepo: ComposedRigRepository;
  seatLookup: SqliteSeatLookup;
  piUsage: () => SqlitePiUsage;
  queueRepo: ComposedQueueRepository;
  seatHandoverPersistence: ReturnType<typeof seatPersistence>["seatHandoverPersistence"];
  seatLifecycleStore: CreateAppDeps["seatLifecycleStore"];
  seatLifecycleStoreFor: ReturnType<typeof seatPersistence>["seatLifecycleStoreFor"];
  app: ReturnType<typeof createApp>;
  listenerOptions: (() => NodeListenerOptions) | undefined;
  hostEnvironment: HostEnvironment;
  fileIo: CreateAppDeps["fileIo"];
  protectedPaths: ProtectedPaths;
  listProcesses: CreateAppDeps["listProcesses"];
  resolveHomeDirByPid: CreateAppDeps["resolveHomeDirByPid"];
  generationCensus: CreateAppDeps["generationCensus"];
  generationThreadIds: CreateAppDeps["generationThreadIds"];
  authProbe: AuthProbe;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  sessionRecords: SqliteSessionRecords;
  launchGenerations: CreateAppDeps["launchGenerations"];
  eventBus: EventBus;
  nodeLauncher: ComposedNodeLauncher;
  snapshotRepo: SqliteSnapshotRepository;
  snapshotCapture: SqliteSeatRehydrateCapture;
  checkpointStore: SqliteCheckpointStore;
  restoreOrchestrator: ComposedRestore["orchestrator"];
  composedRestore: ComposedRestore;
  archivedRigReconciler: { reconcile: (rigId: RigId) => Promise<ReconcileResult> };
  rigEdges: RigEdgeService;
  rigSpecExporter: ComposedRigSpecExporter["service"];
  rigSpecPreflight: ComposedRigSpecPreflight["service"];
  composedRigSpecExporter: ComposedRigSpecExporter;
  composedRigSpecPreflight: ComposedRigSpecPreflight;
  rigInstantiator: ComposedRigInstantiator;
  packageRepo: PackageRepository;
  installRepo: InstallRepository;
  installEngine: InstallEngine;
  installVerifier: InstallVerifier;
  packageInstallService: ComposedPackageInstallService;
  bootstrapOrchestrator: BootstrapOrchestrator;
  bootstrapRepo: BootstrapRepository;
  discoveryRepo: SqliteDiscoveryRepository;
  sessionReconciler: ReturnType<typeof composeSessionReconciler>;
  rigExpansionService: RigExpansionService;
  rigLifecycleService: ReturnType<typeof composeRigLifecycleService>;
  seatInventory: ReturnType<typeof inventoryOver>;
  attentionBoard: ComposedAttentionBoard;
  seatWriter: CreateAppDeps["seatWriter"];
  psProjectionService: PsProjectionService;
  upRouter: UpCommandRouter;
  teardownOrchestrator: RigTeardownOrchestrator;
  podInstantiator: ComposedPodRigInstantiator;
  podBundleSourceResolver: PodBundleSourceResolver;
  db: Database.Database;
  tmuxAdapter: TmuxAdapter;
  bundleIo: typeof bundleIo;
  agentActivityStore: AgentActivityStore;
  startupOrchestrator: ReturnType<typeof composeStartupOrchestrator>;
}

export function createTestApp(
  db: Database.Database,
  opts?: {
    tmux?: TmuxAdapter | undefined;
    /** The daemon version the bootstrap operation judges a bundle's min_daemon_version against (workspaces-egy6.10); the real reader by default. */
    daemonVersion?: () => string;
    /** workspaces-l6g3: handed to the restore orchestrator (the daemon files the held-seat notice through it). */
    notifyHeldSeats?: (rigId: import("../../src/domain/rig-id.js").RigId, snapshotId: string, attemptId: number, result: import("../../src/domain/restore-result.js").RestoreResult) => void | Promise<void>;
    adapters?: Partial<Record<string, RuntimeAdapter>>;
    activityHookToken?: string;
    /** workspaces-lxf5 R5: the credential paths the file routes refuse; by default the instance's own under the hermetic test home. */
    protectedPaths?: ProtectedPaths;
    activityFreshnessMs?: number;
    /** 5b82324b — inject a structural activity cache so route tests can prove the default /nodes ACTIVITY consumes it. */
    seatStructuralActivityService?: import("../../src/domain/seat-structural-activity-service.js").SeatStructuralActivityService;
    // OPR.0.4.3.21 — opt-in event-loop health instrumentation for the health/
    // stress proofs. Omitted by default so every existing test keeps the exact
    // legacy `/healthz` `{ status: "ok" }` body.
    eventLoopMonitor?: import("../../src/domain/event-loop-monitor.js").EventLoopMonitor;
    routeTimingRecorder?: import("../../src/domain/route-timing-recorder.js").RouteTimingRecorder;
    /** workspaces-annq: the boot bind plan and the live one /healthz serves. */
    bindPlan?: import("../../src/domain/network/bind-plan.js").BindPlan;
    bindStatus?: () => import("../../src/domain/network/bind-plan.js").BindPlan;
    /** workspaces-8en0: the per-seat launch credentials, as startup.ts wires them; omitted, none is minted or read. */
    seatCredentials?: import("../../src/domain/seat-identity/seat-credentials.js").SeatCredentials;
    pendingRenewals?: import("../../src/domain/seat-pending-renewal.js").PendingRenewalStore;
    pendingRenewalRunner?: import("../../src/adapters/pending-renewal-runner.js").PendingRenewalRunner;
    /** workspaces-8en0: the acting routes that enforce the seat credential; omitted, none (label mode). */
    seatCredentialEnforce?: ReadonlySet<import("../../src/domain/seat-identity/seat-acting-routes.js").SeatActingRoute>;
    permissionDriftObserver?: {
      diagnose(nodeId: string): import("../../src/domain/permission-drift.js").PermissionDriftDiagnostic | null;
    };
    listProcesses?: () => Promise<{ pid: number; ppid: number; command: string }[]>;
    /** workspaces-o9o.71: one seat lease store for the restore orchestrator and the seat routes, as startup.ts wires it. */
    seatLeases?: import("../../src/adapters/seat-lease-store.js").SeatLeaseStore;
    /** OF-208: wire a SimulatorLifecycle (with a fake simctl) into removal; omitted, removal touches no simulator. */
    simulatorLifecycle?: import("../../src/domain/simulator-lifecycle.js").SimulatorLifecycle;
    /**
     * Agent Starter v1 vertical M2: optional real-fs upRouter for tests
     * that POST /api/up with a YAML spec on disk. Default behavior
     * (always-false fsOps) preserved when this is omitted, so existing
     * rig-name-path tests are not affected.
     */
    upRouterFsOps?: {
      exists: (p: string) => boolean;
      readFile: (p: string) => string;
      readHead: (p: string, n: number) => Buffer;
    };
    /**
     * Agent Starter v1 vertical M2 R2: optional fsOps for the
     * PodRigInstantiator used by /api/up apply-mode tests that need
     * real agent.yaml resolution. Default (always-false) preserved.
     */
    podInstantiatorFsOps?: {
      exists: (p: string) => boolean;
      readFile: (p: string) => string;
    };
    /** Managed Claude activity-hook delivery asset paths, forwarded to the PodRigInstantiator
     *  (defaults to daemon-shipped assets). Tests inject fixtures to exercise the nonfatal
     *  delivery-gap warning through the real /api/up route. */
    claudeActivityAssets?: { relayPath?: string; manifestPath?: string };
    /** The host the PodRigInstantiator asks (home, environment); default: fixedHostEnvironment() (workspaces-ilu0 slice 2: a test that needs a `~/` expanded names its HOME here). */
    podInstantiatorHost?: HostEnvironment | undefined;
    /** Wire the ready runtime adapters into the routes' `runtimeAdapters`, as startup does, so a
     *  route launch can start harnesses. Off by default: existing tests keep no route adapters. */
    wireRuntimeAdapters?: boolean;
    /** Extra or overriding createApp deps (browser-boundary route tests inject inert spies). */
    appDeps?: Partial<import("../../src/server.js").AppDeps>;
    /** Build through createAppWithWebSocket (production upgrade path) and return its listenerOptions, for serve(). */
    withWebSocket?: boolean;
    /**
     * Agent Starter v1 vertical M2 R2: optionally expose the in-test
     * StartupOrchestrator + PodRigInstantiator so callers can spy on
     * `startNode` / inspect node_startup_context end-to-end.
     */
  },
): TestApp {
  const composedRigRepo = composeRigRepository(db);
  const rigRepo = composedRigRepo.repository;
  const seatLookup = new SqliteSeatLookup(db);
  const piUsage = () => new SqlitePiUsage(db);
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const sessionRecords = new SqliteSessionRecords(db);
  const launchGenerations = testLaunchGenerations(db);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, sourceWorkspaces: sourceWorkspacesFromRigs(rigRepo) });
  const tmux = opts?.tmux ?? mockTmuxAdapter();
  // Default root: resolves through OPENRIG_HOME to the hermetic per-run test home (test/hermetic-env.setup.ts).
  const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, files: nodeTranscriptFiles(), loopYield: nodeLoopYield, transcriptsRoot: createNodeHostEnvironment(() => "tmux").statePath("transcripts"), rotator: new TranscriptRotator({ timers: nodeTimerPort }) }); // the folder the daemon itself names when no operator path is set
  const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
  const snapshotRepo = new SqliteSnapshotRepository(db);
  const checkpointStore = new SqliteCheckpointStore(db);
  const snapshotCapture = new SqliteSeatRehydrateCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  // The host's real process table, handed to every reader that asks it, as startup.ts does (a test that injects its own lister overrides it).
  const processTable = createNodeProcessTable();
  const listProcesses = opts?.listProcesses ?? nativeProcessListerOf(processTable);
  const claudeResume = new ClaudeResumeAdapter(tmux, { listProcesses });
  const codexResume = new CodexResumeAdapter(tmux, { listProcesses });
  const composedRestore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db),
    db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
    checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux), claudeResume, codexResume,
    listProcesses,
    ...(opts?.notifyHeldSeats ? { notifyHeldSeats: opts.notifyHeldSeats } : {}),
    ...(opts?.seatLeases ? { seatLeases: opts.seatLeases } : {}),
  }));
  const restoreOrchestrator = composedRestore.orchestrator;
  const podRepo = new SqlitePodRepository(db);
  const composedRigSpecExporter = composeRigSpecExporter(composedRigRepo, { sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, podRepo });
  const rigSpecExporter = composedRigSpecExporter.service;
  const exec: ExecFn = () => Promise.resolve("");
  const composedRigSpecPreflight = composeRigSpecPreflight(composedRigRepo, { tmuxAdapter: tmux, host: hostOfAdapter(tmux), cwdFs: nodeCwdFs, probeExec: nodeRuntimeProbeExec(exec) });
  const rigSpecPreflight = composedRigSpecPreflight.service;
  const rigInstantiator = rigInstantiatorOverSqlite({ db, inventory: inventoryOver(db), composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, preflight: composedRigSpecPreflight });

  // Phase 4: Package install services
  const packageRepo = new PackageRepository(db);
  const installRepo = new InstallRepository(db);
  const realEngineFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, content: string) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src: string, dest: string) => { fs.copyFileSync(src, dest); },
    deleteFile: (p: string) => { fs.unlinkSync(p); },
  };
  const installEngine = new InstallEngine(installRepo, realEngineFsOps, eventBus);
  const realVerifierFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
  };
  const installVerifier = new InstallVerifier(installRepo, packageRepo, realVerifierFsOps);

  // Phase 5: Bootstrap services
  const bootstrapRepo = new BootstrapRepository(new SqliteBootstrapRecords(db));
  const runtimeVerifier = new RuntimeVerifier({ clock: systemClock, exec, verifications: new SqliteRuntimeVerifications(db) });
  const probeRegistry = new RequirementsProbeRegistry(nodeRequirementsProbe(exec));
  const externalInstallPlanner = new ExternalInstallPlanner();
  const externalInstallExecutor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });
  const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier, eventBus });
  const startupOrchestrator = composeStartupOrchestrator(composedRigRepo, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux) });
  const adapters: Record<string, RuntimeAdapter> = {
    terminal: readyRuntimeAdapter("terminal"),
    "claude-code": readyRuntimeAdapter("claude-code"),
    codex: readyRuntimeAdapter("codex"),
    ...opts?.adapters,
  };
  // pocg.9.20: the archived-rig reconciler, built here as startup.ts builds it (archive route; workspaces-7qaq: generation swap).
  const archivedRigReconciler = { reconcile: (rigId: import("../../src/domain/rig-id.js").RigId) => composeReconciler(db, { sessionRecords, eventBus, tmuxAdapter: tmux }).reconcileArchivedRigs(rigId) };
  const podInstantiator = podRigInstantiatorOverSqlite(withSeatEffortReads({ archivedRigReconciler, catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: opts?.podInstantiatorHost ?? fixedHostEnvironment(),
    catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    specSourceTrust: FIXTURE_SPEC_SOURCE_TRUST,
    ...(opts?.appDeps?.specHostSelector ? { specHostSelector: opts.appDeps.specHostSelector } : {}),
    db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
    tmuxAdapter: tmux,
    startupOrchestrator,
    fsOps: lexicalAgentFs(opts?.podInstantiatorFsOps ?? { readFile: () => "", exists: () => false }),
    claudeActivityAssets: opts?.claudeActivityAssets,
    adapters,
  }));

  // Resolve the OpenRig home at each call so tests can point bundle routing at a scratch folder.
  const bootstrapHost = { ...fixedHostEnvironment(), openrigHome: () => createNodeHostEnvironment(() => "tmux").openrigHome() };
  const bootstrapOrchestrator = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)), daemonVersion: opts?.daemonVersion ?? getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), projectRigFiles: nodeProjectRigFiles, preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: bootstrapHost, settings: openSettingsStore(),
    routeBundleContents: (bundlePath) => routeBundleContents(bundlePath, { ...bundleIo, settings: openSettingsStore(), host: bootstrapHost, fileIo: createNodeFileIo() }),
    inventory: inventoryOver(db), bootstrapRepo, bootstrapRuns: new BootstrapRuns(bootstrapRepo, eventBus), runtimeVerifier, probeRegistry,
    installPlanner: externalInstallPlanner, installExecutor: externalInstallExecutor,
    packageInstallService, rigInstantiator, fsOps: {
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      exists: (p: string) => fs.existsSync(p),
      listFiles: () => [],
    },
    bundleSourceResolver: null,
    bundleIo,
    podInstantiator,
    podBundleSourceResolver: new PodBundleSourceResolver({ host: fixedHostEnvironment(), ...resolverIo }),
  });

  const discoveryRepo = new SqliteDiscoveryRepository(db);
  const sessionReconciler = composeSessionReconciler(composedRigRepo, { sessionNames: new SqliteSessionNameLookup(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), storage: new SqliteSessionReconcilerStorage(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, host: hostOfAdapter(tmux), transcriptStore });
  // workspaces-gy8r: the same admission the app gets (a caller's appDeps.seatAdmission wins), so expand is gated as add_member is.
  const seatAdmission: SeatAdmission = opts?.appDeps?.seatAdmission ?? { tracker: () => null };
  const rigExpansionService = new RigExpansionService({ rigRepo, eventBus, nodeLauncher, podInstantiator, sessionRegistry, seatAdmission });
  const rigLifecycleService = composeRigLifecycleService(composedRigRepo, { db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), sessionRecords, discoveryRepo, eventBus, queueRepo, tmuxAdapter: tmux, host: hostOfAdapter(tmux), simulatorLifecycle: opts?.simulatorLifecycle });
  const contextUsageStore = testContextUsageStore(db, { healthSamples: new SqliteContextUsageSamples(db), host: hostOfAdapter(tmux), stateDir: "/tmp/openrig-test" });
  const usageSamples = new SqliteUsageSamples(db);
  const codeModeExecStore = opts?.appDeps?.codeModeExecStore ?? new SqliteCodeModeExecStore(db);
  const healthProjection = new HealthProjectionService([
    new LiveContextHealthSource({
      usageSamples,
      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      contextUsageStore,
      clock: systemClock,
    }),
    new SeatCodeModeDriftHealthSource(() => [...seatInventory.ofAllRigs().values()].flat(), systemClock),
    new CodeModeVacuityHealthSource({
      seats: () => [...seatInventory.ofAllRigs().values()].flat()
        .filter((entry) => entry.canonicalSessionName !== null)
        .map((entry) => ({
          sessionName: String(entry.canonicalSessionName),
          runtime: entry.runtime,
          sessionStatus: entry.sessionStatus,
          sessionCodeMode: resolveSessionCodeModeForEdg(db, String(entry.canonicalSessionName)) === true,
        })),
      usageSamples: () => usageSamples,
      codeExecStore: codeModeExecStore,
      codexNativeExecReader: opts?.appDeps?.codexNativeExecReader,
      clock: systemClock,
    }),
  ], undefined, undefined, systemClock);
  const whoamiService = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env: process.env, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db), contextUsageStore });
  const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
    sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
    eventBus,
    freshnessMs: opts?.activityFreshnessMs,
    // W2a-1 — mirror the production producer wiring so integration tests exercise generation-honesty.
    // Fixtures mint occupant tenures at registerSession, so same-tenure reads stay fresh; a test that
    // reads across a minted new generation (or with no tenure) sees the honest UNKNOWN.
    resolveOccupantGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (nodeId, generation) =>
      sessionRegistry.isOccupantGenerationRegistered(nodeId, generation),
  });
  const seatAttentionReconciler = new SeatAttentionReconciler({ clock: systemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
    sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
    eventBus,
    agentActivityStore,
    rotationStore: new SqliteSeatRotationStore(db),
    tmux,
    reconcileRestoreOutcome: (rigId, nodeId) => restoreOrchestrator.reconcileNodeRuntimeTruth(rigId, nodeId),
  });

  const podBundleSourceResolver = new PodBundleSourceResolver({ host: fixedHostEnvironment(), ...resolverIo });

  const upRouterFs = opts?.upRouterFsOps ?? {
    exists: () => false,
    readFile: () => "",
    readHead: () => Buffer.alloc(0),
  };
  const upRouter = new UpCommandRouter({ fsOps: upRouterFs });

  const hostEnvironment = fixedHostEnvironment();
  const fileIo = createNodeFileIo();
  const protectedPaths = opts?.protectedPaths ?? instanceCredentialPaths(getOpenRigHome(), { dbPath: null, transcriptsRoots: [], legacyRiggedHome: getLegacyRiggedHome() });
  const resolveHomeDirByPid = homeResolverOf(processTable);
  const seatInventory = inventoryOver(db);
  // pocg.9.20: the archived-rig reconciler and the edge service, built here as startup.ts builds them.
  const rigEdges = new RigEdgeService({ rigRepo, eventBus, rigRecords: new SqliteRigRecords(db, composedRigRepo) });
  const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
  const persistence = seatPersistence(db, composedRigRepo);
  const testAppDeps = {
    ...persistence,
    daemonStartedAt: new Date(Date.now() - process.uptime() * 1000),
    seatLifecycleStore: persistence.seatLifecycleStoreFor({ rigRepo, sessionRecords, eventBus, seatWriter }),
    seatInventory,
    attentionBoard: new SqliteAttentionBoard(db),
    seatWriter,
    hostEnvironment,
    fileIo,
    protectedPaths,
    sessionRecords,
    launchGenerations,
    ...(opts?.seatCredentials ? { seatCredentials: opts.seatCredentials } : {}),
    ...(opts?.pendingRenewals ? { pendingRenewals: opts.pendingRenewals } : {}),
    ...(opts?.pendingRenewalRunner ? { pendingRenewalRunner: opts.pendingRenewalRunner } : {}),
    ...(opts?.seatCredentialEnforce ? { seatCredentialEnforce: opts.seatCredentialEnforce } : {}),
    queueRepo, // workspaces-8en0: the queue routes read it from the context (server.ts), so a test app can drive them
    listProcesses, resolveHomeDirByPid,
    generationCensus: new ProcessCensus({ freshnessMs: 0, list: censusListerOf(processTable), clock: nodeMonotonicClock }),
    generationThreadIds: new CodexThreadIdResolver({ host: hostEnvironment, resolveHomeDirByPid, logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock }),
    authProbe: testAuthProbe,
    telemetryHistory: (queue?: QueueTransitionTelemetry) => new SqliteTelemetryHistoryFacts(db, queue),
    telemetryUsage: { usageSamples: () => new SqliteUsageSamples(db), piUsage },
    rigRepo, composedRigRepo, sessionRegistry, eventBus, rigRecords: new SqliteRigRecords(db, composedRigRepo), nodeLauncher, startupOrchestrator, tmuxAdapter: tmux,
    snapshotCapture, snapshotRepo, restoreOrchestrator: composedRestore,
    archivedRigReconciler, rigEdges,
    rigSpecExporter: composedRigSpecExporter, rigSpecPreflight: composedRigSpecPreflight, rigInstantiator,
    packageRepo, installRepo, installEngine, packageInstallService,
    bootstrapOrchestrator, bootstrapRepo, bundleIo,
    discoveryRepo, sessionReconciler, rigExpansionService,
    rigLifecycleService,
    simulatorLifecycle: opts?.simulatorLifecycle,
    psProjectionService: new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) }),
    upRouter,
    teardownOrchestrator: new RigTeardownOrchestrator({ platform: process.platform, storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), sessionRecords, tmuxAdapter: tmux, snapshotCapture, eventBus, simulatorLifecycle: opts?.simulatorLifecycle }),
    podInstantiator,
    podBundleSourceResolver,
    contextUsageStore,
    healthProjection,
    codeModeExecStore,
    ...(opts?.appDeps?.codexNativeExecReader ? { codexNativeExecReader: opts.appDeps.codexNativeExecReader } : {}),
    whoamiService,
    missionControlDestinations: new SqliteMissionControlDestinations(db),
    savedStartupContexts: new SqliteSavedStartupContexts(db),
    agentActivityStore,
    seatAttentionReconciler,
    seatStructuralActivityService: opts?.seatStructuralActivityService,
    activityHookToken: opts?.activityHookToken,
    seatLookup, piUsage,
    eventLoopMonitor: opts?.eventLoopMonitor,
    routeTimingRecorder: opts?.routeTimingRecorder,
    ...(opts?.bindPlan ? { bindPlan: opts.bindPlan } : {}),
    ...(opts?.bindStatus ? { bindStatus: opts.bindStatus } : {}),
    // Hermeticity (hotfix qitem-20260822230440-da0d2ad6 FIX 2): default to a
    // null observer — leaving this undefined makes createApp construct the
    // PRODUCTION PermissionDriftObserver, whose constructor warms the claude
    // permission-mode cache via execFile("claude","--help") (162 real launches
    // across the suite). Tests for the observer itself construct it directly
    // and pass it here explicitly.
    permissionDriftObserver: opts?.permissionDriftObserver ?? { diagnose: () => null },
    // Caller-supplied adapters always reach route handlers; the always-ready
    // instantiator stubs only when explicitly wired, since they would make
    // restore routes report resumes.
    runtimeAdapters: opts?.wireRuntimeAdapters ? adapters : opts?.adapters as Record<string, RuntimeAdapter> | undefined,
    ...(opts?.seatLeases ? { seatLeases: opts.seatLeases } : {}),
    // workspaces-gy8r: the add_member gate with no tracker configured (a well-formed task is enough), as a daemon without seat_tasks.command.
    seatAdmission,
    ...opts?.appDeps,
  };
  // withWebSocket: the production createAppWithWebSocket path, returning its listenerOptions (workspaces-o9o.125).
  const appDepsTyped = stubOf<Parameters<typeof createApp>[0]>(testAppDeps);
  const built: { app: ReturnType<typeof createApp>; listenerOptions?: () => import("../../src/adapters/node-websocket.js").NodeListenerOptions } = opts?.withWebSocket
    ? createAppWithWebSocket(appDepsTyped)
    : { app: createApp(appDepsTyped) };
  const app = built.app;
  return {
    appDependencies: testAppDeps,
    composedRigRepo,
    seatLookup, piUsage, queueRepo,
    seatHandoverPersistence: testAppDeps.seatHandoverPersistence,
    seatLifecycleStore: testAppDeps.seatLifecycleStore,
    seatLifecycleStoreFor: persistence.seatLifecycleStoreFor,
    app, listenerOptions: built.listenerOptions, hostEnvironment, fileIo, protectedPaths, listProcesses, resolveHomeDirByPid, generationCensus: testAppDeps.generationCensus, generationThreadIds: testAppDeps.generationThreadIds, authProbe: testAuthProbe, rigRepo, sessionRegistry, sessionRecords, launchGenerations, eventBus, nodeLauncher, snapshotRepo,
    snapshotCapture, checkpointStore, restoreOrchestrator, composedRestore,
    archivedRigReconciler, rigEdges,
    rigSpecExporter, rigSpecPreflight, composedRigSpecExporter, composedRigSpecPreflight, rigInstantiator,
    packageRepo, installRepo, installEngine, installVerifier, packageInstallService,
    bootstrapOrchestrator, bootstrapRepo,
    discoveryRepo, sessionReconciler, rigExpansionService,
    rigLifecycleService,
    seatInventory,
    attentionBoard: testAppDeps.attentionBoard,
    seatWriter: testAppDeps.seatWriter,
    psProjectionService: new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: seatInventory }),
    upRouter,
    teardownOrchestrator: new RigTeardownOrchestrator({ platform: process.platform, storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), sessionRecords, tmuxAdapter: tmux, snapshotCapture, eventBus, simulatorLifecycle: opts?.simulatorLifecycle }),
    podInstantiator, podBundleSourceResolver, db, tmuxAdapter: tmux, bundleIo,
    agentActivityStore,
    startupOrchestrator,
  };
}

// User Settings v0 — daemon-side settings store.
//
// The CLI's @openrig/cli ConfigStore is the canonical write surface
// (operator + agent edit via `rig config`). The daemon needs read+write
// access too — for the UI's System drawer Settings panel + the daemon
// HTTP route at /api/config. Rather than depend on the CLI package
// (which would require workspace exports + a dist build), this module
// duplicates the small, stable resolution + write logic. The constants
// (VALID_KEYS, ENV_MAP, KEY_TO_PATH) are kept in lockstep with
// cli/src/config-store.ts via cross-package tests.
//
// Storage: same single source of truth at ~/.openrig/config.json.
// Resolution: same env > file > default precedence. Decoded helpers
// (parseNamedPairs / resolveAllowlist / resolveProgressScanRoots /
// resolveWorkspacePaths) project the raw strings into structured data
// the daemon's UEP routes + Slice Story View consume.

import * as path from "node:path";
import type { DiagnosticSink } from "../diagnostic-sink.js";
import { parseAllowedCommandsConfig } from "../workflow/ports.js";
import type { HostEnvVars } from "../host-environment.js";
import type { SettingsFile } from "./settings-file.js";
import { DEFAULT_DB_FILE, TRANSCRIPTS_FOLDER } from "../instance-privacy.js";
import { MIN_USAGE_SAMPLES_RETENTION_DAYS } from "../retention/ports.js";
import { parseSeatTasksCommand } from "../seat-tasks/ports.js";
import { parseAgyPreToolUseGuardCommand } from "../provider/ports.js";
import { EDG_WALL_CEILING_MS, EdgWallPolicy } from "../edg/ports.js";

// The instance home the path defaults derive from (OPENRIG_HOME, else ~/.openrig) is resolved by the config.json adapter
// (adapters/node-settings-file.ts, workspaces-6ul) and handed to the store; the domain reads no environment for it.
// OPR.0.5.3.6 D1/D2 — the topology tree's derived default (<home>/topology). The instance altitude is the TOP of this root:
// <root>/<CHAIN>.md, then <root>/rigs/<rig>/<CHAIN>.md, then <root>/rigs/<rig>/seats/<seat>/<CHAIN>.md.
// OPR.0.5.9.5 Wave B — <home>/context is the canonical addressable context library.

export const SETTINGS_VALID_KEYS = [
  "daemon.port",
  "daemon.host",
  // workspaces-bh7w0: record what held the main thread of the daemon when it was blocked (default off; read at daemon start).
  "daemon.record_blocks",
  // OPR.0.4.6.MH1 FR-1 — the persisted host-selection pointer, ONE
  // static key, lockstep with cli/src/config-store.ts VALID_KEYS (the
  // twins parity test pins both). Default "local" (unset ≡ local host).
  // Value registry-validation lives at the `rig host select` verb.
  "host.selected",
  // OPR.0.4.6.MH1 FR-4 — the own-host display name (arch Ruling 1: home =
  // the settings twins, never hosts.yaml). Default "localhost".
  "host.name",
  // OPR.0.4.6.WF5 FR-2 — the host-level maturity-dial default (arch config
  // ruling: the MH-1 dynamic-key pattern class). "orchestrator" |
  // "human_only"; unset ≡ the orchestrator-first engine default. Consumed
  // at exception-item creation only — dial flips are never retroactive.
  "workflow.exception_routing",
  "db.path",
  "transcripts.enabled",
  "transcripts.path",
  // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
  // SC-29 EXCEPTION #4 allowlist sub-piece (lockstep with
  // cli/src/config-store.ts).
  "transcripts.lines",
  "transcripts.poll_interval_seconds",
  "workspace.root",
  "workspace.slices_root",
  "workspace.steering_path",
  "workspace.specs_root",
  "workspace.projects_root",
  "workspace.catalog_path",
  // OPR.0.5.3.6 D1 — the TOPOLOGY tree root (instance altitude at its top,
  // rigs/<rig>/seats/<seat> beneath). Derived default $OPENRIG_HOME/topology;
  // keying to the home makes the ~/.openrig-vs-$OPENRIG_HOME split a
  // non-question (a box with two homes is two instances, each with its own
  // topology tree). Legacy shared-docs/rigs stays readable as a fallback WITH
  // a named advisory — HostEnvironment.sharedDocsRigsRoot is the one home
  // for that literal, so walkers carry none. Lockstep with the CLI
  // config-store twin (each side's parity test pins its own list).
  "topology.root",
  // OPR.0.5.9.5 Wave B — canonical context library; old key is refused.
  "context.root",
  "context.system_world",
  "skills.root",
  "onboarding.default_pack.enabled",
  "launch.non_interruptive",
  "health.context_pressure.warning_percent",
  "health.context_pressure.critical_percent",
  "health.conversation_size.large_bytes",
  "files.allowlist",
  "progress.scan_roots",
  "ui.preview.refresh_interval_seconds",
  "ui.preview.max_pins",
  "ui.preview.default_lines",
  "ui.timezone",
  // The web UI and its terminal WebSocket are off unless this is true (read at daemon start).
  "ui.enabled",
  // OPR.0.4.0.1 — global cap on simultaneously-live terminals (default 2).
  "ui.terminal.max_live_terminals",
  "recovery.auto_drive_provider_prompts",
  "recovery.provider_auth_env_allowlist",
  "identity.seat_credential.enforce",
  // OF-182: tell a seat whose conversation a restore resumed that it was restarted and its background work killed (default on).
  "recovery.post_restart_prompt",
  // Native comms step 3: deliver messages to Claude seats through the seat's inbox socket (default on since S2).
  "transport.native_claude",
  // Seat Messaging: the pump that resends to a gated seat until its gate records the id (default on; a seat with no gate is unchanged).
  "transport.message_pump",
  // workspaces-hfdb.3: launch each Codex seat on its own app-server socket, under hc (default off: paste, unchanged).
  "transport.codex_socket",
  // V1 attempt-3 Phase 4 - Advisor / Operator rail icon V1 placeholders
  // per universal-shell.md L82–L84. SC-29 EXCEPTION declared in
  // dispatch ACK §4: allowlist-only edit; no migrations / new
  // endpoints / event types.
  "agents.advisor_session",
  "agents.operator_session",
  // Explicit operator override; unset means discover the registered human.
  "workspace.operator_seat_name",
  // V1 attempt-3 Phase 5 P5-3 — For You feed subscription toggles per
  // for-you-feed.md L144–L151. SC-29 EXCEPTION declared in Phase 5
  // dispatch ACK §5 (DRIFT P5-D2; same scope as Phase 4: allowlist-only;
  // no migrations / new endpoints / event types). action_required is
  // forced ON in the UI (cannot be toggled per L145); the key exists
  // for future operator override but is not surfaced as a toggle in V1.
  "feed.subscriptions.action_required",
  "feed.subscriptions.approvals",
  "feed.subscriptions.shipped",
  "feed.subscriptions.progress",
  "feed.subscriptions.audit_log",
  // plugin-primitive Phase 3a slice 3.5 — Codex feature flag.
  // When true (default), daemon ensures `codex_hooks = true` in
  // ~/.codex/config.toml on launch so plugin-shipped hooks fire on
  // Codex runtime. When false, operator is managing Codex config
  // independently — daemon does NOT mutate.
  "runtime.codex.hooks_enabled",
  // workspaces-x0hp3: operator-configured PreToolUse guard argv (JSON string array,
  // first element an absolute executable path) injected into every agy seat's generated
  // `.agents/hooks.json` as a fail-closed `run_command` hook. Default "" = off.
  "runtime.agy.pre_tool_use_guard",
  "runtime.readiness_timeout_seconds",
  // Slice 27 — Claude auto-compaction policy. SC-29 EXCEPTION #10:
  // 7 keys (lockstep with cli/src/config-store.ts VALID_KEYS).
  // Opt-in default-off; daemon ContextMonitor reads `enabled` +
  // `threshold_percent` to decide when to send pre-compact prep +
  // /compact. The daemon wraps `pre_compact_instruction` with usage
  // variables, passes `compact_instruction` as slash-command args for
  // the actual compaction phase, uses `message_inline` +
  // `message_file_path` for post-compaction restore guidance, then
  // wraps `post_restore_audit_instruction` as the read-depth nudge.
  "policies.claude_compaction.enabled",
  "policies.claude_compaction.threshold_percent",
  "policies.claude_compaction.pre_compact_instruction",
  "policies.claude_compaction.compact_instruction",
  "policies.claude_compaction.message_inline",
  "policies.claude_compaction.message_file_path",
  "policies.claude_compaction.post_restore_audit_instruction",
  "policies.idle_gate_qitem.scan_interval_seconds",
  "policies.idle_gate_qitem.active_wake_interval_seconds",
  // B6 founder ruling — idle-gate auto-registration is NOT default-on. "off"
  // (default) registers no new jobs; "all" restores fleet-wide registration.
  // opt_in_sessions is a comma-separated list of canonical session names that
  // get a job while the mode is off. Existing registered jobs always survive
  // and keep being maintained regardless of either key.
  "policies.idle_gate_qitem.auto_register",
  "policies.idle_gate_qitem.opt_in_sessions",
  // EDG Phase 3 (workspaces-q0ygw.3.2, Jim Decision 3): two operator-owned keys outside seat-writable worktrees.
  "policies.edg.guarded_exec_enabled",
  "policies.edg.allowed_commands",
  // workspaces-vqugr (CoS ruling A): the PreToolUse guard argv (same form as runtime.agy.pre_tool_use_guard) every rig graph and
  // guarded_exec step is put to, beside the rig-body guard. Default "" = off; set but not runnable refuses every step.
  "policies.edg.pre_tool_use_guard",
  // workspaces-egtav: the host's EDG wall ceiling in ms, the bound on every rig graph's max_wall_ms. Default 1800000; refused under it or
  // over the absolute cap 14400000 (4 h). Per host only.
  "policies.edg.max_wall_ceiling_ms",
  "snapshots.periodic.enabled",
  "snapshots.periodic.interval_seconds",
  "snapshots.periodic.retention_keep",
  // OPR.0.4.6.02 S1 — the inner-tmux status-bar default applied to a
  // session at LAUNCH. ONE static boolean key (default off), lockstep
  // with cli/src/config-store.ts VALID_KEYS (the parity test pins both
  // twins). Consumed by NodeLauncher at session-create only; a flip is
  // future-launches-only and never retroactive (BR-1 never-retro).
  "terminal.status_bar",
  // Slice 15 (OPR.0.7.0.15) — compact command-output defaults; CLI-read, twin of the CLI key.
  "output.compact",
  "output.whoami_peers",
  // Slice 01 (OPR.0.7.0.1) — Codex and Claude usage windows in the provider view; daemon-read, twin of the CLI key.
  "provider.usage_windows",
  "usage.pi_cost_facts",
  "usage.pi_openrouter_charge",
  // OPR.0.4.6.FS-1 W2 — queue-retention maintenance knobs (arch D3; closed-set,
  // arch-safe defaults BAKED in getDefaultValue, bounded validation in
  // KEY_CONSTRAINTS). CLI-settable twin: lockstep with cli/src/config-store.ts
  // VALID_KEYS (each side's exact-equality parity test pins its own list). A
  // flip is read at the next daily maintenance tick — never retroactive to an
  // in-flight sweep.
  // OF-208 — erase a seat's SHUT DOWN simulator above this many GB; default 20, 0 off. Lockstep with the CLI twin.
  "simulators.size_cap_gb",
  // OF-222 — comma-separated absolute directories whose entries claim simulators; lockstep with the CLI twin.
  "simulators.claim_dirs",
  "retention.enabled",
  "retention.transitions_days",
  "retention.watchdog_days",
  "retention.usage_samples_days",
  "retention.watchdog_keep_per_job",
  "retention.batch_size",
  // S04 (OPR.0.5.5.4) — pickup-receipt stall threshold; net-new key, OPENRIG_* only,
  // CLI-settable twin lockstep with cli/src/config-store.ts VALID_KEYS. Fresh-read per
  // derivation (a flip applies to the next projection read; never retroactive).
  "queue.pickup_stall_threshold_minutes",
  // S02 (OPR.0.5.5.2) — standing stuck sweep: cadence + the A1 unclaimed-obligation age.
  // Same lockstep contract as the pickup key.
  "queue.stuck_sweep_interval_seconds",
  "queue.stuck_sweep_unclaimed_age_minutes",
  // workspaces-ja6y — the idle-seat alert: minutes (0 = off) and the logical-id prefixes of the seats to watch. Same lockstep contract.
  "idle_alert.minutes",
  "idle_alert.seats",
  // workspaces-gy8r — the command that reports a seat's open tasks from an external tracker: a JSON argv, first element an absolute path; "" = off
  // (the queue alone then represents a seat). Same lockstep contract.
  "seat_tasks.command",
  // workspaces-gy8r PR-C — prompt the rig's CoS once a live seat has had no open task this many minutes (0 = off, the default). Same lockstep contract.
  "seat_tasks.prompt_minutes",
  // S01 (OPR.0.5.5.1) — wake-or-escalate ladder: retry cadence + cap, the F1
  // unconfirmed-confirmation window, and the F2 post-swap grace. Same lockstep contract.
  "queue.wake_retry_interval_seconds",
  "queue.wake_retry_cap",
  "queue.wake_unconfirmed_window_minutes",
  "queue.wake_swap_grace_seconds",
  // #811 — whether the operator rung posts agent-to-agent escalations to a person.
  // Under explicit-only, an ask that needs a person must be addressed to the person;
  // without a human registry, explicit-only posts everything, as always does.
  "queue.wake_human_rung",
  // OF-279 — the host's operator Pi login folder (holds the operator's auth.json and models.json). Unset (the default "")
  // links nothing. When set, every Pi seat's runner links <seat agent dir>/auth.json to <this>/auth.json at each launch.
  // The login is then SHARED with the operator's own Pi and every other linked seat (see docs/reference/pi-operator-login.md).
  // Twin of the other side.
  "pi.operator_login_dir",
] as const;

export type SettingsValidKey = typeof SETTINGS_VALID_KEYS[number];

export const ENV_MAP: Record<SettingsValidKey, { primary: string; legacy?: string }> = {
  // Only the original runtime keys keep RIGGED_* aliases for upgrade
  // compatibility. New typed keys use OPENRIG_* only.
  "daemon.port": { primary: "OPENRIG_PORT", legacy: "RIGGED_PORT" },
  "daemon.host": { primary: "OPENRIG_HOST", legacy: "RIGGED_HOST" },
  "daemon.record_blocks": { primary: "OPENRIG_DAEMON_RECORD_BLOCKS" },
  "db.path": { primary: "OPENRIG_DB", legacy: "RIGGED_DB" },
  "transcripts.enabled": { primary: "OPENRIG_TRANSCRIPTS_ENABLED", legacy: "RIGGED_TRANSCRIPTS_ENABLED" },
  "transcripts.path": { primary: "OPENRIG_TRANSCRIPTS_PATH", legacy: "RIGGED_TRANSCRIPTS_PATH" },
  "transcripts.lines": { primary: "OPENRIG_TRANSCRIPTS_LINES" },
  "transcripts.poll_interval_seconds": { primary: "OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS" },
  "workspace.root": { primary: "OPENRIG_WORKSPACE_ROOT" },
  "workspace.slices_root": { primary: "OPENRIG_WORKSPACE_SLICES_ROOT" },
  "workspace.steering_path": { primary: "OPENRIG_WORKSPACE_STEERING_PATH" },
  "workspace.specs_root": { primary: "OPENRIG_WORKSPACE_SPECS_ROOT" },
  "workspace.projects_root": { primary: "OPENRIG_WORKSPACE_PROJECTS_ROOT" },
  "workspace.catalog_path": { primary: "OPENRIG_WORKSPACE_CATALOG_PATH" },
  "topology.root": { primary: "OPENRIG_TOPOLOGY_ROOT" },
  "context.root": { primary: "OPENRIG_CONTEXT_ROOT" },
  "context.system_world": { primary: "OPENRIG_CONTEXT_SYSTEM_WORLD" },
  "skills.root": { primary: "OPENRIG_SKILLS_ROOT" },
  "onboarding.default_pack.enabled": { primary: "OPENRIG_ONBOARDING_DEFAULT_PACK_ENABLED" },
  "launch.non_interruptive": { primary: "OPENRIG_LAUNCH_NON_INTERRUPTIVE" },
  "health.context_pressure.warning_percent": { primary: "OPENRIG_HEALTH_CONTEXT_PRESSURE_WARNING_PERCENT" },
  "health.context_pressure.critical_percent": { primary: "OPENRIG_HEALTH_CONTEXT_PRESSURE_CRITICAL_PERCENT" },
  "health.conversation_size.large_bytes": { primary: "OPENRIG_HEALTH_CONVERSATION_SIZE_LARGE_BYTES" },
  "files.allowlist": { primary: "OPENRIG_FILES_ALLOWLIST" },
  "progress.scan_roots": { primary: "OPENRIG_PROGRESS_SCAN_ROOTS" },
  "ui.preview.refresh_interval_seconds": { primary: "OPENRIG_UI_PREVIEW_REFRESH_INTERVAL_SECONDS" },
  "ui.preview.max_pins": { primary: "OPENRIG_UI_PREVIEW_MAX_PINS" },
  "ui.timezone": { primary: "OPENRIG_UI_TIMEZONE" },
  "ui.enabled": { primary: "OPENRIG_UI_ENABLED" },
  "ui.preview.default_lines": { primary: "OPENRIG_UI_PREVIEW_DEFAULT_LINES" },
  "ui.terminal.max_live_terminals": { primary: "OPENRIG_UI_TERMINAL_MAX_LIVE_TERMINALS" },
  "recovery.auto_drive_provider_prompts": { primary: "OPENRIG_RECOVERY_AUTO_DRIVE_PROVIDER_PROMPTS" },
  "recovery.provider_auth_env_allowlist": { primary: "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST" },
  "identity.seat_credential.enforce": { primary: "OPENRIG_IDENTITY_SEAT_CREDENTIAL_ENFORCE" },
  "recovery.post_restart_prompt": { primary: "OPENRIG_RECOVERY_POST_RESTART_PROMPT" },
  "transport.native_claude": { primary: "OPENRIG_TRANSPORT_NATIVE_CLAUDE" },
  "transport.message_pump": { primary: "OPENRIG_TRANSPORT_MESSAGE_PUMP" },
  "transport.codex_socket": { primary: "OPENRIG_TRANSPORT_CODEX_SOCKET" },
  "agents.advisor_session": { primary: "OPENRIG_AGENTS_ADVISOR_SESSION" },
  "host.selected": { primary: "OPENRIG_HOST_SELECTED" },
  "host.name": { primary: "OPENRIG_HOST_NAME" },
  // OPR.0.4.6.WF5 FR-2 — new key, OPENRIG_* only.
  "workflow.exception_routing": { primary: "OPENRIG_WORKFLOW_EXCEPTION_ROUTING" },
  "agents.operator_session": { primary: "OPENRIG_AGENTS_OPERATOR_SESSION" },
  "workspace.operator_seat_name": { primary: "OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME" },
  "feed.subscriptions.action_required": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_ACTION_REQUIRED" },
  "feed.subscriptions.approvals": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_APPROVALS" },
  "feed.subscriptions.shipped": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_SHIPPED" },
  "feed.subscriptions.progress": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_PROGRESS" },
  "feed.subscriptions.audit_log": { primary: "OPENRIG_FEED_SUBSCRIPTIONS_AUDIT_LOG" },
  // plugin-primitive Phase 3a slice 3.5 — net-new key post-rename;
  // OPENRIG_X primary only per the post-rename 5-key boundary doctrine
  // (no RIGGED_X legacy on net-new keys).
  "runtime.codex.hooks_enabled": { primary: "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED" },
  "runtime.agy.pre_tool_use_guard": { primary: "OPENRIG_RUNTIME_AGY_PRE_TOOL_USE_GUARD" },
  "runtime.readiness_timeout_seconds": { primary: "OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS" },
  // Slice 27 — Claude auto-compaction policy. Net-new keys; OPENRIG_X
  // primary only.
  "policies.claude_compaction.enabled": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED" },
  "policies.claude_compaction.threshold_percent": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT" },
  "policies.claude_compaction.pre_compact_instruction": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION" },
  "policies.claude_compaction.compact_instruction": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_COMPACT_INSTRUCTION" },
  "policies.claude_compaction.message_inline": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_INLINE" },
  "policies.claude_compaction.message_file_path": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_FILE_PATH" },
  "policies.claude_compaction.post_restore_audit_instruction": { primary: "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION" },
  "policies.idle_gate_qitem.scan_interval_seconds": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_SCAN_INTERVAL_SECONDS" },
  "policies.idle_gate_qitem.active_wake_interval_seconds": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_ACTIVE_WAKE_INTERVAL_SECONDS" },
  "policies.idle_gate_qitem.auto_register": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_AUTO_REGISTER" },
  "policies.idle_gate_qitem.opt_in_sessions": { primary: "OPENRIG_POLICIES_IDLE_GATE_QITEM_OPT_IN_SESSIONS" },
  "policies.edg.guarded_exec_enabled": { primary: "OPENRIG_POLICIES_EDG_GUARDED_EXEC_ENABLED" },
  "policies.edg.allowed_commands": { primary: "OPENRIG_POLICIES_EDG_ALLOWED_COMMANDS" },
  "policies.edg.pre_tool_use_guard": { primary: "OPENRIG_POLICIES_EDG_PRE_TOOL_USE_GUARD" },
  "policies.edg.max_wall_ceiling_ms": { primary: "OPENRIG_POLICIES_EDG_MAX_WALL_CEILING_MS" },
  "snapshots.periodic.enabled": { primary: "OPENRIG_SNAPSHOTS_PERIODIC_ENABLED" },
  "snapshots.periodic.interval_seconds": { primary: "OPENRIG_SNAPSHOTS_PERIODIC_INTERVAL_SECONDS" },
  "snapshots.periodic.retention_keep": { primary: "OPENRIG_SNAPSHOTS_PERIODIC_RETENTION_KEEP" },
  // OPR.0.4.6.02 S1 — net-new key; OPENRIG_* primary only (no RIGGED_* legacy).
  "terminal.status_bar": { primary: "OPENRIG_TERMINAL_STATUS_BAR" },
  "output.compact": { primary: "OPENRIG_OUTPUT_COMPACT" },
  "output.whoami_peers": { primary: "OPENRIG_OUTPUT_WHOAMI_PEERS" },
  "provider.usage_windows": { primary: "OPENRIG_PROVIDER_USAGE_WINDOWS" },
  "usage.pi_cost_facts": { primary: "OPENRIG_USAGE_PI_COST_FACTS" },
  "usage.pi_openrouter_charge": { primary: "OPENRIG_USAGE_PI_OPENROUTER_CHARGE" },
  // OPR.0.4.6.FS-1 W2 — retention knobs; net-new keys, OPENRIG_* primary only.
  "retention.enabled": { primary: "OPENRIG_RETENTION_ENABLED" },
  "retention.transitions_days": { primary: "OPENRIG_RETENTION_TRANSITIONS_DAYS" },
  "retention.watchdog_days": { primary: "OPENRIG_RETENTION_WATCHDOG_DAYS" },
  "retention.usage_samples_days": { primary: "OPENRIG_RETENTION_USAGE_SAMPLES_DAYS" },
  "simulators.size_cap_gb": { primary: "OPENRIG_SIMULATORS_SIZE_CAP_GB" },
  "simulators.claim_dirs": { primary: "OPENRIG_SIMULATORS_CLAIM_DIRS" },
  "retention.watchdog_keep_per_job": { primary: "OPENRIG_RETENTION_WATCHDOG_KEEP_PER_JOB" },
  "retention.batch_size": { primary: "OPENRIG_RETENTION_BATCH_SIZE" },
  // S04 — net-new key; OPENRIG_* primary only.
  "queue.pickup_stall_threshold_minutes": { primary: "OPENRIG_QUEUE_PICKUP_STALL_THRESHOLD_MINUTES" },
  "queue.stuck_sweep_interval_seconds": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_INTERVAL_SECONDS" },
  "queue.stuck_sweep_unclaimed_age_minutes": { primary: "OPENRIG_QUEUE_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES" },
  "idle_alert.minutes": { primary: "OPENRIG_IDLE_ALERT_MINUTES" },
  "idle_alert.seats": { primary: "OPENRIG_IDLE_ALERT_SEATS" },
  "seat_tasks.command": { primary: "OPENRIG_SEAT_TASKS_COMMAND" },
  "seat_tasks.prompt_minutes": { primary: "OPENRIG_SEAT_TASKS_PROMPT_MINUTES" },
  "queue.wake_retry_interval_seconds": { primary: "OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS" },
  "queue.wake_retry_cap": { primary: "OPENRIG_QUEUE_WAKE_RETRY_CAP" },
  "queue.wake_unconfirmed_window_minutes": { primary: "OPENRIG_QUEUE_WAKE_UNCONFIRMED_WINDOW_MINUTES" },
  "queue.wake_human_rung": { primary: "OPENRIG_QUEUE_WAKE_HUMAN_RUNG" },
  "pi.operator_login_dir": { primary: "OPENRIG_PI_OPERATOR_LOGIN_DIR" },
  "queue.wake_swap_grace_seconds": { primary: "OPENRIG_QUEUE_WAKE_SWAP_GRACE_SECONDS" },
};

/** Older env names a key still honours, after its primary and legacy names, in this order (43k2.62). `workspace.slices_root` was
 *  OPENRIG_SLICES_ROOT (RIGGED_SLICES_ROOT before that) until it became a typed setting. */
const RETIRED_ENV_NAMES: Partial<Record<SettingsValidKey, readonly string[]>> = {
  "workspace.slices_root": ["OPENRIG_SLICES_ROOT", "RIGGED_SLICES_ROOT"],
};

/** Every env name that sets a key, highest precedence first: its primary, its legacy name, then its retired names. */
export function settingEnvNames(key: SettingsValidKey): readonly string[] {
  const { primary, legacy } = ENV_MAP[key];
  return [primary, ...(legacy === undefined ? [] : [legacy]), ...(RETIRED_ENV_NAMES[key] ?? [])];
}

export const KEY_TO_PATH: Record<SettingsValidKey, string[]> = {
  "daemon.port": ["daemon", "port"],
  "daemon.host": ["daemon", "host"],
  "daemon.record_blocks": ["daemon", "recordBlocks"],
  "db.path": ["db", "path"],
  "transcripts.enabled": ["transcripts", "enabled"],
  "transcripts.path": ["transcripts", "path"],
  "transcripts.lines": ["transcripts", "lines"],
  "transcripts.poll_interval_seconds": ["transcripts", "pollIntervalSeconds"],
  "workspace.root": ["workspace", "root"],
  "workspace.slices_root": ["workspace", "slicesRoot"],
  "workspace.steering_path": ["workspace", "steeringPath"],
  "workspace.specs_root": ["workspace", "specsRoot"],
  "workspace.projects_root": ["workspace", "projectsRoot"],
  "workspace.catalog_path": ["workspace", "catalogPath"],
  "topology.root": ["topology", "root"],
  "context.root": ["context", "root"],
  "context.system_world": ["context", "systemWorld"],
  "skills.root": ["skills", "root"],
  "onboarding.default_pack.enabled": ["onboarding", "defaultPack", "enabled"],
  "launch.non_interruptive": ["launch", "nonInterruptive"],
  "health.context_pressure.warning_percent": ["health", "contextPressure", "warningPercent"],
  "health.context_pressure.critical_percent": ["health", "contextPressure", "criticalPercent"],
  "health.conversation_size.large_bytes": ["health", "conversationSize", "largeBytes"],
  "files.allowlist": ["files", "allowlist"],
  "progress.scan_roots": ["progress", "scanRoots"],
  "ui.preview.refresh_interval_seconds": ["ui", "preview", "refreshIntervalSeconds"],
  "ui.preview.max_pins": ["ui", "preview", "maxPins"],
  "ui.timezone": ["ui", "timezone"],
  "ui.enabled": ["ui", "enabled"],
  "ui.preview.default_lines": ["ui", "preview", "defaultLines"],
  "ui.terminal.max_live_terminals": ["ui", "terminal", "maxLiveTerminals"],
  "recovery.auto_drive_provider_prompts": ["recovery", "autoDriveProviderPrompts"],
  "recovery.provider_auth_env_allowlist": ["recovery", "providerAuthEnvAllowlist"],
  "identity.seat_credential.enforce": ["identity", "seatCredential", "enforce"],
  "recovery.post_restart_prompt": ["recovery", "postRestartPrompt"],
  "transport.native_claude": ["transport", "nativeClaude"],
  "transport.message_pump": ["transport", "messagePump"],
  "transport.codex_socket": ["transport", "codexSocket"],
  "agents.advisor_session": ["agents", "advisorSession"],
  "host.selected": ["host", "selected"],
  "host.name": ["host", "name"],
  "workflow.exception_routing": ["workflow", "exceptionRouting"],
  "agents.operator_session": ["agents", "operatorSession"],
  "workspace.operator_seat_name": ["workspace", "operatorSeatName"],
  "feed.subscriptions.action_required": ["feed", "subscriptions", "actionRequired"],
  "feed.subscriptions.approvals": ["feed", "subscriptions", "approvals"],
  "feed.subscriptions.shipped": ["feed", "subscriptions", "shipped"],
  "feed.subscriptions.progress": ["feed", "subscriptions", "progress"],
  "feed.subscriptions.audit_log": ["feed", "subscriptions", "auditLog"],
  "runtime.codex.hooks_enabled": ["runtime", "codex", "hooksEnabled"],
  "runtime.agy.pre_tool_use_guard": ["runtime", "agy", "preToolUseGuard"],
  "runtime.readiness_timeout_seconds": ["runtime", "readinessTimeoutSeconds"],
  "policies.claude_compaction.enabled": ["policies", "claudeCompaction", "enabled"],
  "policies.claude_compaction.threshold_percent": ["policies", "claudeCompaction", "thresholdPercent"],
  "policies.claude_compaction.pre_compact_instruction": ["policies", "claudeCompaction", "preCompactInstruction"],
  "policies.claude_compaction.compact_instruction": ["policies", "claudeCompaction", "compactInstruction"],
  "policies.claude_compaction.message_inline": ["policies", "claudeCompaction", "messageInline"],
  "policies.claude_compaction.message_file_path": ["policies", "claudeCompaction", "messageFilePath"],
  "policies.claude_compaction.post_restore_audit_instruction": ["policies", "claudeCompaction", "postRestoreAuditInstruction"],
  "policies.idle_gate_qitem.scan_interval_seconds": ["policies", "idleGateQitem", "scanIntervalSeconds"],
  "policies.idle_gate_qitem.active_wake_interval_seconds": ["policies", "idleGateQitem", "activeWakeIntervalSeconds"],
  "policies.idle_gate_qitem.auto_register": ["policies", "idleGateQitem", "autoRegister"],
  "policies.idle_gate_qitem.opt_in_sessions": ["policies", "idleGateQitem", "optInSessions"],
  "policies.edg.guarded_exec_enabled": ["policies", "edg", "guardedExecEnabled"],
  "policies.edg.allowed_commands": ["policies", "edg", "allowedCommands"],
  "policies.edg.pre_tool_use_guard": ["policies", "edg", "preToolUseGuard"],
  "policies.edg.max_wall_ceiling_ms": ["policies", "edg", "maxWallCeilingMs"],
  "snapshots.periodic.enabled": ["snapshots", "periodic", "enabled"],
  "snapshots.periodic.interval_seconds": ["snapshots", "periodic", "intervalSeconds"],
  "snapshots.periodic.retention_keep": ["snapshots", "periodic", "retentionKeep"],
  "terminal.status_bar": ["terminal", "statusBar"],
  "output.compact": ["output", "compact"],
  "output.whoami_peers": ["output", "whoamiPeers"],
  "provider.usage_windows": ["provider", "usageWindows"],
  "usage.pi_cost_facts": ["usage", "piCostFacts"],
  "usage.pi_openrouter_charge": ["usage", "piOpenRouterCharge"],
  "simulators.size_cap_gb": ["simulators", "sizeCapGb"],
  "simulators.claim_dirs": ["simulators", "claimDirs"],
  "retention.enabled": ["retention", "enabled"],
  "retention.transitions_days": ["retention", "transitionsDays"],
  "retention.watchdog_days": ["retention", "watchdogDays"],
  "retention.usage_samples_days": ["retention", "usageSamplesDays"],
  "retention.watchdog_keep_per_job": ["retention", "watchdogKeepPerJob"],
  "retention.batch_size": ["retention", "batchSize"],
  "queue.pickup_stall_threshold_minutes": ["queue", "pickupStallThresholdMinutes"],
  "queue.stuck_sweep_interval_seconds": ["queue", "stuckSweepIntervalSeconds"],
  "queue.stuck_sweep_unclaimed_age_minutes": ["queue", "stuckSweepUnclaimedAgeMinutes"],
  "idle_alert.minutes": ["idleAlert", "minutes"],
  "idle_alert.seats": ["idleAlert", "seats"],
  "seat_tasks.command": ["seatTasks", "command"],
  "seat_tasks.prompt_minutes": ["seatTasks", "promptMinutes"],
  "queue.wake_retry_interval_seconds": ["queue", "wakeRetryIntervalSeconds"],
  "queue.wake_retry_cap": ["queue", "wakeRetryCap"],
  "queue.wake_unconfirmed_window_minutes": ["queue", "wakeUnconfirmedWindowMinutes"],
  "queue.wake_human_rung": ["queue", "wakeHumanRung"],
  "pi.operator_login_dir": ["pi", "operatorLoginDir"],
  "queue.wake_swap_grace_seconds": ["queue", "wakeSwapGraceSeconds"],
};

export type SettingSource = "env" | "file" | "default";

export interface ResolvedSetting {
  value: string | number | boolean;
  source: SettingSource;
  defaultValue: string | number | boolean;
}

export function isSettingsValidKey(key: string): key is SettingsValidKey {
  return (SETTINGS_VALID_KEYS as readonly string[]).includes(key);
}

const REMOVED_CONTEXT_KEY = "context.packs_root";
const REMOVED_CONTEXT_ENV = "OPENRIG_CONTEXT_PACKS_ROOT";

export function removedContextSettingMessage(key: string): string | null {
  return key === REMOVED_CONTEXT_KEY
    ? 'Config key "context.packs_root" was removed; use "context.root".'
    : null;
}

function assertNoRemovedContextSetting(env: HostEnvVars, fileConfig: Record<string, unknown>): void {
  if (env[REMOVED_CONTEXT_ENV]?.trim()) {
    throw new Error(
      "OPENRIG_CONTEXT_PACKS_ROOT was removed; use OPENRIG_CONTEXT_ROOT (config key context.root).",
    );
  }
  if (getNestedValue(fileConfig, ["context", "packsRoot"]) !== undefined) {
    throw new Error(
      'Config file contains removed key "context.packs_root" (context.packsRoot); replace it with "context.root" (context.root).',
    );
  }
}

// ── OPR.0.4.4.15 (guard G15-P1 fold, arch-endorsed) ─────────────────────────
// ONE registered dynamic key CLASS — NOT a general dynamic-key mechanism:
// `feed.subscriptions.<hostId>.enabled` (boolean; the v1 per-host key set is
// CLOSED to {enabled}). The closed-set discipline applies to the store's key
// GRAMMAR: only this pattern is accepted beyond SETTINGS_VALID_KEYS; every
// other unknown key keeps the existing reject-loud behavior byte-for-byte.
// hostId segment: [A-Za-z0-9_-]+ (a dotted host id is inexpressible in
// dotted keys — the write gate rejects it as unknown; readers warn-and-
// ignore); RESERVED segments (the flat toggle tails + 'enabled') never parse
// as host ids, so the flat keys and the dynamic class cannot collide.
// No env-var mapping for the dynamic class in v1 — file/API only.
// Twin: packages/cli/src/config-store.ts carries the same class (parity test
// pins them — the host-registry twin discipline).
const FEED_HOST_KEY_RE = /^feed\.subscriptions\.([A-Za-z0-9_-]+)\.enabled$/;
// Reserved in BOTH spellings: the key-level snake_case toggle tails AND the
// camelCase FILE-level leaf names (KEY_TO_PATH maps audit_log→auditLog etc.),
// so no host id can ever shadow a flat toggle at either layer.
export const FEED_HOST_RESERVED_SEGMENTS: Set<string> = new Set([
  "action_required",
  "actionRequired",
  "approvals",
  "shipped",
  "progress",
  "audit_log",
  "auditLog",
  "enabled",
]);

export function parseFeedHostSubscriptionKey(key: string): { hostId: string } | null {
  const m = FEED_HOST_KEY_RE.exec(key);
  const hostId = m?.[1];
  if (hostId === undefined) return null;
  if (FEED_HOST_RESERVED_SEGMENTS.has(hostId)) return null;
  return { hostId };
}

function coerceFeedHostSubscriptionValue(key: string, raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`Invalid value for ${key}: expected "true" or "false", got "${raw}"`);
}

function readEnv(env: HostEnvVars, key: SettingsValidKey): string | undefined {
  for (const name of settingEnvNames(key)) {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

function getNestedValue(obj: Record<string, unknown>, parts: string[]): unknown {
  let current: unknown = obj;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function setNestedValue(obj: Record<string, unknown>, parts: string[], value: unknown): void {
  const leaf = parts[parts.length - 1];
  if (leaf === undefined) {
    throw new Error("Cannot set nested config value with empty key path");
  }
  let current = obj;
  for (const part of parts.slice(0, -1)) {
    if (!(part in current) || typeof current[part] !== "object" || current[part] === null) {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  current[leaf] = value;
}

/** The default a workspace-derived key takes under a workspace root (`workspace.slices_root` -> `<root>/missions`). */
export function deriveWorkspaceDefault(key: SettingsValidKey, workspaceRoot: string): string {
  switch (key) {
    case "workspace.slices_root":      return path.join(workspaceRoot, "missions");
    case "workspace.steering_path":    return path.join(workspaceRoot, "STEERING.md");
    case "workspace.specs_root":       return path.join(workspaceRoot, "specs");
    case "workspace.projects_root":    return path.join(workspaceRoot, "projects");
    case "workspace.catalog_path":     return path.join(workspaceRoot, "workspace.yaml");
    case "files.allowlist":            return `workspace:${workspaceRoot}`;
    case "progress.scan_roots":        return `workspace:${workspaceRoot}`;
    default: return "";
  }
}

/** The value a workspace-derived key had as its default before the current one (a config file holding it means the default). */
export function deriveLegacyWorkspaceDefault(key: SettingsValidKey, workspaceRoot: string): string | null {
  switch (key) {
    case "workspace.slices_root": return path.join(workspaceRoot, "slices");
    case "workspace.steering_path": return path.join(workspaceRoot, "steering", "STEERING.md");
    default: return null;
  }
}

export const WORKSPACE_DERIVED_KEYS: ReadonlySet<SettingsValidKey> = new Set([
  "workspace.slices_root",
  "workspace.steering_path",
  "workspace.specs_root",
  "workspace.projects_root",
  "workspace.catalog_path",
  "files.allowlist",
  "progress.scan_roots",
]);

const DEFAULT_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"If You Are About To Compact\" protocol. Create or update the mental-model restore map before compaction. If you are in the middle of a tiny atomic step, finish that step first; otherwise this preparation is the next priority.";

const DEFAULT_CLAUDE_COMPACTION_COMPACT_INSTRUCTION = "";

const DEFAULT_CLAUDE_COMPACTION_RESTORE_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"If You Just Compacted\" protocol.";

const DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION =
  "Read the claude-compaction-restore skill and follow its \"Required Read-Depth Audit\" protocol.";

const DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_RELATIVE_PATH = path.join(
  "compaction",
  "post-compact-extra.md",
);

export const DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_CONTENT = `# OpenRig Post-Compact Extra Instructions

No mission-specific extra restore instructions are configured yet.

Add additional file paths, reading lists, or mission-specific restore notes here
when this session needs more context than the canonical claude-compaction-restore
skill provides.
`;

export function defaultClaudeCompactionExtraInstructionFilePath(openrigHome: string): string {
  return path.join(openrigHome, DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_RELATIVE_PATH);
}

/** The keys whose default is a path under the instance home or the workspace root: a reader with no home has no default for them. */
const HOME_DERIVED_KEYS: ReadonlySet<SettingsValidKey> = new Set<SettingsValidKey>([
  "db.path", "transcripts.path", "workspace.root", "topology.root", "context.root", "skills.root",
  "policies.claude_compaction.message_file_path", ...WORKSPACE_DERIVED_KEYS,
]);

/** `hostZone` (workspaces-9z6): what an unset ui.timezone means, the host's zone as the store's adapter reports it; UTC where nothing
 *  is read (the null-object reader, a type-only lookup). */
export function getDefaultValue(key: SettingsValidKey, workspaceRoot: string, home: string, hostZone = "UTC"): string | number | boolean {
  if (WORKSPACE_DERIVED_KEYS.has(key)) {
    return deriveWorkspaceDefault(key, workspaceRoot);
  }
  switch (key) {
    case "daemon.port": return 7433;
    case "daemon.host": return "127.0.0.1";
    case "daemon.record_blocks": return false;
    case "db.path": return path.join(home, DEFAULT_DB_FILE);
    case "transcripts.enabled": return true;
    case "transcripts.path": return path.join(home, TRANSCRIPTS_FOLDER);
    // V1 pre-release CLI/daemon Item 1 — capture-pane rotation defaults.
    case "transcripts.lines": return 1000;
    case "transcripts.poll_interval_seconds": return 2;
    case "workspace.operator_seat_name": return ""; // unset: discover a registered human, never invent a kernel seat
    // OPR.0.4.6.MH1 FR-1 — "local" ≡ no remote selection (LOCAL_HOST_ID);
    // the FR-2 zero-regression posture by construction.
    case "host.selected": return "local";
    // OPR.0.4.6.MH1 FR-4 — the own-host display-name default (PRD-named).
    case "host.name": return "localhost";
    case "workspace.root": return path.join(home, "workspace");
    // OPR.0.5.3.6 D1 — derived under $OPENRIG_HOME, never a shared-docs literal.
    case "topology.root": return path.join(home, "topology");
    case "context.root": return path.join(home, "context");
    case "context.system_world": return "default";
    case "skills.root": return path.join(home, "skills");
    case "onboarding.default_pack.enabled": return true;
    case "launch.non_interruptive": return false;
    case "health.context_pressure.warning_percent": return 95;
    case "health.context_pressure.critical_percent": return 99;
    case "health.conversation_size.large_bytes": return 32 * 1024 * 1024;
    // Preview Terminal v0 (PL-018) defaults — match cli/src/config-store.ts.
    case "ui.preview.refresh_interval_seconds": return 3;
    case "ui.preview.max_pins": return 4;
    case "ui.preview.default_lines": return 50;
    case "ui.timezone": return hostZone;
    case "ui.enabled": return false;
    case "recovery.auto_drive_provider_prompts": return false;
    case "recovery.provider_auth_env_allowlist": return "";
    // workspaces-8en0: the acting routes that refuse a seat name its launch credential does not prove (domain/seat-identity/seat-acting-routes.ts).
    // Empty (label mode) by default; the CoS flips routes only when every live seat reads credential yes.
    case "identity.seat_credential.enforce": return "";
    case "recovery.post_restart_prompt": return true;
    case "transport.native_claude": return true;
    case "transport.message_pump": return true;
    case "transport.codex_socket": return false;
    // V1 Phase 4 — Advisor default per universal-shell.md L83;
    // Operator default empty per L84 ("not configured").
    case "agents.advisor_session": return "advisor-lead@kernel";
    case "agents.operator_session": return "";
    // V1 Phase 5 P5-3 — For You feed subscription defaults per
    // for-you-feed.md L144–L151. action_required is forced ON in the UI
    // (cannot be disabled per L145 — load-bearing human-gate items);
    // approvals/shipped/progress default ON; audit_log default OFF
    // (verbose; opt-in for triage runs).
    case "feed.subscriptions.action_required": return true;
    case "feed.subscriptions.approvals": return true;
    case "feed.subscriptions.shipped": return true;
    case "feed.subscriptions.progress": return true;
    case "feed.subscriptions.audit_log": return false;
    // plugin-primitive Phase 3a slice 3.5 — Codex feature flag default ON.
    // Daemon ensures `codex_hooks = true` in ~/.codex/config.toml on
    // launch unless operator explicitly sets to false.
    case "runtime.codex.hooks_enabled": return true;
    case "runtime.agy.pre_tool_use_guard": return "";
    case "runtime.readiness_timeout_seconds": return 30;
    // Slice 27 — Claude auto-compaction policy defaults. Opt-in
    // default-off; threshold 80% per spec. Pre/post defaults point at
    // the canonical restore skill; compact_instruction is intentionally
    // blank because Claude's native compact summary is less reliable
    // than the explicit pre-compact and post-compact user-channel flow.
    case "policies.claude_compaction.enabled": return false;
    case "policies.claude_compaction.threshold_percent": return 80;
    case "policies.claude_compaction.pre_compact_instruction": return DEFAULT_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION;
    case "policies.claude_compaction.compact_instruction": return DEFAULT_CLAUDE_COMPACTION_COMPACT_INSTRUCTION;
    case "policies.claude_compaction.message_inline": return DEFAULT_CLAUDE_COMPACTION_RESTORE_INSTRUCTION;
    case "policies.claude_compaction.message_file_path": return defaultClaudeCompactionExtraInstructionFilePath(home);
    case "policies.claude_compaction.post_restore_audit_instruction": return DEFAULT_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION;
    case "policies.idle_gate_qitem.scan_interval_seconds": return 60;
    case "policies.idle_gate_qitem.active_wake_interval_seconds": return 900;
    // B6 — NOT default-on by founder ruling; "all" is the explicit fleet opt-in.
    case "policies.idle_gate_qitem.auto_register": return "off";
    case "policies.idle_gate_qitem.opt_in_sessions": return "";
    case "policies.edg.guarded_exec_enabled": return false;
    case "policies.edg.allowed_commands": return "";
    case "policies.edg.pre_tool_use_guard": return "";
    case "policies.edg.max_wall_ceiling_ms": return EDG_WALL_CEILING_MS.default;
    case "snapshots.periodic.enabled": return true;
    case "snapshots.periodic.interval_seconds": return 300;
    case "snapshots.periodic.retention_keep": return 10;
    // OPR.0.4.6.02 S1 — inner-tmux status bar OFF at launch by default
    // (herdr's pane label already carries identity; the inner tmux status
    // is redundant chrome). Operator flip is future-launches-only.
    case "terminal.status_bar": return false;
    case "output.compact": return false;
    case "output.whoami_peers": return 8;
    case "provider.usage_windows": return false;
    // Slice 02 — Pi cost facts from persisted entries; off until the switch is on.
    case "usage.pi_cost_facts": return false;
    case "usage.pi_openrouter_charge": return false;
    // OPR.0.4.6.FS-1 W2 — retention defaults (arch D3 safe values: archive
    // terminal+aged transitions >30d; prune watchdog_history >14d keep-50/job;
    // 500 rows/qitems per bounded batch; enabled by default).
    case "simulators.size_cap_gb": return 20;
    case "simulators.claim_dirs": return "";
    case "retention.enabled": return true;
    case "retention.transitions_days": return 30;
    case "retention.watchdog_days": return 14;
    case "retention.usage_samples_days": return 14;
    case "retention.watchdog_keep_per_job": return 50;
    case "retention.batch_size": return 500;
    case "queue.pickup_stall_threshold_minutes": return 3;
    case "queue.stuck_sweep_interval_seconds": return 300;
    case "queue.stuck_sweep_unclaimed_age_minutes": return 60;
    case "idle_alert.minutes": return 0; // off until set (workspaces-ja6y)
    case "idle_alert.seats": return ""; // no seat watched until set
    case "seat_tasks.command": return ""; // no tracker until set (workspaces-gy8r)
    case "seat_tasks.prompt_minutes": return 0; // no prompt until set (workspaces-gy8r PR-C)
    case "queue.wake_retry_interval_seconds": return 300;
    case "queue.wake_retry_cap": return 3;
    case "queue.wake_unconfirmed_window_minutes": return 30;
    case "queue.wake_swap_grace_seconds": return 180;
    case "queue.wake_human_rung": return "always";
    case "pi.operator_login_dir": return ""; // unset: no seat's Pi login is linked
    default: return "";
  }
}

function coerceValue(key: SettingsValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  const def = getDefaultValue(key, workspaceRoot, "");   // only the default's type is read here
  if (typeof def === "number") {
    const n = parseInt(raw, 10);
    if (isNaN(n)) throw new Error(`Invalid value for ${key}: expected a number, got "${raw}"`);
    return n;
  }
  if (typeof def === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw new Error(`Invalid value for ${key}: expected true/false, got "${raw}"`);
  }
  return raw;
}

// Slice 27 — strict per-key constraint validators applied AFTER coerceValue
// in `set()`. Lockstep with cli/src/config-store.ts KEY_CONSTRAINTS so the
// daemon's HTTP write surface (/api/config POST) rejects the same input
// the CLI rejects.
function positiveIntegerConstraint(key: string) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced <= 0) {
      throw new Error(`Invalid value for ${key}: must be a positive integer, got "${raw}"`);
    }
  };
}

/** workspaces-ja6y: 0 is a value (it turns the idle-seat alert off), so this is not positiveIntegerConstraint. */
function nonNegativeIntegerConstraint(key: string) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for ${key}: must be an integer >= 0 (0 turns it off), got "${raw}"`);
    }
  };
}

/** workspaces-gy8r: the same reading the command adapter runs by, so `rig config set` refuses exactly what would not be run. */
function seatTasksCommandConstraint(raw: string): void {
  const setting = parseSeatTasksCommand(raw);
  if (setting.kind === "invalid") throw new Error(`Invalid value for seat_tasks.command: ${setting.error}, got ${JSON.stringify(raw)}`);
}

/** workspaces-x0hp3: the same reading the agy launch/resume adapter runs by, so `rig config set` refuses bad values upfront.
 *  workspaces-vqugr: policies.edg.pre_tool_use_guard is read by the same parser, so it gets the same constraint. */
function preToolUseGuardConstraint(key: string): (raw: string) => void {
  return (raw) => {
    const setting = parseAgyPreToolUseGuardCommand(raw, key);
    if (setting.kind === "invalid") {
      throw new Error(`Invalid value for ${key}: ${setting.error}, got ${JSON.stringify(raw)}`);
    }
  };
}

/** workspaces-egtav: the same reading rig graph runs by (EdgWallPolicy.read), so a ceiling the store takes is one a graph is held to. */
function edgWallCeilingConstraint(raw: string): void {
  const reading = EdgWallPolicy.read(raw);
  if (!reading.ok) throw new Error("Invalid value for policies.edg.max_wall_ceiling_ms: " + reading.error);
}

function wakeHumanRungConstraint(raw: string): void {
  if (raw !== "always" && raw !== "explicit-only") {
    throw new Error(`Invalid value for queue.wake_human_rung: must be "always" or "explicit-only", got "${raw}"`);
  }
}

/** Parse raw `simulators.claim_dirs` strictly: empty/unset yields no dirs; any non-string or non-absolute entry throws so claim checks fail closed. */
export function parseSimulatorClaimDirs(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === "") return [];
  if (typeof raw !== "string") throw new Error("Invalid value for simulators.claim_dirs: expected a comma-separated string of absolute directory paths");
  const entries = raw.split(",").map((e) => e.trim()).filter((e) => e.length > 0);
  const bad = entries.find((e) => !e.startsWith("/"));
  if (bad !== undefined) throw new Error(`Invalid value for simulators.claim_dirs: every entry must be an absolute directory path (comma-separated), got "${bad}"`);
  return entries;
}

function percentageConstraint(key: string) {
  return (raw: string, coerced: string | number | boolean): void => {
    if (!/^\d+$/.test(raw.trim())
      || typeof coerced !== "number"
      || !Number.isInteger(coerced)
      || coerced < 1
      || coerced > 100) {
      throw new Error(`Invalid value for ${key}: must be an integer in [1, 100], got "${raw}"`);
    }
  };
}

const KEY_CONSTRAINTS: Partial<Record<SettingsValidKey, (raw: string, coerced: string | number | boolean) => void>> = {
  "transcripts.lines": (raw, value) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
      throw new Error("Invalid transcripts.lines: must be an integer in [1, 1000000]");
    }
  },
  "transcripts.poll_interval_seconds": (raw, value) => {
    if (!/^\d+$/.test(raw.trim()) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 3600) {
      throw new Error("Invalid transcripts.poll_interval_seconds: must be an integer in [1, 3600]");
    }
  },
  "runtime.readiness_timeout_seconds": (raw, coerced) => {
    if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1 || coerced > 600) {
      throw new Error(`Invalid value for runtime.readiness_timeout_seconds: must be an integer in [1, 600], got "${raw}"`);
    }
  },
  // Constraint gap fix — lockstep with cli/src/config-store.ts KEY_CONSTRAINTS.
  // daemon.port had no entry, so `rig config set daemon.port 99999` stored
  // 99999 and the next daemon start died with a raw ERR_SOCKET_BAD_PORT
  // from serve(). The check range-validates the value the runtime actually
  // consumes — the same parseInt the boot path runs on OPENRIG_PORT
  // (startServer) — rather than the raw input format, so everything that
  // resolves today keeps resolving: 7433abc, 7433.5 and +7433 resolve to
  // 7433, 1e4 to 1, 0x1D11 to 0, and a quoted in-range port in config.json
  // ("7434") stays "7434". Only ports that cannot be bound are refused.
  // 0 stays legal: checkPort treats port <= 0 as "always available" and the
  // repo's own preflight tests write daemon.port = 0 on purpose. The
  // ui.preview.* keys are deliberately unconstrained: their consumers
  // floor/clamp out-of-range values today (refresh 0 disables polling on
  // purpose; max_pins floors to 1; the daemon preview route falls back to
  // 50 lines), so tightening them here would refuse input that works.
  "daemon.port": (raw, coerced) => {
    const port = parseInt(String(coerced), 10);
    if (Number.isNaN(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid value for daemon.port: must be an integer in [0, 65535], got "${raw}"`);
    }
  },
  "pi.operator_login_dir": (raw, value) => {
    if (typeof value !== "string" || (value !== "" && (!path.isAbsolute(value) || value !== value.trim() || value.includes("\0") || value.split(path.sep).includes("..")))) {
      throw new Error(`Invalid pi.operator_login_dir: use "" (unset) or an absolute folder path with no ".." part, got "${raw}"`);
    }
  },
  "ui.timezone": (_raw, value) => {
    try {
      if (typeof value !== "string" || !value || /^[+-]/.test(value)) throw new Error();
      new Intl.DateTimeFormat("en-US", { timeZone: value });
    } catch { throw new Error("Invalid ui.timezone: use an IANA timezone such as America/Los_Angeles or Europe/London"); }
  },
  "health.context_pressure.warning_percent": percentageConstraint("health.context_pressure.warning_percent"),
  "health.context_pressure.critical_percent": percentageConstraint("health.context_pressure.critical_percent"),
  "health.conversation_size.large_bytes": positiveIntegerConstraint("health.conversation_size.large_bytes"),
  "policies.idle_gate_qitem.scan_interval_seconds": positiveIntegerConstraint("policies.idle_gate_qitem.scan_interval_seconds"),
  "policies.idle_gate_qitem.active_wake_interval_seconds": positiveIntegerConstraint("policies.idle_gate_qitem.active_wake_interval_seconds"),
  "policies.idle_gate_qitem.auto_register": (raw) => {
    const v = raw.trim();
    if (v !== "off" && v !== "all") {
      throw new Error(`Invalid value for policies.idle_gate_qitem.auto_register: must be "off" or "all", got "${raw}"`);
    }
  },
  "policies.edg.allowed_commands": (raw) => {
    parseAllowedCommandsConfig(raw);
  },
  // Policy threshold: integer in [1, 100]. Documented contract from
  // slice 27 README. parseInt's permissive coercion ("80abc" → 80;
  // "80.5" → 80) is not safe for a key the daemon's compaction trigger
  // reads at every poll tick; runtime validator rejects what the
  // contract forbids per banked feedback_static_gates_mirror_runtime_validators.
  "policies.claude_compaction.threshold_percent": (raw, coerced) => {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid value for policies.claude_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
      );
    }
    if (typeof coerced !== "number" || !Number.isInteger(coerced)) {
      throw new Error(
        `Invalid value for policies.claude_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
      );
    }
    if (coerced < 1 || coerced > 100) {
      throw new Error(
        `Invalid value for policies.claude_compaction.threshold_percent: must be in [1, 100], got ${String(coerced)}`,
      );
    }
  },
  "snapshots.periodic.interval_seconds": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new Error(
        `Invalid value for snapshots.periodic.interval_seconds: expected an integer >= 60, got "${raw}"`,
      );
    }
    if (typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 60) {
      throw new Error(
        `Invalid value for snapshots.periodic.interval_seconds: must be >= 60, got ${raw}`,
      );
    }
  },
  "snapshots.periodic.retention_keep": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new Error(
        `Invalid value for snapshots.periodic.retention_keep: expected an integer >= 1, got "${raw}"`,
      );
    }
    if (typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(
        `Invalid value for snapshots.periodic.retention_keep: must be >= 1, got ${raw}`,
      );
    }
  },
  // OPR.0.4.6.FS-1 W2 — retention numeric bounds (arch D3). Lockstep with the
  // cli/src/config-store.ts KEY_CONSTRAINTS twin so the daemon HTTP write
  // surface rejects exactly what the CLI rejects. `retention.enabled` is a
  // boolean (coerceValue enforces true/false) — no constraint entry needed.
  // Slice 15 P5 — the whoami peer bound; lockstep with the CLI twin.
  "output.whoami_peers": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for output.whoami_peers: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.transitions_days": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.transitions_days: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.watchdog_days": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.watchdog_days: must be an integer >= 1, got "${raw}"`);
    }
  },
  "retention.usage_samples_days": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < MIN_USAGE_SAMPLES_RETENTION_DAYS) {
      throw new Error(`Invalid value for retention.usage_samples_days: must be an integer >= ${String(MIN_USAGE_SAMPLES_RETENTION_DAYS)} (D6 context high-water lookback is 7 days), got "${raw}"`);
    }
  },
  "retention.watchdog_keep_per_job": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for retention.watchdog_keep_per_job: must be an integer >= 0, got "${raw}"`);
    }
  },
  "simulators.claim_dirs": (raw) => {
    parseSimulatorClaimDirs(raw);
  },
  "simulators.size_cap_gb": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0) {
      throw new Error(`Invalid value for simulators.size_cap_gb: must be an integer >= 0 (0 turns the cap off), got "${raw}"`);
    }
  },
  "retention.batch_size": (raw, coerced) => {
    if (!/^-?\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 1) {
      throw new Error(`Invalid value for retention.batch_size: must be an integer >= 1, got "${raw}"`);
    }
  },
  "queue.pickup_stall_threshold_minutes": positiveIntegerConstraint("queue.pickup_stall_threshold_minutes"),
  "queue.stuck_sweep_interval_seconds": positiveIntegerConstraint("queue.stuck_sweep_interval_seconds"),
  "queue.stuck_sweep_unclaimed_age_minutes": positiveIntegerConstraint("queue.stuck_sweep_unclaimed_age_minutes"),
  "idle_alert.minutes": nonNegativeIntegerConstraint("idle_alert.minutes"),
  "runtime.agy.pre_tool_use_guard": preToolUseGuardConstraint("runtime.agy.pre_tool_use_guard"),
  "policies.edg.pre_tool_use_guard": preToolUseGuardConstraint("policies.edg.pre_tool_use_guard"),
  "policies.edg.max_wall_ceiling_ms": edgWallCeilingConstraint,
  "seat_tasks.command": seatTasksCommandConstraint,
  "seat_tasks.prompt_minutes": nonNegativeIntegerConstraint("seat_tasks.prompt_minutes"),
  // S01 — wake-or-escalate ladder knobs (same positive-integer contract).
  "queue.wake_retry_interval_seconds": positiveIntegerConstraint("queue.wake_retry_interval_seconds"),
  "queue.wake_retry_cap": positiveIntegerConstraint("queue.wake_retry_cap"),
  "queue.wake_unconfirmed_window_minutes": positiveIntegerConstraint("queue.wake_unconfirmed_window_minutes"),
  "queue.wake_swap_grace_seconds": positiveIntegerConstraint("queue.wake_swap_grace_seconds"),
  "queue.wake_human_rung": wakeHumanRungConstraint,
};

function validateKeyConstraints(key: SettingsValidKey, raw: string, coerced: string | number | boolean): void {
  const check = KEY_CONSTRAINTS[key];
  if (check) check(raw, coerced);
}

// Slice 27 BLOCKING-FIX-2 — shared coerce + validate. Used by set()
// (daemon write path), resolveOne env-source branch, and via
// validateTypedFileValue by the resolveOne file-source branch. Lockstep
// with cli/src/config-store.ts so every input layer applies the same
// contract per banked feedback_audit_every_layer_function_and_module_constants.
export function coerceAndValidate(key: SettingsValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  const coerced = coerceValue(key, raw, workspaceRoot);
  validateKeyConstraints(key, raw, coerced);
  return coerced;
}

export function validateTypedFileValue(key: SettingsValidKey, value: string | number | boolean): void {
  const check = KEY_CONSTRAINTS[key];
  if (!check) return;
  const raw = typeof value === "string" ? value : String(value);
  check(raw, value);
}

/**
 * Slice 27 — projected Claude auto-compaction policy. ContextMonitor
 * consumes this snapshot per-poll; the PreCompact hook reads the same
 * shape via direct config.json read (without depending on the daemon).
 */
export interface ClaudeCompactionPolicy {
  enabled: boolean;
  thresholdPercent: number;
  preCompactInstruction: string;
  compactInstruction: string;
  messageInline: string;
  messageFilePath: string;
  postRestoreAuditInstruction: string;
}

export interface ContextPressurePolicy {
  warningPercent: number;
  criticalPercent: number;
}

export interface ResolvedConfig {
  skillsRoot: string;
  contextRoot: string;
  systemWorld: string;
  topologyRoot: string;
  workspaceRoot: string;
  workspaceSlicesRoot: string;
  workspaceSteeringPath: string;
  workspaceSpecsRoot: string;
  workspaceProjectsRoot: string;
  workspaceCatalogPath: string;
  // Explicit operator selection; empty leaves identity discovery to the consumer.
  workspaceOperatorSeatName: string;
  filesAllowlistRaw: string;
  progressScanRootsRaw: string;
  // Preview Terminal v0 (PL-018) — UI preview preferences.
  uiPreviewRefreshIntervalSeconds: number;
  uiPreviewMaxPins: number;
  uiPreviewDefaultLines: number;
  recoveryAutoDriveProviderPrompts: boolean;
  recoveryProviderAuthEnvAllowlistRaw: string;
  transportNativeClaude: boolean;
  transportMessagePump: boolean;
  transportCodexSocket: boolean;
}

/** What the domain needs of the settings: one resolved key (env > file > default), read afresh on every call. */
export interface SettingsReader {
  resolveOne(key: SettingsValidKey, fileConfig?: Record<string, unknown>, workspaceRoot?: string): ResolvedSetting;
}

/**
 * The null object for a domain caller handed no settings (workspaces-6ul, CoS ruling A2): every key resolves to its built-in
 * default, with nothing read (no config.json, no environment). A key whose default is a path under the instance home has none
 * here, so it throws, naming the key, rather than invent a path. The daemon passes its real SettingsStore at every src site
 * (pinned by test/settings-reader-injection-census.test.ts); this is what a unit test that builds a domain object gets by default.
 */
export const DEFAULT_SETTINGS: SettingsReader = {
  resolveOne(key: SettingsValidKey): ResolvedSetting {
    if (HOME_DERIVED_KEYS.has(key)) throw new Error(`${key} has no default without an OpenRig home; this caller needs the daemon's settings`);
    const value = getDefaultValue(key, "", "");
    return { value, source: "default", defaultValue: value };
  },
};

function contextPressureConflict(warning: unknown, critical: unknown): string {
  if (typeof warning === "number" && typeof critical === "number") {
    return `warning (${String(warning)}) must be less than critical (${String(critical)})`;
  }
  if (typeof warning !== "number" && typeof critical !== "number") return "warning and critical are not numbers";
  return typeof warning !== "number" ? "warning is not a number" : "critical is not a number";
}

export class SettingsStore implements SettingsReader {
  private readonly file: SettingsFile;
  readonly home: string;
  private readonly env: HostEnvVars;
  private readonly diagnostics: DiagnosticSink;
  private readonly hostTimeZone: () => string;
  readonly configPath: string;

  /** `file` is config.json (adapters/node-settings-file.ts in the daemon); `home` is the instance home the path defaults derive
   *  from (OPENRIG_HOME, else ~/.openrig), whatever folder `file` lives in. `env` is the environment the OPENRIG_* settings overrides are read from
   *  (workspaces-ilu0): the composition edge hands it in, the store never reads the process. `diagnostics` (workspaces-pocg.32.4) receives non-fatal
   *  validation warnings so the domain never writes directly to a process stream. `hostTimeZone` (workspaces-9z6) reports the host's zone,
   *  the default of an unset ui.timezone, asked on every resolve; with none given that default is UTC. */
  constructor(
    file: SettingsFile,
    home: string,
    env: HostEnvVars,
    diagnostics: DiagnosticSink,
    hostTimeZone: () => string = () => "UTC",
  ) {
    this.file = file;
    this.home = home;
    this.env = env;
    this.diagnostics = diagnostics;
    this.hostTimeZone = hostTimeZone;
    this.configPath = file.path;
  }

  resolveOne(key: SettingsValidKey, fileConfig?: Record<string, unknown>, workspaceRoot?: string): ResolvedSetting {
    const fc = fileConfig ?? this.readConfigFile();
    assertNoRemovedContextSetting(this.env, fc);
    const wr = workspaceRoot ?? this.resolveWorkspaceRootRaw(fc);
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      return this.resolveContextPressurePair(fc, wr)[key];
    }
    return this.resolveOneUnpaired(key, fc, wr);
  }

  private resolveContextPressurePair(
    fileConfig: Record<string, unknown>,
    workspaceRoot: string,
  ): Record<"health.context_pressure.warning_percent" | "health.context_pressure.critical_percent", ResolvedSetting> {
    const warningKey = "health.context_pressure.warning_percent" as const;
    const criticalKey = "health.context_pressure.critical_percent" as const;
    const warning = this.resolveOneUnpaired(warningKey, fileConfig, workspaceRoot);
    const critical = this.resolveOneUnpaired(criticalKey, fileConfig, workspaceRoot);
    if ((warning.value as number) < (critical.value as number)) {
      return { [warningKey]: warning, [criticalKey]: critical };
    }
    this.diagnostics.warn(
      `[openrig-settings] context-pressure policy rejected: ${contextPressureConflict(warning.value, critical.value)}; falling back to 95/99 defaults`,
    );
    return {
      [warningKey]: { value: 95, source: "default", defaultValue: 95 },
      [criticalKey]: { value: 99, source: "default", defaultValue: 99 },
    };
  }

  private resolveOneUnpaired(key: SettingsValidKey, fc: Record<string, unknown>, wr: string): ResolvedSetting {
    const defaultValue = getDefaultValue(key, wr, this.home, key === "ui.timezone" ? this.hostTimeZone() : undefined);
    // Slice 27 BLOCKING-FIX-2 — env override is validated; on invalid
    // env, drop the override + warn through the diagnostic sink so the
    // operator sees the misconfiguration. Bad env never poisons the
    // resolved value.
    const envVal = readEnv(this.env, key);
    if (envVal !== undefined && envVal !== "") {
      try {
        return { value: coerceAndValidate(key, envVal, wr), source: "env", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.diagnostics.warn(
          `[openrig-settings] env override for ${key} rejected: ${reason}; falling back to file/default`,
        );
      }
    }
    const fileVal = getNestedValue(fc, KEY_TO_PATH[key]);
    if (fileVal !== undefined && fileVal !== null && fileVal !== "") {
      const legacyDefault = deriveLegacyWorkspaceDefault(key, wr);
      if (legacyDefault !== null && fileVal === legacyDefault) {
        return { value: defaultValue, source: "default", defaultValue };
      }
      // Validate the file-source value too. Hand-edited config.json
      // with a bad threshold (0, "80abc", 80.5, etc.) falls back to
      // default rather than poisoning the trigger contract.
      try {
        validateTypedFileValue(key, fileVal as string | number | boolean);
        return { value: fileVal as string | number | boolean, source: "file", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.diagnostics.warn(
          `[openrig-settings] file value for ${key} rejected: ${reason}; falling back to default`,
        );
      }
    }
    return { value: defaultValue, source: "default", defaultValue };
  }

  /** Return the raw (pre-fallback) configured value for a fail-closed security setting
   *  (env > file > unset) without silently dropping an invalid env or file value to default. */
  resolveRawStrict(key: SettingsValidKey): { readonly source: "env" | "file" | "unset"; readonly raw: unknown } {
    const envVal = readEnv(this.env, key);
    if (envVal !== undefined && envVal !== "") {
      return { source: "env", raw: envVal };
    }
    const fc = this.readConfigFile();
    const fileVal = getNestedValue(fc, KEY_TO_PATH[key]);
    if (fileVal !== undefined && fileVal !== null && fileVal !== "") {
      return { source: "file", raw: fileVal };
    }
    return { source: "unset", raw: undefined };
  }

  resolveAllWithSource(): Record<SettingsValidKey, ResolvedSetting> {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    const out = {} as Record<SettingsValidKey, ResolvedSetting>;
    for (const key of SETTINGS_VALID_KEYS) {
      out[key] = this.resolveOne(key, fc, wr);
    }
    return out;
  }

  /** The slices folder a request means (43k2.62, exec-cos ruling 2026-12-14): an explicitly named workspace's own default
   *  folder, ahead of workspace.slices_root from env or config, which describes the default workspace; with none named,
   *  the resolved workspace.slices_root. Flag, then env, then config, then default: the CLI's resolveMissionsRoot agrees. */
  resolveSlicesRootFor(namedWorkspace?: string): string {
    if (namedWorkspace !== undefined && namedWorkspace.length > 0) return deriveWorkspaceDefault("workspace.slices_root", namedWorkspace);
    return this.resolveOne("workspace.slices_root").value as string;
  }

  /** Where the slice index reads: the resolved workspace.slices_root, and the other folders a workspace's slices may still be
   *  in (the default <workspace.root>/missions and the legacy default <workspace.root>/slices) where they differ from it. */
  resolveSliceRoots(): { slicesRoot: string; otherSliceRoots: string[] } {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    const slicesRoot = this.resolveOne("workspace.slices_root", fc, wr).value as string;
    if (!wr) return { slicesRoot, otherSliceRoots: [] };
    const candidates = [deriveWorkspaceDefault("workspace.slices_root", wr), deriveLegacyWorkspaceDefault("workspace.slices_root", wr)];
    return { slicesRoot, otherSliceRoots: candidates.filter((root): root is string => root !== null && root !== slicesRoot) };
  }

  /** Project the raw resolution into a flattened config structure for daemon consumers. */
  resolveConfig(): ResolvedConfig {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    return {
      skillsRoot: this.resolveOne("skills.root", fc, wr).value as string,
      contextRoot: this.resolveOne("context.root", fc, wr).value as string,
      systemWorld: this.resolveOne("context.system_world", fc, wr).value as string,
      topologyRoot: this.resolveOne("topology.root", fc, wr).value as string,
      workspaceRoot: wr,
      workspaceSlicesRoot: this.resolveOne("workspace.slices_root", fc, wr).value as string,
      workspaceSteeringPath: this.resolveOne("workspace.steering_path", fc, wr).value as string,
      workspaceSpecsRoot: this.resolveOne("workspace.specs_root", fc, wr).value as string,
      workspaceProjectsRoot: this.resolveOne("workspace.projects_root", fc, wr).value as string,
      workspaceCatalogPath: this.resolveOne("workspace.catalog_path", fc, wr).value as string,
      workspaceOperatorSeatName: this.resolveOne("workspace.operator_seat_name", fc, wr).value as string,
      filesAllowlistRaw: this.resolveOne("files.allowlist", fc, wr).value as string,
      progressScanRootsRaw: this.resolveOne("progress.scan_roots", fc, wr).value as string,
      uiPreviewRefreshIntervalSeconds: this.resolveOne("ui.preview.refresh_interval_seconds", fc, wr).value as number,
      uiPreviewMaxPins: this.resolveOne("ui.preview.max_pins", fc, wr).value as number,
      uiPreviewDefaultLines: this.resolveOne("ui.preview.default_lines", fc, wr).value as number,
      recoveryAutoDriveProviderPrompts: this.resolveOne("recovery.auto_drive_provider_prompts", fc, wr).value as boolean,
      recoveryProviderAuthEnvAllowlistRaw: this.resolveOne("recovery.provider_auth_env_allowlist", fc, wr).value as string,
      transportNativeClaude: this.resolveOne("transport.native_claude", fc, wr).value as boolean,
      transportMessagePump: this.resolveOne("transport.message_pump", fc, wr).value as boolean,
      transportCodexSocket: this.resolveOne("transport.codex_socket", fc, wr).value as boolean,
    };
  }

  /**
   * Slice 27 — read the Claude auto-compaction policy as a typed snapshot.
   * Called per-poll by ContextMonitor so live edits to ~/.openrig/config.json
   * take effect within one polling interval without daemon restart.
   */
  resolveClaudeCompactionPolicy(): ClaudeCompactionPolicy {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    return {
      enabled: this.resolveOne("policies.claude_compaction.enabled", fc, wr).value as boolean,
      thresholdPercent: this.resolveOne("policies.claude_compaction.threshold_percent", fc, wr).value as number,
      preCompactInstruction: this.resolveOne("policies.claude_compaction.pre_compact_instruction", fc, wr).value as string,
      compactInstruction: this.resolveOne("policies.claude_compaction.compact_instruction", fc, wr).value as string,
      messageInline: this.resolveOne("policies.claude_compaction.message_inline", fc, wr).value as string,
      messageFilePath: this.resolveOne("policies.claude_compaction.message_file_path", fc, wr).value as string,
      postRestoreAuditInstruction: this.resolveOne("policies.claude_compaction.post_restore_audit_instruction", fc, wr).value as string,
    };
  }

  /** Fresh-read context-pressure detector policy; changes apply to the next projection. */
  resolveContextPressurePolicy(): ContextPressurePolicy {
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    const pair = this.resolveContextPressurePair(fc, wr);
    return {
      warningPercent: pair["health.context_pressure.warning_percent"].value as number,
      criticalPercent: pair["health.context_pressure.critical_percent"].value as number,
    };
  }

  // GHOST-STAGE (d) twin of the CLI ConfigStore guard: verify-readback + fail-loud. After a write,
  // re-read this.configPath (the canonical config) and confirm the value persisted; a mismatch means
  // the write silently did not take, so REFUSE loudly rather than report a phantom success
  // (config-set-success-without-persist). The daemon already writes canonical (the default config.json),
  // so this is the defense-in-depth half of the paired fix.
  /** Publish a complete config without truncating the previous usable file (the adapter's write: parent folder created, a link
   *  followed, the target replaced atomically). */
  private writeConfig(content: string): void {
    this.file.write(content);
  }

  private verifyPersisted(keyPath: string[], expected: unknown): void {
    let reread: Record<string, unknown>;
    try {
      reread = JSON.parse(this.readConfigText() ?? "") as Record<string, unknown>;
    } catch (e) {
      throw new Error(
        `config write did NOT persist: could not read it back at ${this.configPath} (${(e as Error).message}). Refusing to report success.`,
        { cause: e },
      );
    }
    const got = getNestedValue(reread, keyPath);
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      throw new Error(
        `config write did NOT persist to ${this.configPath}: it still shows ${JSON.stringify(got)} for [${keyPath.join(".")}] (expected ${JSON.stringify(expected)}). Refusing to report a phantom success.`,
      );
    }
  }

  set(key: string, value: string): void {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: the ONE registered dynamic class is accepted here;
    // every OTHER unknown key keeps the reject-loud behavior below
    // byte-for-byte.
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const coercedDyn = coerceFeedHostSubscriptionValue(key, value);
      const fcDyn = this.readConfigFile();
      setNestedValue(fcDyn, ["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      this.verifyPersisted(["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      return;
    }
    if (!isSettingsValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${SETTINGS_VALID_KEYS.join(", ")}`);
    }
    const fc = this.readConfigFile();
    const wr = this.resolveWorkspaceRootRaw(fc);
    const coerced = coerceAndValidate(key, value, wr);
    setNestedValue(fc, KEY_TO_PATH[key], coerced);
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      const warning = Number(
        getNestedValue(fc, KEY_TO_PATH["health.context_pressure.warning_percent"])
          ?? getDefaultValue("health.context_pressure.warning_percent", wr, this.home),
      );
      const critical = Number(
        getNestedValue(fc, KEY_TO_PATH["health.context_pressure.critical_percent"])
          ?? getDefaultValue("health.context_pressure.critical_percent", wr, this.home),
      );
      if (warning >= critical) {
        throw new Error(`Invalid context-pressure policy: ${contextPressureConflict(warning, critical)}`);
      }
    }
    this.writeConfig(JSON.stringify(fc, null, 2) + "\n");
    this.verifyPersisted(KEY_TO_PATH[key], coerced);
  }

  /** OPR.0.4.4.15 — resolve one dynamic feed-host subscription key.
   *  File-or-default only (no env mapping for the dynamic class in v1);
   *  default false = not subscribed. Returns null for keys outside the
   *  registered class. */
  resolveFeedHostSubscription(key: string): ResolvedSetting | null {
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (!feedHost) return null;
    const fc = this.readConfigFile();
    const fileVal = getNestedValue(fc, ["feed", "subscriptions", feedHost.hostId, "enabled"]);
    if (typeof fileVal === "boolean") return { value: fileVal, source: "file", defaultValue: false };
    return { value: false, source: "default", defaultValue: false };
  }

  /** OPR.0.4.4.15 — enumerate persisted per-host subscriptions (the
   *  aggregator's read). Reserved segments and non-conforming shapes are
   *  WARNED and IGNORED (the ratified guard: operator error surfaces
   *  visibly, never misparses, never rejects the whole config). */
  listFeedHostSubscriptions(): { hostId: string; enabled: boolean }[] {
    const fc = this.readConfigFile();
    const subs = getNestedValue(fc, ["feed", "subscriptions"]);
    if (subs === null || subs === undefined || typeof subs !== "object" || Array.isArray(subs)) return [];
    const out: { hostId: string; enabled: boolean }[] = [];
    for (const [segment, node] of Object.entries(subs as Record<string, unknown>)) {
      if (node === null || typeof node !== "object" || Array.isArray(node)) continue; // flat toggle leaves — not host nodes
      if (FEED_HOST_RESERVED_SEGMENTS.has(segment) || !/^[A-Za-z0-9_-]+$/.test(segment)) {
        this.diagnostics.warn(
          `[openrig-settings] feed.subscriptions.${segment} ignored as a host subscription: segment is ${FEED_HOST_RESERVED_SEGMENTS.has(segment) ? "a reserved toggle name" : "not a valid host id segment ([A-Za-z0-9_-]+)"}`,
        );
        continue;
      }
      const enabled = (node as Record<string, unknown>)["enabled"];
      if (typeof enabled !== "boolean") {
        this.diagnostics.warn(
          `[openrig-settings] feed.subscriptions.${segment}.enabled ignored: expected boolean, got ${JSON.stringify(enabled)}`,
        );
        continue;
      }
      out.push({ hostId: segment, enabled });
    }
    return out;
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.file.remove();
      return;
    }
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: dynamic-class reset removes the whole host node
    // (unsubscribe leaves no residue).
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      if (!this.file.exists()) return;
      const fcDyn = this.readConfigFile();
      const parent = getNestedValue(fcDyn, ["feed", "subscriptions"]) as Record<string, unknown> | undefined;
      if (Array.isArray(parent) && feedHost.hostId === "length") {
        throw new TypeError("Cannot delete property 'length' of [object Array]");
      }
      // This parsed value is immediately serialized: undefined omits object
      // members and leaves null slots in arrays, just as a deleted member does.
      if (parent && feedHost.hostId in parent) parent[feedHost.hostId] = undefined;
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      return;
    }
    if (!isSettingsValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${SETTINGS_VALID_KEYS.join(", ")}`);
    }
    if (!this.file.exists()) return;
    const fc = this.readConfigFile();
    const parts = KEY_TO_PATH[key];
    const parent = getNestedValue(fc, parts.slice(0, -1)) as Record<string, unknown> | undefined;
    const leaf = parts[parts.length - 1];
    if (parent && leaf !== undefined && leaf in parent) {
      // The config is serialized after validation; undefined removes the JSON member.
      parent[leaf] = undefined;
      if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
        const workspaceRoot = this.resolveWorkspaceRootRaw(fc);
        const warning = Number(
          getNestedValue(fc, KEY_TO_PATH["health.context_pressure.warning_percent"])
            ?? getDefaultValue("health.context_pressure.warning_percent", workspaceRoot, this.home),
        );
        const critical = Number(
          getNestedValue(fc, KEY_TO_PATH["health.context_pressure.critical_percent"])
            ?? getDefaultValue("health.context_pressure.critical_percent", workspaceRoot, this.home),
        );
        if (warning >= critical) {
          throw new Error(`Invalid context-pressure policy: ${contextPressureConflict(warning, critical)}`);
        }
      }
    }
    this.writeConfig(JSON.stringify(fc, null, 2) + "\n");
  }

  private resolveWorkspaceRootRaw(fileConfig: Record<string, unknown>): string {
    const envVal = readEnv(this.env, "workspace.root");
    if (envVal) return envVal;
    const fileVal = getNestedValue(fileConfig, KEY_TO_PATH["workspace.root"]) as string | undefined;
    if (fileVal) return fileVal;
    return path.join(this.home, "workspace");
  }

  /** config.json under the credential rule (workspaces-o9o.160; the adapter reads it): it may be a link, whose real target is
   *  judged; group/other write on that file of ours is narrowed. Null when absent; any other refusal throws, naming the fix. */
  private readConfigText(): string | null {
    const read = this.file.read();
    if (read.ok) return read.content;
    if (read.problem === "missing") return null;
    throw new Error(`refusing to read the OpenRig config: ${read.message}`);
  }

  private readConfigFile(): Record<string, unknown> {
    let parsed: Record<string, unknown> = {};
    const raw = this.readConfigText();
    if (raw !== null) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error(
          `Config file at ${this.configPath} is malformed. Fix the JSON or reset with: rig config reset`,
        );
      }
    }
    assertNoRemovedContextSetting(this.env, parsed);
    return parsed;
  }
}

// --- User Settings v0: shared decoders ---

export interface NamedPair {
  name: string;
  path: string;
}

export function parseNamedPairs(raw: string): NamedPair[] {
  if (!raw.trim()) return [];
  const out: Map<string, string> = new Map();
  for (const pair of raw.split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const name = trimmed.slice(0, colon).trim();
    const rawPath = trimmed.slice(colon + 1).trim();
    if (!name || !rawPath) continue;
    out.set(name, rawPath);
  }
  return Array.from(out.entries()).map(([name, path]) => ({ name, path }));
}

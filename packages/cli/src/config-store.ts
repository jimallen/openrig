import { OPENRIG_CONFIG_POLICY, readOwnFile } from "@openrig/daemon/credential-file";
import { SETTINGS_ENV_MAP, SETTINGS_KEY_TO_PATH, SETTINGS_VALID_KEYS, settingEnvNames, type SettingsValidKey } from "@openrig/daemon/settings-keys";
import { coerceAndValidateSetting, deriveLegacyWorkspaceDefault, settingsDefaultValue, validateTypedSettingFileValue, WORKSPACE_DERIVED_SETTING_KEYS } from "@openrig/daemon/settings-validation";
import { mkdirSync, unlinkSync, existsSync } from "node:fs";
import { writeTextAtomically } from "./atomic-text-write.js";
import { dirname } from "node:path";
import {
  getDefaultOpenRigPath,
  getOpenRigHome,
  readOpenRigEnv,
  resolveSharedDocsRigsRoot,
} from "./openrig-compat.js";

// User Settings v0 — extends the existing ConfigStore with new namespaces
// (workspace.*, files.*, progress.*) without changing the existing 5
// daemon/db/transcripts keys' behavior. Storage stays single-source-of-
// truth at ~/.openrig/config.json. Resolution stays env > file > default.

export interface RiggedConfig {
  launch: { nonInterruptive: boolean };
  daemon: { port: number; host: string; recordBlocks?: boolean };
  // OPR.0.4.6.MH1 FR-1 — the persisted host-selection pointer.
  // OPR.0.4.6.MH1 FR-4 — the own-host display name (default "localhost").
  host: { selected: string; name: string };
  db: { path: string };
  transcripts: {
    enabled: boolean;
    path: string;
    // V1 pre-release CLI/daemon Item 1 — capture-pane rotation tunables.
    // SC-29 EXCEPTION #4 declared in pre-release ACK §5: same allowlist
    // shape as the Phase 4 / Phase 5 prior exceptions.
    lines: number;
    pollIntervalSeconds: number;
  };
  // User Settings v0 — workspace paths.
  // Explicit operator selection; unset delegates human discovery to the registry.
  workspace: {
    root: string;
    slicesRoot: string;
    steeringPath: string;
    specsRoot: string;
    projectsRoot: string;
    catalogPath: string;
    operatorSeatName: string;
  };
  // OPR.0.5.3.6 D1 — the TOPOLOGY tree root (the other tree: instance at its
  // top, rigs/<rig>/seats/<seat> beneath). Twin of the daemon settings-store.
  topology: {
    root: string;
  };
  // OPR.0.5.9.5 Wave B — the addressable context library root (`rig context add`
  // installs here). The removed packsRoot shape is refused, never bridged.
  context: {
    root: string;
    systemWorld: string;
  };
  skills: {
    root: string;
  };
  onboarding: {
    defaultPack: {
      enabled: boolean;
    };
  };
  health: {
    conversationSize: { largeBytes: number };
    contextPressure: {
      warningPercent: number;
      criticalPercent: number;
    };
  };
  // User Settings v0 — UEP env-var graduation.
  // Values are stored as raw named-pair strings ("name:/abs/path,...")
  // matching the OPENRIG_FILES_ALLOWLIST / OPENRIG_PROGRESS_SCAN_ROOTS
  // formats; decoded helpers (parseNamedPairs) turn them into structured
  // arrays.
  files: {
    allowlist: string;
  };
  progress: {
    scanRoots: string;
  };
  // Preview Terminal v0 (PL-018) — UI-side preferences for the live
  // terminal preview pane.
  ui: {
    /** Serve the web UI and its terminal WebSocket. Off by default; the daemon reads it at start. */
    enabled: boolean;
    timezone: string;
    preview: {
      refreshIntervalSeconds: number;
      maxPins: number;
      defaultLines: number;
    };
    /** The legacy web client's live-terminal cap; "" = unset (the client's own default applies). Daemon-owned. */
    terminal: { maxLiveTerminals: string };
  };
  recovery: {
    autoDriveProviderPrompts: boolean;
    providerAuthEnvAllowlist: string;
    // OF-182: the post-restart prompt to a seat whose conversation a restore resumed (default on).
    postRestartPrompt: boolean;
  };
  // Native comms step 3: inbox-socket delivery to Claude seats (default off).
  transport: {
    nativeClaude: boolean;
    messagePump: boolean;
    codexSocket: boolean;
  };
  // V1 attempt-3 Phase 4 — Advisor / Operator rail icon V1 placeholders
  // per universal-shell.md L82–L84. SC-29 EXCEPTION: allowlist-only
  // additions (no schema migrations / new endpoints / event types).
  agents: {
    advisorSession: string;
    operatorSession: string;
  };
  // OF-279 — the operator's Pi login folder; "" = unset (no seat's Pi login is linked). Twin of the daemon key.
  pi: {
    operatorLoginDir: string;
  };
  // V1 attempt-3 Phase 5 P5-3 — For You feed subscription toggles per
  // for-you-feed.md L144–L151. SC-29 EXCEPTION declared in Phase 5
  // dispatch ACK §5 DRIFT P5-D2: same scope as Phase 4 (allowlist-only;
  // no migrations / new endpoints / event types).
  feed: {
    subscriptions: {
      actionRequired: boolean;
      approvals: boolean;
      shipped: boolean;
      progress: boolean;
      auditLog: boolean;
    };
  };
  // Runtime launch settings and the Codex hooks feature flag.
  runtime: {
    readinessTimeoutSeconds: number;
    codex: {
      hooksEnabled: boolean;
    };
    agy: {
      preToolUseGuard: string;
    };
  };
  // Slice 27 — Claude auto-compaction policy. Operator-configurable
  // pre-compaction trigger: when a Claude seat's context usage crosses
  // `thresholdPercent`, daemon sends a pre-compact prep prompt, then
  // sends /compact via SessionTransport and passes `compactInstruction`
  // as slash-command args for the actual compaction phase. The existing
  // PreCompact hook records `messageInline` plus contents of
  // `messageFilePath` alongside the standard restore-instructions in
  // the post-compact marker/context. The daemon then sends
  // `postRestoreAuditInstruction` as the editable read-depth nudge.
  //
  // Defaults: opt-in default-off (enabled=false). The compaction
  // instruction ships as inline text. The post-compaction restore prompt
  // defaults to loading the canonical restore skill plus a user-owned
  // extra instruction file path for mission-specific reading lists.
  policies: {
    claudeCompaction: {
      enabled: boolean;
      thresholdPercent: number;
      preCompactInstruction: string;
      compactInstruction: string;
      messageInline: string;
      messageFilePath: string;
      postRestoreAuditInstruction: string;
    };
    idleGateQitem: {
      scanIntervalSeconds: number;
      activeWakeIntervalSeconds: number;
      autoRegister: string;
      optInSessions: string;
    };
    edg: {
      guardedExecEnabled: boolean;
      allowedCommands: string;
      preToolUseGuard: string;
      maxWallCeilingMs: number;
    };
  };
  snapshots: {
    periodic: {
      enabled: boolean;
      intervalSeconds: number;
      retentionKeep: number;
    };
  };
  // OPR.0.4.6.02 S1 — inner-tmux status-bar default at session launch.
  // Static boolean (default off), lockstep with the daemon settings-store
  // twin. Consumed by the daemon NodeLauncher; the CLI carries it for the
  // `rig config get/set terminal.status_bar` surface + twin parity.
  terminal: {
    statusBar: boolean;
  };
  // Slice 15 (OPR.0.7.0.15) — the ONE switch for compact command-output
  // defaults (default off: today's output). Read by the CLI only; the daemon
  // settings-store twin keeps the two registries in lockstep.
  output: {
    compact: boolean;
    /** With compact on, how many peers `rig whoami --json` lists (edge peers first). */
    whoamiPeers: number;
  };
  // Slice 01 (OPR.0.7.0.1) — Codex and Claude usage windows in the provider view (default
  // off). Read by the daemon; the CLI key is the lockstep twin.
  provider: {
    usageWindows: boolean;
  };
  // Slice 02 (OPR.0.7.0.2) — Pi seats report model-priced cost from persisted session entries
  // (default off). Read by the daemon at Pi launch; the CLI key is the lockstep twin.
  usage: {
    piCostFacts: boolean;
    piOpenRouterCharge: boolean;
  };
  // OPR.0.4.6.FS-1 W2 — queue-retention maintenance knobs (twin of the daemon
  // settings-store): enabled + the four bounded numeric tunables.
  // OF-208 — iOS simulator size cap (twin of the daemon settings-store): whole GB, 0 turns the cap sweep off.
  simulators: {
    sizeCapGb: number;
    claimDirs: string;
  };
  retention: {
    enabled: boolean;
    transitionsDays: number;
    watchdogDays: number;
    watchdogKeepPerJob: number;
    /** Days of usage samples kept; the daemon's default is 14. */
    usageSamplesDays: number;
    batchSize: number;
  };
  // S04 (OPR.0.5.5.4) — pickup-receipt stall threshold (twin of the daemon settings-store).
  // S02 (OPR.0.5.5.2) — standing-stuck-sweep cadence + unclaimed-obligation age (same twin).
  queue: {
    pickupStallThresholdMinutes: number;
    stuckSweepIntervalSeconds: number;
    stuckSweepUnclaimedAgeMinutes: number;
    wakeRetryIntervalSeconds: number;
    wakeRetryCap: number;
    wakeUnconfirmedWindowMinutes: number;
    wakeSwapGraceSeconds: number;
    wakeHumanRung: string;
  };
  // workspaces-ja6y — the idle-seat alert (twin of the daemon settings-store): off until both are set.
  idleAlert: {
    minutes: number;
    seats: string;
  };
  // workspaces-gy8r — the command that reports a seat's open tasks (twin of the daemon settings-store): "" = off; and the minutes after which a live seat
  // with no open task is reported to its rig's CoS: 0 = off.
  seatTasks: {
    command: string;
    promptMinutes: number;
  };
}

const DEFAULT_WORKSPACE_ROOT = getDefaultOpenRigPath("workspace");

/** OPR.0.5.3.6 — twin of the daemon settings-store helper. The LEGACY topology
 *  location, kept readable (advisory-emitting fallback) so pre-convention rigs
 *  migrate instead of flag-daying. The shared-docs rigs folder: OPENRIG_SHARED_DOCS_ROOT,
 *  else <OPENRIG_HOME>/shared-docs (workspaces-o9o.46: it was the account's
 *  ~/.openrig/shared-docs whatever OPENRIG_HOME said; a box with a non-default
 *  home and its tree still there is told once to set OPENRIG_SHARED_DOCS_ROOT).
 *  The rule is @openrig/daemon/shared-docs-root; walkers import this and carry none. */
export function resolveLegacyTopologyRigsRoot(): string {
  return resolveSharedDocsRigsRoot();
}

/** The instance home the CLI's path defaults derive from, read once at load (as the removed DEFAULTS table read it); the daemon's defaults take it as a parameter. */
const DEFAULT_HOME = getOpenRigHome();

// workspaces-egy6.5: the registry is the daemon's. The key list, each key's environment name and its file path come from the daemon's
// `@openrig/daemon/settings-keys` surface, so a key the daemon accepts is a key `rig config` accepts and no second list can drift. What
// stays here is what the CLI alone owns: the resolved-config shape below. Each key's default and the values it accepts are the daemon's, through the
// `@openrig/daemon/settings-validation` surface (workspaces-un1t).
export const VALID_KEYS: typeof SETTINGS_VALID_KEYS = SETTINGS_VALID_KEYS;
export type ValidKey = SettingsValidKey;
export const ENV_MAP: Record<ValidKey, { primary: string; legacy?: string }> = SETTINGS_ENV_MAP;
export const KEY_TO_PATH: Record<ValidKey, string[]> = SETTINGS_KEY_TO_PATH;

function isValidKey(key: string): key is ValidKey {
  return (VALID_KEYS as readonly string[]).includes(key);
}

const REMOVED_CONTEXT_KEY = "context.packs_root";
const REMOVED_CONTEXT_ENV = "OPENRIG_CONTEXT_PACKS_ROOT";

export function removedContextSettingMessage(key: string): string | null {
  return key === REMOVED_CONTEXT_KEY
    ? 'Config key "context.packs_root" was removed; use "context.root".'
    : null;
}

function assertNoRemovedContextSetting(fileConfig: Record<string, unknown>): void {
  if (process.env[REMOVED_CONTEXT_ENV]?.trim()) {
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

// ── OPR.0.4.4.15 (G15-P1) — TWIN of the daemon settings-store's ONE
// registered dynamic key class: `feed.subscriptions.<hostId>.enabled`
// (boolean; v1 per-host key set CLOSED to {enabled}; no env mapping).
// Kept in lockstep with packages/daemon/src/domain/user-settings/
// settings-store.ts — the parity test pins both twins (host-registry twin
// discipline). Reserved segments cover key-level snake_case AND FILE-level
// camelCase toggle names so no host id shadows a flat toggle at either
// layer. Every other unknown key keeps the reject-loud behavior.
const FEED_HOST_KEY_RE = /^feed\.subscriptions\.([A-Za-z0-9_-]+)\.enabled$/;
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

function getNestedValue(obj: Record<string, unknown>, parts: string[]): unknown {
  let current: unknown = obj;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function setNestedValue(obj: Record<string, unknown>, parts: string[], value: unknown): void {
  const leaf = parts.at(-1);
  if (leaf === undefined) {
    throw new Error("Config path must not be empty");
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

// Per-subdir defaults derived from workspace.root. Steering is a FILE path.
// Slice discovery defaults to the mission-aware workspace/missions contract;
// the indexer remains backward-compatible with flat slice roots when an
// operator sets workspace.slices_root explicitly.
// Files and Progress default to the whole workspace so a fresh
// `rig config init-workspace` install is browsable without extra env wiring.
export function deriveWorkspaceDefault(key: ValidKey, workspaceRoot: string): string {
  // Only the workspace-derived keys (the daemon's own set); every other key answers "" as before, never its own default.
  if (!WORKSPACE_DERIVED_SETTING_KEYS.has(key)) return "";
  return String(settingsDefaultValue(key, workspaceRoot, DEFAULT_HOME));
}

/** The key's env override, from the daemon's list of the names that set it (primary first); a later name warns as deprecated. */
function readSettingEnv(key: ValidKey): string | undefined {
  const [primary, ...older] = settingEnvNames(key);
  if (primary === undefined) return undefined;
  for (const name of older) {
    const value = readOpenRigEnv(primary, name);
    if (value !== undefined) return value;
  }
  return readOpenRigEnv(primary);
}

/** workspaces-9z6: the host's zone (TZ, else the system zone) as Intl resolves it now; UTC when it names none Intl can use. */
function hostTimeZone(): string {
  let zone: string | undefined;
  try { zone = new Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { zone = undefined; }
  if (!zone) return "UTC";
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch { return "UTC"; }
}

/** A key's default is the daemon's (workspaces-un1t): the same table the daemon store resolves, with this process's home and host zone. */
function getDefaultValue(key: ValidKey, workspaceRoot: string): string | number | boolean {
  return settingsDefaultValue(key, workspaceRoot, DEFAULT_HOME, hostTimeZone());
}

/** What a key accepts is the daemon's (workspaces-un1t): the coercion by the key's default type and the per-key constraints, with the daemon's messages, so a
 *  value `rig config set` takes is a value the daemon's own store takes and the reverse. */
function coerceAndValidate(key: ValidKey, raw: string, workspaceRoot: string): string | number | boolean {
  return coerceAndValidateSetting(key, raw, workspaceRoot);
}

function validateTypedFileValue(key: ValidKey, value: string | number | boolean): void {
  validateTypedSettingFileValue(key, value);
}

export type SettingSource = "env" | "file" | "default";

export interface ResolvedSetting {
  value: string | number | boolean;
  source: SettingSource;
  defaultValue: string | number | boolean;
}

function contextPressureConflict(warning: unknown, critical: unknown): string {
  if (typeof warning === "number" && typeof critical === "number") {
    return `warning (${String(warning)}) must be less than critical (${String(critical)})`;
  }
  if (typeof warning !== "number" && typeof critical !== "number") return "warning and critical are not numbers";
  return typeof warning !== "number" ? "warning is not a number" : "critical is not a number";
}

export class ConfigStore {
  readonly configPath: string;

  constructor(configPath?: string) {
    // GHOST-STAGE (d): the config default WRITE target must be the CANONICAL path the daemon READS
    // (getOpenRigHome/config.json), NOT the existence-based getCompatibleOpenRigPath which prefers a
    // legacy ~/.rigged/config.json when canonical is absent. That divergence let `rig config set`
    // report success while writing a stale operator SIDECAR the daemon never reads (accept-and-drop
    // family). Reads align to canonical too — the daemon already ignores ~/.rigged.
    this.configPath = configPath ?? getDefaultOpenRigPath("config.json");
  }

  // GHOST-STAGE (d): verify-readback + fail-loud. After a write, RE-READ the file we wrote
  // (this.configPath) and confirm the value actually persisted. For the DEFAULT store this path is
  // the CANONICAL config the daemon reads (getOpenRigHome/config.json — the constructor no longer
  // resolves the legacy ~/.rigged sidecar), so a persisted read here IS proof the daemon sees it.
  // A read-back MISMATCH means the write silently did not take — we REFUSE loudly rather than report
  // a phantom success (the accept-and-drop / config-set-success-without-persist class).
  /** Publish a complete config without truncating the previous usable file. */
  private writeConfig(content: string): void {
    writeTextAtomically(this.configPath, content, "config");
  }

  private verifyPersisted(keyPath: string[], expected: unknown): void {
    let reread: Record<string, unknown>;
    try {
      reread = JSON.parse(readConfigText(this.configPath) ?? "") as Record<string, unknown>;
    } catch (e) {
      throw new Error(
        `config write did NOT persist: could not read it back at ${this.configPath} (${(e as Error).message}). ` +
          `Refusing to report success — the change did not take.`,
        { cause: e },
      );
    }
    const got = getNestedValue(reread, keyPath);
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      throw new Error(
        `config write did NOT persist to ${this.configPath}: it still shows ${JSON.stringify(got)} for ` +
          `[${keyPath.join(".")}] (expected ${JSON.stringify(expected)}). Refusing to report a phantom success.`,
      );
    }
  }

  resolve(): RiggedConfig {
    const fileConfig = this.readConfigFile();

    // Workspace root must be resolved first so derived per-subdir
    // defaults can use it.
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;

    const v = (key: ValidKey) =>
      this.resolveOne(key, fileConfig, workspaceRoot).value;

    return {
      daemon: {
        port: v("daemon.port") as number,
        host: v("daemon.host") as string,
        recordBlocks: v("daemon.record_blocks") as boolean,
      },
      host: {
        selected: v("host.selected") as string,
        name: v("host.name") as string,
      },
      db: {
        path: v("db.path") as string,
      },
      transcripts: {
        enabled: v("transcripts.enabled") as boolean,
        path: v("transcripts.path") as string,
        lines: v("transcripts.lines") as number,
        pollIntervalSeconds: v("transcripts.poll_interval_seconds") as number,
      },
      workspace: {
        root: workspaceRoot,
        slicesRoot: v("workspace.slices_root") as string,
        steeringPath: v("workspace.steering_path") as string,
        specsRoot: v("workspace.specs_root") as string,
        projectsRoot: v("workspace.projects_root") as string,
        catalogPath: v("workspace.catalog_path") as string,
        operatorSeatName: v("workspace.operator_seat_name") as string,
      },
      topology: {
        root: v("topology.root") as string,
      },
      context: {
        root: v("context.root") as string,
        systemWorld: v("context.system_world") as string,
      },
      skills: {
        root: v("skills.root") as string,
      },
      onboarding: {
        defaultPack: {
          enabled: v("onboarding.default_pack.enabled") as boolean,
        },
      },
      health: {
        conversationSize: { largeBytes: v("health.conversation_size.large_bytes") as number },
        contextPressure: {
          warningPercent: v("health.context_pressure.warning_percent") as number,
          criticalPercent: v("health.context_pressure.critical_percent") as number,
        },
      },
      files: {
        allowlist: v("files.allowlist") as string,
      },
      progress: {
        scanRoots: v("progress.scan_roots") as string,
      },
      ui: {
        enabled: v("ui.enabled") as boolean,
        timezone: v("ui.timezone") as string,
        preview: {
          refreshIntervalSeconds: v("ui.preview.refresh_interval_seconds") as number,
          maxPins: v("ui.preview.max_pins") as number,
          defaultLines: v("ui.preview.default_lines") as number,
        },
        terminal: { maxLiveTerminals: v("ui.terminal.max_live_terminals") as string },
      },
      recovery: {
        autoDriveProviderPrompts: v("recovery.auto_drive_provider_prompts") as boolean,
        providerAuthEnvAllowlist: v("recovery.provider_auth_env_allowlist") as string,
        postRestartPrompt: v("recovery.post_restart_prompt") as boolean,
      },
      transport: {
        nativeClaude: v("transport.native_claude") as boolean,
        messagePump: v("transport.message_pump") as boolean,
        codexSocket: v("transport.codex_socket") as boolean,
      },
      agents: {
        advisorSession: v("agents.advisor_session") as string,
        operatorSession: v("agents.operator_session") as string,
      },
      pi: {
        operatorLoginDir: v("pi.operator_login_dir") as string,
      },
      feed: {
        subscriptions: {
          actionRequired: v("feed.subscriptions.action_required") as boolean,
          approvals: v("feed.subscriptions.approvals") as boolean,
          shipped: v("feed.subscriptions.shipped") as boolean,
          progress: v("feed.subscriptions.progress") as boolean,
          auditLog: v("feed.subscriptions.audit_log") as boolean,
        },
      },
      launch: { nonInterruptive: v("launch.non_interruptive") as boolean },
      runtime: {
        readinessTimeoutSeconds: v("runtime.readiness_timeout_seconds") as number,
        codex: {
          hooksEnabled: v("runtime.codex.hooks_enabled") as boolean,
        },
        agy: {
          preToolUseGuard: v("runtime.agy.pre_tool_use_guard") as string,
        },
      },
      policies: {
        claudeCompaction: {
          enabled: v("policies.claude_compaction.enabled") as boolean,
          thresholdPercent: v("policies.claude_compaction.threshold_percent") as number,
          preCompactInstruction: v("policies.claude_compaction.pre_compact_instruction") as string,
          compactInstruction: v("policies.claude_compaction.compact_instruction") as string,
          messageInline: v("policies.claude_compaction.message_inline") as string,
          messageFilePath: v("policies.claude_compaction.message_file_path") as string,
          postRestoreAuditInstruction: v("policies.claude_compaction.post_restore_audit_instruction") as string,
        },
        idleGateQitem: {
          scanIntervalSeconds: v("policies.idle_gate_qitem.scan_interval_seconds") as number,
          activeWakeIntervalSeconds: v("policies.idle_gate_qitem.active_wake_interval_seconds") as number,
          autoRegister: v("policies.idle_gate_qitem.auto_register") as string,
          optInSessions: v("policies.idle_gate_qitem.opt_in_sessions") as string,
        },
        edg: {
          guardedExecEnabled: v("policies.edg.guarded_exec_enabled") as boolean,
          allowedCommands: v("policies.edg.allowed_commands") as string,
          preToolUseGuard: v("policies.edg.pre_tool_use_guard") as string,
          maxWallCeilingMs: v("policies.edg.max_wall_ceiling_ms") as number,
        },
      },
      snapshots: {
        periodic: {
          enabled: v("snapshots.periodic.enabled") as boolean,
          intervalSeconds: v("snapshots.periodic.interval_seconds") as number,
          retentionKeep: v("snapshots.periodic.retention_keep") as number,
        },
      },
      terminal: {
        statusBar: v("terminal.status_bar") as boolean,
      },
      output: {
        compact: v("output.compact") as boolean,
        whoamiPeers: v("output.whoami_peers") as number,
      },
      provider: {
        usageWindows: v("provider.usage_windows") as boolean,
      },
      usage: {
        piCostFacts: v("usage.pi_cost_facts") as boolean,
        piOpenRouterCharge: v("usage.pi_openrouter_charge") as boolean,
      },
      simulators: {
        sizeCapGb: v("simulators.size_cap_gb") as number,
        claimDirs: v("simulators.claim_dirs") as string,
      },
      retention: {
        enabled: v("retention.enabled") as boolean,
        transitionsDays: v("retention.transitions_days") as number,
        watchdogDays: v("retention.watchdog_days") as number,
        watchdogKeepPerJob: v("retention.watchdog_keep_per_job") as number,
        usageSamplesDays: v("retention.usage_samples_days") as number,
        batchSize: v("retention.batch_size") as number,
      },
      queue: {
        pickupStallThresholdMinutes: v("queue.pickup_stall_threshold_minutes") as number,
        stuckSweepIntervalSeconds: v("queue.stuck_sweep_interval_seconds") as number,
        stuckSweepUnclaimedAgeMinutes: v("queue.stuck_sweep_unclaimed_age_minutes") as number,
        wakeRetryIntervalSeconds: v("queue.wake_retry_interval_seconds") as number,
        wakeRetryCap: v("queue.wake_retry_cap") as number,
        wakeUnconfirmedWindowMinutes: v("queue.wake_unconfirmed_window_minutes") as number,
        wakeSwapGraceSeconds: v("queue.wake_swap_grace_seconds") as number,
        wakeHumanRung: v("queue.wake_human_rung") as string,
      },
      idleAlert: {
        minutes: v("idle_alert.minutes") as number,
        seats: v("idle_alert.seats") as string,
      },
      seatTasks: {
        command: v("seat_tasks.command") as string,
        promptMinutes: v("seat_tasks.prompt_minutes") as number,
      },
    };
  }

  /**
   * Resolve a single key with its source. Used by the daemon HTTP route
   * + UI Settings panel for honest provenance display (env / file /
   * default).
   */
  resolveWithSource(key: string): ResolvedSetting {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: dynamic class resolves file-or-default (no env in v1).
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const fcDyn = this.readConfigFile();
      const fileVal = getNestedValue(fcDyn, ["feed", "subscriptions", feedHost.hostId, "enabled"]);
      if (typeof fileVal === "boolean") return { value: fileVal, source: "file", defaultValue: false };
      return { value: false, source: "default", defaultValue: false };
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    const fileConfig = this.readConfigFile();
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;
    return this.resolveOne(key, fileConfig, workspaceRoot);
  }

  /** Resolve all valid keys with sources. Convenience for the UI. */
  resolveAllWithSource(): Record<ValidKey, ResolvedSetting> {
    const fileConfig = this.readConfigFile();
    const workspaceRoot = this.resolveOne("workspace.root", fileConfig, DEFAULT_WORKSPACE_ROOT).value as string;
    const out = {} as Record<ValidKey, ResolvedSetting>;
    for (const key of VALID_KEYS) {
      out[key] = this.resolveOne(key, fileConfig, workspaceRoot);
    }
    return out;
  }

  private resolveOne(key: ValidKey, fileConfig: Record<string, unknown>, workspaceRoot: string): ResolvedSetting {
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      return this.resolveContextPressurePair(fileConfig, workspaceRoot)[key];
    }
    return this.resolveOneUnpaired(key, fileConfig, workspaceRoot);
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
    process.stderr.write(
      `[openrig-config] context-pressure policy rejected: ${contextPressureConflict(warning.value, critical.value)}; falling back to 95/99 defaults\n`,
    );
    return {
      [warningKey]: { value: 95, source: "default", defaultValue: 95 },
      [criticalKey]: { value: 99, source: "default", defaultValue: 99 },
    };
  }

  private resolveOneUnpaired(key: ValidKey, fileConfig: Record<string, unknown>, workspaceRoot: string): ResolvedSetting {
    const defaultValue = getDefaultValue(key, workspaceRoot);
    // 1. Environment variable — validate. On invalid env, drop the
    //    override and fall through to file/default (safer-failure than
    //    crashing or accepting a bad value). Warn so the operator sees
    //    the misconfigured env on stderr.
    const envVal = readSettingEnv(key);
    if (envVal !== undefined && envVal !== "") {
      try {
        return { value: coerceAndValidate(key, envVal, workspaceRoot), source: "env", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[openrig-config] env override for ${key} rejected: ${reason}; falling back to file/default\n`,
        );
      }
    }
    // 2. Config file
    const fileVal = getNestedValue(fileConfig, KEY_TO_PATH[key]);
    if (fileVal !== undefined && fileVal !== null && fileVal !== "") {
      const legacyDefault = deriveLegacyWorkspaceDefault(key, workspaceRoot);
      if (legacyDefault !== null && fileVal === legacyDefault) {
        return { value: defaultValue, source: "default", defaultValue };
      }
      // Validate the file-source value too. Hand-edited config.json with
      // a bad threshold (e.g. thresholdPercent: 0 or "80abc") falls back
      // to default rather than poisoning the trigger contract.
      try {
        validateTypedFileValue(key, fileVal as string | number | boolean);
        return { value: fileVal as string | number | boolean, source: "file", defaultValue };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[openrig-config] file value for ${key} rejected: ${reason}; falling back to default\n`,
        );
      }
    }
    // 3. Default
    return { value: defaultValue, source: "default", defaultValue };
  }

  /** A key's value exactly as set, env then file, with no validation and no fallback to the default (the daemon's
   *  SettingsStore.resolveRawStrict). For a reader that must refuse an invalid value rather than run on the default
   *  (workspaces-vqugr: policies.edg.pre_tool_use_guard). Throws on an unknown key or a malformed config file. */
  resolveRawStrict(key: string): { readonly source: "env" | "file" | "unset"; readonly raw: unknown } {
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    const envVal = readSettingEnv(key);
    if (envVal !== undefined && envVal !== "") return { source: "env", raw: envVal };
    const fileVal = getNestedValue(this.readConfigFile(), KEY_TO_PATH[key]);
    if (fileVal !== undefined && fileVal !== null && fileVal !== "") return { source: "file", raw: fileVal };
    return { source: "unset", raw: undefined };
  }

  get(key: string): string | number | boolean {
    return this.resolveWithSource(key).value;
  }

  set(key: string, value: string): void {
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: the registered dynamic class is accepted; every other
    // unknown key keeps the reject-loud behavior below byte-for-byte.
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      const coercedDyn = coerceFeedHostSubscriptionValue(key, value);
      const fcDyn = this.readConfigFile();
      setNestedValue(fcDyn, ["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      mkdirSync(dirname(this.configPath), { recursive: true });
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      this.verifyPersisted(["feed", "subscriptions", feedHost.hostId, "enabled"], coercedDyn);
      return;
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    const fileConfig = this.readConfigFile();
    const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
    const workspaceRoot = nonEmpty(getNestedValue(fileConfig, KEY_TO_PATH["workspace.root"]) as string | undefined)
      ?? nonEmpty(readOpenRigEnv(ENV_MAP["workspace.root"].primary, ENV_MAP["workspace.root"].legacy))
      ?? DEFAULT_WORKSPACE_ROOT;
    const coerced = coerceAndValidate(key, value, workspaceRoot);
    setNestedValue(fileConfig, KEY_TO_PATH[key], coerced);
    if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
      const warning = (getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.warning_percent"])
        ?? getDefaultValue("health.context_pressure.warning_percent", workspaceRoot)) as number;
      const critical = (getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.critical_percent"])
        ?? getDefaultValue("health.context_pressure.critical_percent", workspaceRoot)) as number;
      if (warning >= critical) {
        throw new Error(`Invalid context-pressure policy: ${contextPressureConflict(warning, critical)}`);
      }
    }
    mkdirSync(dirname(this.configPath), { recursive: true });
    this.writeConfig(JSON.stringify(fileConfig, null, 2) + "\n");
    this.verifyPersisted(KEY_TO_PATH[key], coerced);
  }

  /**
   * Clear an override. Without a key argument, deletes the whole config
   * file (revert all to defaults). With a key, removes just that key
   * from the config file.
   */
  reset(key?: string): void {
    if (key === undefined) {
      try { unlinkSync(this.configPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return;
    }
    const removedMessage = removedContextSettingMessage(key);
    if (removedMessage) throw new Error(removedMessage);
    // OPR.0.4.4.15: dynamic-class reset removes the whole host node.
    const feedHost = parseFeedHostSubscriptionKey(key);
    if (feedHost) {
      if (!existsSync(this.configPath)) return;
      const fcDyn = this.readConfigFile();
      const subsParent = getNestedValue(fcDyn, ["feed", "subscriptions"]) as Record<string, unknown> | undefined;
      if (Array.isArray(subsParent) && feedHost.hostId === "length") {
        throw new TypeError("Cannot delete property 'length' of [object Array]");
      }
      // This parsed value is immediately serialized: undefined omits object
      // members and leaves null slots in arrays, just as a deleted member does.
      if (subsParent && feedHost.hostId in subsParent) subsParent[feedHost.hostId] = undefined;
      this.writeConfig(JSON.stringify(fcDyn, null, 2) + "\n");
      return;
    }
    if (!isValidKey(key)) {
      throw new Error(`Unknown config key "${key}". Valid keys: ${VALID_KEYS.join(", ")}`);
    }
    if (!existsSync(this.configPath)) return;
    const fileConfig = this.readConfigFile();
    const parts = KEY_TO_PATH[key];
    const parentParts = parts.slice(0, -1);
    const leaf = parts.at(-1);
    if (leaf === undefined) {
      throw new Error(`Invalid config path for key "${key}"`);
    }
    const parent = getNestedValue(fileConfig, parentParts) as Record<string, unknown> | undefined;
    if (parent && leaf in parent) {
      // The config is serialized after validation; undefined removes the JSON member.
      parent[leaf] = undefined;
      if (key === "health.context_pressure.warning_percent" || key === "health.context_pressure.critical_percent") {
        const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
        const workspaceRoot = nonEmpty(getNestedValue(fileConfig, KEY_TO_PATH["workspace.root"]) as string | undefined)
          ?? nonEmpty(readOpenRigEnv(ENV_MAP["workspace.root"].primary, ENV_MAP["workspace.root"].legacy))
          ?? DEFAULT_WORKSPACE_ROOT;
        const warning = (getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.warning_percent"])
          ?? getDefaultValue("health.context_pressure.warning_percent", workspaceRoot)) as number;
        const critical = (getNestedValue(fileConfig, KEY_TO_PATH["health.context_pressure.critical_percent"])
          ?? getDefaultValue("health.context_pressure.critical_percent", workspaceRoot)) as number;
        if (warning >= critical) {
          throw new Error(`Invalid context-pressure policy: ${contextPressureConflict(warning, critical)}`);
        }
      }
    }
    this.writeConfig(JSON.stringify(fileConfig, null, 2) + "\n");
  }

  private readConfigFile(): Record<string, unknown> {
    let parsed: Record<string, unknown> = {};
    const raw = readConfigText(this.configPath);
    if (raw !== null) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error(
          `Config file at ${this.configPath} is malformed. Fix the JSON or reset with: rig config reset`
        );
      }
    }
    assertNoRemovedContextSetting(parsed);
    return parsed;
  }
}

// --- User Settings v0: named-pair decoder ---
//
// `files.allowlist` and `progress.scan_roots` are stored as the same
// comma-separated `name:/abs/path` strings UEP introduced via env var.
// This helper decodes the raw string into structured pairs. Invalid
// entries (no colon, empty name/path) are silently skipped per UEP
// convention; duplicate names: last wins.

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

/**
 * workspaces-o9o.160: config.json is read under the credential rule (it chooses the daemon URL the CLI dials). It may be
 * a link (the writer follows one by design: atomic-text-write.ts), whose real target is judged; group/other write on that file of
 * ours is narrowed, never refused. Null when absent; a refusal (another user's file, not a plain file, too large) throws, naming
 * the file and the fix.
 */
function readConfigText(configPath: string): string | null {
  const read = readOwnFile(configPath, OPENRIG_CONFIG_POLICY);
  if (read.ok) return read.content;
  if (read.problem === "missing") return null;
  throw new Error(`refusing to read the OpenRig config: ${read.message}`);
}

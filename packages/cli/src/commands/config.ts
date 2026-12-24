import { existsSync } from "node:fs";
import { Command } from "commander";
import { ConfigStore, VALID_KEYS, type ResolvedSetting, type ValidKey } from "../config-store.js";
import { initWorkspaceCommand } from "./config-init-workspace.js";

function formatRow(key: string, value: unknown): string {
  return `${key.padEnd(28)} ${String(value)}`;
}

function summarizeSettings(store: ConfigStore): Record<ValidKey, ResolvedSetting> {
  return store.resolveAllWithSource();
}

// These settings remain boot-only; capture interval/line settings reload live.
const BOOT_ONLY_KEYS = ["daemon.port", "daemon.host", "db.path"];
const BOOT_ONLY_PREFIXES = ["transcripts.enabled", "transcripts.path"];

function isBootOnlyKey(key: string): boolean {
  return BOOT_ONLY_KEYS.includes(key) || BOOT_ONLY_PREFIXES.some((p) => key.startsWith(p));
}

/** Warnings for a `simulators.claim_dirs` value: each listed directory that does not exist now. Warn only; a guard's directory may be absent between runs. */
export function claimDirWarnings(value: string, exists: (p: string) => boolean = existsSync): string[] {
  return value.split(",").map((d) => d.trim()).filter((d) => d.length > 0 && !exists(d))
    .map((d) => `warning: simulators.claim_dirs lists '${d}', which does not exist; it claims nothing until it does (a typo here switches that protection off).`);
}

export function configCommand(
  configPath?: string,
  deps?: {
    /** SWEEP-c test seam: is a daemon currently running? Production probes healthz. */
    probeDaemonRunning?: () => Promise<boolean>;
  },
): Command {
  const cmd = new Command("config").description("Inspect and change OpenRig configuration");
  const store = new ConfigStore(configPath);
  const probeDaemonRunning = deps?.probeDaemonRunning ?? (async () => {
    try {
      const { getDaemonStatus } = await import("../daemon-lifecycle.js");
      const { realDeps } = await import("./daemon.js");
      const status = await getDaemonStatus(realDeps());
      return status.state === "running";
    } catch {
      return false; // probe failure = no notice (never a false claim)
    }
  });

  cmd
    .option("--json", "JSON output for agents (resolved RiggedConfig)")
    .option("--with-source", "Include source/default per key (honest provenance)")
    .addHelpText("after", `
Examples:
  rig config                                 # show all resolved config
  rig config --json                          # JSON RiggedConfig (structured)
  rig config --json --with-source            # JSON per-key with source + default
  rig config get daemon.port                 # read a single key
  rig config get workspace.slices_root --show-source
  rig config set daemon.port 7434            # change a value
  rig config set workspace.slices_root /path # configure a workspace path
  rig config reset                           # delete config file, revert all to defaults
  rig config reset workspace.slices_root     # clear one key, revert to default
  rig config init-workspace                  # scaffold a repo-ready project workspace

Keys:
  daemon.*               port, host
  daemon.record_blocks   when the daemon stops answering for a second or more, record which of its functions held it, in logs/slow-operations.jsonl (default off; the operator restarts the daemon to apply)
  db.path
  transcripts.*          enabled, path, lines, poll_interval_seconds
                         (lines/poll_interval set scrollback CAPTURE depth + cadence.
                         Thin CLAUDE transcripts usually are NOT these — they mean the
                         seat's fullscreen renderer, whose alternate screen emits no
                         scrollback. OpenRig launches Claude with
                         CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 by default; set
                         OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0 to opt back into fullscreen.)
  workspace.*            root, slices_root, steering_path, specs_root,
                         projects_root, catalog_path, operator_seat_name
  topology.root          the topology tree root (instance altitude at its top; default $OPENRIG_HOME/topology)
  context.root           addressable context library for 'rig context add' (default $OPENRIG_HOME/context)
  context.system_world   default System World, replacement manifest path, or disabled
  skills.root            versioned skill catalog (default $OPENRIG_HOME/skills)
  onboarding.default_pack.enabled  deliver the two-part fresh-seat mental-model pack (default on)
  health.context_pressure.*        context-pressure warning/critical percentages (defaults 95/99)
  health.conversation_size.large_bytes  conversation-size notice threshold in bytes (default 33554432)
  files.allowlist        name:/abs/path,name:/abs/path
  progress.scan_roots    name:/abs/path,name:/abs/path
  ui.timezone            TUI IANA timezone (default this machine's timezone; reopen TUI after changing)
  ui.enabled             serve the web UI and its terminal WebSocket (default off; the operator restarts the daemon to apply)
  ui.preview.*           refresh_interval_seconds, max_pins, default_lines
  ui.terminal.*          max_live_terminals (the legacy web client's live-terminal cap; unset uses the client's own default)
  recovery.*             auto_drive_provider_prompts, provider_auth_env_allowlist,
                         post_restart_prompt (tell a seat a restore resumed that it was restarted and its background work killed; default on)
  identity.seat_credential.enforce  acting routes that refuse a seat name its launch credential does not prove (default none: label only)
  transport.native_claude  deliver messages to Claude seats through their inbox socket, paste where a seat is ineligible (default on; a seat launched before enabling stays on paste)
  transport.message_pump   resend each message to a gated seat until its gate records the id; read at boot; a seat with no gate is unchanged (default on)
  transport.codex_socket   launch each Codex seat under hc on its own app-server socket; read at each launch; a seat launched before stays on paste (default off)
  agents.*               advisor_session, operator_session
  pi.operator_login_dir  the host's operator Pi login folder (holds auth.json, models.json); when set, each Pi seat's auth.json is linked to it at every launch, SHARING the login with the operator (default unset = no link; see docs/reference/pi-operator-login.md)
  feed.subscriptions.*   action_required, approvals, shipped, progress, audit_log
  runtime.codex.*        hooks_enabled
  runtime.agy.pre_tool_use_guard
                         JSON argv array with an absolute executable path injected into every agy seat's generated .agents/hooks.json as a fail-closed PreToolUse guard (default unset)
  runtime.readiness_timeout_seconds
                         harness readiness window for new seats and handover successors (1–600; default 30)
  workflow.*             exception_routing (orchestrator | human_only — the maturity-dial host default)
  policies.claude_compaction.*
                         enabled, threshold_percent, compact_instruction,
                         message_inline, message_file_path
  policies.idle_gate_qitem.scan_interval_seconds
  policies.idle_gate_qitem.active_wake_interval_seconds
  policies.edg.guarded_exec_enabled
                         allow guarded_exec workflow steps to run (default off; off refuses guarded_exec; child env is stripped empty by default — programs needing PATH/HOME/LANG must list them in allowed_env)
  policies.edg.allowed_commands
                         JSON object mapping each rig name to its allowlisted guarded_exec argv prefixes (default empty).
                         Only argv[0]'s name and resolved realpath are checked, never the file's contents: allowlisting
                         a script allowlists its interpreter and whatever the script runs
  policies.edg.pre_tool_use_guard
                         JSON argv array with an absolute executable path (e.g. bash-guard): every rig graph and guarded_exec step is put to it as a fail-closed PreToolUse guard (default unset)
  policies.edg.max_wall_ceiling_ms
                         the most a rig graph's max_wall_ms may be on this host, in ms (default 1800000 = 30 min; 1800000..14400000,
                           a value over 4 h is refused; read on every graph run, validate and resume; an invalid value is dropped as for every key)
  snapshots.periodic.*   enabled, interval_seconds, retention_keep
  queue.*                pickup_stall_threshold_minutes (S04 pickup-receipt stall threshold),
                         stuck_sweep_interval_seconds, stuck_sweep_unclaimed_age_minutes (S02 standing stuck sweep),
                         wake_retry_interval_seconds, wake_retry_cap, wake_unconfirmed_window_minutes,
                         wake_swap_grace_seconds (S01 wake-or-escalate ladder),
                         wake_human_rung (always | explicit-only — post agent-to-agent escalations to a person;
                           under explicit-only, an ask that needs a person must be addressed to the person;
                           without a human registry, explicit-only posts everything, as always does)
  idle_alert.*           minutes (tell a seat's orchestrator when a watched seat has been idle this long with no queue work and no
                           background job, once per idle spell; 0 turns it off, the default),
                         seats (comma-separated logical-id prefixes of the seats to watch, e.g. build.impl,build.ux,verify.;
                           empty watches none)
  seat_tasks.*           command (the host's tracker command that reports a seat's open tasks: a JSON argv array whose first element is an
                           absolute program path, run without a shell; empty turns it off, the default, and the queue alone then represents a seat),
                         prompt_minutes (tell a seat's Chief of Staff, once per spell, when a live seat has had no open task this long; OpenRig
                           removes nothing; 0 turns it off, the default)
  simulators.*           size_cap_gb (erase a seat's SHUT DOWN iOS simulator bigger than this many GB; default 20, 0 turns the cap off),
                         claim_dirs (comma-separated absolute dirs whose entries claim simulators: a test guard's lock/queue dirs; a claimed device is never erased)
  retention.*            enabled, transitions_days, watchdog_days, usage_samples_days (default 14),
                         watchdog_keep_per_job, batch_size
  launch.non_interruptive  accept harness first-launch warnings at full bypass for new rigs (default off)
  terminal.status_bar    show the inner tmux status bar on launch (default off)
  output.compact         short default output for queue writes, queue show, queue transitions and whoami peers; --full restores today's output (default off)
  output.whoami_peers    with output.compact on, how many peers rig whoami --json lists, edge peers first; --all-peers lists all (default 8)
  provider.usage_windows Codex and Claude usage windows in rig provider status (Codex read on request; Claude from its seats' status lines) (default off)
  usage.pi_cost_facts    Pi seats report model-priced cost from their persisted session entries to rig usage cost (default off)
  usage.pi_openrouter_charge  with usage.pi_cost_facts on, Pi seats look up OpenRouter's actual charge for their requests, shown beside the estimate (default off; off stops new lookups and posts, outcomes recorded while it was on stay visible)

Precedence: CLI flag > environment variable > config file > default`)
    .action((opts: { json?: boolean; withSource?: boolean }) => {
      try {
        if (opts.withSource) {
          const all = summarizeSettings(store);
          if (opts.json) {
            console.log(JSON.stringify(all, null, 2));
          } else {
            for (const key of VALID_KEYS) {
              const r = all[key];
              console.log(formatRow(key, `${String(r.value)}  (source: ${r.source})`));
            }
          }
          return;
        }
        // Default: structured RiggedConfig output (preserves pre-v0
        // bare-action shape so existing scripts / tests keep working).
        const config = store.resolve();
        if (opts.json) {
          console.log(JSON.stringify(config, null, 2));
        } else {
          const all = summarizeSettings(store);
          for (const key of VALID_KEYS) {
            const r = all[key];
            console.log(formatRow(key, `${String(r.value)}  (source: ${r.source})`));
          }
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  const getCmd = new Command("get")
    .argument("<key>", "Config key (e.g. daemon.port)")
    .option("--json", "JSON output with value + source + default")
    .option("--show-source", "Print value + source on a single line")
    .description("Read a single config value")
    .action((key: string, opts: { json?: boolean; showSource?: boolean }) => {
      try {
        if (opts.json || cmd.opts<{ json?: boolean }>().json) {
          console.log(JSON.stringify(store.resolveWithSource(key), null, 2));
          return;
        }
        if (opts.showSource) {
          const r = store.resolveWithSource(key);
          console.log(`${String(r.value)}\t(source: ${r.source})`);
          return;
        }
        console.log(String(store.get(key)));
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  const setCmd = new Command("set")
    .argument("<key>", "Config key (e.g. daemon.port)")
    .argument("<value>", "Value to set")
    .description("Set a config value")
    .action(async (key: string, value: string) => {
      try {
        store.set(key, value);
        console.log(`${key} = ${String(store.get(key))}`);
        if (key === "simulators.claim_dirs") for (const w of claimDirWarnings(value)) console.error(w);
        // SWEEP-c: boot-only key + running daemon = stale-until-restart; say so loudly.
        if (isBootOnlyKey(key) && (await probeDaemonRunning())) {
          console.error(`note: '${key}' is read at daemon BOOT — the running daemon keeps its current value; this takes effect on the next daemon restart, which the operator does from a shell outside any seat (a seat reports to the operator instead).`);
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  const resetCmd = new Command("reset")
    .argument("[key]", "Optional config key to reset (omit to reset entire file)")
    .description("Clear a config override (or delete the entire file when no key given)")
    .action((key: string | undefined) => {
      try {
        store.reset(key);
        if (key) {
          console.log(`${key} reset to default (${String(store.get(key))}).`);
        } else {
          console.log("Config reset to defaults.");
        }
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  cmd.addCommand(getCmd);
  cmd.addCommand(setCmd);
  cmd.addCommand(resetCmd);
  cmd.addCommand(initWorkspaceCommand(configPath));

  return cmd;
}

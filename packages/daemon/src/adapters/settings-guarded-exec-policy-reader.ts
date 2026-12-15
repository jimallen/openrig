// workspaces-q0ygw.3.2 (EDG P3b): operator-owned SettingsStore adapter for GuardedExecPolicyReader.
// Reads the two operator-owned keys (`policies.edg.guarded_exec_enabled` and per-rig `policies.edg.allowed_commands`)
// strictly from daemon settings — never from any file inside a seat-writable worktree. Fails closed on errors or unknown rigs.
import type { SettingsStore } from "../domain/user-settings/ports.js";
import {
  FAIL_CLOSED_GUARDED_EXEC_POLICY, GUARDED_EXEC_LIMITS, parseAllowedCommandsConfig,
  type GuardedExecAllowedCommand, type GuardedExecPolicy, type GuardedExecPolicyReader,
} from "../domain/workflow/ports.js";

type SettingsResolver = Pick<SettingsStore, "resolveOne" | "resolveRawStrict">;

export class SettingsGuardedExecPolicyReader implements GuardedExecPolicyReader {
  private readonly getSettings: () => SettingsResolver;

  constructor(settings: SettingsResolver | (() => SettingsResolver)) {
    this.getSettings = typeof settings === "function" ? settings : () => settings;
  }

  readForRig(rigName: string | null): GuardedExecPolicy {
    try {
      const store = this.getSettings();
      const enabledVal = store.resolveOne("policies.edg.guarded_exec_enabled").value;
      const enabled = enabledVal === true;
      const strictAllowed = store.resolveRawStrict("policies.edg.allowed_commands");
      const allowedRaw = strictAllowed.source === "unset" ? "" : strictAllowed.raw;
      if (typeof allowedRaw !== "string") return FAIL_CLOSED_GUARDED_EXEC_POLICY;
      const byRig = parseAllowedCommandsConfig(allowedRaw);
      const allowedCommands: readonly GuardedExecAllowedCommand[] =
        typeof rigName === "string" && rigName.length > 0 && Object.hasOwn(byRig, rigName)
          ? (byRig[rigName] ?? [])
          : [];
      return {
        enabled,
        allowedCommands,
        allowedEnvKeys: [],
        maxConcurrency: GUARDED_EXEC_LIMITS.defaultConcurrency,
        maxOutputBytes: GUARDED_EXEC_LIMITS.maxOutputBytes,
        defaultTimeoutMs: GUARDED_EXEC_LIMITS.defaultTimeoutMs,
        maxTimeoutMs: GUARDED_EXEC_LIMITS.maxTimeoutMs,
      };
    } catch {
      return FAIL_CLOSED_GUARDED_EXEC_POLICY;
    }
  }
}

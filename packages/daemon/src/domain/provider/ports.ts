// The provider context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of provider goes through this file.
export { commandBinarySha256, mcpArgFileProblem, mcpServerPlacementProblem, serializeMcpServer, validateMcpServersBlock } from "./codex/codex-mcp-servers.js";
export type { PathJudgeIo, SeatMcpSelection, SeatMcpServer } from "./codex/codex-mcp-servers.js";
export type { PiSkillOverride } from "./pi/pi-skills.js";

// Provider observations consumed by the seat activity and wake policies.
export { detectCodexLimitBanner } from "./codex-limit-banner.js";
export type { CodexLimitBanner } from "./codex-limit-banner.js";
export { deriveUsageLimitPools } from "./provider-signals.js";
export type { UsageLimitPool } from "./provider-signals.js";
/** Read provider signals and bindings for the wake policy. */
export type ProviderUsageRead = () => Promise<Pick<import("./provider-types.js").FourBlockReadModel, "signals" | "bindings">>;

// Provider-specific decisions shared by core launch and resume operations.
export { isClaudeChromeIntroduction } from "./claude/claude-chrome-introduction.js";
export { claudeCodeModePrefix } from "./claude/claude-code-mode.js";
export { claudeConfigDirLaunchRefusal, claudeHomeNoModelFinding, seatClaudeConfigDirEnv, daemonHomeForClaudeConfigDir, normalizeClaudeConfigDir } from "./claude/claude-config-dir.js";
export type { ClaudeHomeReader } from "./claude/claude-config-dir.js";
export { piLiveIdentityMatchesResume } from "./pi/pi-seat-identity.js";
export type { PiSeatIdentityReader } from "./pi/pi-seat-identity.js";
export { codexSeatHomePath, ensureCodexSeatHome, formatCodexUntrustedHooksRefusal } from "./codex/codex-seat-home.js";
export type { CodexSeatHomeFs, CodexUntrustedHook, CodexUntrustedHookReason } from "./codex/codex-seat-home.js";
export type { CodexConfigWritePolicy } from "./codex/codex-config-write-policy.js";

// Provider configuration and path-trust decisions shared across core workflows.
export { untrustedPathProblem, specFileTrustProblem, normalizeMcpServers } from "./codex/codex-mcp-servers.js";
export type { CodexMcpServers } from "./codex/codex-mcp-servers.js";
export { normalizePiSkills, piSkillsErrors } from "./pi/pi-skills.js";

// Provider validation and readiness decisions used during preflight and startup.
export { piVersionNotice } from "./pi/pi-version-notice.js";
export { isClaudeResumeType } from "./claude/claude-resume-type.js";
export { claudeConfigDirShapeError } from "./claude/claude-config-dir.js";

/** Keep the profile probe lazy: it is needed only for a Codex profile preflight. */
export type { CodexProfileLoadOutcome, CodexProfileProbe, CodexProfileProbeResult } from "./codex/codex-profile-preflight.js";
export async function verifyCodexProfileLoads(
  ...args: Parameters<typeof import("./codex/codex-profile-preflight.js").verifyCodexProfileLoads>
): ReturnType<typeof import("./codex/codex-profile-preflight.js").verifyCodexProfileLoads> {
  const { verifyCodexProfileLoads: verify } = await import("./codex/codex-profile-preflight.js");
  return verify(...args);
}
export { classifyAgyPaneActivity } from "./agy/agy-pane-patterns.js";
export { validateAgyExplicitSkillSource } from "./agy/agy-seat-home.js";
export type { AgyExplicitSkillSource } from "./agy/agy-seat-home.js";
export { parseAgyPreToolUseGuardCommand } from "./agy/agy-pre-tool-use-guard.js";
export type { AgyPreToolUseGuardSetting } from "./agy/agy-pre-tool-use-guard.js";
export { validateClaudeActivityHookDelivery } from "./claude/claude-activity-hooks.js";
export { mcpArgFilePins } from "./codex/codex-mcp-servers.js";
export type { McpArgFilePin } from "./codex/codex-mcp-servers.js";
export { applyClaudeCodeModeToLaunch, claudeCodeModeHomeRequirement } from "./claude/claude-code-mode.js";
export {
  CODE_MODE_SUPPORTED_RUNTIMES,
  applyCodeModeToLaunch,
  buildAgyCodeModeMcpConfigJson,
  stripAgyCodeModeMcpConfigJson,
  codeModeDriverOf,
  renderCodexNativeCodeModeArg,
  supportsCodeMode,
  type CodeModeDriver,
} from "./code-mode.js";
export {
  resolveCodeModeLaunchPin,
  resolveEffectiveCodeMode,
  resolveSpecCodeModeDeclaration,
  type EffectiveCodeModeInput,
} from "./code-mode-policy.js";
export { isCodexMidTurn } from "./codex/codex-pane-patterns.js";

// Provider value types named by core and provider-facing adapters.
export type { ClaudeManagedLaunch } from "./claude/claude-managed-launch.js";
export type { RunningCodexLaunch } from "./codex/running-codex-launch.js";
export type { ClaudeWindowSample } from "./claude-usage-windows.js";
export type { PiUsage, PiUsageEntry } from "./pi/pi-usage-ledger.js";
export { PiStoredNumericUnavailableError } from "./pi/pi-usage-ledger.js";
export { claudeActivityRelayPath, isClaudeActivityHooksResource } from "./claude/claude-activity-hooks.js";
export { hasCodexNetworkDefaultOverride } from "./codex/codex-network-default.js";
export { namesCodexSeatWrapper, codexServerWritableRoots, codexSocketRestartCauseFile, codexSocketServerLogFile } from "./codex/codex-seat-socket-launch.js";
export type { CodexSocketRelaunch, CodexSocketRestartCause } from "./codex/codex-seat-socket-launch.js";
export { claudeConfigDirFindings } from "./claude/claude-config-dir.js";
export { isValidMcpServerName, mcpRuntimeSupport, unsandboxedServerWarning } from "./codex/codex-mcp-servers.js";
export { providerWindowSamplesFromSignals } from "./provider-window-samples.js";
export { classifyAgyShellExit, type AgyShellExitClassification } from "./agy/agy-pane-patterns.js";
export { CODEX_MINIMUM_VERSION, checkCodexVersion, codexHcEligibility, codexHcLaunchRefusal, codexHcPreflight, type CodexHcEligibility, type CodexVersionCheck, type CodexVersionDetector } from "./codex/codex-hc-floor.js";
export { decideChargeTransition, type PiChargeStatus, type PiChargeTransitionDecision, type PiChargeTransitionFacts } from "./pi/pi-usage-ledger.js";
export { piCredentialLaunchGate, piCredentialSourceWith, type PiCredentialLaunchGate, type PiCredentialSource, type PiMetadataRead, type PiMetadataReader } from "./pi/pi-credential-gate.js";
export { piSeatCredentialRefusalWith, planAndLinkPiOperatorLogin, type LinkPiOperatorLoginResult, type PiOperatorLoginPort, type PiSeatCredentialReader } from "./pi/pi-operator-login.js";

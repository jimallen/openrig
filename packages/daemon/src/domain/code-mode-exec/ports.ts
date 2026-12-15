// workspaces-q0ygw.5: Published contract (`ports.ts`) for the `code-mode-exec` bounded context (Q001).
export {
  ALLOWED_GIT_SUBCOMMANDS,
  CODE_MODE_LIMITS,
  GIT_CONFIG_PREFLIGHT_ARGS,
  GIT_HOST_SAFETY_OVERRIDES,
  GIT_REPO_CONFINEMENT_PREFLIGHT_ARGS,
  WORKSPACE_SKIP_DIRS,
  auditGitRepoConfigForCodeMode,
  buildSafeGitEnv,
  buildWorkerPermissionArgs,
  buildWorkerStrippedEnv,
  capCodeModeExecOutput,
  clampCodeModeTimeout,
  filterGitOutputSecretPaths,
  isSecretPath,
  isSecretPathSegment,
  isSkippedWorkspaceDir,
  redactSecretTokens,
  truncateUtf8Output,
  utf8ByteLength,
  validateCodeModeScript,
  validateConfinedGitDirs,
  validateGitConfinementUnchanged,
  validateGrepPattern,
  validateReadOnlyGitArgs,
  validateReadOnlyRigArgs,
  validateWorkspaceRelativePath,
  type GitConfinementSnapshot,
  type GitPathStatFingerprint,
  type GitRepoConfinementResult,
  type GitRepoConfigAuditResult,
  type GitValidationResult,
  type PathCheckResult,
  type RigValidationResult,
} from "./policy.js";

export interface CodeModeExecRequest {
  readonly code: string;
  readonly workspaceRoot: string;
  readonly timeoutMs?: number | undefined;
}

export type CodeModeExecResult =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly logs: readonly string[];
      readonly truncated: boolean;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "ast_guard_blocked"
        | "invalid_workspace"
        | "permission_model_inactive"
        | "timeout"
        | "runtime_error"
        | "worker_failed";
      readonly error: string;
      readonly logs: readonly string[];
      readonly durationMs: number;
    };

export interface CodeModeExecutorPort {
  execute(req: CodeModeExecRequest): Promise<CodeModeExecResult>;
}

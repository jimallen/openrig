// workspaces-q0ygw.5: Published contract (`ports.ts`) for the `code-mode-exec` bounded context (Q001).
// Phase 1 ships without git reading (deferred to a dedicated follow-on design+build unit).
export {
  CODE_MODE_LIMITS,
  WORKSPACE_SKIP_DIRS,
  buildWorkerEnvironmentGrant,
  buildWorkerSandboxGrant,
  capCodeModeExecOutput,
  clampCodeModeTimeout,
  isSecretPath,
  isSecretPathSegment,
  isSkippedWorkspaceDir,
  redactSecretTokens,
  truncateUtf8Output,
  utf8ByteLength,
  validateCodeModeScript,
  validateGrepPattern,
  validateReadOnlyRigArgs,
  validateWorkspaceRelativePath,
  type PathCheckResult,
  type RigValidationResult,
  type WorkerEnvironmentGrant,
  type WorkerSandboxGrant,
} from "./policy.js";

export { ReadCoverage, type IncompleteRead, type ReadLimit, type SkipReason } from "./read-coverage.js";

export { isAtOrUnder, isRepositoryCopiesDir, isRigWorktreePath, repositoryOfSeatLayout, seatGitCall } from "./seat-repository.js";

export {
  CODE_MODE_EXEC_BODY_MAX_BYTES,
  CODE_MODE_EXEC_ERROR_CODES,
  CODE_MODE_EXEC_MAX_BRIDGE_CALLS,
  CODE_MODE_EXEC_MAX_DURATION_MS,
  CodeModeExecInputError,
  InMemoryCodeModeExecStore,
  OPENRIG_CODE_EXEC_RUNTIMES,
  OPENRIG_CODE_EXEC_TOOL_NAME,
  isMeasuredCodeModeRuntime,
  parseCodeModeExecInvocationInput,
  usesNativeClaudeCodeMode,
  usesNativeCodexCodeMode,
  usesOpenRigCodeExec,
  type AuthenticatedCodeModeSeat,
  type CodeModeExecErrorCode,
  type CodeModeExecStore,
  type StoredCodeModeExecInvocation,
} from "./invocations.js";

export {
  EMPTY_CODEX_NATIVE_EXEC_READER,
  NATIVE_CODEX_EXEC_TOOL_NAME,
  codexExecCellCounts,
  earliestRolloutRecordTime,
  parseCodexRolloutExecCellLine,
  parseCodexRolloutExecCells,
  rolloutCoversWindow,
  type CodexExecScriptAnalyzer,
  type CodexExecScriptFacts,
  type CodexNativeExecReader,
  type CodexRolloutCoverage,
  type CodexRolloutCoverageStatus,
  type NativeCodexExecCell,
  type NativeCodexExecRead,
} from "./native-codex-exec.js";

export {
  CLAUDE_TRANSCRIPT_DISORDER_MS,
  ClaudeTranscriptTally,
  NATIVE_CLAUDE_REPL_TOOL_NAME,
  claudeTranscriptCoveredSince,
  claudeTranscriptCoversWindow,
  type ClaudeNativeReplReader,
  type ClaudeTranscriptCoverage,
  type ClaudeTranscriptCoverageStatus,
  type NativeClaudeReplFact,
  type NativeClaudeReplRead,
  type NativeClaudeReplScope,
} from "./native-claude-repl.js";

export { codeModeCallEvidence, type CodeModeCallEvidence } from "./call-evidence.js";

import type { IncompleteRead } from "./read-coverage.js";

export interface CodeModeExecRequest {
  readonly code: string;
  readonly workspaceRoot: string;
  readonly timeoutMs?: number | undefined;
}

export type CodeModeExecResult =
  | {
      readonly ok: true;
      /** Listings and searches that stopped at a limit or passed something over, in call order; absent when every one was whole. */
      readonly incompleteReads?: readonly IncompleteRead[] | undefined;
      readonly value: unknown;
      readonly logs: readonly string[];
      readonly truncated: boolean;
      readonly durationMs: number;
      readonly bridgeCalls?: number | undefined;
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
      readonly bridgeCalls?: number | undefined;
    };

export interface CodeModeExecutorPort {
  execute(req: CodeModeExecRequest): Promise<CodeModeExecResult>;
}

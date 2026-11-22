const CLAUDE_TYPES = new Set(["claude_name", "claude_id"]);

/** The legacy name and native ID are both supported Claude resume inputs. */
export function isClaudeResumeType(resumeType: string | null | undefined): boolean {
  return resumeType != null && CLAUDE_TYPES.has(resumeType);
}

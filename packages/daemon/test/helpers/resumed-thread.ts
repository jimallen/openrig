import type { CodexThreadLook } from "../../src/domain/context-usage-sources.js";

/** The thread a Codex seat resumes, whose rollout the look for it found. */
export const resumedThread = (rolloutPath: string, id = "thread-1"): { id: string; look: CodexThreadLook } => ({ id, look: { kind: "found", rolloutPath } });

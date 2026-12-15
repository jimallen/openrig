// workspaces-pocg.3, hexagonal burn-down: what the restore orchestrator needs of each runtime's resume. The domain declares these ports (it
// named the adapter classes before); the adapters in src/adapters/*-resume.ts `implements` them, so the compiler holds each signature to the
// port, and the composition root (startup.ts) hands the adapters in.
import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { ClaudeLaunchedProcess } from "./native-process-lineage.js";
import type { SeatMcpSelection } from "./provider/ports.js";
import type { SessionName } from "./session-name.js";

/** How one resume ended. `launchedProcess` (Claude): the process this resume's own identity check observed (#1077). `warnings`:
 *  observations that did not fail the resume (an unreadable settle read). `attention_required` is non-terminal: a chooser or an
 *  inconclusive observation must preserve the launch, and attention is not proof of native identity or successful continuity. */
export type ResumeResult =
  | { ok: true; appliedLaunch?: AppliedLaunchObservation; launchedProcess?: ClaudeLaunchedProcess; warnings?: string[] }
  | { ok: false; code: "attention_required"; message: string; evidence?: string; paneTail?: string }
  | { ok: false; code: string; message: string };

/** The seat's persisted resolved launch posture (OPR.0.4.8.3 Seam B). */
export type ResumePosture = "floor" | "full_bypass" | "auto";

/** Claude Code's resume. Every parameter after `cwd` is trailing and optional, so a caller that does not pass one keeps the launch command
 *  byte-identical. */
export interface ClaudeSeatResume {
  canResume(resumeType: string | null, resumeToken: string | null): boolean;
  resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    resolvedPosture?: ResumePosture,
    model?: string | null,
    selectedPermissionMode?: string,
    nodeId?: string,
    effort?: string | null,
    nonInterruptive?: boolean,
    kernelAuthority?: boolean,
    teamPermissionDefault?: boolean,
    remoteControl?: boolean,
    askInModal?: boolean,
    codeMode?: boolean,
    chrome?: boolean,
  ): Promise<ResumeResult>;
}

/** Codex's resume (`codex_last` needs no token; `codex_id` does). */
export interface CodexSeatResume {
  canResume(resumeType: string | null, resumeToken: string | null): boolean;
  resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    codexConfigProfile?: string | null,
    resolvedPosture?: ResumePosture,
    model?: string | null,
    effort?: string | null,
    nonInterruptive?: boolean,
    kernelAuthority?: boolean,
    teamPermissionDefault?: boolean,
    mcpServers?: SeatMcpSelection,
    codeMode?: boolean,
  ): Promise<ResumeResult>;
}

/** Pi's resume, and omp's (an omp seat resumes the way a Pi seat does). */
export interface PiSeatResume {
  canResume(resumeType: string | null, resumeToken: string | null): boolean;
  resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    resolvedPosture?: ResumePosture,
    codeMode?: boolean,
  ): Promise<ResumeResult>;
}

/** Antigravity CLI (`agy`) resume by conversation ID (`agy_id`). */
export interface AgySeatResume {
  canResume(resumeType: string | null, resumeToken: string | null): boolean;
  resume(
    tmuxSessionName: SessionName,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    resolvedPosture?: ResumePosture,
    effort?: string | null,
    codeMode?: boolean,
  ): Promise<ResumeResult>;
}

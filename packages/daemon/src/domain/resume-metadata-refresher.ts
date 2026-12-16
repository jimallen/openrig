import { claudeCodeModePrefix } from "./provider/ports.js";
import type { HostEnvironment } from "./host-environment.js";
import { UNAVAILABLE_PROCESS_TABLE, type ProcessTable } from "./process-table.js";
import nodePath from "node:path";
import type { SessionRecords } from "./session-records.js";
import { describeResumeTokenRefusal, resumeTokenNotRecorded } from "./session-registry.js";
import type { ResumeTokenWrite } from "./resume-token-policy.js";
import { typedShellLine } from "./typed-shell-line.js";
import {
  CodexThreadIdResolver,
  UNAVAILABLE_HOME_RESOLVER,
  type CodexThreadLogStore,
  type ResolveHomeDirByPid,
} from "./codex-thread-id.js";
import {
  assessNativeResumeProbe,
  buildNativeResumeCommand,
  isProbeShellReady,
} from "./native-resume-probe.js";
import { runAsyncSite } from "./sync-site-wrap.js";
import { withTrueStartTimes } from "./process-start-clock.js";
import { claudeSidecarAge, type ResumeTokenCaptureDeps } from "./resume-token-capture.js";
import { observeClaudePaneRuntime, reportProcessTableFailure, reportProcessTableRead, type NativeProcessLister } from "./native-process-lineage.js";
import { validateResumeToken, isTypedResumeWord, observedResumeTokenToWrite } from "./resume-token-validation.js";
import type { PaneObservation, SeatDelivery, SessionLifecycle } from "./seat-terminal.js";
import type { SessionName } from "./session-name.js";

/** What this file needs of a seat's terminal: SeatDelivery, PaneObservation, SessionLifecycle (domain/seat-terminal.ts). */
type SeatTerminal = SeatDelivery & PaneObservation & SessionLifecycle;


export interface ResumeRefreshSession {
  sessionId: string;
  sessionName: SessionName;
  runtime: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  cwd?: string | null;
}

export interface ResumeMetadataFiles {
  readBoundedSessionFile(file: string, minMtimeMs: number, maxBytes: number): string | undefined;
}

interface ResumeMetadataRefresherDeps {
  /** The host, for the home the default thread-id search and the seat home fall back to. */
  host: Pick<HostEnvironment, "homeDir" | "accountHomeDir">;
  sessionRecords: SessionRecords;
  tmuxAdapter: SeatTerminal;
  listProcesses?: () => { pid: number; ppid: number; command: string }[] | Promise<{ pid: number; ppid: number; command: string }[]>;
  readCodexThreadIdByPid?: (pid: number, identity?: string) => Promise<string | undefined> | string | undefined;
  probeClaudeResume?: (sessionName: SessionName, resumeToken: string, cwd?: string | null) => Promise<"resumable" | "not_resumable" | "inconclusive">;
  resolveHomeDirByPid?: ResolveHomeDirByPid;
  /** 43k2.68: the process's own Codex home (codexHomeResolverOf); its thread is read there. */
  resolveCodexHomeByPid?: (pid: number) => Promise<string | undefined> | string | undefined;
  sleep?: (ms: number) => Promise<void>;
  homeDir?: string;
  codexHome?: string | undefined;
  // OPR.0.4.3.20 FR-4 — the Claude status-line sidecar reader, for null-fill of a
  // Claude session's resume token from live state during snapshot refresh.
  // Optional + structurally typed (older wirings/tests omit it → Claude null-fill
  // is a silent no-op, Codex behavior unchanged).
  contextUsageStore?: {
    readSidecar(sessionName: SessionName): { ok: true; data: { session_id?: string | undefined; sampled_at?: string } } | { ok: false; reason: string };
  };
  /** #421 — start time of the pane's current Claude process; a sidecar sampled earlier is not used. */
  claudeProcessStartedAt?: ResumeTokenCaptureDeps["claudeProcessStartedAt"];
  /** Provider root selected by the daemon; undefined uses the injected host home. */
  claudeConfigDir: string | undefined;
  /** workspaces-pocg.32.8: the directory a session with no cwd of its own is probed in, and a relative claudeConfigDir is read against.
   *  The composition root supplies it; the domain never reads the daemon process's own working directory. */
  workingDirectory: () => string;
  /** A seat's own Claude config home (nodes.claude_config_dir), which wins over claudeConfigDir for that seat. */
  seatClaudeConfigDir?: (session: ResumeRefreshSession) => string | null | undefined;
  /** workspaces-o9o.123: the session's conversation runs in Code Mode (sessions.code_mode, the mode it was launched in, never the seat's
   *  current declaration), so its probe resume sets CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1. */
  sessionCodeMode?: (session: ResumeRefreshSession) => boolean;
  listClaudeProcesses?: NativeProcessLister;
  /** workspaces-dnec (verify-qa2 F5): where a token this best-effort refresh derived but the registry did not record is said, once per
   *  seat and reason (default: the daemon log). */
  warn?: (message: string) => void;
  /** Filesystem port for reading Claude's PID-keyed shutdown session file (production: adapters/node-resume-metadata-files.ts). */
  files?: ResumeMetadataFiles;
  /** SQLite/FS port for reading Codex thread logs (production: adapters/sqlite-codex-thread-log-store.ts). */
  codexThreadLogStore?: CodexThreadLogStore;
}

export class ResumeMetadataRefresher {
  private sessionRecords: SessionRecords;
  private tmuxAdapter: SeatTerminal;
  private listProcesses: () => { pid: number; ppid: number; command: string }[] | Promise<{ pid: number; ppid: number; command: string }[]>;
  private readCodexThreadIdByPid: (pid: number, identity?: string) => Promise<string | undefined> | string | undefined;
  private probeClaudeResume: (sessionName: SessionName, resumeToken: string, cwd?: string | null, seatClaudeConfigDir?: string | null, codeMode?: boolean) => Promise<"resumable" | "not_resumable" | "inconclusive">;
  private seatClaudeConfigDir: (session: ResumeRefreshSession) => string | null;
  private sessionCodeMode: (session: ResumeRefreshSession) => boolean;
  private resolveHomeDirByPid: ResolveHomeDirByPid;
  private sleep: (ms: number) => Promise<void>;
  private homeDir: string;
  private contextUsageStore: ResumeMetadataRefresherDeps["contextUsageStore"] | null;
  private claudeProcessStartedAt: ResumeMetadataRefresherDeps["claudeProcessStartedAt"] | null;
  private claudeConfigDir: string;
  private workingDirectory: () => string;
  private listClaudeProcesses: NativeProcessLister | undefined;
  private warn: (message: string) => void;
  private files: ResumeMetadataFiles | undefined;
  /** The last not-recorded report per session, so a refresh that repeats every cycle says it once (cleared by a write that lands). */
  private notRecordedReported: Map<string, string> = new Map();

  constructor(deps: ResumeMetadataRefresherDeps) {
    this.sessionRecords = deps.sessionRecords;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.listProcesses = deps.listProcesses ?? (() => defaultListProcesses(UNAVAILABLE_PROCESS_TABLE));
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? UNAVAILABLE_HOME_RESOLVER;
    // OPR.0.5.3.10 (addendum): the default thread-id read goes default-home-first
    // with bounded PID-home caching — zero `ps eww` for the common case (298
    // resolve_home spans, mean 8.24s, in one live slow-span sample). An injected
    // readCodexThreadIdByPid (tests, adoption paths) is untouched.
    const threadIdResolver = new CodexThreadIdResolver({
      host: deps.host,
      defaultHome: deps.homeDir ?? deps.host.homeDir(),
      codexHome: deps.codexHome,
      ...(deps.resolveCodexHomeByPid ? { resolveCodexHomeByPid: deps.resolveCodexHomeByPid } : {}),
      resolveHomeDirByPid: this.resolveHomeDirByPid,
      ...(deps.codexThreadLogStore ? { logStore: deps.codexThreadLogStore } : {}),
    });
    // S10 follow-on: identity is REQUIRED on resolve(); an identity-less read routes EXPLICITLY
    // through the named ungated escape hatch — never a silent fallback (r1 owed item 3).
    this.readCodexThreadIdByPid = deps.readCodexThreadIdByPid
      ?? ((pid, identity) => identity === undefined ? threadIdResolver.resolveUngatedLegacy(pid) : threadIdResolver.resolve(pid, identity));
    this.probeClaudeResume = deps.probeClaudeResume ?? ((sessionName, resumeToken, cwd, seatHome, codeMode) => this.defaultProbeClaudeResume(sessionName, resumeToken, cwd, seatHome, codeMode));
    this.seatClaudeConfigDir = (session) => deps.seatClaudeConfigDir?.(session) ?? null;
    this.sessionCodeMode = (session) => deps.sessionCodeMode?.(session) === true;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.homeDir = deps.homeDir ?? deps.host.homeDir();
    this.contextUsageStore = deps.contextUsageStore ?? null;
    this.claudeProcessStartedAt = deps.claudeProcessStartedAt ?? null;
    this.claudeConfigDir = deps.claudeConfigDir ?? nodePath.join(this.homeDir, ".claude");
    this.workingDirectory = deps.workingDirectory;
    this.listClaudeProcesses = deps.listClaudeProcesses;
    this.warn = deps.warn ?? console.warn;
    this.files = deps.files;
  }

  /**
   * Refresh the live per-seat resume ledger.
   *
   * OPR.0.4.3.20 FR-4 (rev1 fix) — `opts.fillNullOnly` is the **snapshot-refresh**
   * mode used by the RECURRING snapshot paths (periodic scheduler every ~5min +
   * manual route). It does exactly two things, both LIGHTWEIGHT (file reads only,
   * like FR-3's capture — Claude sidecar `readSidecar` + Codex `captureCodexThreadId`
   * over pid-logs), and NOTHING heavy:
   *   1. FILL-NULL ONLY — populate a null token from live state; NEVER clear an
   *      already-present token (rev1-r2). A present-but-not-currently-resumable
   *      Claude token SURVIVES the routine snapshot (stays in the ledger for FR-6 to
   *      surface as `stale/unverified — re-verify`) instead of being nulled before
   *      FR-6 exists. Invariant: **a snapshot refresh never clears a present token.**
   *   2. NO heavyweight resumability PROBE — it never runs `probeClaudeResume`
   *      (which spawns a real `claude --resume` tmux session per present Claude seat).
   *      Spawning N probe processes every periodic tick, forever, against live seats
   *      is unacceptable recurring blast radius (rev1-r1). Resumability VERIFICATION
   *      is FR-6's on-demand job, not a recurring-snapshot op.
   *
   * At shutdown (`fillNullOnly` falsy), first read Claude's live PID-keyed session
   * file: /clear changes its sessionId without changing the launch argv, and the
   * old conversation can still be resumable. If unavailable, retain the existing
   * probe behavior. Never clear a token or add a shutdown refusal.
   */
  async refresh(
    sessions: ResumeRefreshSession[],
    opts?: {
      fillNullOnly?: boolean;
      /** OPR.0.5.3.10 mini-req 2 — a CYCLE-SCOPED process lister (one census for
       *  the whole tick, all rigs and seats). Absent → the instance lister. */
      listProcesses?: () => Promise<{ pid: number; ppid: number; command: string }[]>;
    },
  ): Promise<void> {
    const fillNullOnly = opts?.fillNullOnly === true;
    // Snapshot-time discovery is SINGLE-ATTEMPT (mini-req 2): the 8-attempt
    // 250ms-sleep loop exists for the adoption boundary racing a booting codex;
    // on a recurring tick it multiplied `ps` spawns per seat, forever.
    const captureOpts = { attempts: fillNullOnly ? 1 : undefined, listProcesses: opts?.listProcesses };
    for (const session of sessions) {
      if (session.runtime === "codex") {
        if (session.resumeToken) {
          // OPR.0.4.3.20 FR-6.1 — lightweight equal-value freshness RE-STAMP on the
          // periodic (fill-null) path so a present-and-still-valid token does not age
          // to a FALSE `stale — re-verify` after the FR-6 threshold. Re-derive via the
          // SAME pure-read helper FR-3 uses (getPanePid → pid-keyed logs; NO probe/spawn,
          // NO `claude --resume`, NO launch) and refresh freshness ONLY on an EXACT match.
          if (fillNullOnly) {
            const derived = await this.captureCodexThreadId(session.sessionName, captureOpts);
            if (derived && derived === session.resumeToken) {
              // Present + matching = equal-value evidence; stamp freshness (never a token/provenance clobber).
              // workspaces-ry8a: equal-value evidence never lifts an OF-162 unproven mark (restampResumeFreshness).
              this.sessionRecords.restampResumeFreshness(session.sessionId, "codex_id", derived);
            }
            // DIFFERENT / ABSENT (rolled or underivable) → no-op: no re-stamp, no clobber.
            // Left honest for FR-6 (stale — re-verify) + FR-7 restore-time rollback.
          }
          continue;
        }

        // OF-108: the id comes from Codex's own logs database, but it is stored and later typed back into a pane
        // (`codex resume '<id>'`), so it is written only when well-formed for the runtime, as at every other
        // observed-token write (OF-75).
        const observed = await this.captureCodexThreadId(session.sessionName, captureOpts);
        const threadId = observed ? observedResumeTokenToWrite("codex", observed) : null;
        // A fork's pending id: only its own new conversation may fill it, never one an earlier
        // row (its parent or predecessor) holds; that stays honestly pending.
        if (threadId && !this.sessionRecords.isForkClaimingHeldToken(session.sessionId, "codex_id", threadId)) {
          this.noteWrite(session, this.sessionRecords.writeResumeToken(session.sessionId, "codex_id", threadId, "scrape"));
        }
        continue;
      }

      if (session.runtime === "claude-code") {
        if (!fillNullOnly) {
          const current = await this.captureClaudeSessionId(session);
          if (current && this.sessionRecords.resumeTokenMatches(session.sessionId, "claude_id", current)) {
            // workspaces-ry8a: the live session file naming the stored id is equal-value evidence, not proof the conversation
            // was persisted; it re-stamps freshness and leaves an OF-162 unproven mark alone.
            this.sessionRecords.restampResumeFreshness(session.sessionId, "claude_id", current);
            continue;
          }
          // workspaces-kpp: the fork-only rule, as at the Codex write above: a fork never fills its id with one another row holds.
          // workspaces-dnec: and a refused write is said once (noteWrite).
          if (current && !this.sessionRecords.isForkClaimingHeldToken(session.sessionId, "claude_id", current)
            && this.noteWrite(session, this.sessionRecords.writeResumeToken(session.sessionId, "claude_id", current, "scrape"))) {
            continue;
          }
        }
        if (!session.resumeToken) {
          // OPR.0.4.3.20 FR-4 — null-fill from the Claude status-line sidecar
          // (best-effort; missing/parse-error/empty leaves null, never throws).
          // `scrape` provenance (rank 0) fills a null slot and never clobbers a
          // higher-trust adoption/hook/operator token (the FR-3 rank guard).
          const sidecar = this.contextUsageStore?.readSidecar(session.sessionName);
          if (sidecar?.ok) {
            const token = sidecar.data.session_id;
            const writable = typeof token === "string" ? observedResumeTokenToWrite("claude-code", token) : null;
            if (writable && !this.sessionRecords.isForkClaimingHeldToken(session.sessionId, "claude_id", writable)
              && (await claudeSidecarAge(sidecar.data.sampled_at, session.sessionName, this.claudeProcessStartedAt)) === "current_or_unknown") {
              this.noteWrite(session, this.sessionRecords.writeResumeToken(session.sessionId, "claude_id", writable, "scrape"));
            }
          }
          continue;
        }
        // Present token.
        // OPR.0.4.3.20 FR-4 (rev1 fix) — in snapshot-refresh (fill-null-only) mode,
        // return BEFORE the probe: never spawn the heavyweight `claude --resume`
        // probe on the recurring snapshot path (rev1-r1), and never clear a present
        // token (rev1-r2). A present-but-not-resumable token stays in the ledger for
        // FR-6 to surface as `stale/unverified — re-verify`. Only the legacy/teardown
        // default path probes and records freshness without clearing the token.
        if (fillNullOnly) {
          // OPR.0.4.3.20 FR-6.1 — equal-value freshness RE-STAMP on the periodic path
          // (NO probe; never spawns `claude --resume`). Re-derive via the pure-read
          // status-line sidecar and refresh freshness ONLY on an EXACT match to the
          // stored token. Different / absent / parse-error / unreadable → no-op: no
          // re-stamp and no token clobber (left honest for FR-6 + FR-7). An equal token in a sample
          // taken before the pane's current Claude process started is not evidence for it (#421).
          const sidecar = this.contextUsageStore?.readSidecar(session.sessionName);
          if (sidecar?.ok) {
            const derived = sidecar.data.session_id;
            if (typeof derived === "string" && derived.trim().length > 0 && derived.trim() === session.resumeToken
              && (await claudeSidecarAge(sidecar.data.sampled_at, session.sessionName, this.claudeProcessStartedAt)) === "current_or_unknown") {
              // workspaces-ry8a: equal-value evidence; an OF-162 unproven mark stays (restampResumeFreshness).
              this.sessionRecords.restampResumeFreshness(session.sessionId, "claude_id", derived);
            }
          }
          continue;
        }
        // workspaces-o9o.123: the code_mode argument only for a seat that declares it, so every other seat's probe call is unchanged.
        const codeMode = this.sessionCodeMode(session);
        const probe = await this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null, this.seatClaudeConfigDir(session), ...(codeMode ? [true] : []));
        // OPR.0.4.3.20 FR-6 §2.1b — record the probe result WITHOUT clearing:
        // `not_resumable`/`inconclusive` marks the present token stale (the plan
        // surfaces it as `stale — re-verify`), `resumable` stamps freshness. The
        // token stays put — a rolled-but-present token is no longer silently
        // nulled; FR-7's rollback catches an actually-unresumable token at restore.
        this.sessionRecords.markResumeProbeResult(session.sessionId, probe);
      }
    }
  }

  /** Shutdown-only read, bounded to the stable foreground Claude process's own
   * file. A same-name file or launch argument cannot identify the post-/clear
   * conversation. Missing/ambiguous observations retain the legacy fallback. */
  private async captureClaudeSessionId(session: ResumeRefreshSession): Promise<string | undefined> {
    try {
      const input = { target: session.sessionName, tmux: this.tmuxAdapter, listProcesses: this.listClaudeProcesses };
      const first = await observeClaudePaneRuntime(input);
      if (!first) return undefined;
      const started = Date.parse(first.process.startedAt ?? "");
      if (!Number.isFinite(started)) return undefined;
      // A seat on its own Claude home writes its session file there, not under the daemon's selection.
      const configDir = this.seatClaudeConfigDir(session) ?? nodePath.resolve(resolveProbeCwd(session.cwd, this.workingDirectory), this.claudeConfigDir);
      const file = nodePath.join(configDir, "sessions", `${String(first.process.pid)}.json`);
      const raw = this.files?.readBoundedSessionFile(file, started, 64 * 1024);
      if (raw === undefined) return undefined;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return undefined;
      const record = parsed as { name?: unknown; sessionId?: unknown };
      if (record.name !== session.sessionName) return undefined;
      const valid = validateResumeToken("claude-code", record.sessionId);
      if (!valid.ok) return undefined;
      const final = await observeClaudePaneRuntime(input);
      return final?.fingerprint === first.fingerprint ? valid.token : undefined;
    } catch { return undefined; }
  }

  /** Best-effort derive a Codex thread id from live pane state (getPanePid →
   *  codex descendant pids → pid-keyed logs sqlite). Async, returns undefined
   *  on timeout/absence. Public for reuse by adoption-boundary capture
   *  (OPR.0.4.3.20 FR-3) — no behavior change to the teardown-path scrape. */
  async captureCodexThreadId(
    sessionTarget: string,
    opts?: {
      /** OPR.0.5.3.10 mini-req 2 — snapshot refresh passes 1: the retry loop is
       *  for the adoption boundary racing a booting codex, never a recurring tick. */
      attempts?: number | undefined;
      /** Cycle-scoped census override (one `ps` per tick, all seats). */
      listProcesses?: (() => Promise<{ pid: number; ppid: number; command: string }[]>) | undefined;
    },
  ): Promise<string | undefined> {
    if (typeof this.tmuxAdapter.getPanePid !== "function") return undefined;
    const attempts = Math.max(1, opts?.attempts ?? 8);
    const listProcesses = opts?.listProcesses ?? this.listProcesses;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const shellPid = await this.tmuxAdapter.getPanePid(sessionTarget);
      if (shellPid) {
        const rows = await listProcesses();
        const codexPids = findCodexDescendantPids(rows, shellPid);
        for (const codexPid of codexPids) {
          // pid+start-time identity from the SAME census (r1's reuse guard).
          const identity = (rows.find((r) => r.pid === codexPid) as { startedAt?: string } | undefined)?.startedAt;
          const threadId = await this.readCodexThreadIdByPid(codexPid, identity);
          if (threadId) return threadId;
        }
      }
      if (attempt < attempts - 1) await this.sleep(250);
    }

    return undefined;
  }

  /** workspaces-dnec (verify-qa2 F5): a derived token the registry did not record (the holder rule, an unreadable holder check, a
   *  gone row) is said in the daemon log, naming seats and never the token; once per session and reason. Returns whether it was written. */
  private noteWrite(session: ResumeRefreshSession, write: ResumeTokenWrite): boolean {
    if (write.written) { this.notRecordedReported.delete(session.sessionId); return true; }
    if (!resumeTokenNotRecorded(write)) return false;
    const said = describeResumeTokenRefusal(write);
    if (this.notRecordedReported.get(session.sessionId) === said) return false;
    this.notRecordedReported.set(session.sessionId, said);
    this.warn(`[openrig] resume metadata refresh: ${session.sessionName}: the resume token was not recorded: ${said}.`);
    return false;
  }

  private async defaultProbeClaudeResume(
    sessionName: SessionName,
    resumeToken: string,
    cwd?: string | null,
    seatClaudeConfigDir?: string | null,
    codeMode?: boolean,
  ): Promise<"resumable" | "not_resumable" | "inconclusive"> {
    // OF-75: the line below is typed into a pane, so a seat name or token outside the typed-word set is not probed.
    if (!isTypedResumeWord(sessionName) || !isTypedResumeWord(resumeToken)) {
      return "inconclusive";
    }
    const command = claudeProbeCommand(resumeToken, sessionName, seatClaudeConfigDir, codeMode);
    if (command === "untyped_home") return "inconclusive";
    if (!command) {
      return "not_resumable";
    }

    const probeSession = `rigged-refresh-${this.tmuxAdapter.sessionNameFrom(sessionName)}-${Date.now().toString(36)}`;
    const create = this.tmuxAdapter.deliveryGuard
      ? await this.tmuxAdapter.createProbeSession(probeSession, resolveProbeCwd(cwd, this.workingDirectory))
      : await this.tmuxAdapter.createSession(probeSession, resolveProbeCwd(cwd, this.workingDirectory));
    if (!create.ok) {
      return "inconclusive";
    }

    try {
      const shellReady = await this.waitForProbeShellReady(probeSession);
      if (!shellReady) {
        return "inconclusive";
      }

      // Typed as it stands, not staged: the verdict below reads the pane's foreground command, and a
      // sourced subshell keeps the pane shell in front of claude, so every resumable session would
      // read as "returned to shell". The line holds only shell-quoted words, which an autopair
      // widget overtypes (OF-64 review, real zsh-autopair).
      // workspaces-sgoa: led by a space, like every typed shell line: a probe shell whose startup is still reading the terminal
      // eats the space, not the `c` of claude.
      const send = await this.tmuxAdapter.sendMessage(probeSession, typedShellLine(command));
      if (!send.ok) {
        return "inconclusive";
      }
      const enter = await this.tmuxAdapter.submitInput(probeSession);
      if (!enter.ok) {
        return "inconclusive";
      }

      const attempts = 24;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const paneCommand = await this.tmuxAdapter.getPaneCommand(probeSession);
        const paneContent = (await this.tmuxAdapter.capturePaneContent(probeSession, 80)) ?? "";
        const result = assessNativeResumeProbe({
          runtime: "claude-code",
          paneCommand,
          paneContent,
        });

        if (result.status === "resumed") {
          return "resumable";
        }
        if (result.status === "failed") {
          return "not_resumable";
        }

        if (attempt < attempts - 1) {
          await this.sleep(250);
        }
      }

      return "inconclusive";
    } finally {
      await this.tmuxAdapter.killSession(probeSession);
    }
  }

  private async waitForProbeShellReady(sessionName: string): Promise<boolean> {
    const attempts = 16;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmuxAdapter.getPaneCommand(sessionName);
      const paneContent = (await this.tmuxAdapter.capturePaneContent(sessionName, 20)) ?? "";
      if (isProbeShellReady({ paneCommand, paneContent })) {
        return true;
      }
      if (attempt < attempts - 1) {
        await this.sleep(250);
      }
    }

    return false;
  }
}

// Exported for unit test (B12-T): the REAL async sampling path — the anti-vacuity test drives
// this default directly (every other suite injects sync stubs) and asserts the non-blocking
// property that the pre-B12 sync implementation violated.
export async function defaultListProcesses(table: ProcessTable): Promise<{ pid: number; ppid: number; command: string }[]> {
  try {
    return await defaultListProcessesStrict(table);
  } catch {
    return [];
  }
}

/** OPR.0.5.3.10 r2-B2 — the STRICT production lister: a failed `ps` spawn
 *  REJECTS instead of degrading to []. This is the census's default —
 *  through the lenient variant above, an enumeration failure became a CACHED
 *  empty SUCCESS for the whole freshness window (r2's discriminator: 0 rows
 *  cached while 520 were live). The lenient variant keeps its contract for
 *  the direct per-call consumers that want best-effort. */
export async function defaultListProcessesStrict(table: ProcessTable): Promise<{ pid: number; ppid: number; command: string; startedAt: string }[]> {
  const output = await runAsyncSite("resume_metadata.list_processes", async () => {
    // lstart = the process START TIME — the identity half of pid+start-time
    // (r1's pid-reuse remedy): a reused pid changes lstart, so a consumer
    // holding last cycle's identity can invalidate without any extra spawn.
    // lstart is locale-formatted; the child-only C locale keeps the English date the parser expects.
    try {
      const stdout = await table.snapshot("start-times");
      reportProcessTableRead("resume_metadata.list_processes");
      return stdout;
    } catch (err) {
      reportProcessTableFailure("resume_metadata.list_processes", err);
      throw err;
    }
  });
  return withTrueStartTimes(output
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      // lstart is a fixed 5-token block: "Sun Aug 23 18:52:01 2026".
      const match = /^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        startedAt: match[3] ?? "",
        command: match[4] ?? "",
      };
    })
    .filter((row): row is { pid: number; ppid: number; command: string; startedAt: string } => row !== null));
}

function findCodexDescendantPids(
  processes: { pid: number; ppid: number; command: string }[],
  parentPid: number
): number[] {
  const childrenByParent: Map<number, { pid: number; command: string }[]> = new Map();
  for (const proc of processes) {
    const siblings = childrenByParent.get(proc.ppid) ?? [];
    siblings.push({ pid: proc.pid, command: proc.command });
    childrenByParent.set(proc.ppid, siblings);
  }

  const matches: number[] = [];
  const visit = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      visit(child.pid);
      if (commandLooksLikeCodex(child.command)) {
        matches.push(child.pid);
      }
    }
  };

  visit(parentPid);
  return matches;
}

function commandLooksLikeCodex(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  return tokens.some((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, "");
    const base = nodePath.basename(unquoted);
    return base === "codex";
  });
}

/** Where the probe runs: the session's own cwd, or the injected working directory when it has none (or only "."). */
function resolveProbeCwd(cwd: string | null | undefined, workingDirectory: () => string): string {
  if (!cwd || cwd === ".") {
    return workingDirectory();
  }
  return cwd;
}

/** The line the resumability probe types: `claude --resume …`, prefixed with the seat's own Claude home when it has one
 *  (its conversation lives there), and for a code_mode seat with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 (a Code Mode session exits 1
 *  without it, which would read as not resumable; workspaces-o9o.123). A home outside the plain-path set is never typed
 *  (`untyped_home`); null when there is no resume command. */
export function claudeProbeCommand(resumeToken: string, sessionName: SessionName, seatClaudeConfigDir?: string | null, codeMode?: boolean): string | null {
  if (seatClaudeConfigDir && !/^\/[A-Za-z0-9._/-]+$/.test(seatClaudeConfigDir)) return "untyped_home";
  const resume = buildNativeResumeCommand("claude-code", resumeToken, sessionName);
  if (!resume) return resume;
  const line = `${claudeCodeModePrefix(codeMode)}${resume}`;
  return seatClaudeConfigDir ? `CLAUDE_CONFIG_DIR=${seatClaudeConfigDir} ${line}` : line;
}

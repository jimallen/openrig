import { isTerminalAttachment } from "./binding-pane.js";
import { startTmuxTranscriptCapture } from "./transcript-capture.js";
import type { PaneObservation } from "./seat-terminal.js";
import type { TranscriptSessions } from "./transcript-sessions.js";
import type { TranscriptIngestHealth, TranscriptStore } from "./transcript-store.js";
import type { NodeId } from "./node-id.js";

const CAPTURE_WARMUP_MS = 150;

type IngestHealth = TranscriptIngestHealth & { runtime: string | null };
interface Resolution { rigName: string; nodeId: NodeId; runtime: string | null }
interface Failure { ok: false; status: 404 | 503; error: string; ingestHealth: IngestHealth }
interface Success<T> { ok: true; value: T; ingestHealth: IngestHealth }
export type TranscriptReadResult<T> = Failure | Success<T>;

/** Read policy for one session transcript; the route owns HTTP parsing and serialization. */
export class TranscriptReadService {
  private readonly sessions: TranscriptSessions;
  private readonly store: TranscriptStore;
  private readonly terminal: PaneObservation | undefined;
  private readonly wait: (milliseconds: number) => Promise<void>;

  constructor(
    sessions: TranscriptSessions,
    store: TranscriptStore,
    terminal: PaneObservation | undefined,
    wait: (milliseconds: number) => Promise<void>,
  ) {
    this.sessions = sessions;
    this.store = store;
    this.terminal = terminal;
    this.wait = wait;
  }

  private async startCapture(resolution: Resolution, sessionName: string): Promise<boolean> {
    const binding = this.sessions.binding(resolution.nodeId);
    if (!binding || !isTerminalAttachment(binding.attachmentType)) return false;
    if (!binding.sessionName || binding.sessionName !== sessionName) return false;
    const result = await startTmuxTranscriptCapture(this.terminal, this.store, resolution.rigName, sessionName);
    return result.started;
  }

  private ingestError(sessionName: string, health: IngestHealth, started = false): string {
    const runtime = health.runtime ?? "unknown runtime";
    if (health.reason === "capture_missing") {
      if (started) {
        return `No transcript for '${sessionName}' yet (${runtime}). Transcript capture was missing and has been started now. Retry after the session emits new output.`;
      }
      return `No transcript for '${sessionName}' (${runtime}; ingest unavailable: ${health.reason}). Transcripts start automatically on next rig up.`;
    }
    return `Transcript ingest degraded for '${sessionName}' (${runtime}; state=${health.state}; reason=${health.reason}). Do not conclude the session was quiet from this transcript.`;
  }

  private failure(sessionName: string, health: IngestHealth, started = false): Failure {
    return {
      ok: false,
      status: health.state === "unavailable" ? 404 : 503,
      error: this.ingestError(sessionName, health, started),
      ingestHealth: health,
    };
  }

  private async liveHealth(resolution: Resolution, sessionName: string): Promise<IngestHealth | Failure> {
    let health = this.store.getIngestHealth(resolution.rigName, sessionName);
    let started = false;
    if (health.state !== "live") {
      started = await this.startCapture(resolution, sessionName);
      if (started) {
        await this.wait(CAPTURE_WARMUP_MS);
        health = this.store.getIngestHealth(resolution.rigName, sessionName);
      }
    }
    const withRuntime = { ...health, runtime: resolution.runtime };
    return withRuntime.state === "live"
      ? withRuntime
      : this.failure(sessionName, withRuntime, started);
  }

  private emptyFailure(sessionName: string, health: IngestHealth): Failure {
    return this.failure(sessionName, { ...health, state: "degraded", reason: "capture_empty" });
  }

  async tail(resolution: Resolution, sessionName: string, lines: number): Promise<TranscriptReadResult<string>> {
    const health = await this.liveHealth(resolution, sessionName);
    if ("ok" in health) return health;
    const content = this.store.readTail(resolution.rigName, sessionName, lines);
    return content === null || content === ""
      ? this.emptyFailure(sessionName, health)
      : { ok: true, value: content, ingestHealth: health };
  }

  async grep(resolution: Resolution, sessionName: string, pattern: string): Promise<TranscriptReadResult<string[]>> {
    const health = await this.liveHealth(resolution, sessionName);
    if ("ok" in health) return health;
    const matches = this.store.grep(resolution.rigName, sessionName, pattern);
    // Keep the base /grep policy: a null read reports the current ingest health.
    if (matches === null) return this.failure(sessionName, health);
    return { ok: true, value: matches, ingestHealth: health };
  }

  async full(resolution: Resolution, sessionName: string): Promise<TranscriptReadResult<string>> {
    const health = await this.liveHealth(resolution, sessionName);
    if ("ok" in health) return health;
    const content = this.store.readFull(resolution.rigName, sessionName);
    return content === null || content === ""
      ? this.emptyFailure(sessionName, health)
      : { ok: true, value: content, ingestHealth: health };
  }
}

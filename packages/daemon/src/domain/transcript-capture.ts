import type { SessionRecords } from "./session-records.js";
import type { TranscriptStore } from "./transcript-store.js";
import {
  startTranscriptRotation,
  getTranscriptRotationOptionsFromEnv,
} from "./transcript-rotation.js";
import type { PaneObservation } from "./seat-terminal.js";

/** What this file needs of a seat's terminal: PaneObservation (domain/seat-terminal.ts). */
type SeatTerminal = PaneObservation;

export function startTmuxTranscriptCapture(
  tmuxAdapter: SeatTerminal | null | undefined,
  transcriptStore: TranscriptStore | null | undefined,
  rigName: string,
  sessionName: string,
): Promise<{ started: boolean; reason?: string }> {
  if (!tmuxAdapter || !transcriptStore?.enabled) {
    return Promise.resolve({ started: false, reason: "transcript_capture_unavailable" });
  }

  if (!transcriptStore.ensureTranscriptDir(rigName)) {
    return Promise.resolve({ started: false, reason: "transcript_dir_unavailable" });
  }

  const transcriptPath = transcriptStore.getTranscriptPath(rigName, sessionName);
  // V1 pre-release CLI/daemon Item 1: bounded-trail rotation replaces
  // the pipe-pane infinite-growth file. Defaults from env vars + 1000
  // line / 2s baseline; failure inside rotation is best-effort silent
  // and never blocks launch (the prior pipe-pane site treated failure
  // as launch-warning, not launch-blocker, so behavior stays).
  startTranscriptRotation(
    transcriptStore.files,
    tmuxAdapter,
    sessionName,
    transcriptPath,
    getTranscriptRotationOptionsFromEnv(transcriptStore.settings, transcriptStore.monotonicClock),
    transcriptStore.loopYield,
    transcriptStore.clock,
    () => getTranscriptRotationOptionsFromEnv(transcriptStore.settings, transcriptStore.monotonicClock),
    transcriptStore.rotationIdentity,
    transcriptStore.monotonicClock,
  );
  return Promise.resolve({ started: true });
}

/** Restore process-local rotation timers after daemon restart. */
export async function resumeRunningTranscriptCaptures(
  sessions: Pick<SessionRecords, "runningTranscriptCaptures">,
  tmuxAdapter: SeatTerminal | null | undefined,
  transcriptStore: TranscriptStore | null | undefined,
): Promise<number> {
  if (!tmuxAdapter || !transcriptStore?.enabled) return 0;
  const rows = sessions.runningTranscriptCaptures();

  let resumed = 0;
  for (const row of rows) {
    const result = await startTmuxTranscriptCapture(
      tmuxAdapter,
      transcriptStore,
      row.rigName,
      row.sessionName,
    );
    if (result.started) resumed += 1;
  }
  return resumed;
}

/** Effects owned by the TUI session, in shutdown order. */
export interface SessionStopPorts {
  stopDrawing(): void;
  live: { close(): void } | null;
  restoreTerminal(): void;
  closeSocket(): Promise<void>;
  closeEvents(): void;
  writeHint(hint: string): void;
  exit(code: number): void;
}

export async function stopTuiSession(ports: SessionStopPorts, code: number, hint?: string): Promise<void> {
  ports.stopDrawing();
  ports.live?.close();
  ports.restoreTerminal();
  await ports.closeSocket();
  ports.closeEvents();
  if (hint) ports.writeHint(hint);
  ports.exit(code);
}

/** The first stop owns cleanup and the one visible refusal message. */
export function createTuiSessionStop(ports: SessionStopPorts): (code: number, hint?: string) => Promise<void> {
  let stopping = false;
  return async (code, hint) => {
    if (stopping) return;
    stopping = true;
    await stopTuiSession(ports, code, hint);
  };
}

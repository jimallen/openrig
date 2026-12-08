// diagnostic-sink.ts — outbound port for non-fatal domain diagnostics (workspaces-pocg.32.4, F004;
// shared seam reused by F007). Domain code reports warnings through this port instead of writing
// directly to process.stderr or console.*; adapters at the composition edge bind it to stderr
// or another operator-visible stream.

export interface DiagnosticSink {
  /** Emit one operator-visible warning message (without a trailing newline; the adapter owns line framing). */
  warn(message: string): void;
}

/** Explicit silent sink for callers and tests that discard diagnostics. */
export const NOOP_DIAGNOSTIC_SINK: DiagnosticSink = {
  warn(): void {
    // intentionally silent
  },
};

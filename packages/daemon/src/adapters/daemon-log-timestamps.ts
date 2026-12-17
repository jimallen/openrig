import type { Writable } from "node:stream";
import type { Clock } from "../domain/time-values.js";

/** Prefix each physical line written to the daemon's shared stdout/stderr log. */
export function timestampDaemonOutput(stdout: Writable, stderr: Writable, clock: Clock): () => void {
  // Both streams are sent to the same daemon.log file descriptor by the launcher.
  let lineStart = true;
  const prefix = (bytes: Buffer): Buffer => {
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      if (lineStart) {
        parts.push(Buffer.from(`${clock.now()} `));
        lineStart = false;
      }
      const end = bytes.indexOf(10, offset);
      if (end < 0) {
        parts.push(bytes.subarray(offset));
        break;
      }
      parts.push(bytes.subarray(offset, end + 1));
      lineStart = true;
      offset = end + 1;
    }
    return Buffer.concat(parts);
  };
  const wrap = (stream: Writable): void => {
    const write = stream.write.bind(stream);
    Object.defineProperty(stream, "write", { configurable: true, writable: true,
      value: (chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((error: Error | null | undefined) => void), callback?: (error: Error | null | undefined) => void): boolean => {
        const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
        const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk);
        return write(prefix(bytes), done);
      },
    });
  };
  wrap(stdout);
  wrap(stderr);
  return () => { if (!lineStart) stderr.write("\n"); };
}

/** Record the time and error before Node prints its native fatal trace and exits normally. */
export function monitorDaemonUncaughtExceptions(finishLine: () => void): void {
  process.on("uncaughtExceptionMonitor", (error: unknown) => {
    try {
      finishLine();
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      process.stderr.write(`[uncaught] ${detail.replace(/[\r\n]+/g, " ")}\n`);
    } catch {
      // Logging must not alter Node's native fatal-error handling.
    }
  });
}

/** A probe that didn't answer within its bound; its process group has been ended. */
export class ProbeTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;
  constructor(command: string, timeoutMs: number) {
    super(`${command} did not answer within ${String(Math.round(timeoutMs / 1000))} s; the probe was ended`);
    this.command = command;
    this.timeoutMs = timeoutMs;
    this.name = "ProbeTimeoutError";
  }
}

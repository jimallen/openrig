/** A probe that didn't answer within its bound; its process group has been ended. */
export class ProbeTimeoutError extends Error {
  constructor(readonly command: string, readonly timeoutMs: number) {
    super(`${command} did not answer within ${Math.round(timeoutMs / 1000)} s; the probe was ended`);
    this.name = "ProbeTimeoutError";
  }
}

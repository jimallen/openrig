import { DaemonTimeoutError } from "./client.js";

// Only a stall before the send qualifies: the owner inspection (with its health timeout) or the peer proof never finished, so the
// request stayed here. Unknown write outcomes must never be retried, even if contradictory.
export function retryableUnsentStall(err: unknown): err is DaemonTimeoutError {
  return err instanceof DaemonTimeoutError && err.provablyNotSent === true
    && err.writeOutcome !== "unknown" && err.causeCode === "ERR_CREDENTIAL_OWNER_UNVERIFIED";
}

/** Run a write again, twice at most, while the daemon stalls before the write is sent. Each run opens and verifies its own connection. */
export async function retryUnsentStall<T>(send: () => Promise<T>): Promise<T> {
  const delays = [100, 250];
  for (const delay of delays) {
    try {
      return await send();
    } catch (err) {
      if (!retryableUnsentStall(err)) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
  return send();
}

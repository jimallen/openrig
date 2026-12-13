// The startup operations of one daemon instance (workspaces-pocg.9.22): starting the terminal server, preparing the kernel, and
// starting or resuming one seat. In memory only; it reads and writes nothing outside itself.

/** What a startup operation is held by: "terminal", "kernel", or the id of the seat being started. */
export type StartupOperationKey = string;

/** An operation either ran (with its value) or was refused because another of the same key was already running. */
export type StartupOperationOutcome<T> = { ran: true; value: T } | { ran: false };

/**
 * INVARIANT (one operation per key per daemon instance): while an operation of a key runs, another operation of that key in the
 * same instance is refused, not queued; operations of other keys, and operations in another instance, are not affected. The key is
 * released when the operation settles, whether it succeeded or threw.
 *
 * One instance is composed per daemon (in its startup bundle), so "same instance" is "same daemon".
 */
export class StartupOperations {
  private readonly running: Set<StartupOperationKey> = new Set();

  async exclusive<T>(key: StartupOperationKey, action: () => Promise<T>): Promise<StartupOperationOutcome<T>> {
    if (this.running.has(key)) return { ran: false };
    this.running.add(key);
    try {
      return { ran: true, value: await action() };
    } finally {
      this.running.delete(key);
    }
  }
}

import type { EventEmitter } from "node:events";

/** A supervisor observes only its own spawned child and relays stop signals to that child. */
export function observeDaemonChild(
  child: EventEmitter & { pid?: number | undefined; kill(signal?: NodeJS.Signals): boolean },
  signals: EventEmitter = process,
): Promise<number> {
  return new Promise((resolve) => {
    const cleanup = () => {
      child.off("exit", onExit);
      child.off("error", onError);
      signals.off("SIGTERM", onTerm);
      signals.off("SIGINT", onInt);
    };
    const finish = (code: number) => { cleanup(); resolve(code); };
    const onExit = (code: number | null) => { finish(code ?? 1); };
    const onError = (error: Error) => {
      if (child.pid === undefined) finish(1);
      else console.error(`[openrig] supervised daemon process error; waiting for exit: ${error.message}`);
    };
    const forward = (signal: NodeJS.Signals) => {
      try {
        if (!child.kill(signal)) console.error(`[openrig] could not forward ${signal} to the supervised daemon`);
      } catch (error) {
        console.error(`[openrig] could not forward ${signal} to the supervised daemon: ${String(error)}`);
      }
    };
    const onTerm = () => { forward("SIGTERM"); };
    const onInt = () => { forward("SIGINT"); };
    child.once("exit", onExit);
    child.on("error", onError);
    signals.on("SIGTERM", onTerm);
    signals.on("SIGINT", onInt);
  });
}

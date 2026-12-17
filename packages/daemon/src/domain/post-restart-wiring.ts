// OF-182 / OF-184: the seam that makes the post-restart prompt run. `startup.ts` calls wirePostRestartPrompt once; this
// module owns what the notifier is plugged into (the sessions and rigs tables, the event bus, the setting) so one test can
// drive it against a real database, and a second can prove startup calls it.
//
// Daemon restart (OF-184): the event bus keeps no pending work, so a restart between restore.completed and delivery would
// drop the prompt. Every restore.completed is a row in `events` with its full result, and the outbox row under the fixed
// delivery id says "done", so on boot the notifier is run again over the restores still inside the window (rederiveFromLog).
import type { EventBus } from "./event-bus.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { RestoreResult } from "./restore-result.js";
import {
  PostRestartNotifier,
  type PostRestartDeps,
  type PostRestartOutcome,
} from "./post-restart-notifier.js";
import { type RigId, rigId as mintRigId } from "./rig-id.js";

export interface PostRestartLookup {
  sessionOf: PostRestartDeps["sessionOf"];
  rigNameOf: PostRestartDeps["rigNameOf"];
}

export interface PostRestartWiringOptions {
  lookup: PostRestartLookup;
  /** The bus the notifier listens on, and its log, which `rederiveFromLog` reads the restores from (workspaces-4h0f E1). */
  eventBus: Pick<EventBus, "subscribe" | "eventLog">;
  send: PostRestartDeps["send"];
  outbox: PostRestartDeps["outbox"];
  handOff?: PostRestartDeps["handOff"];
  occupantGenerationOf?: PostRestartDeps["occupantGenerationOf"];
  /** The `recovery.post_restart_prompt` setting. May throw. */
  readSwitch: () => boolean;
  log: (line: string) => void;
  /** Timing and clock overrides (tests, and the daemon option that shortens them). */
  timing: Pick<PostRestartDeps, "clock"> & Partial<Pick<PostRestartDeps, "sleep" | "firstDelayMs" | "retryEveryMs" | "windowMs" | "waitForIdleMs">>;
}

export interface PostRestartWiring {
  notifier: PostRestartNotifier;
  /** Run the notifier over every restore.completed still inside the window. Resolves when all are settled. */
  rederiveFromLog: () => Promise<PostRestartOutcome[]>;
}

const DEFAULT_WINDOW_MS = 30 * 60_000;

/** SQLite `datetime('now')` text ("YYYY-MM-DD HH:MM:SS", UTC) as ISO; unparseable text is returned unchanged. */
export function sqliteUtcToIso(text: string): string {
  const ms = Date.parse(`${text.replace(" ", "T")}Z`);
  return Number.isNaN(ms) ? text : new Date(ms).toISOString();
}

export function wirePostRestartPrompt(o: PostRestartWiringOptions): PostRestartWiring {
  const notifier = new PostRestartNotifier({
    // Settings read failure (OF-184): fail OPEN, to the setting's default (on). The prompt is advisory and sent once; a
    // missed one is the costly error (eztrack lost ~40 minutes to a silently killed background task), an unwanted one is
    // one harmless line. The failure is logged so an operator who turned it off can see why it came back.
    enabled: () => {
      try {
        return o.readSwitch();
      } catch (err) {
        o.log(`[post-restart] could not read recovery.post_restart_prompt (${err instanceof Error ? err.message : String(err)}); using the default (on)`);
        return true;
      }
    },
    sessionOf: (nodeId) => o.lookup.sessionOf(nodeId),
    rigNameOf: (rigId) => o.lookup.rigNameOf(rigId),
    send: o.send,
    outbox: o.outbox,
    handOff: o.handOff,
    occupantGenerationOf: o.occupantGenerationOf,
    log: o.log,
    ...o.timing,
  });

  const run = (event: { seq: number; rigId: RigId; result: RestoreResult; createdAt: string; pumpOnly?: boolean }): Promise<PostRestartOutcome[]> =>
    notifier.onRestoreCompleted({ ...event, createdAt: sqliteUtcToIso(event.createdAt) });

  o.eventBus.subscribe((event: PersistedEvent) => {
    if (event.type !== "restore.completed") return;
    void run({ seq: event.seq, rigId: event.rigId, result: event.result, createdAt: event.createdAt })
      .catch((err: unknown) => { o.log(`[post-restart] ${err instanceof Error ? err.message : String(err)}`); });
  });

  const windowMs = o.timing.windowMs ?? DEFAULT_WINDOW_MS;
  const nowMs = () => Date.parse(o.timing.clock.now());

  return {
    notifier,
    rederiveFromLog: async () => {
      const rows = o.eventBus.eventLog.eventsNewestFirst(["restore.completed"], 200);
      // The window is the ungated loop's. A seat the pump serves has none, so a restore past it is still handled for such a seat (its id is fixed, so
      // a row that exists ends the call), and not for the others. Without this a daemon down across the restore for over 30 minutes never told the seat.
      const open = rows.filter((r) => r.rigId);
      const settled = await Promise.all(open.map(async (r) => {
        try {
          const payload = JSON.parse(r.payload) as { result?: RestoreResult };
          if (!payload.result || !Array.isArray(payload.result.nodes)) return [];
          const createdMs = r.createdAt.at === null ? null : Date.parse(r.createdAt.at);
          return await notifier.onRestoreCompleted({
            seq: r.seq,
            rigId: mintRigId(r.rigId as string),
            result: payload.result,
            createdAt: r.createdAt.at ?? r.createdAt.text,
            pumpOnly: createdMs === null || !(nowMs() - createdMs < windowMs),
          });
        } catch (err) {
          o.log(`[post-restart] restore.completed seq ${String(r.seq)} not re-derived: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      }));
      return settled.flat();
    },
  };
}

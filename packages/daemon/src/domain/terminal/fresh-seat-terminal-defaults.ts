import type { SessionName } from "../session-name.js";

/**
 * The terminal defaults every freshly created seat gets: mouse scrolling, the status bar the operator chose
 * (`terminal.status_bar`), views that leave with the seat, and copy to the system clipboard. Applied once, right after the
 * seat's session is created (the launch path and the fresh handover successor), never to a session that already existed.
 * The terminal adapter knows how each default is spelled.
 */
export interface FreshSeatTerminalDefaults {
  /** Apply the defaults to the just-created session. Returns non-fatal warnings and never throws for a default that did not
   *  take: a seat without one is degraded, not dead. */
  applyToFreshSession(sessionName: SessionName): Promise<string[]>;
}

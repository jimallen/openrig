// What the restart of a Codex seat may conclude about the messages its last agent recorded (workspaces-8d24v). The file of the conversation says whether a
// message landed; when nobody can say which file that is, whether it landed is unknown.
import type { CodexThreadLook } from "../context-usage-sources.js";
import type { MonotonicClock } from "../monotonic-clock.js";
import type { SleepPort } from "../timer-edge.js";

/** How long a restart waits for a state file that another process holds, and how long it sleeps between looks, while the daemon serves others. */
const HELD_WAIT_MS = 5_000;
const HELD_LOOK_EVERY_MS = 100;

/** Looks until the state file answers, for as long as a restart may wait. `held` only when it never did. */
export async function lookUntilAnswered(look: () => CodexThreadLook, deps: { clock: MonotonicClock; sleep: SleepPort }): Promise<CodexThreadLook> {
  const until = deps.clock.nowMs() + HELD_WAIT_MS;
  let told = look();
  while (told.kind === "held" && deps.clock.nowMs() < until) {
    await deps.sleep(HELD_LOOK_EVERY_MS);
    told = look();
  }
  return told;
}

/** The conversation a restart settles, and whether its file was among those read. */
export interface SettledConversation { readonly id: string; readonly fileKnown: boolean }

/** Whether a recorded message that no read file holds may still have landed in a conversation whose file was not read: the one being settled, or another one the
 *  record was left unsettled in. A record that names its own file has had that file read. */
export function mayHaveLandedUnread(record: { readonly namesItsFile: boolean; readonly unsettledIn: string | undefined }, conversation: SettledConversation | undefined): boolean {
  if (record.namesItsFile) return false;
  return conversation?.fileKnown === false || (record.unsettledIn !== undefined && record.unsettledIn !== conversation?.id);
}

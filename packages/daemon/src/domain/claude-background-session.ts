// workspaces-l6g3: Claude refuses `--resume` for a conversation that a slash command moved into a Claude background session, and prints
// "This session is running in the background (<id>). Run `claude attach <id>` ... or `claude stop <id>` first to resume it here." (measured on stu,
// 2026-11-25: the seat's resume ended its terminal at once, and the restore reported only "exited right after it launched").
// The id is read from that line only when it is a plain id (hex and dashes), because the remedy names it in a command the operator runs.
const BACKGROUND_REFUSAL = /running in the background \(([0-9a-f][0-9a-f-]{5,39})\)/i;

/** The background session a resumed Claude's pane says holds the conversation, or null when the pane says no such thing. */
export function claudeBackgroundSessionIn(paneContent: string): string | null {
  return BACKGROUND_REFUSAL.exec(paneContent)?.[1] ?? null;
}

/** The outcome text: names the session and the remedy: stop it, then `rig launch <rig id> <logical id>` (relaunch one seat of a running rig on its own
 *  conversation). `relaunch` is that command, built by the caller from the restore's own ids; null when the seat cannot be named. */
export function claudeBackgroundSessionMessage(sessionId: string, relaunch: string | null): string {
  return `Claude resume failed: the conversation is running as a Claude background session (${sessionId}), so it cannot be resumed here. Run \`claude stop ${sessionId}\` on this host, then ${relaunch ? `\`${relaunch}\`` : "restore the seat again"} (\`claude attach ${sessionId}\` opens it instead)`;
}

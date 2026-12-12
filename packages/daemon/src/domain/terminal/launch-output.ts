// workspaces-siv6.4: what a launch has written to its pane, for the startup checks that judge it. A seat can be relaunched into the
// pane it already had (a restore keeps the old pane and its scrollback), so a plain tail of the pane also holds an EARLIER launch's
// output: an old "access token could not be refreshed" line above a live Codex composer read as an auth refusal of a seat that was
// running (stu, 2026-12-12). A resumed Codex prints no header, so nothing in the new output marks where it begins. The launch itself
// does: the host types a short line that names the launch's own staged script, a path unique to that launch. The text after the
// last line holding it is this launch's output, and nothing older.

/** The host surface this reads: the pane capture, and the anchor of the last launch the host typed into a target. */
export interface LaunchOutputSource {
  capturePaneContent(target: string, lines?: number, opts?: { joinWrappedLines?: boolean }): Promise<string | null>;
  /** The visible screen only (no scrollback); optional, as on the hosts that read it. */
  capturePaneScreen?(target: string): Promise<string | null>;
  /** The unique text of the last launch line typed into `target` (its staged script's path), or null when this host typed none
   *  (nothing launched there by this daemon process, or a launch typed whole without a script). Optional: a host without it gives
   *  the plain capture, as before. */
  launchAnchor?(target: string): string | null;
}

/** How far back the anchor is looked for: tmux's default history-limit. The startup checks read within seconds of the launch; a
 *  launch that has written more than this by then reads as nothing observed yet (named residual), never as the older output. */
export const LAUNCH_ANCHOR_WINDOW = 2000;

/**
 * The last `lines` lines `target` shows that were written after its latest launch line. With no anchor it is the plain capture
 * (`capturePaneContent(target, lines)`), unchanged. With an anchor:
 * - found: the text after its LAST occurrence (an earlier launch with the same command line has another script path);
 * - not found: nothing of this launch is observed (its line not echoed yet, or beyond the window), and the answer is "", never the
 *   older output above it. A window that is merely full is not taken as "all newer": before the echo, a long-lived pane is full of
 *   exactly the older output this must not read.
 * Null when the pane could not be read. Wrapped lines are joined, so a path wider than the pane is matched whole.
 * `opts.launchedAs` names the target the launch was typed into when the read uses another name for the same pane (a pane id for a
 * launch typed into its session); it defaults to `target`. `opts.joinWrappedLines` is passed to the plain capture unchanged.
 */
export async function captureLaunchOutput(
  source: LaunchOutputSource,
  target: string,
  lines: number,
  opts: { joinWrappedLines?: boolean; launchedAs?: string } = {},
): Promise<string | null> {
  const anchor = source.launchAnchor?.(opts.launchedAs ?? target) ?? null;
  if (!anchor) return opts.joinWrappedLines === undefined ? source.capturePaneContent(target, lines) : source.capturePaneContent(target, lines, { joinWrappedLines: opts.joinWrappedLines });
  const captured = await source.capturePaneContent(target, LAUNCH_ANCHOR_WINDOW, { joinWrappedLines: true });
  if (captured === null) return null;
  const rows = captured.replace(/\n$/, "").split("\n");
  let at = rows.length - 1;
  while (at >= 0 && !(rows[at] ?? "").includes(anchor)) at--;
  if (at < 0) return "";
  return rows.slice(at + 1).slice(-lines).join("\n");
}

/**
 * For the checks that read the rendered screen (it drops a prompt this launch already dismissed into scrollback): the visible screen
 * as before when no launch is anchored on `target`; with an anchor, this launch's output limited to as many rows as the screen has,
 * so an EARLIER launch's text still on the screen above the new output is not read. "" when nothing of the launch is observed yet.
 */
export async function captureLaunchScreen(source: LaunchOutputSource, target: string, opts: { launchedAs?: string } = {}): Promise<string | null> {
  const screen = source.capturePaneScreen ? await source.capturePaneScreen(target) : await source.capturePaneContent(target, 40);
  if (screen === null) return null;
  if (!source.launchAnchor?.(opts.launchedAs ?? target)) return screen;
  const rows = screen.replace(/\n$/, "").split("\n").length;
  return captureLaunchOutput(source, target, rows, { ...(opts.launchedAs ? { launchedAs: opts.launchedAs } : {}) });
}

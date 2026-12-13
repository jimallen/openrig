// workspaces-siv6.4: what a launch has written to its pane, for the startup checks that judge it. A seat can be relaunched into the
// pane it already had (a restore keeps the old pane and its scrollback), so a plain tail of the pane also holds an EARLIER launch's
// output: an old "access token could not be refreshed" line above a live Codex composer read as an auth refusal of a seat that was
// running (stu, 2026-12-12). A resumed Codex prints no header, so nothing in the new output marks where it begins. The launch itself
// does: the host types a short line that names the launch's own staged script, then the script clears the old visible screen and
// prints a short unique marker. The text after the marker (or typed line while the script has not run) belongs to this launch.

/** The host surface this reads: the pane capture, and the anchor of the last launch the host typed into a target. */
export interface LaunchOutputSource {
  capturePaneContent(target: string, lines?: number, opts?: { joinWrappedLines?: boolean }): Promise<string | null>;
  /** The visible screen only (no scrollback); optional, as on the hosts that read it. */
  capturePaneScreen?(target: string): Promise<string | null>;
  /** The unique text of the last launch line typed into `target` (its staged script's path), or null when this host typed none
   *  (nothing launched there by this daemon process, or a launch typed whole without a script). Optional: a host without it gives
   *  the plain capture, as before. */
  launchAnchor?(target: string): string | null;
  /** True only when this launch's script clears the old visible screen and prints its boundary before running the program. */
  launchScreenReset?(target: string): boolean;
  /** Short printed marker, usable even where the staged path soft-wraps in a narrow pane. */
  launchMarker?(target: string): string | null;
  /** True while the staged script still exists and therefore has not cleared the screen. */
  launchLinePending?(target: string): Promise<boolean>;
  /** True only when the staged script is confirmed absent after it was written. */
  launchScriptConsumed?(target: string): Promise<boolean>;
  /** True only when a measured pre-launch normal terminal has since entered an alternate/mouse mode from this launch. */
  launchModeTransition?(target: string): Promise<boolean>;
  /** A direct pane respawn starts a new program on the visible screen without a typed launch line. */
  launchScreenOnly?(target: string): boolean;
}

/** How far back the anchor is looked for: tmux's default history-limit. When it leaves this window after the script ran,
 *  the current screen is still safe to read because the script cleared the predecessor's visible text before its marker. */
export const LAUNCH_ANCHOR_WINDOW = 2000;
const seenMarkers: WeakMap<LaunchOutputSource, Map<string, string>> = new WeakMap();

function rememberMarker(source: LaunchOutputSource, target: string, marker: string): void {
  let seen = seenMarkers.get(source);
  if (!seen) { seen = new Map(); seenMarkers.set(source, seen); }
  seen.set(target, marker);
}

/** An empty capture from an in-progress launch is not evidence that the foreground program passed its startup gates. */
export function launchOutputObserved(source: LaunchOutputSource, target: string, output: string, launchedAs: string = target): boolean {
  if (output !== "") return true;
  return !source.launchAnchor?.(launchedAs) && !source.launchScreenOnly?.(target) && !source.launchScreenOnly?.(launchedAs);
}

/**
 * The last `lines` lines `target` shows from the latest launch. With no boundary it is the plain capture.
 * A printed marker wins over the staged path, including in narrow panes where the path wraps. If neither appears, a runtime
 * script known to have run gives the current screen; an unconsumed or unproved script gives empty output. A direct respawn uses
 * its new visible screen. Null means the pane could not be read. Wrapped tmux lines are joined; hc's short marker fits a narrow row.
 * `opts.launchedAs` names the target the launch was typed into when the read uses another name for the same pane (a pane id for a
 * launch typed into its session); it defaults to `target`. `opts.joinWrappedLines` is passed to the plain capture unchanged.
 */
export async function captureLaunchOutput(
  source: LaunchOutputSource,
  target: string,
  lines: number,
  opts: { joinWrappedLines?: boolean; launchedAs?: string } = {},
): Promise<string | null> {
  if (source.launchScreenOnly?.(target) || (opts.launchedAs && source.launchScreenOnly?.(opts.launchedAs))) {
    return source.capturePaneScreen ? source.capturePaneScreen(target) : source.capturePaneContent(target, lines);
  }
  const anchor = source.launchAnchor?.(opts.launchedAs ?? target) ?? null;
  if (!anchor) return opts.joinWrappedLines === undefined ? source.capturePaneContent(target, lines) : source.capturePaneContent(target, lines, { joinWrappedLines: opts.joinWrappedLines });
  const captured = await source.capturePaneContent(target, LAUNCH_ANCHOR_WINDOW, { joinWrappedLines: true });
  if (captured === null) return null;
  const rows = captured.replace(/\n$/, "").split("\n");
  const launchTarget = opts.launchedAs ?? target;
  const marker = source.launchMarker?.(launchTarget) ?? null;
  let at = -1;
  if (marker) for (let i = rows.length - 1; i >= 0; i--) {
    if ((rows[i] ?? "").includes(marker)) { at = i; break; }
  }
  if (at >= 0 && marker) rememberMarker(source, launchTarget, marker);
  if (at < 0 && !source.launchScreenReset?.(launchTarget)) {
    at = rows.length - 1;
    while (at >= 0 && !(rows[at] ?? "").includes(anchor)) at--;
  }
  if (at < 0) {
    // Full-screen panes hide normal history, hc may safely expose screen only, and long-running seats can push the boundary
    // out of the capture window. Unlinking the script is NOT proof that the terminal has rendered the earlier clear: its
    // pty reader may lag. An observed marker proves a preserved-screen launch too; otherwise only a measured
    // normal->alt/mouse transition after a screen reset proves the clear was parsed.
    if (!source.launchScriptConsumed || !await source.launchScriptConsumed(launchTarget)) return "";
    const markerSeen = !!marker && seenMarkers.get(source)?.get(launchTarget) === marker;
    if (!markerSeen && (!source.launchScreenReset?.(launchTarget) || !await source.launchModeTransition?.(launchTarget))) return "";
    return source.capturePaneScreen ? source.capturePaneScreen(target) : source.capturePaneContent(target, lines);
  }
  return rows.slice(at + 1).slice(-lines).join("\n");
}

/**
 * For the checks that read the rendered screen (it drops a prompt this launch already dismissed into scrollback): the visible screen
 * as before when no launch is anchored on `target`; with an anchor, this launch's output limited to as many rows as the screen has,
 * so an EARLIER launch's text still on the screen above the new output is not read. Empty means no current output observed yet.
 */
export async function captureLaunchScreen(source: LaunchOutputSource, target: string, opts: { launchedAs?: string } = {}): Promise<string | null> {
  const screen = source.capturePaneScreen ? await source.capturePaneScreen(target) : await source.capturePaneContent(target, 40);
  if (screen === null) return null;
  if (!source.launchAnchor?.(opts.launchedAs ?? target)) return screen;
  const rows = screen.replace(/\n$/, "").split("\n").length;
  return captureLaunchOutput(source, target, rows, { ...(opts.launchedAs ? { launchedAs: opts.launchedAs } : {}) });
}

import { PAST_STARTUP, type TuiHarness } from "./tui-harness.js";

type WarningKind = "transition" | "wake" | "wrapped-transition";

/** Open the mission overview and wait for the warning the row needs, if any. */
export async function openMissionOverview(
  h: Pick<TuiHarness, "keys" | "waitForScreen">,
  baseMs: number,
  kind?: WarningKind,
): Promise<string> {
  await h.waitForScreen(PAST_STARTUP, baseMs, "the command line, past the Startup screen");
  for (const c of "projects") h.keys(c === " " ? "space" : c);
  h.keys("enter");
  await h.waitForScreen(/harness-project/, baseMs, "the project list");
  h.keys("right");
  h.keys("enter");
  await h.waitForScreen(/Choose a mission/, baseMs, "the project's missions");
  h.keys("down");
  h.keys("enter");
  await h.waitForScreen(/┗━ ⊙ harness-slice/, baseMs, "the mission overview's slice row");
  const screen = await h.waitForScreen(/LIFECYCLE/, baseMs, "the mission overview's execution lines");
  if (!kind) return screen;
  const match = kind === "transition" ? /UNAVAILABLE transition history · the transition history could not be read/
    : kind === "wake" ? /UNAVAILABLE armed wakes · wake table unreadable/
    : /UNAVAILABLE[\s\S]*incomplete/;
  return h.waitForScreen(match, baseMs, "the unread source warning");
}

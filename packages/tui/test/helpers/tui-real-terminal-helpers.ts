// Shared screen, input, and lifecycle helpers for the split tui-real-terminal-*.test.ts suites.
import { existsSync } from "node:fs";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../../daemon/test/helpers/wait-timeout.js";
import { RIG_UP_MS, STOP_MS, type TuiHarness } from "./tui-harness.js";

export const HAS_PROC: boolean = existsSync("/proc/self/environ");
export const SIZES = [{ cols: 80, rows: 24 }, { cols: 120, rows: 40 }] as const;
export const SCREEN_MS = 30_000;
export const START_MS = 120_000;
export const STOP_AFTER_EACH_MS: number = (STOP_MS + 5_000) * MAX_LOAD_SCALE;
/** Timeout for rows in the workspaces-h896 suite (rig up load-scaled by the harness, then waits and stop). */
export const BLOCKED_ROW_MS: number = (RIG_UP_MS + 30_000 + 8 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;
/** Timeout for rows in the workspaces-9hty suite (a 120 s start, screen waits, and stop). */
export const ROWS_ROW_MS: number = (START_MS + 6 * SCREEN_MS + STOP_MS) * MAX_LOAD_SCALE;

/** Types a command into the command bar and presses Enter (hc key names: a space is "space"). */
export function command(h: TuiHarness, text: string): void {
  for (const c of text) h.keys(c === " " ? "space" : c);
  h.keys("enter");
}

/** The screen once two reads 300 ms apart agree (the TUI has drawn what the keys asked for), bounded by load. */
export async function settled(h: TuiHarness, what: string): Promise<string> {
  const bound = waitBound(10_000);
  let last = h.screen();
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    const now = h.screen();
    if (now === last) return now;
    if (bound.expired()) throw waitTimedOut(`tui rows: the screen never settled (${what})`, bound, now);
    last = now;
  }
}

/** The content pane's part of each screen line: what follows the Explorer's divider (the Explorer's own text is left of it). */
export const content = (screen: string): string[] => screen.split("\n").map((line) => (line.includes("┃") ? line.slice(line.indexOf("┃") + 1) : ""));

/** The content pane as one line of words, so a reason wrapped at a narrow width reads whole. */
export const prose = (screen: string): string => content(screen).join(" ").replace(/\s+/g, " ");

/** Founder-selected L2 explorer: one quarter of the terminal, bounded so the
 * tree stays useful without stealing the factory/mission canvas.
 * workspaces-tnr: it keeps 24..32 columns until a label needs more (`labelWidth`, the
 * widest label plus its marker slot), then grows to fit it, never past the quarter. */
export function explorerWidth(cols: number, labelWidth = 0): number {
  const quarter = Math.round(cols * 0.25);
  return Math.max(Math.max(24, Math.min(32, quarter)), Math.min(labelWidth, quarter));
}

/** workspaces-tnr: a name cut to fit keeps its start AND its end ("release-co…-secondary"), so names sharing a long prefix still read
 *  differently. Shared by the rig table (render.ts padMiddle) and, since workspaces-r1r, the Explorer's rig rows. */
export function middleEllipsis(text: string, width: number): string {
  if (text.length <= width) return text;
  if (width < 4) return text.slice(0, Math.max(width - 1, 0)) + "…";
  const head = Math.floor((width - 1) / 2);
  return text.slice(0, head) + "…" + text.slice(text.length - (width - 1 - head));
}

/** MOT-03: useful visible work animates at two frames per second. */
export const MOTION_FRAME_MS = 500;

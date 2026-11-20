/** Founder-selected L2 explorer: one quarter of the terminal, bounded so the
 * tree stays useful without stealing the factory/mission canvas.
 * workspaces-tnr: it keeps 24..32 columns until a label needs more (`labelWidth`, the
 * widest label plus its marker slot), then grows to fit it, never past the quarter. */
export function explorerWidth(cols: number, labelWidth = 0): number {
  const quarter = Math.round(cols * 0.25);
  return Math.max(Math.max(24, Math.min(32, quarter)), Math.min(labelWidth, quarter));
}

/** MOT-03: useful visible work animates at two frames per second. */
export const MOTION_FRAME_MS = 500;

import { createHash } from "node:crypto";

/** A ten-column boundary for a staged launch. A path can soft-wrap in the narrow seat panes hc and tmux support. */
export function terminalLaunchMarker(path: string): string {
  return createHash("sha256").update(path).digest("base64url").slice(0, 10);
}

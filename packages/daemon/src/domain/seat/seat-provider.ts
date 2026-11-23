// SeatProvider: what the seat needs FROM the provider context, in the seat's words (workspaces-pocg.23; build-arch's D0 section 3, and the
// anti-corruption port that closes Lane C C1: seat-lifecycle-service must stop importing claude-config-dir and codex-mcp-servers
// internals). Declared here because the consumer owns its ports; `provider/` implements it. D1 only declares it: the pocg.10 B3 unit points
// the six seat-* files at it and deletes their provider-internal imports.

import type { SeatId } from "./seat.js";

/** Whether the seat's provider can act for it now. */
export type SeatAuthStatus = "ready" | "needs-login" | "unknown";

export interface SeatProvider {
  /** The directory the provider keeps this seat's state in, or null when the runtime has none. */
  providerHome(id: SeatId): string | null;
  /** The names of the MCP servers configured for the seat. */
  mcpServersFor(id: SeatId): readonly string[];
  authStatusFor(id: SeatId): SeatAuthStatus;
}

import fs from "node:fs";
import type { ConversationSize, SeatConversationRecord } from "../domain/seat-conversation-size.js";

/** Path resolvers inspect metadata only; the conversation record itself is only statted. */
export class NodeSeatConversationRecord implements SeatConversationRecord {
  private readonly paths: {
    codex: (session: string, nodeId: string) => string | null;
    claude: (session: string, nodeId: string) => string | null;
    pi: (session: string, nodeId: string) => string | null;
    agy?: (session: string, nodeId: string) => string | null;
  };
  constructor(paths: {
    codex: (session: string, nodeId: string) => string | null;
    claude: (session: string, nodeId: string) => string | null;
    pi: (session: string, nodeId: string) => string | null;
    agy?: (session: string, nodeId: string) => string | null;
  }) {
    this.paths = paths;
  }

  sizeOf(seat: { nodeId: string; runtime: string | null; sessionName: string | null }): ConversationSize {
    const resolve = seat.runtime === "codex"
      ? this.paths.codex
      : seat.runtime === "claude-code"
        ? this.paths.claude
        : seat.runtime === "pi"
          ? this.paths.pi
          : seat.runtime === "agy"
            ? (this.paths.agy ?? null)
            : null;
    if (!resolve) return { state: "unknown", reason: "not measured" };
    if (!seat.sessionName) return { state: "unknown", reason: "no record path" };
    try {
      const path = resolve(seat.sessionName, seat.nodeId);
      if (!path) return { state: "unknown", reason: "no record path" };
      const stat = fs.statSync(path);
      if (!stat.isFile()) return { state: "unknown", reason: "not a file" };
      return { state: "known", bytes: stat.size };
    } catch { return { state: "unknown", reason: "record unavailable" }; }
  }
}

// The ComposerScreen port over hc (herdr-core): one `terminal.read` of the seat's screen and 200 lines of history, mapped into a
// ComposerSnapshot. hc's names stay in this file. A core with the cursor field (herdr-core oxvt) reports `cursor {line, col, visible}`
// taken with the text: `line` indexes the text split on newlines, as the snapshot's lines are; `col` counts characters. hc 0.1.22
// reports none, and anything not of that exact shape is "unavailable" too, so the text rules decide alone (workspaces-12nr).

import { HcError, HcOutcomeUnknownError, HcUnavailableError, type HcClient } from "./hc-client.js";
import { hcTerminalName } from "./hc-host.js";
import type { ComposerScreen, ComposerScreenRead, TextCursor } from "../domain/seat-messaging/codex-composer.js";

/** History above the screen, enough for a staged body taller than the pane to keep its prompt line. */
const HISTORY_LINES = 200;

export class HcComposerScreen implements ComposerScreen {
  private readonly client: Pick<HcClient, "call">;
  constructor(client: Pick<HcClient, "call">) {
    this.client = client;
  }

  async read(seat: string, screenAddress?: string): Promise<ComposerScreenRead> {
    try {
      const { text, cursor } = await this.client.call<{ text: string; cursor?: unknown }>(
        "terminal.read", { terminal: screenAddress ?? hcTerminalName(seat), lines: HISTORY_LINES });
      return { kind: "read", snapshot: { lines: text.split("\n"), cursor: textCursor(cursor) } };
    } catch (err) {
      if (err instanceof HcError && err.kind === "not_found") return { kind: "unavailable" };
      if (err instanceof HcUnavailableError || err instanceof HcOutcomeUnknownError) return { kind: "unavailable" };
      throw err;
    }
  }
}

/** hc's read cursor, only when it is exactly {line, col, visible} with whole non-negative numbers. */
function textCursor(value: unknown): TextCursor | "unavailable" {
  if (typeof value !== "object" || value === null) return "unavailable";
  const { line, col, visible } = value as Record<string, unknown>;
  const index = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  return index(line) && index(col) && typeof visible === "boolean" ? { line, col, visible } : "unavailable";
}

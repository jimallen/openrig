// The ComposerScreen port over hc (herdr-core): one `terminal.read` of the seat's screen and 200 lines of history, mapped into a
// ComposerSnapshot. hc's names stay in this file. hc 0.1.22's ReadResult is {text, complete, how, why}: no cursor, so the snapshot's
// cursor is "unavailable" (workspaces-12nr). When a core reports a cursor taken with the text, this is the one place that maps it.

import { HcError, HcOutcomeUnknownError, HcUnavailableError, type HcClient } from "./hc-client.js";
import { hcTerminalName } from "./hc-host.js";
import type { ComposerScreen, ComposerScreenRead } from "../domain/seat-messaging/codex-composer.js";

/** History above the screen, enough for a staged body taller than the pane to keep its prompt line. */
const HISTORY_LINES = 200;

export class HcComposerScreen implements ComposerScreen {
  constructor(private readonly client: Pick<HcClient, "call">) {}

  async read(seat: string): Promise<ComposerScreenRead> {
    try {
      const { text } = await this.client.call<{ text: string }>("terminal.read", { terminal: hcTerminalName(seat), lines: HISTORY_LINES });
      return { kind: "read", snapshot: { lines: text.split("\n"), cursor: "unavailable" } };
    } catch (err) {
      if (err instanceof HcError && err.kind === "not_found") return { kind: "unavailable" };
      if (err instanceof HcUnavailableError || err instanceof HcOutcomeUnknownError) return { kind: "unavailable" };
      throw err;
    }
  }
}

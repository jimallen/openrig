import { describe, expect, it } from "vitest";
import { CodexPasteHop } from "../src/adapters/codex-paste-hop.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";

describe("routine messages reach a Codex seat reported working", () => {
  it.each([
    ["a working turn", "› Run sleep 45\n• Working (12s • esc to interrupt)"],
    // CoS reported this line from the live seat; the surrounding screen is synthetic, not a private capture.
    ["an idle prompt with a background terminal", "  1 background terminal running · /ps to view · /stop to close"],
  ])("delivers to %s without waiting for rest", async (_case, pane) => {
    const calls: unknown[] = [];
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", cols: 80, status: { state: "working" } }
      : { text: `${pane}\n\n› Ask Codex to do anything\n\n  GPT-6-Sol low · /work/cx1\n  ? for shortcuts\n` }) as T) };
    const hop = new CodexPasteHop(client, {
      submitText: (_seat, text, options) => { calls.push({ text, options }); return Promise.resolve({ ok: true }); },
      sendKeys: (_seat, keys) => { calls.push({ keys }); return Promise.resolve({ ok: true }); },
    });
    const message: SeatMessage = { ids: [messageId("routine-1")], seat: "dev@rig", body: "ordinary message", messageClass: "content", lane: 2, urgency: "routine" };

    await expect(hop.attempt(message)).resolves.toEqual({ kind: "sent" });
    expect(calls).toEqual([{ text: message.body, options: { ifStatus: "working" } }]);
  });
});

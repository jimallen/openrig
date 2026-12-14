// workspaces-ix2 — the Feed's urgency tag in the operator's words. The daemon's seats source serves urgency as a token
// (attention-required, needs-input; packages/daemon/src/routes/attention.ts); the Feed printed it as served, "[needs-input]".
// Both read "needs you": the daemon serves them only for a seat the rig table already words "needs you" (one seat, one word).
import { describe, expect, it } from "vitest";
import { renderScreen } from "../src/render.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { parseCommand } from "../src/grammar.js";
import type { AttentionItem, AttentionRead } from "@openrig/daemon/attention";
import type { FleetSnapshot } from "../src/types.js";

const AT = "2026-11-21T06:00:00Z";
const seat = (id: string, urgency: string, summary: string): AttentionItem => ({
  id: `seat:${id}`, kind: "action", recipient: null, summary, urgency, unblocks: null, at: AT, scope: "rig alpha", project: null,
  source: "/api/rigs/r1/nodes",
});
const ITEMS = [
  seat("n1", "needs-input", "dev-impl@alpha is waiting on a question to the human"),
  seat("n2", "attention-required", "dev-qa@alpha needs attention: the seat was restored without its context"),
  // Tokens the daemon does not serve as urgency today: one it adds later reads with spaces, hyphenated or snake_case.
  seat("n3", "launch-blocked", "dev-ops@alpha launch is blocked: the runner never reported ready"),
  seat("n4", "session_missing", "dev-arch@alpha has no terminal session"),
];

function feed(open?: AttentionItem): string {
  const read: AttentionRead = { scope: "instance", readAt: AT, items: ITEMS, sources: [{ source: "seats", state: "available", detail: "Seats." }],
    detail: open ? { item: open, lines: ["Seat: detail line"], files: [] } : null, detailError: null };
  const snap: FleetSnapshot = { ...emptySnapshot(), attentionRead: read };
  const view = createViewState({ instanceId: "ix2", getSnapshot: () => snap });
  view.dispatch(parseCommand("attention"));
  if (open) view.dispatch({ type: "attention-open", id: open.id });
  return renderScreen(view.get(), snap, { cols: 200, rows: 60 }).lines.join("\n");
}

const TOKEN = /\b[a-z]+(?:[-_][a-z]+)+\b/;
const tags = (screen: string) => [...screen.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1] ?? "");

describe("Feed urgency reads in the operator's words", () => {
  it("the list tags a seat waiting on input and an attention-required seat [needs you], as the rig table does", () => {
    const screen = feed();
    expect(screen).toContain("[needs you] dev-impl@alpha is waiting");
    expect(screen).toContain("[needs you] dev-qa@alpha needs attention");
    expect(screen).toContain("[launch blocked] dev-ops@alpha");
    expect(screen).toContain("[session missing] dev-arch@alpha");
    expect(tags(screen).filter((t) => TOKEN.test(t))).toEqual([]);
  });

  it.each([
    ["needs-input", "Human requests · needs you", 0],
    ["attention-required", "Human requests · needs you", 1],
  ] as const)("the detail of a %s item is titled %s", (_urgency, title, index) => {
    const screen = feed(ITEMS[index]);
    expect(screen).toContain(title);
    expect(screen).not.toMatch(/Human requests · [a-z]+[-_][a-z]+/);
  });

  it("words that are already words (queue priority, health severity) read as served", () => {
    const words = ["routine", "urgent", "critical", "warning", "info", "outcome", "failed", "blocked"];
    const read: AttentionRead = { scope: "instance", readAt: AT, items: words.map((w, i) => ({ ...seat(`w${String(i)}`, w, `item ${w}`), kind: i % 2 ? "update" : "action" })),
      sources: [{ source: "seats", state: "available", detail: "Seats." }], detail: null, detailError: null };
    const snap: FleetSnapshot = { ...emptySnapshot(), attentionRead: read };
    const view = createViewState({ instanceId: "ix2", getSnapshot: () => snap });
    view.dispatch(parseCommand("attention"));
    const screen = renderScreen(view.get(), snap, { cols: 200, rows: 60 }).lines.join("\n");
    for (const w of words) expect(screen).toContain(`[${w}] item ${w}`);
  });
});

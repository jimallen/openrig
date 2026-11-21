// workspaces-9fa: System → Usage, Usage across hosts and Cost show every served time in the TUI's one local form, in the view's zone,
// like the header, the seat detail and the Feed (workspaces-9z6). Values that are not times stay as served. Daemon prose that
// carries a time inside its own sentence (levelReason) is the daemon's text and stays as served (out of scope, named on the bead).
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import type { FleetSnapshot } from "../src/types.js";

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/g;
const ZONE = "Asia/Tokyo";

const CODEX_ROW = {
  provider: "codex", identity: { accountId: "acct-1", limitId: "codex" }, latestFromSource: true, seats: "unknown",
  windows: [{
    window: "primary", durationMins: 300, usedPercent: 50, remainingPercent: 50, level: "unknown", freshness: "fresh",
    levelReason: "reset passed at 2026-10-13T17:00:00.000Z; a new reading is needed",
    resetsAt: "2026-10-13T19:00:00.000Z", observedAt: "2026-10-13T17:20:00.000Z",
    disagreeingSeats: [{ seatSession: "dev-r1@r", usedPercent: 10, resetsAt: "2026-10-13T21:00:00.000Z", observedAt: "2026-10-13T17:59:00.000Z" }],
  }],
  lastRefresh: { at: "2026-10-13T17:58:00.000Z", outcome: "failed", reason: "timeout", detail: "no answer within 35 s" },
  currentAvailability: "available",
};
const CLAUDE_ROW = {
  provider: "claude", identity: { source: "statusline", orgId: "org-1", limitId: "five_hour" }, latestFromSource: true, seats: "unknown", windows: [],
  lastRefresh: { at: "2026-10-13T17:57:00.000Z", outcome: "failed", reason: "timeout" }, currentAvailability: "unknown",
};
const UNREAD_ROW = { provider: "codex", identity: null, unavailableReason: "no reading", lastRefresh: { at: "2026-10-13T17:56:00.000Z", outcome: "failed", reason: "timeout" } };
const SEAT = {
  seatSession: "dev-qa@r", runtime: "codex", configured: { source: "registry", profileRef: "work-a", recordedAt: "2026-10-12T10:00:00Z", profileSaved: true },
  observed: { windowsSampled: true, lastSampledAt: "2026-10-13T17:59:30.000Z" }, allowance: { linked: false, reason: "no configured account" },
};

function snapshot(): FleetSnapshot {
  const snap = demoSnapshot();
  snap.usage = { status: { model: { usage: [CODEX_ROW, CLAUDE_ROW, UNREAD_ROW], seatAccounts: [SEAT] } } };
  snap.usageHosts = { status: { view: {
    hosts: [{ hostId: "h1", status: "ok", usage: "served", readAt: "2026-10-13T18:00:00.000Z", lastRefresh: {
      codex: { provider: "codex", outcome: "failed", at: "2026-10-13T17:55:00.000Z", reason: "timeout" },
      claude: { provider: "claude", outcome: "ok", at: "2026-10-13T17:54:00.000Z" } } }],
    registry: { state: "read" },
    items: [{ provider: "codex", linkage: "single", observations: [{ hostId: "h1", readAt: "2026-10-13T18:01:00.000Z", row: { ...CODEX_ROW, windows: [{ ...CODEX_ROW.windows[0], levelReason: undefined }] } }] }],
    seatAccounts: [{ hostId: "h1", seats: [SEAT] }],
  } } };
  const tokens = { input: 10, output: 5 };
  snap.cost = { status: { body: { seats: [
    { seatSession: "pi-seat@r", runtime: "pi", status: "reported", costUsd: 1.5, entries: { own: 3 }, tokens, kinds: {},
      window: { piSessionId: "pi-1", since: "2026-10-13T08:00:00.000Z", asOf: "2026-10-13T09:00:00.000Z" } },
    { seatSession: "pda-seat@r", runtime: "pda", status: "reported", costUsd: 0.5, entries: { own: 2 }, tokens,
      window: { conversationId: "conv-1", since: "2026-10-13T10:00:00.000Z", asOf: "2026-10-13T11:00:00.000Z" } },
    { seatSession: "cc-seat@r", runtime: "claude-code", status: "reported", costUsd: 2, resets: 0, stale: false, ageSeconds: 5, tokens,
      window: { nativeSessionId: "sess-1", since: "2026-10-13T12:00:00.000Z", asOf: "2026-10-13T13:00:00.000Z" } },
  ], note: "" } } };
  return snap;
}

function page(section: string): string {
  const snap = snapshot();
  const view = createViewState({ instanceId: `9fa-${section}`, getSnapshot: () => snap, timeZone: ZONE });
  view.dispatch({ type: "jump", section });
  return renderScreen(view.get(), snap, { cols: 400, rows: 200, colorMode: "none", nowMs: 0 }).lines.join("\n");
}

describe("workspaces-9fa: served times read in the view's zone", () => {
  it("System → Usage: windows, disagreeing seats, refresh failures, registry and status-line stamps are local", () => {
    const text = page("usage");
    for (const local of [
      "resets 2026-10-14 04:00:00 GMT+9 · observed 2026-10-14 02:20:00 GMT+9",
      "reports 10% used · resets 2026-10-14 06:00:00 GMT+9 · observed 2026-10-14 02:59:00 GMT+9",
      "refresh failed at 2026-10-14 02:58:00 GMT+9: timeout (no answer within 35 s); last reading kept, marked old",
      "identity refresh failed at 2026-10-14 02:57:00 GMT+9: timeout",
      "refresh failed at 2026-10-14 02:56:00 GMT+9: timeout",
      "recorded 2026-10-12 19:00:00 GMT+9",
      "last reported windows at 2026-10-14 02:59:30 GMT+9",
    ]) expect(text).toContain(local);
    // Exact count: the one ISO stamp left is inside the daemon's own levelReason sentence.
    expect(text.match(ISO)).toEqual(["2026-10-13T17:00"]);
  });

  it("System → Usage across hosts: read and refresh stamps are local", () => {
    const text = page("usage-hosts");
    for (const local of [
      "read 2026-10-14 03:00:00 GMT+9",
      "refresh from here (codex) failed at 2026-10-14 02:55:00 GMT+9",
      "refresh from here (claude) answered at 2026-10-14 02:54:00 GMT+9",
      "on h1 (read 2026-10-14 03:01:00 GMT+9):",
      "last reported windows at 2026-10-14 02:59:30 GMT+9",
    ]) expect(text).toContain(local);
    expect(text.match(ISO)).toBeNull();
  });

  it("System → Cost: each seat's head line and window line are local", () => {
    const text = page("cost");
    for (const local of [
      "for Pi session pi-1 since 2026-10-13 17:00:00 GMT+9, last 2026-10-13 18:00:00 GMT+9",
      "first own entry 2026-10-13 17:00:00 GMT+9 · last 2026-10-13 18:00:00 GMT+9",
      "for pda conversation conv-1 since 2026-10-13 19:00:00 GMT+9, last 2026-10-13 20:00:00 GMT+9",
      "for session sess-1 since 2026-10-13 21:00:00 GMT+9, as of 2026-10-13 22:00:00 GMT+9",
      "native session sess-1 · since 2026-10-13 21:00:00 GMT+9 · as of 2026-10-13 22:00:00 GMT+9",
    ]) expect(text).toContain(local);
    expect(text.match(ISO)).toBeNull();
  });

  it("an absent time reads in the view's own word for it, never 'null'", () => {
    const snap = snapshot();
    snap.usage = { status: { model: { usage: [], seatAccounts: [{ ...SEAT, observed: { windowsSampled: true, lastSampledAt: null } }] } } };
    snap.cost = { status: { body: { seats: [{ seatSession: "pi-seat@r", runtime: "pi", status: "reported", costUsd: 1, entries: { own: 1 },
      tokens: { input: 1, output: 1 }, kinds: {}, window: { piSessionId: "pi-1", since: null, asOf: null } }], note: "" } } };
    const usage = createViewState({ instanceId: "9fa-absent-usage", getSnapshot: () => snap, timeZone: ZONE });
    usage.dispatch({ type: "jump", section: "usage" });
    expect(renderScreen(usage.get(), snap, { cols: 400, rows: 200, colorMode: "none", nowMs: 0 }).lines.join("\n"))
      .toContain("last reported windows at an unknown time");
    const cost = createViewState({ instanceId: "9fa-absent-cost", getSnapshot: () => snap, timeZone: ZONE });
    cost.dispatch({ type: "jump", section: "cost" });
    const text = renderScreen(cost.get(), snap, { cols: 400, rows: 200, colorMode: "none", nowMs: 0 }).lines.join("\n");
    expect(text).toContain("first own entry none · last none");
    expect(text).not.toContain("null");
  });

  it("a value that is not a time stays as served", () => {
    const snap = snapshot();
    snap.usage = { status: { model: { usage: [{ ...UNREAD_ROW, lastRefresh: { at: "a while ago", outcome: "failed", reason: "timeout" } }], seatAccounts: [] } } };
    const view = createViewState({ instanceId: "9fa-not-a-time", getSnapshot: () => snap, timeZone: ZONE });
    view.dispatch({ type: "jump", section: "usage" });
    const text = renderScreen(view.get(), snap, { cols: 400, rows: 200, colorMode: "none", nowMs: 0 }).lines.join("\n");
    expect(text).toContain("refresh failed at a while ago: timeout");
  });
});

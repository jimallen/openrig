// workspaces-wu6q: the graph's glyphs draw the status the daemon serves on each node (data.seatStatus, daemon seat-status.ts) and keep no copy
// of the rule. Every row gives the node raw fields that say the OPPOSITE of its served status (running, ready, working, a pane writing), so a
// glyph that still read the raw fields would draw the wrong mark; a node with no served status reads the named state "status_unread".
import { describe, expect, it } from "vitest";
import type { SeatStatusName } from "../../daemon/src/domain/seat-status.js";
import { statusGlyph, rowStatusGlyph } from "../src/topology/glyphs.js";
import { STATUS_UNREAD } from "../src/seat-status-name.js";
import type { GraphNodeData } from "../src/topology/graph-types.js";

/** A node whose raw fields read a healthy working seat: nothing in them says anything but ●. */
const WORKING_RAW: GraphNodeData = {
  logicalId: "dev.impl", runtime: "codex", model: null, status: "running", nodeKind: "agent", startupStatus: "ready",
  contextUsedPercentage: 63, agentActivity: { state: "running" }, terminalActive: true,
};

const served = (status: string): GraphNodeData => ({ ...WORKING_RAW, seatStatus: { status, reason: "r", decidedBy: "d" } });

interface Mark { glyph: string; token: string }
/** One row per name the daemon's rule can serve; the Record type makes a name added there a compile error here until it has a row. */
const MARK_OF: Record<SeatStatusName, Mark> = {
  active: { glyph: "●", token: "actActive" },
  idle: { glyph: "·", token: "actIdle" },
  needs_input: { glyph: "◐", token: "actAttention" },
  attention_required: { glyph: "◐", token: "actAttention" },
  held: { glyph: "◐", token: "actAttention" },
  model_error: { glyph: "◐", token: "actAttention" },
  failed: { glyph: "✕", token: "error" },
  launch_blocked: { glyph: "✕", token: "error" },
  stopped: { glyph: "○", token: "actDetached" },
  detached: { glyph: "○", token: "actDetached" },
  not_running: { glyph: "○", token: "actDetached" },
  unknown: { glyph: "○", token: "actDetached" },
};

describe("workspaces-wu6q: the graph glyph is the served seat status", () => {
  for (const [status, mark] of Object.entries(MARK_OF).filter(([name]) => name !== "not_running")) {
    it(`served ${status} draws ${mark.glyph} (${mark.token}) whatever the raw fields say`, () => {
      const g = statusGlyph(served(status));
      expect({ glyph: g.glyph, token: g.token }).toEqual(mark);
      expect(g.status).toBe(status);
    });
  }

  // not_running is a session that is neither running nor ready; the table reads the session status the daemon serves beside it (hydrate.ts servedStatus)
  // and the graph card reads the same word, from the node's own `status`.
  for (const [session, mark] of [["failed", { glyph: "✕", token: "error" }], ["stopped", { glyph: "○", token: "actDetached" }], ["exited", { glyph: "○", token: "actDetached" }]] as const) {
    it(`served not_running over a ${session} session draws ${mark.glyph}, as the table's word for it`, () => {
      const g = statusGlyph({ ...served("not_running"), status: session });
      expect({ glyph: g.glyph, token: g.token }).toEqual(mark);
      expect(g.status).toBe(session);
    });
  }

  it("served not_running with no session status reads unknown, drawn ○", () => {
    expect(statusGlyph({ ...served("not_running"), status: null })).toMatchObject({ glyph: "○", token: "actDetached", status: "unknown" });
  });

  it("the context percentage overlays only the ◐ marks", () => {
    expect(statusGlyph(served("held")).overlay).toBe("63%");
    expect(statusGlyph(served("needs_input")).overlay).toBe("63%");
    expect(statusGlyph(served("active")).overlay).toBeNull();
    expect(statusGlyph(served("failed")).overlay).toBeNull();
  });

  it("a node with no served status reads the named state, and no raw field stands in for it", () => {
    for (const data of [WORKING_RAW, { ...WORKING_RAW, seatStatus: null }, { ...WORKING_RAW, seatStatus: { status: "", reason: "", decidedBy: "" } }]) {
      const g = statusGlyph(data);
      expect(g).toMatchObject({ glyph: "○", token: "actDetached", overlay: null, status: STATUS_UNREAD });
    }
  });

  // verify-screen N1: the raw fields of an unread node may say held or blocked; none of them stands in for the served status.
  it("an unread node whose raw fields say held or blocked still reads the named state and draws ○", () => {
    const rawSays: GraphNodeData[] = [
      { ...WORKING_RAW, heldReason: "background" },
      { ...WORKING_RAW, startupStatus: "attention_required" },
      { ...WORKING_RAW, startupStatus: "failed", status: "failed" },
      { ...WORKING_RAW, heldReason: "background", startupStatus: "attention_required", seatStatus: null },
    ];
    for (const data of rawSays) {
      expect(statusGlyph(data), JSON.stringify(data)).toMatchObject({ glyph: "○", token: "actDetached", overlay: null, status: STATUS_UNREAD });
    }
  });

  it("a status this reader does not know draws the honest ○, never a fabricated ●", () => {
    expect(statusGlyph(served("something_new"))).toMatchObject({ glyph: "○", token: "actDetached", status: "something_new" });
  });

  it("the explorer row and the graph card draw one mark for one status", () => {
    for (const status of Object.keys(MARK_OF)) {
      const row = rowStatusGlyph({ status });
      expect({ glyph: row.glyph, token: row.token }).toEqual(MARK_OF[status as SeatStatusName]);
    }
    expect(rowStatusGlyph({ status: STATUS_UNREAD })).toEqual({ glyph: "○", token: "actDetached" });
  });
});

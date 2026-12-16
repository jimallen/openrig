// workspaces-fut — the ≋ rig-stream footer was unreachable on every view: the page hydrate read the stream only on its broad
// pages, every other page drew an empty stream, PULSE drew no footer row, and F toggled with no notice. CoS ruling: the stream
// tail is read by the live loop, carried across pages; the footer draws on PULSE too; F says "footer on"/"footer off"; an
// empty footer reads "≋ rig stream: no items yet".
import { describe, expect, it } from "vitest";
import { renderScreen } from "../src/render.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { SECTION_REGISTRY } from "../src/sections.js";
import { createLiveRefresh, type QuietTimerHandle } from "../src/live.js";
import type { FleetSnapshot } from "../src/types.js";

const ITEM = { tsEmitted: "2031-03-04T15:00:00Z", sourceSession: "dev-qa@alpha", body: "suite green at abc123" };

function screenAt(view: ReturnType<typeof createViewState>, snap: FleetSnapshot): string[] {
  return renderScreen(view.get(), snap, { cols: 140, rows: 40, nowMs: Date.parse("2031-03-04T15:00:05Z") }).lines;
}
const footerOf = (lines: string[]) => lines.filter((l) => l.startsWith("≋ "));

interface Place { name: string; go: (v: ReturnType<typeof createViewState>) => void }
const PLACES: Place[] = [
  ...SECTION_REGISTRY.map((s) => ({ name: s.name, go: (v: ReturnType<typeof createViewState>) => v.dispatch({ type: "jump", section: s.name }) })),
  { name: "pulse", go: (v) => v.dispatch({ type: "tab", tab: "pulse" }) },
];

describe("the ≋ footer is drawn on every view", () => {
  it.each(PLACES.map((p) => [p.name, p] as const))("%s draws the newest stream item", (_name, place) => {
    const snap: FleetSnapshot = { ...emptySnapshot(), stream: [ITEM], streamStatus: "read" };
    const view = createViewState({ instanceId: "fut", getSnapshot: () => snap });
    place.go(view);
    const footer = footerOf(screenAt(view, snap));
    expect(footer).toHaveLength(1);
    expect(footer[0]).toMatch(/^≋ .* dev-qa@alpha: suite green at abc123\s*$/);
  });

  it.each(PLACES.map((p) => [p.name, p] as const))("%s says when the stream has no items yet", (_name, place) => {
    const snap: FleetSnapshot = { ...emptySnapshot(), stream: [], streamStatus: "read" };
    const view = createViewState({ instanceId: "fut", getSnapshot: () => snap });
    place.go(view);
    expect(footerOf(screenAt(view, snap)).map((l) => l.trimEnd())).toEqual(["≋ rig stream: no items yet"]);
  });

  it("a stream that could not be read says so, and one not read yet says that, never 'no items'", () => {
    for (const [status, text] of [["failed", "≋ rig stream: unavailable"], ["pending", "≋ rig stream: not read yet"]] as const) {
      const snap: FleetSnapshot = { ...emptySnapshot(), stream: [], streamStatus: status };
      const view = createViewState({ instanceId: "fut", getSnapshot: () => snap });
      expect(footerOf(screenAt(view, snap)).map((l) => l.trimEnd())).toEqual([text]);
    }
  });

  it("F hides it and says 'footer off'; F again shows it and says 'footer on'", () => {
    const snap: FleetSnapshot = { ...emptySnapshot(), stream: [ITEM], streamStatus: "read" };
    for (const place of PLACES.filter((p) => p.name === "topology" || p.name === "pulse")) {
      const view = createViewState({ instanceId: "fut", getSnapshot: () => snap });
      place.go(view);
      view.dispatch({ type: "footer" });
      let lines = screenAt(view, snap);
      expect(footerOf(lines), place.name).toEqual([]);
      expect(lines.find((l) => l.startsWith("[fut]")), place.name).toContain("▸ footer off");
      view.dispatch({ type: "footer" });
      lines = screenAt(view, snap);
      expect(footerOf(lines), place.name).toHaveLength(1);
      expect(lines.find((l) => l.startsWith("[fut]")), place.name).toContain("▸ footer on");
    }
  });
});

describe("the stream tail is the live loop's read, carried across pages", () => {
  function harness(tail: () => Promise<FleetSnapshot["stream"]>) {
    let scope = "page:a";
    const pages: string[] = [];
    let tails = 0;
    const timers: (() => void)[] = [];
    const live = createLiveRefresh({
      scopeKey: () => scope,
      hydrate: () => { pages.push(scope); return Promise.resolve({ ...emptySnapshot(), stream: [] }); },
      streamTail: async () => { tails += 1; return tail(); },
      onFrame: () => { /* noop */ },
      now: () => 0,
      setTimeout: (cb: () => void): QuietTimerHandle => { timers.push(cb); return {}; },
      clearTimeout: () => { /* noop */ },
    });
    return { live, pages, tails: () => tails, go: (s: string) => { scope = s; } };
  }

  it("a page that reads no stream still carries the tail, before and after its own read", async () => {
    const h = harness(() => Promise.resolve([ITEM]));
    await h.live.refresh();
    expect(h.live.snapshot().stream).toEqual([ITEM]);
    expect(h.live.snapshot().streamStatus).toBe("read");
    h.go("page:b");
    expect(h.live.snapshot().stream).toEqual([ITEM]); // the new page's first frame, before its read
    await h.live.refresh();
    expect(h.pages).toEqual(["page:a", "page:b"]);
    expect(h.live.snapshot().stream).toEqual([ITEM]); // its page read did not wipe it
    expect(h.tails()).toBe(2); // one tail read per refresh
  });

  it("a failed tail read is said, not filled with old rows", async () => {
    let fail = false;
    const h = harness(() => (fail ? Promise.reject(new Error("503")) : Promise.resolve([ITEM])));
    await h.live.refresh();
    fail = true;
    await h.live.invalidate();
    expect(h.live.snapshot().stream).toEqual([]);
    expect(h.live.snapshot().streamStatus).toBe("failed");
    expect(h.live.snapshot().readErrors.some((e) => e.startsWith("stream-tail"))).toBe(true);
  });
});

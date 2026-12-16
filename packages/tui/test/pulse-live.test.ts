import { describe, expect, it } from "vitest";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { demoSnapshot } from "../src/demo-data.js";
import { buildPulseModel } from "../src/pulse/pulse-model.js";
import { renderExceptionSection } from "../src/pulse/render-pulse.js";
import { stylizeLines } from "../src/stylize.js";
import { createStyle } from "../src/theme.js";
import type { FleetSnapshot, QueueRead } from "../src/types.js";

function must<T>(v: T | null | undefined, label = "value"): T {
  if (v == null) throw new Error(`expected ${label}`);
  return v;
}

/** Extract the text rendered under an active BOLD SGR from a stylized line —
 * walks the SGR state (1=bold on, 0/22=bold off) so a "renders bold" claim is
 * asserted at the STYLIZED layer, not just the pre-stylize seg. */
function boldText(styled: string): string {
  let bold = false;
  let out = "";
  let i = 0;
  while (i < styled.length) {
    if (styled[i] === "\x1b" && styled[i + 1] === "[") {
      const m = /^\[([0-9;]*)m/.exec(styled.slice(i + 1));
      if (m) {
        const params = must(m[1], "SGR params").split(";").filter(Boolean).map(Number);
        for (const p of params.length ? params : [0]) {
          if (p === 1) bold = true;
          else if (p === 0 || p === 22) bold = false;
        }
        i += 1 + m[0].length;
        continue;
      }
    }
    if (bold) out += styled.charAt(i);
    i += 1;
  }
  return out;
}

// A fixed reference clock so age math is deterministic.
const NOW = Date.parse("2026-08-06T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HR = 60 * MIN;

function liveSnap(over: Partial<FleetSnapshot> = {}): FleetSnapshot {
  const base = demoSnapshot();
  // Zero ALL exception + lane sources by default; each test opts into the ones it drives.
  return { ...base, attention: [], blocked: [], inProgress: [], seatActivity: [], parkedSeats: [], pending: [], recentlyFinished: [], ...over };
}

// The compact canonical id the daemon serves as node.logicalId (podNamespace.member).
// For the simple fixture sessions here `dev50-guard@rig` → `dev50.guard`; a test that
// cares about the exact compact form passes it explicitly.
const compact = (session: string) => must(session.split("@")[0], "session prefix").replace(/-/g, ".");
// A ps/activity row for one seat. `working`: the daemon serves activity "working" (true), "idle" (false) or none (null); NOW reads that word.
const seat = (session: string, working: boolean | null, lastActivityAt: string | null, logicalId: string = compact(session)) =>
  ({ session, logicalId, activity: working === null ? null : working ? "working" : "idle", lastActivityAt });
// The daemon's parked verdict for one seat (workspaces-egy6.7): PARKED rows come from these, never from the activity row above.
const verdict = (session: string, parked: boolean | "indeterminate", openCount = 1, unhealthyHeldCount = 0) => ({ session, parked, reason: "test", openCount, unhealthyHeldCount });

// An in-progress qitem (reuses attn's shape but with a real owner + in-progress state).
const inprog = (over: Partial<QueueRead>): QueueRead =>
  attn({ state: "in-progress", destinationSession: "dev50-guard@openrig-build", claimedAt: ago(50 * MIN), ...over });

const attn = (over: Partial<QueueRead>): QueueRead => ({
  qitemId: "q",
  state: "pending",
  destinationSession: "human-yeah@kernel",
  blockedOn: null,
  handedOffTo: null,
  tier: "human-gate",
  tags: null,
  summary: null,
  body: "",
  claimedAt: null,
  tsUpdated: ago(0),
  ...over,
});

describe("PULSE view increment 2 — Exceptions strip LIVE", () => {
  it("▲ NEEDS YOU: rows built from the attention read (subject from summary, age from claimedAt)", () => {
    const snap = liveSnap({
      attention: [
        attn({ qitemId: "q1", summary: "0.5.0 cut packet ready · waiting on you", claimedAt: ago(22 * MIN) }),
        attn({ qitemId: "q2", summary: "slice-20 routing pixels · waiting on you", claimedAt: ago(3 * HR) }),
      ],
    });
    const model = buildPulseModel(snap, NOW);
    const needs = model.exceptions.find((s) => s.label === "NEEDS YOU");
    expect(needs).toBeDefined();
    if (!needs) throw new Error("expected NEEDS YOU section");
    expect(needs.rows.length).toBe(2);
    const text = renderExceptionSection(needs).map((l) => l.text).join("\n");
    expect(text).toContain("▲ NEEDS YOU (2)");
    expect(text).toContain("0.5.0 cut packet ready · waiting on you");
    expect(text).toContain("22m");
    expect(text).toContain("slice-20 routing pixels · waiting on you");
    expect(text).toContain("3h");
  });

  it("▲ NEEDS YOU: subject falls back to the body head when summary is null", () => {
    const snap = liveSnap({
      attention: [attn({ qitemId: "q1", summary: null, body: "please cut the 0.5.1 release now\nsecond line ignored" })],
    });
    const model = buildPulseModel(snap, NOW);
    const needs = must(model.exceptions.find((s) => s.label === "NEEDS YOU"), "NEEDS YOU section");
    const text = renderExceptionSection(needs).map((l) => l.text).join("\n");
    expect(text).toContain("please cut the 0.5.1 release now");
    expect(text).not.toContain("second line ignored");
  });

  it("▲ NEEDS YOU (founder Option-1 taste ruling): the who/what SUBJECT leads in BOLD, the detail plain after — split on the ' — ' boundary the summary affords", () => {
    const snap = liveSnap({
      attention: [attn({ qitemId: "q1", summary: "push-go — 0.5.0 cut packet ready · waiting on you", claimedAt: ago(22 * MIN) })],
    });
    const model = buildPulseModel(snap, NOW);
    const row = must(must(model.exceptions.find((s) => s.label === "NEEDS YOU"), "NEEDS YOU section").rows[0], "first NEEDS YOU row");
    // model: the summary splits at the ' — ' boundary → subject (who/what) + claim
    // (detail, keeping the separator so the plain run reads naturally)
    expect(row.subject).toBe("push-go");
    expect(row.claim).toBe(" — 0.5.0 cut packet ready · waiting on you");
    // STYLIZED (paint-proof discipline): the subject RENDERS bold, the detail does not
    const v = createViewState({ instanceId: "t", getSnapshot: () => snap });
    v.dispatch({ type: "tab", tab: "pulse" });
    const screen = renderScreen(v.get(), snap, { cols: 140, rows: 44, nowMs: NOW, colorMode: "truecolor" });
    const styled = stylizeLines(screen, createStyle("truecolor"));
    const needsLine = styled.find((l) => l.includes("push-go"));
    expect(needsLine).toBeDefined();
    if (needsLine === undefined) throw new Error("expected push-go line");
    expect(boldText(needsLine)).toContain("push-go"); // who/what subject is BOLD
    expect(boldText(needsLine)).not.toContain("0.5.0"); // detail is plain (NOT bold)
  });

  it("▲ NEEDS YOU: a summary with NO ' — ' boundary renders whole-as-subject (honest degrade — no synthesis the flat summary can't support)", () => {
    const snap = liveSnap({
      attention: [attn({ qitemId: "q1", summary: "0.5.0 cut packet ready · waiting on you", claimedAt: ago(22 * MIN) })],
    });
    const row = must(must(buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "NEEDS YOU"), "NEEDS YOU section").rows[0], "first NEEDS YOU row");
    expect(row.subject).toBe("0.5.0 cut packet ready · waiting on you"); // whole summary is the subject
    expect(row.claim).toBe(""); // no fabricated detail split
  });

  it("⧗ BLOCKED ON AGENTS: names the blocking AGENT (blockedOn qitem-id resolved to its owner), not the qitem pointer; human-blocked EXCLUDED", () => {
    const snap = liveSnap({
      blocked: [
        // REALISTIC: an agent-block stores a QITEM ID in blockedOn; the blocking
        // AGENT is that qitem's owner, resolved by hydrate into blockerSession.
        attn({
          qitemId: "b1",
          state: "blocked",
          destinationSession: "dev50-driver@openrig-build",
          blockedOn: "qitem-20260805-blkA", // a qitem POINTER — must NOT be shown as the blocker
          blockerSession: "review-r1@openrig-build", // resolved owner = the blocking agent
          tier: null,
          summary: "terminal verdict for 51209941",
          claimedAt: ago(1 * HR),
        }),
        // human-park stores a SESSION in blockedOn → excluded (already under NEEDS YOU)
        attn({
          qitemId: "b2",
          state: "blocked",
          destinationSession: "dev50-qa@openrig-build",
          blockedOn: "human-yeah@kernel",
          tier: null,
          summary: "human sign-off pending",
          claimedAt: ago(2 * HR),
        }),
      ],
    });
    const model = buildPulseModel(snap, NOW);
    const blocked = model.exceptions.find((s) => s.label === "BLOCKED ON AGENTS");
    expect(blocked).toBeDefined();
    if (!blocked) throw new Error("expected BLOCKED ON AGENTS section");
    expect(blocked.rows.length).toBe(1);
    const text = renderExceptionSection(blocked).map((l) => l.text).join("\n");
    expect(text).toContain("⧗ BLOCKED ON AGENTS (1)");
    expect(text).toContain("dev50-driver@openrig-build");
    // label==referent: the AGENT is named, the qitem POINTER is NOT rendered
    expect(text).toContain("blocked on review-r1@openrig-build");
    expect(text).not.toContain("qitem-20260805-blkA");
    expect(text).toContain("terminal verdict for 51209941");
    // the human-blocked item must NOT leak into BLOCKED ON AGENTS
    expect(text).not.toContain("dev50-qa@openrig-build");
    expect(text).not.toContain("human sign-off pending");
  });

  it("⧗ BLOCKED ON AGENTS: an UNRESOLVED blocker (blockerSession null) falls back to the raw blockedOn — honest, never fabricated", () => {
    const snap = liveSnap({
      blocked: [
        attn({
          qitemId: "b3",
          state: "blocked",
          destinationSession: "dev50-guard@openrig-build",
          blockedOn: "gate:review", // e.g. a gate name — not a qitem id, does not resolve
          blockerSession: null,
          tier: null,
          summary: "awaiting gate",
          claimedAt: ago(30 * MIN),
        }),
      ],
    });
    const model = buildPulseModel(snap, NOW);
    const blocked = must(model.exceptions.find((s) => s.label === "BLOCKED ON AGENTS"), "BLOCKED ON AGENTS section");
    const text = renderExceptionSection(blocked).map((l) => l.text).join("\n");
    expect(text).toContain("blocked on gate:review"); // honest raw reference, not a fabricated agent
  });

  it("◌ PARKED WITH BATON: rows from in-progress qitems whose owner the daemon says is PARKED and NOT handed off; idle-duration derived from lastActivityAt at the renderer", () => {
    const snap = liveSnap({
      inProgress: [
        inprog({ qitemId: "qitem-20260806-8f3a1b2c", destinationSession: "dev50-guard@openrig-build", summary: "slice 51-06 D2 atom" }),
      ],
      // the daemon says the owner is parked; last output 47m ago
      seatActivity: [seat("dev50-guard@openrig-build", false, ago(47 * MIN))],
      parkedSeats: [verdict("dev50-guard@openrig-build", true)],
    });
    const model = buildPulseModel(snap, NOW);
    const parked = model.exceptions.find((s) => s.label === "PARKED WITH BATON");
    expect(parked).toBeDefined();
    if (!parked) throw new Error("expected PARKED WITH BATON section");
    expect(parked.rows.length).toBe(1);
    const text = renderExceptionSection(parked).map((l) => l.text).join("\n");
    expect(text).toContain("◌ PARKED WITH BATON (1)");
    expect(text).toContain("dev50-guard@openrig-build");      // owner (baton holder) named
    expect(text).toContain("qitem 8f3a…");                     // qitem-short
    expect(text).not.toContain("qitem-20260806-8f3a1b2c");     // full id pointer NOT rendered
    expect(text).toContain("47m idle");                         // idle-duration from lastActivityAt (renderer nowMs)
    expect(text).toContain("no handoff");
    expect(text).toContain("→ enter: transcript check");       // the drill hint
    // deferred-read placeholder is GONE now the join is live
    expect(text).not.toContain("idle-age read pending");
  });

  it("◌ PARKED WITH BATON exclusions: a not-parked owner, a HANDED-OFF baton, and an INDETERMINATE verdict are all excluded (indeterminate ≠ parked — honest)", () => {
    const snap = liveSnap({
      inProgress: [
        inprog({ qitemId: "qitem-a-active01", destinationSession: "dev50-driver@openrig-build", summary: "actively working" }),
        inprog({ qitemId: "qitem-b-handed02", destinationSession: "dev50-guard@openrig-build", handedOffTo: "review50-r1@openrig-build", summary: "already handed off" }),
        inprog({ qitemId: "qitem-c-unknwn3", destinationSession: "dev50-qa@openrig-build", summary: "no activity signal" }),
      ],
      seatActivity: [
        seat("dev50-driver@openrig-build", true, ago(1 * MIN)),
        seat("dev50-guard@openrig-build", false, ago(47 * MIN)),
        seat("dev50-qa@openrig-build", null, null),
      ],
      parkedSeats: [
        verdict("dev50-driver@openrig-build", false),            // the daemon says working → not parked
        verdict("dev50-guard@openrig-build", true),              // parked, but THIS qitem is handed off (and it has no other work)
        verdict("dev50-qa@openrig-build", "indeterminate"),      // the daemon cannot say → never shown as parked
      ],
    });
    const model = buildPulseModel(snap, NOW);
    // all three excluded → the ran join yields zero → SILENCE (section omitted)
    expect(model.exceptions.find((s) => s.label === "PARKED WITH BATON")).toBeUndefined();
  });

  it("egy6.7 (bead verification): a seat the daemon serves as working, with the raw pane signal false and an in-progress qitem, is NOT parked and IS in NOW", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "qitem-q-quiettool", destinationSession: "dev50-guard@openrig-build", summary: "long quiet tool call" })],
      seatActivity: [{ session: "dev50-guard@openrig-build", logicalId: "dev50.guard", activity: "working", lastActivityAt: ago(47 * MIN) }],
      parkedSeats: [verdict("dev50-guard@openrig-build", false)],
    });
    const model = buildPulseModel(snap, NOW);
    expect(model.exceptions.find((s) => s.label === "PARKED WITH BATON")).toBeUndefined();
    expect(model.lanes[0].rows.map((r) => r.label).join("\n")).toContain("dev50.guard");
  });

  it("egy6.7: a seat the daemon says is parked with ONLY pending work (no in-progress qitem) is shown, with the daemon's open count", () => {
    const snap = liveSnap({
      seatActivity: [seat("dev50-guard@openrig-build", false, ago(30 * MIN))],
      parkedSeats: [verdict("dev50-guard@openrig-build", true, 3)],
    });
    const parked = buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "PARKED WITH BATON");
    expect(parked).toBeDefined();
    if (!parked) throw new Error("expected PARKED WITH BATON section");
    const text = renderExceptionSection(parked).map((l) => l.text).join("\n");
    expect(text).toContain("dev50-guard@openrig-build");
    expect(text).toContain("30m idle");
    expect(text).toContain("3 open obligations, none in progress");
  });

  // verify-screen F1: the daemon parks a seat on an unhealthy HELD (blocked, no working wake) row while its openCount excludes blocked rows, so the row must name the held count.
  it("egy6.7 F1: a seat parked only on a held row without a working wake says so, and keeps the daemon's open count", () => {
    const snap = liveSnap({
      seatActivity: [seat("dev50-guard@openrig-build", false, ago(20 * MIN))],
      parkedSeats: [verdict("dev50-guard@openrig-build", true, 0, 1)],
    });
    const parked = buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "PARKED WITH BATON");
    expect(parked).toBeDefined();
    if (!parked) throw new Error("expected PARKED WITH BATON section");
    const text = renderExceptionSection(parked).map((l) => l.text).join("\n");
    expect(text).toContain("0 open obligations, 1 held without a working wake, none in progress");
  });

  it("egy6.7 F1: open obligations and held rows are both named, each with the daemon's count; no held rows adds no held words", () => {
    const render = (open: number, held: number): string => {
      const snap = liveSnap({ seatActivity: [seat("dev50-guard@openrig-build", false, ago(20 * MIN))], parkedSeats: [verdict("dev50-guard@openrig-build", true, open, held)] });
      return renderExceptionSection(must(buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "PARKED WITH BATON"), "PARKED WITH BATON section")).map((l) => l.text).join("\n");
    };
    expect(render(2, 3)).toContain("2 open obligations, 3 held without a working wake, none in progress");
    expect(render(1, 0)).toContain("1 open obligation, none in progress");
    expect(render(1, 0)).not.toContain("held");
  });

  // verify-screen N2 (mutant Q8): a parked seat whose ONLY in-progress qitem is already under NEEDS YOU shows nothing under PARKED, and gets no seat row either.
  it("egy6.7 N2: a parked seat whose only in-progress qitem is under NEEDS YOU is not repeated under PARKED", () => {
    const owned = inprog({ qitemId: "q-needs", destinationSession: "dev50-guard@openrig-build", summary: "gate packet" });
    const snap = liveSnap({
      attention: [owned],
      inProgress: [owned],
      seatActivity: [seat("dev50-guard@openrig-build", false, ago(30 * MIN))],
      parkedSeats: [verdict("dev50-guard@openrig-build", true, 1)],
    });
    const model = buildPulseModel(snap, NOW);
    expect(model.exceptions.find((s) => s.label === "NEEDS YOU")).toBeDefined();
    expect(model.exceptions.find((s) => s.label === "PARKED WITH BATON")).toBeUndefined();
  });

  // verify-screen N3 (mutant Q3): NOW reads the served `display` word; a seat served as needs-input (not "working") is kept out of NOW even with an in-progress qitem.
  it("egy6.7 N3: a seat served as needs-input is not in NOW", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "q-blocked-on-prompt", destinationSession: "dev50-guard@openrig-build", summary: "waiting on a permission prompt" })],
      seatActivity: [{ session: "dev50-guard@openrig-build", logicalId: "dev50.guard", activity: "needs-input", lastActivityAt: ago(2 * MIN) }],
    });
    expect(buildPulseModel(snap, NOW).lanes[0].rows.map((r) => r.label).join("\n")).not.toContain("dev50.guard");
  });

  it("egy6.7: an INDETERMINATE or false verdict never renders as parked, even with an in-progress qitem and a quiet pane", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "qitem-i-indeterm", destinationSession: "dev50-guard@openrig-build", summary: "unknowable" })],
      seatActivity: [{ session: "dev50-guard@openrig-build", logicalId: "dev50.guard", activity: null, lastActivityAt: ago(47 * MIN) }],
      parkedSeats: [verdict("dev50-guard@openrig-build", "indeterminate")],
    });
    expect(buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "PARKED WITH BATON")).toBeUndefined();
  });

  it("empty LIVE join is SILENCE: zero attention/blocked/parked reads omit their sections entirely", () => {
    const model = buildPulseModel(liveSnap(), NOW);
    expect(model.exceptions.find((s) => s.label === "NEEDS YOU")).toBeUndefined();
    expect(model.exceptions.find((s) => s.label === "BLOCKED ON AGENTS")).toBeUndefined();
    // PARKED is now a LIVE ran-join too → zero parked = silence = omitted
    expect(model.exceptions.find((s) => s.label === "PARKED WITH BATON")).toBeUndefined();
  });

  it("IN-PANE (founder Option-B): the pulse view renders inside the normal explorer│content chrome — the sidebar STAYS (the founder's action path)", () => {
    const snap = liveSnap({
      attention: [attn({ qitemId: "q1", summary: "cut packet ready", claimedAt: ago(5 * MIN) })],
    });
    const v = createViewState({ instanceId: "t", getSnapshot: () => snap });
    v.dispatch({ type: "tab", tab: "pulse" });
    const s = renderScreen(v.get(), snap, { cols: 140, rows: 44, nowMs: NOW });
    const body = s.lines.join("\n");
    // normal chrome: the EXPLORER pane title + the G2 split joint (sidebar present)
    expect(body).toContain("EXPLORER");
    expect(body).toContain("╋");
    // the sidebar is the real topology navigator — the founder navigates from it
    expect(s.explorerRows.length).toBeGreaterThan(0);
    // pulse content lives in the CONTENT column: the NEEDS YOU strip begins AFTER
    // the L2 sidebar + boundary, never at the left edge
    const needsLine = body.split("\n").find((l) => l.includes("NEEDS YOU"));
    expect(needsLine).toBeDefined();
    if (needsLine === undefined) throw new Error("expected NEEDS YOU line");
    expect(needsLine.startsWith("▲ NEEDS YOU")).toBe(false);
    expect(needsLine[s.explorerWidth]).toBe("┃");
  });

  it("REGRESSION: a non-pulse view (table) STILL renders the explorer sidebar", () => {
    const snap = liveSnap();
    const v = createViewState({ instanceId: "t", getSnapshot: () => snap });
    // default view is the table (topology section) — explorer must remain
    const body = renderScreen(v.get(), snap, { cols: 140, rows: 44 }).lines.join("\n");
    expect(body).toContain("EXPLORER");
    expect(body).toContain("╋");
  });
});

describe("PULSE view increment 3 — Lanes LIVE (NOW / JUST FINISHED / UP NEXT + live footer)", () => {
  it("NOW: seats the daemon serves as working joined to their in-progress work; idle/unknown owners excluded", () => {
    const snap = liveSnap({
      inProgress: [
        inprog({ qitemId: "n1", destinationSession: "dev50-driver@openrig-build", summary: "pulse incr-3 build" }),
        inprog({ qitemId: "n2", destinationSession: "dev50-guard@openrig-build", summary: "guard busywork" }),
        inprog({ qitemId: "n3", destinationSession: "dev50-qa@openrig-build", summary: "qa matrix leg" }),
      ],
      seatActivity: [
        seat("dev50-driver@openrig-build", true, ago(1 * MIN)),   // ACTIVE → NOW (with work)
        seat("dev50-guard@openrig-build", false, ago(47 * MIN)),  // IDLE → PARKED, never NOW
        seat("dev50-qa@openrig-build", null, null),               // UNKNOWN signal → excluded (null ≠ active)
        seat("dev50-planner@openrig-build", true, ago(30_000)),   // ACTIVE, no in-progress qitem → bare NOW row
      ],
    });
    const now = buildPulseModel(snap, NOW).lanes[0];
    expect(now.label).toBe("NOW");
    const labels = now.rows.map((r) => r.label);
    // active owner + its work — the COMPACT logicalId (incr-4), never the full session
    expect(labels.some((l) => l.includes("dev50.driver") && l.includes("pulse incr-3 build"))).toBe(true);
    expect(labels.some((l) => l.includes("dev50-driver@openrig-build"))).toBe(false); // full session dropped → drill recovers it
    // active seat with NO in-progress qitem is still running → shown bare (honest)
    expect(labels.some((l) => l.includes("dev50.planner"))).toBe(true);
    // idle owner belongs under PARKED, NOT here; unknown-signal owner excluded
    expect(labels.some((l) => l.includes("dev50.guard"))).toBe(false);
    expect(labels.some((l) => l.includes("dev50.qa"))).toBe(false);
    // NOW has no overflow: header count == rendered referent
    expect(now.count).toBe(now.rows.length);
    expect(now.count).toBe(2);
    expect(now.rows.every((r) => r.glyph === "●")).toBe(true);
  });

  it("JUST FINISHED: recent done/handed-off newest-FINISHED-first (tsUpdated desc) with HH:MM times", () => {
    const snap = liveSnap({
      recentlyFinished: [
        // served in ts_created order (NOT finish order) — the view re-sorts by tsUpdated
        attn({ qitemId: "f1", state: "done", summary: "older close-out", tsUpdated: "2026-08-06T10:58:00.000Z" }),
        attn({ qitemId: "f2", state: "handed-off", summary: "newest fold receipt", tsUpdated: "2026-08-06T11:44:00.000Z" }),
        attn({ qitemId: "f3", state: "done", summary: "mid terminal CLEAR", tsUpdated: "2026-08-06T11:20:00.000Z" }),
      ],
    });
    const jf = buildPulseModel(snap, NOW).lanes[1];
    expect(jf.label).toBe("JUST FINISHED");
    expect(jf.rows.map((r) => r.label)).toEqual(["newest fold receipt", "mid terminal CLEAR", "older close-out"]);
    expect(jf.rows.map((r) => r.time)).toEqual(["11:44", "11:20", "10:58"]);
    expect(jf.rows.every((r) => r.glyph === "✓")).toBe(true);
    expect(jf.count).toBe(3);
  });

  it("UP NEXT: pending in the SERVED order (verbatim — no client priority synthesis); beyond the cap shows a '…' overflow row with the TRUE total count", () => {
    const pend = Array.from({ length: 6 }, (_, i) => attn({ qitemId: `p${String(i)}`, state: "pending", summary: `pending item ${String(i)}`, claimedAt: null }));
    const un = buildPulseModel(liveSnap({ pending: pend }), NOW).lanes[2];
    expect(un.label).toBe("UP NEXT");
    expect(un.count).toBe(6); // TRUE total (honesty floor — header is the referent total)
    expect(un.rows.length).toBe(5); // display cap
    // served order preserved; the last rendered row is the overflow marker
    expect(un.rows.slice(0, 4).map((r) => r.label)).toEqual(["pending item 0", "pending item 1", "pending item 2", "pending item 3"]);
    expect(un.rows[4]?.label).toBe("…");
    expect(un.rows.some((r) => r.label === "pending item 5")).toBe(false); // beyond-cap real item not fabricated as shown
    expect(un.rows.slice(0, 4).every((r) => r.glyph === "○")).toBe(true);
  });

  it("UP NEXT: only UNCLAIMED pending (claimedAt null) — a claimed straggler is excluded", () => {
    const un = buildPulseModel(liveSnap({
      pending: [
        attn({ qitemId: "u1", state: "pending", summary: "unclaimed work", claimedAt: null }),
        attn({ qitemId: "c1", state: "pending", summary: "claimed already", claimedAt: ago(5 * MIN) }),
      ],
    }), NOW).lanes[2];
    expect(un.rows.map((r) => r.label)).toEqual(["unclaimed work"]);
    expect(un.count).toBe(1);
  });

  it("FOOTER counts are LIVE and EQUAL their referent sets (active=NOW · parked=PARKED · waiting-you=NEEDS YOU); updated-ago derived from hydratedAt", () => {
    const snap = liveSnap({
      attention: [
        attn({ qitemId: "a1", summary: "gate one", claimedAt: ago(2 * MIN) }),
        attn({ qitemId: "a2", summary: "gate two", claimedAt: ago(3 * MIN) }),
      ],
      inProgress: [
        inprog({ qitemId: "n1", destinationSession: "dev50-driver@openrig-build", summary: "working" }),
        inprog({ qitemId: "pk", destinationSession: "dev50-guard@openrig-build", summary: "parked baton" }),
      ],
      seatActivity: [
        seat("dev50-driver@openrig-build", true, ago(1 * MIN)),
        seat("dev50-guard@openrig-build", false, ago(47 * MIN)),
      ],
      parkedSeats: [verdict("dev50-guard@openrig-build", true)],
      hydratedAt: ago(2000),
    });
    const model = buildPulseModel(snap, NOW);
    expect(model.footer.active).toBe(1); // NOW: driver only
    expect(model.footer.parked).toBe(1); // PARKED: guard
    expect(model.footer.waitingYou).toBe(2); // NEEDS YOU: two gates
    expect(model.footer.updatedAgo).toBe("2s ago");
    // label==referent: the footer numbers ARE the built referent sets (never divergent)
    expect(model.footer.active).toBe(model.lanes[0].rows.length);
    expect(model.footer.parked).toBe(model.exceptions.find((s) => s.label === "PARKED WITH BATON")?.rows.length ?? 0);
    expect(model.footer.waitingYou).toBe(model.exceptions.find((s) => s.label === "NEEDS YOU")?.rows.length ?? 0);
  });

  it("FOOTER updated-ago is an honest '—' when no hydration timestamp exists yet (never a fabricated age)", () => {
    expect(buildPulseModel(liveSnap({ hydratedAt: undefined }), NOW).footer.updatedAgo).toBe("—");
  });

  it("◌ PARKED age-unknown belt: a parked owner with NO lastActivityAt renders 'idle (age unknown)', never a bare/fabricated duration", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "qitem-x-noagey1", destinationSession: "dev50-guard@openrig-build", summary: "stranded" })],
      seatActivity: [seat("dev50-guard@openrig-build", false, null)], // parked owner, but NO activity stamp
      parkedSeats: [verdict("dev50-guard@openrig-build", true)],
    });
    const parked = buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "PARKED WITH BATON");
    expect(parked).toBeDefined();
    if (!parked) throw new Error("expected PARKED WITH BATON section");
    const text = renderExceptionSection(parked).map((l) => l.text).join("\n");
    expect(text).toContain("idle (age unknown)");
    expect(text).not.toContain("in-progress  idle"); // never the bare double-space form
  });

  it("empty lanes are HONEST: zero live lane sources render empty lanes with (0), not stale demo rows", () => {
    const model = buildPulseModel(liveSnap(), NOW);
    expect(model.lanes.map((l) => [l.label, l.count])).toEqual([
      ["NOW", 0],
      ["JUST FINISHED", 0],
      ["UP NEXT", 0],
    ]);
    expect(model.lanes.every((l) => l.rows.length === 0)).toBe(true);
    // and the old static demo lane content must be GONE from the live builder
    expect(model.lanes.flatMap((l) => l.rows.map((r) => r.label)).join(" ")).not.toContain("slice 51-01 stub");
  });
});

describe("PULSE view increment 4 — compact-seat lane form + drill-in actions", () => {
  it("NOW label is the COMPACT logicalId (r1 mock-authority ruling); the full session is dropped from the strip", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "n1", destinationSession: "dev50-driver@openrig-build", summary: "pulse incr-4 build" })],
      seatActivity: [seat("dev50-driver@openrig-build", true, ago(1 * MIN), "dev50.driver")],
    });
    const now = buildPulseModel(snap, NOW).lanes[0];
    const row0 = must(now.rows[0], "first NOW row");
    expect(row0.label).toBe("dev50.driver  pulse incr-4 build"); // compact id + work
    expect(row0.label).not.toContain("@openrig-build"); // full session NOT on the strip
  });

  it("compact form is LANES-ONLY: exception rows keep the FULL session", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "pk", destinationSession: "dev50-guard@openrig-build", summary: "stranded" })],
      seatActivity: [seat("dev50-guard@openrig-build", false, ago(47 * MIN), "dev50.guard")],
      parkedSeats: [verdict("dev50-guard@openrig-build", true)],
    });
    const parked = must(buildPulseModel(snap, NOW).exceptions.find((s) => s.label === "PARKED WITH BATON"), "PARKED WITH BATON section");
    const text = renderExceptionSection(parked).map((l) => l.text).join("\n");
    expect(text).toContain("dev50-guard@openrig-build"); // exceptions keep the FULL session
    expect(text).not.toContain("dev50.guard"); // and NOT the compact lane form
  });

  it("NOW row drills to the seat's AGENT (session→topology) — recovering the full identity the compact label drops", () => {
    const snap = liveSnap({
      inProgress: [inprog({ qitemId: "n1", destinationSession: "dev50-driver@openrig-build", summary: "work" })],
      seatActivity: [seat("dev50-driver@openrig-build", true, ago(1 * MIN), "dev50.driver")],
    });
    const now = buildPulseModel(snap, NOW).lanes[0];
    expect(must(now.rows[0], "first NOW row").action).toEqual({ type: "drill", resource: "agent", name: "dev50.driver", target: { host: "vm-host", rig: "openrig-build", pod: "dev50" } });
  });

  it("a NOW seat ABSENT from the topology degrades to a `notice` revealing the full identity — never a dead key", () => {
    const snap = liveSnap({
      seatActivity: [seat("ghost-seat@remote", true, ago(1 * MIN), "ghost.seat")],
    });
    const now = buildPulseModel(snap, NOW).lanes[0];
    const row0 = must(now.rows[0], "first NOW row");
    expect(row0.label).toBe("ghost.seat"); // bare compact (no in-progress work)
    expect(row0.action).toEqual({ type: "notice", message: "ghost-seat@remote" });
  });

  it("JUST FINISHED row drills to the seat that FINISHED it (destinationSession→agent)", () => {
    const snap = liveSnap({
      recentlyFinished: [attn({ qitemId: "f1", state: "done", destinationSession: "dev50-guard@openrig-build", summary: "close-out", tsUpdated: "2026-08-06T11:44:00.000Z" })],
    });
    const jf = buildPulseModel(snap, NOW).lanes[1];
    expect(must(jf.rows[0], "first JUST FINISHED row").action).toEqual({ type: "drill", resource: "agent", name: "dev50.guard", target: { host: "vm-host", rig: "openrig-build", pod: "dev50" } });
  });

  it("UP NEXT rows drill to the DESTINED seat; the '…' overflow marker carries NO action (not an entity → not selectable)", () => {
    const pend = Array.from({ length: 6 }, (_, i) => attn({ qitemId: `p${String(i)}`, state: "pending", destinationSession: "dev50-qa@openrig-build", summary: `item ${String(i)}`, claimedAt: null }));
    const un = buildPulseModel(liveSnap({ pending: pend }), NOW).lanes[2];
    expect(must(un.rows[0], "first UP NEXT row").action).toEqual({ type: "drill", resource: "agent", name: "dev50.qa", target: { host: "vm-host", rig: "openrig-build", pod: "dev50" } });
    const row4 = must(un.rows[4], "overflow UP NEXT row");
    expect(row4.label).toBe("…");
    expect(row4.action).toBeUndefined();
  });
});

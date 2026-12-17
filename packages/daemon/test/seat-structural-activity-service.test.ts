import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
// 5b82324b — the STRUCTURAL activity cache. Proves structural classification (catching a "Drizzling"
// gerund a verb allowlist misses), plus the two guard-required safety axes:
//   MF1 — a stale positive verdict never survives a capture outage: a null/throw capture INVALIDATES
//         the prior row, and a read REFUSES an observation past the freshness window.
//   MF2 — sweeps are SINGLE-FLIGHT and held until settle: in-flight captures never exceed one sweep
//         (N seats) across many ticks with held captures, then resume on release.

import { describe, it, expect } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { sqliteRunningTmuxSeats } from "../src/adapters/sqlite-structural-activity-seats.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
function mkTmux(content: string | null, counter?: { captures: number }): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    capturePaneContent: () => {
      if (counter) counter.captures++;
      return Promise.resolve(content);
    },
  });
}

describe("SeatStructuralActivityService — classification", () => {
  it("rechecks a Claude draft against the matching faint composer before caching it", async () => {
    const plain = "● Ready.\n\n❯\u00a0suggested text\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    const styled = plain.replace("suggested text", "\x1b[2msuggested text\x1b[0m");
    const svc = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(plain), captureStyledComposer: () => Promise.resolve(styled) }, c1SystemClock);
    expect(await svc.pollSeat(mintSessionName("dev@rig"), undefined, "claude-code")).toMatchObject({ state: "agent_idle" });
  });

  it("keeps a Claude draft if the styled composer changed or is unavailable", async () => {
    const plain = "● Ready.\n\n❯\u00a0typed\n  ⏵⏵ accept edits on (shift+tab to cycle)";
    for (const styled of [null, "● Ready.\n\n❯\u00a0\x1b[2mother\x1b[0m\n  ⏵⏵ accept edits on (shift+tab to cycle)"]) {
      const svc = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(plain), captureStyledComposer: () => Promise.resolve(styled) }, c1SystemClock);
      expect(await svc.pollSeat(mintSessionName("dev@rig"), undefined, "claude-code")).toMatchObject({ state: "attention", reason: "prompt_draft" });
    }
    const unavailable = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(plain), captureStyledComposer: () => { throw new Error("unavailable"); } }, c1SystemClock);
    expect(await unavailable.pollSeat(mintSessionName("dev@rig"), undefined, "claude-code")).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("classifies a mid-work spinner pane (incl. a 'Drizzling' gerund) as agent_active + caches it", async () => {
    const svc = new SeatStructuralActivityService(mkTmux("some output\n⠋ Drizzling… (esc to interrupt)"), c1SystemClock);
    expect((await svc.pollSeat(mintSessionName("dev@rig")))?.state).toBe("agent_active"); // structural markers, NOT a verb allowlist
    expect(svc.getStructuralActivity(mintSessionName("dev@rig"))?.state).toBe("agent_active");
    expect(svc.getStructuralActivity(mintSessionName("dev@rig"))?.observedAt).toBeTruthy();
  });

  it("classifies an empty idle prompt as agent_idle", async () => {
    const svc = new SeatStructuralActivityService(mkTmux("output above\n❯ "), c1SystemClock);
    expect((await svc.pollSeat(mintSessionName("dev@rig")))?.state).toBe("agent_idle");
  });

  it("getStructuralActivity is capture-FREE (reads the cache, never re-captures)", async () => {
    const counter = { captures: 0 };
    const svc = new SeatStructuralActivityService(mkTmux("⠹ Working… esc to interrupt", counter), c1SystemClock);
    await svc.pollSeat(mintSessionName("dev@rig"));
    svc.getStructuralActivity(mintSessionName("dev@rig"));
    svc.getStructuralActivity(mintSessionName("dev@rig"));
    expect(counter.captures).toBe(1); // reads do not capture — no per-request storm
  });
});

describe("SeatStructuralActivityService — MF1: a stale positive never survives a capture outage", () => {
  it("null capture after a positive verdict INVALIDATES the row (no false-live)", async () => {
    let content: string | null = "⠋ Working… esc to interrupt";
    const svc = new SeatStructuralActivityService(stubOf<TmuxAdapter>({ capturePaneContent: () => Promise.resolve(content) }), c1SystemClock);
    await svc.pollSeat(mintSessionName("s@rig"));
    expect(svc.getStructuralActivity(mintSessionName("s@rig"))?.state).toBe("agent_active");
    content = null; // capture goes unavailable
    await svc.pollSeat(mintSessionName("s@rig"));
    expect(svc.getStructuralActivity(mintSessionName("s@rig"))).toBeNull(); // invalidated, not a stale positive
  });

  it("THROWING capture after a positive verdict invalidates the row", async () => {
    let mode = "ok";
    const svc = new SeatStructuralActivityService(stubOf<TmuxAdapter>({
      capturePaneContent: () => {
        if (mode === "throw") return Promise.reject(new Error("tmux gone"));
        return Promise.resolve("⠋ Working… esc to interrupt");
      },
    }), c1SystemClock);
    await svc.pollSeat(mintSessionName("s@rig"));
    expect(svc.getStructuralActivity(mintSessionName("s@rig"))?.state).toBe("agent_active");
    mode = "throw";
    await svc.pollSeat(mintSessionName("s@rig"));
    expect(svc.getStructuralActivity(mintSessionName("s@rig"))).toBeNull();
  });

  it("a read REFUSES + evicts an observation past the freshness window (poller made no progress)", async () => {
    let t = Date.parse("2026-08-10T20:00:00.000Z");
    const svc = new SeatStructuralActivityService(
      stubOf<TmuxAdapter>({ capturePaneContent: () => Promise.resolve("⠋ Working… esc to interrupt") }),
      { now: () => c1InstantOf((() => new Date(t))()) },
      20,
      5000, // staleAfterMs
    );
    await svc.pollSeat(mintSessionName("s@rig"));
    expect(svc.getStructuralActivity(mintSessionName("s@rig"))?.state).toBe("agent_active"); // fresh
    t += 5000; // advance past the window; no fresh capture happened
    expect(svc.getStructuralActivity(mintSessionName("s@rig"))).toBeNull(); // refused + evicted
  });
});

describe("SeatStructuralActivityService — MF2: single-flight, held until settle", () => {
  function dbWith2RunningSeats() {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const reg = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("r");
    for (const m of ["a", "b"]) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(`dev.${m}`), { runtime: "claude-code" });
      const sess = reg.registerSession(node.id, mintSessionName(`${m}@r`));
      forceSessionStatus(reg, sess.id, "running");
      seedSeatBinding(reg, node.id, { tmuxSession: `${m}@r`, attachmentType: "tmux" });
    }
    return db;
  }

  it("in-flight captures never exceed one sweep (N) across many ticks with held captures; resumes on release", async () => {
    const db = dbWith2RunningSeats();
    const releasers: (() => void)[] = [];
    let started = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const tmux = stubOf<TmuxAdapter>({
      capturePaneContent: async () => {
        started++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((res) => releasers.push(res));
        inFlight--;
        return "❯ ";
      },
    });
    const svc = new SeatStructuralActivityService(tmux, c1SystemClock);

    // Fire three sweeps while the 2 captures are held. Only the first starts captures; the next two
    // hit the single-flight guard and no-op.
    const s1 = svc.pollAllRunningTmuxSeats(sqliteRunningTmuxSeats(db));
    await new Promise((r) => setTimeout(r, 2)); // let the first sweep's captures start
    const s2 = svc.pollAllRunningTmuxSeats(sqliteRunningTmuxSeats(db));
    const s3 = svc.pollAllRunningTmuxSeats(sqliteRunningTmuxSeats(db));
    await new Promise((r) => setTimeout(r, 2));
    expect(started).toBe(2); // ONE sweep's worth
    expect(maxInFlight).toBe(2); // never 4 or 6 — no overlapping whole-fleet sweeps

    // Release the held captures → the first sweep settles; the skipped sweeps were already resolved.
    releasers.splice(0).forEach((fn) => { fn(); });
    await Promise.all([s1, s2, s3]);

    // A later tick now resumes (single-flight released after settle).
    const s4 = svc.pollAllRunningTmuxSeats(sqliteRunningTmuxSeats(db));
    await new Promise((r) => setTimeout(r, 2));
    expect(started).toBe(4); // resumed: another 2 captures
    expect(maxInFlight).toBe(2); // still bounded to one sweep
    releasers.splice(0).forEach((fn) => { fn(); });
    await s4;
    db.close();
  });
});

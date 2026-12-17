import { describe, it, expect, vi } from "vitest";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createDb } from "../src/db/connection.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { sqliteConnectionForOccupantInvalidator } from "../src/adapters/occupant-invalidator-ports.js";

// GHOST-STAGE (e) — the OccupantInvalidator seam the cutover slice calls at SeatHandoverService.commit().
// Class-A hard-deletes the retiring occupant's name-keyed state (safe by TIMING at commit). Class-B is
// gen-scoped: given the retiringGeneration (atom-B), it stops that generation's armed watchdog jobs; with
// NO generation it stays a LOUD no-op (a name-scoped drop would neutralize the successor's own items).

describe("GHOST-STAGE (e) DefaultOccupantInvalidator", () => {
  it("checks every present durable participant against the handover connection", () => {
    const db = createDb();
    const other = createDb();
    try {
      const enforcer = { invalidateOccupant() { return; } };
      const contextUsage = { invalidateOccupantSidecar() { return; } };
      const watchdog = (handle: typeof db) => {
        const port = { dropArmedByRegisteringGeneration: () => 0 };
        bindSqliteConnection(port, handle);
        return port;
      };
      const queue = (handle: typeof db) => {
        const port = { releaseClaimsByGeneration: () => 0 };
        bindSqliteConnection(port, handle);
        return port;
      };
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator({ enforcer, contextUsage })).sharesConnectionWith(db)).toBe(true);
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator({ enforcer, contextUsage, watchdog: watchdog(db), queue: queue(db) })).sharesConnectionWith(db)).toBe(true);
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator({ enforcer, contextUsage, watchdog: watchdog(other), queue: queue(db) })).sharesConnectionWith(db)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator({ enforcer, contextUsage, watchdog: watchdog(db), queue: queue(other) })).sharesConnectionWith(db)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator({ enforcer, contextUsage, watchdog: { dropArmedByRegisteringGeneration: () => 0 }, queue: queue(db) })).sharesConnectionWith(db)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator({ enforcer, contextUsage, watchdog: watchdog(db), queue: { releaseClaimsByGeneration: () => 0 } })).sharesConnectionWith(db)).toBe(false);
    } finally {
      db.close();
      other.close();
    }
  });

  it("Class-A: hard-deletes the RETIRING occupant's enforcer state + context sidecar (by name)", () => {
    const enforcer = { invalidateOccupant: vi.fn() };
    const contextUsage = { invalidateOccupantSidecar: vi.fn() };
    const inv = new DefaultOccupantInvalidator({ enforcer, contextUsage });

    // Under a cutover the successor reuses the name — retiring === successor. Class-A keys on RETIRING.
    inv.invalidateRetiringOccupant({ retiringSessionName: mintSessionName("seat@rig"), successorSessionName: mintSessionName("seat@rig") });

    expect(enforcer.invalidateOccupant).toHaveBeenCalledWith("seat@rig");
    expect(contextUsage.invalidateOccupantSidecar).toHaveBeenCalledWith("seat@rig");
  });

  it("Class-B: with NO retiringGeneration, logs a LOUD atom-B-pending marker and NEVER name-scopes", () => {
    const logs: string[] = [];
    const inv = new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant: () => { return; } },
      contextUsage: { invalidateOccupantSidecar: () => { return; } },
      log: (m) => logs.push(m),
    });
    inv.invalidateRetiringOccupant({ retiringSessionName: mintSessionName("seat@rig"), successorSessionName: mintSessionName("seat@rig") });
    expect(logs.some((l) => l.includes('PENDING atom-B') && l.includes('NOT name-scoping'))).toBe(true);
  });

  it("Class-A always runs even when Class-B is pending (the in-mem/sidecar ghost is closed now)", () => {
    const enforcer = { invalidateOccupant: vi.fn() };
    const contextUsage = { invalidateOccupantSidecar: vi.fn() };
    new DefaultOccupantInvalidator({ enforcer, contextUsage })
      .invalidateRetiringOccupant({ retiringSessionName: mintSessionName("s@r"), successorSessionName: mintSessionName("s@r") });
    expect(enforcer.invalidateOccupant).toHaveBeenCalledTimes(1);
    expect(contextUsage.invalidateOccupantSidecar).toHaveBeenCalledTimes(1);
  });

  it("Class-B: with retiringGeneration, stops the retiring generation's armed watchdog jobs (gen-scoped)", () => {
    const dropArmedByRegisteringGeneration = vi.fn(() => 2);
    const logs: string[] = [];
    new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant: () => { return; } },
      contextUsage: { invalidateOccupantSidecar: () => { return; } },
      watchdog: { dropArmedByRegisteringGeneration },
      log: (m) => logs.push(m),
    }).invalidateRetiringOccupant({ retiringSessionName: mintSessionName("seat@rig"), successorSessionName: mintSessionName("seat@rig"), retiringGeneration: "gen-retired" });
    // No queue dep wired, so no park timers are kept.
    expect(dropArmedByRegisteringGeneration).toHaveBeenCalledWith("gen-retired", []);
    expect(logs.some((l) => l.includes('stopped 2 armed watchdog'))).toBe(true);
  });

  it("Class-B: retiringGeneration but no watchdog dep wired → skipped, never throws", () => {
    const inv = new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant: () => { return; } },
      contextUsage: { invalidateOccupantSidecar: () => { return; } },
    });
    expect(() => { inv.invalidateRetiringOccupant({ retiringSessionName: mintSessionName("s@r"), successorSessionName: mintSessionName("s@r"), retiringGeneration: "gen-x" }); },
    ).not.toThrow();
  });

  it("Class-B: with retiringGeneration, RELEASES the retiring generation's claimed queue items (gen-scoped)", () => {
    const releaseClaimsByGeneration = vi.fn(() => 3);
    const logs: string[] = [];
    new DefaultOccupantInvalidator({
      enforcer: { invalidateOccupant: () => { return; } },
      contextUsage: { invalidateOccupantSidecar: () => { return; } },
      queue: { releaseClaimsByGeneration },
      log: (m) => logs.push(m),
    }).invalidateRetiringOccupant({ retiringSessionName: mintSessionName("seat@rig"), successorSessionName: mintSessionName("seat@rig"), retiringGeneration: "gen-retired" });
    expect(releaseClaimsByGeneration).toHaveBeenCalledWith("gen-retired");
    expect(logs.some((l) => l.includes('released 3 in-progress queue item'))).toBe(true);
  });
});

// workspaces-pocg.9.7 U12c-4c: the in-flight launch ledger as a domain aggregate (src/domain/launch-ledger.ts), no database. Each invariant named in the file header has a row; one parity row
// holds it to the registry's own Map ledger (still present until U12c-6); one wiring row asserts the composition root shares ONE instance among the launch paths and the hook route.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../src/domain/session-records.js";
import { InMemoryLaunchLedger, LaunchGenerations, applyHeldLaunchIdentity, reserveLaunchGeneration, type LaunchIdSource } from "../src/domain/launch-ledger.js";
import type { HookResumeIdentity, OccupantTenure } from "../src/domain/session-registry.js";
import type { NodeId } from "../src/domain/node-id.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";

const A = "seat-a" as NodeId;
const B = "seat-b" as NodeId;
const ID: HookResumeIdentity = { runtime: "codex", type: "codex_id", token: "tok" };

describe("InMemoryLaunchLedger invariants", () => {
  it("1. one in-flight launch per seat: a re-reserve supersedes, and the old generation is rejected everywhere", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.reserve(A, "g2");
    expect(l.inFlight(A)).toBe("g2");
    expect(l.hold(A, "g1", ID)).toBe(false);
    l.abandon(A, "g1");
    expect(l.inFlight(A)).toBe("g2");
    expect(l.consume(A, "g1")).toBeNull();
    expect(l.inFlight(A)).toBe("g2");
  });
  it("2. abandon and consume touch only the exact generation; a null generation never matches", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.abandon(A, null);
    expect(l.consume(A, null)).toBeNull();
    expect(l.inFlight(A)).toBe("g1");
    l.abandon(A, "other");
    expect(l.inFlight(A)).toBe("g1");
    l.abandon(A, "g1");
    expect(l.inFlight(A)).toBeNull();
  });
  it("3. a hold requires the in-flight generation; the last hold wins; a hold after consume is rejected", () => {
    const l = new InMemoryLaunchLedger();
    expect(l.hold(A, "g1", ID)).toBe(false);
    l.reserve(A, "g1");
    expect(l.hold(A, "g1", ID)).toBe(true);
    const second = { ...ID, token: "tok2" };
    expect(l.hold(A, "g1", second)).toBe(true);
    expect(l.consume(A, "g1")).toEqual({ held: second });
    expect(l.hold(A, "g1", ID)).toBe(false);
  });
  it("4. a consumed entry is gone even when nothing was held", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    expect(l.consume(A, "g1")).toEqual({ held: null });
    expect(l.inFlight(A)).toBeNull();
    expect(l.consume(A, "g1")).toBeNull();
  });
  it("5. seats are independent", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.reserve(B, "g2");
    l.hold(A, "g1", ID);
    expect(l.consume(B, "g1")).toBeNull();
    l.abandon(B, "g2");
    expect(l.inFlight(A)).toBe("g1");
    expect(l.consume(A, "g1")).toEqual({ held: ID });
    expect(l.inFlight(B)).toBeNull();
  });
  it("a new ledger knows no launch (a restart forgets every launch in flight: it fails to foreign)", () => {
    expect(new InMemoryLaunchLedger().inFlight(A)).toBeNull();
  });
});

describe("reserveLaunchGeneration", () => {
  const ids = (): LaunchIdSource & { n: number } => { const s = { n: 0, next() { s.n += 1; return `gen-${s.n}`; } }; return s; };
  it("reserves the id the source mints when the tenure ledger is readable", () => {
    const l = new InMemoryLaunchLedger();
    const source = ids();
    const records: SessionRecords = { ...UNAVAILABLE_SESSION_RECORDS, tenureLedgerAvailable: () => true };
    expect(reserveLaunchGeneration(records, l, source, A)).toBe("gen-1");
    expect(l.inFlight(A)).toBe("gen-1");
  });
  it("returns null, mints nothing and reserves nothing when the tenure ledger cannot be read", () => {
    const l = new InMemoryLaunchLedger();
    const source = ids();
    const records: SessionRecords = { ...UNAVAILABLE_SESSION_RECORDS, tenureLedgerAvailable: () => false };
    expect(reserveLaunchGeneration(records, l, source, A)).toBeNull();
    expect(source.n).toBe(0);
    expect(l.inFlight(A)).toBeNull();
  });
});

describe("applyHeldLaunchIdentity", () => {
  const TENURE: OccupantTenure = { id: "t1", nodeId: A, generationOrdinal: 1, generationUuid: "g1", kind: "initial", nativeSessionIdAtBoot: null, bootAt: "2020-01-01 00:00:00", conversationUuid: "g1" };
  const records = (writes: string[]): SessionRecords => ({
    ...UNAVAILABLE_SESSION_RECORDS,
    resumeIdentityFacts: () => ({ tenure: { readable: true, currentGeneration: TENURE.generationUuid, generationRegistered: true }, forkClaimsHeldToken: false, tokenHeldByAnotherRow: false, armedLaunch: null }),
    applyResumeIdentityWrite: (session, type, token) => { writes.push(`${session}:${type}:${token}`); return true; },
  });
  it("writes the held identity onto the named session through the decision, and consumes the entry", () => {
    const writes: string[] = [];
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.hold(A, "g1", ID);
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(true);
    expect(writes).toEqual(["s9:codex_id:tok"]);
    expect(l.inFlight(A)).toBeNull();
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(false);
  });
  it("is false with nothing held, and for a generation that is not the one in flight (nothing is consumed)", () => {
    const writes: string[] = [];
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(false);
    l.reserve(A, "g2");
    l.hold(A, "g2", ID);
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", "g1")).toBe(false);
    expect(applyHeldLaunchIdentity(records(writes), l, A, "s9", null)).toBe(false);
    expect(l.inFlight(A)).toBe("g2");
    expect(writes).toEqual([]);
  });
  it("never throws: a port that throws answers false", () => {
    const l = new InMemoryLaunchLedger();
    l.reserve(A, "g1");
    l.hold(A, "g1", ID);
    const throwing: SessionRecords = { ...records([]), applyResumeIdentityWrite: () => { throw new Error("db"); } };
    expect(applyHeldLaunchIdentity(throwing, l, A, "s9", "g1")).toBe(false);
  });
});

describe("parity with the registry's own ledger (transitional copy until U12c-6)", () => {
  it("the same sequence of reserve, hold, abandon and consume answers the same on both", () => {
    const db = createFullTestDb();
    const { sessionRegistry: registry, rigRepo } = createTestApp(db);
    const l = new InMemoryLaunchLedger();
    const seat = rigRepo.addNode(rigRepo.createRig("parity-rig").id, mintLogicalId("dev.impl"), { runtime: "codex" }).id;
    const g1 = registry.reserveOccupantGeneration(seat)!;
    l.reserve(seat, g1);
    expect(registry.inFlightLaunch(seat)).toBe(l.inFlight(seat));
    expect(registry.holdLaunchIdentity(seat, "nope", ID)).toBe(l.hold(seat, "nope", ID));
    expect(registry.holdLaunchIdentity(seat, g1, ID)).toBe(l.hold(seat, g1, ID));
    registry.abandonLaunch(seat, "nope");
    l.abandon(seat, "nope");
    expect(registry.inFlightLaunch(seat)).toBe(l.inFlight(seat));
    registry.abandonLaunch(seat, g1);
    l.abandon(seat, g1);
    expect(registry.inFlightLaunch(seat)).toBe(l.inFlight(seat));
    db.close();
  });
});

describe("wiring: one LaunchGenerations instance", () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf-8");
  it("startup.ts builds the ledger service once and hands that one value to NodeLauncher and createApp", () => {
    const startup = src("../src/startup.ts");
    expect(startup.match(/new LaunchGenerations\(/g)).toHaveLength(1);
    expect(startup.match(/new InMemoryLaunchLedger\(/g)).toHaveLength(1);
    expect(startup).toMatch(/new NodeLauncher\(\{ seatWriter, workspaceRepository, launchGenerations,/);
    expect(startup).toMatch(/sessionRecords,\n\s+launchGenerations,/);
  });
  it("server.ts puts it on the request context, the seat route builds its handover service from it, and the hook route reads the ledger from it", () => {
    expect(src("../src/server.ts")).toMatch(/c\.set\("launchGenerations"\s+as\s+never, deps\.launchGenerations\)/);
    expect(src("../src/routes/seat.ts")).toMatch(/launchGenerations: c\.get\("launchGenerations"\s+as\s+never\) as LaunchGenerations/);
    expect(src("../src/routes/activity.ts").match(/c\.get\("launchGenerations"\s+as\s+never\) as LaunchGenerations\)\.ledger/g)).toHaveLength(3);
  });
  it("no domain class constructs the ledger, its service or an id source (ruling D)", () => {
    for (const f of ["node-launcher", "seat-handover-service", "resume-identity"]) {
      const text = src(`../src/domain/${f}.ts`);
      expect(text, f).not.toMatch(/new (InMemoryLaunchLedger|LaunchGenerations)\(/);
    }
  });
  it("LaunchGenerations itself exposes the same ledger it reserves into", () => {
    const l = new InMemoryLaunchLedger();
    const g = new LaunchGenerations({ records: { ...UNAVAILABLE_SESSION_RECORDS, tenureLedgerAvailable: () => true }, ledger: l, ids: { next: () => "gx" } });
    expect(g.reserve(A)).toBe("gx");
    expect(g.ledger.inFlight(A)).toBe("gx");
    expect(l.inFlight(A)).toBe("gx");
    g.abandon(A, "gx");
    expect(l.inFlight(A)).toBeNull();
  });
});

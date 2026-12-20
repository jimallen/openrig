import { UNAVAILABLE_PROCESS_TABLE } from "../src/domain/process-table.js";
// workspaces-alskr: swap use alone is not memory pressure, and one pressure condition files one queue row, to the
// coordinator of the rig that owns the largest attributed consumer, never a copy per top-5 seat.
import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_HOST_MEMORY_ALERT_STATE,
  HOST_MEMORY_WATCH_HUMAN,
  planHostMemoryAlerts,
  type HostMemoryAlertState,
  type HostMemoryNotice,
  type HostMemoryObservation,
  type ObservedProcessSummary,
  type PlanHostMemoryAlertsInput,
  type RigChiefOfStaffResult,
} from "../src/domain/host-memory-watch.js";
import { HostMemoryWatchService } from "../src/domain/host-memory-watch-service.js";
import { instantOf } from "../src/domain/time-values.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";
import { processStartInstant } from "./helpers/process-start-instant.js";

const GiB = 1024 * 1024 * 1024;
const NOW_MS = Date.parse("2026-12-17T18:12:10Z");
const HOUR_MS = 60 * 60_000;
const openrig = mintRigId("rig_openrig");
const eztrack = mintRigId("rig_eztrack");

/** sparky at 2026-12-17T18:12:10Z (host-memory-watch/watch.jsonl): swap 84.24%, 82.6 GiB of 121 GiB available, PSI some avg60 0.25. */
const SPARKY_1812: HostMemoryObservation = {
  ok: true,
  platform: "linux",
  source: "/proc/meminfo",
  swapConfigured: true,
  swapTotalBytes: 15 * GiB,
  swapUsedBytes: 12.64 * GiB,
  swapFreeBytes: 2.36 * GiB,
  swapUsedPct: 84.24,
  memTotalBytes: 121.7 * GiB,
  memAvailableBytes: 82.6 * GiB,
  freePct: 67.89,
  memoryPressureLevel: null,
  memoryPressureFreePct: null,
  linuxPsi: { some: { avg10: 0.66, avg60: 0.25, avg300: 0.06 }, full: { avg10: 0, avg60: 0, avg300: 0 } },
};
/** sparky at 2026-12-17T19:12:07Z: swap 100%, 64.0 GiB available, PSI zero. */
const SPARKY_1912: HostMemoryObservation = {
  ...SPARKY_1812,
  swapUsedBytes: 15 * GiB,
  swapFreeBytes: 0,
  swapUsedPct: 100,
  memAvailableBytes: 64 * GiB,
  freePct: 52.6,
  linuxPsi: { some: { avg10: 0, avg60: 0, avg300: 0 }, full: { avg10: 0, avg60: 0, avg300: 0 } },
};

function proc(pid: number, rssGiB: number, owner: ObservedProcessSummary["owner"]): ObservedProcessSummary {
  return {
    pid, ppid: 4000, uid: 1000, ucomm: "node", executablePath: null,
    rssBytes: rssGiB * GiB, memoryHeldBytes: rssGiB * GiB, memoryHeldMetric: "vm_rss_plus_swap",
    startedAt: "Thu Dec 17 18:00:00 2026", ageMs: 600_000, owner,
  };
}
const unowned = { rigId: null, rigName: null, seat: null, basis: "unowned" as const };
const seatOwner = (rig: RigId, rigName: string, seat: string) => ({ rigId: rig, rigName, seat, basis: "pane_lineage" as const });

/** Top 5 RSS as on 2026-12-17: an unowned desktop app first, then three openrig seats' test workers. */
const SPARKY_TOP5: readonly ObservedProcessSummary[] = [
  proc(7001, 11.4, unowned),
  proc(7002, 3.1, seatOwner(openrig, "openrig", "build-arch2@openrig")),
  proc(7003, 2.2, seatOwner(openrig, "openrig", "build-impl2@openrig")),
  proc(7004, 1.9, seatOwner(openrig, "openrig", "verify-qa2@openrig")),
];

const COORDINATORS: ReadonlyMap<RigId, string> = new Map([[openrig, "exec-cos@openrig"], [eztrack, "exec-cos@eztrack"]]);
const coordinatorOf = (rig: RigId): RigChiefOfStaffResult => {
  const session = COORDINATORS.get(rig);
  return session ? { ok: true, session, basis: "agent_ref" } : { ok: false, reason: "no_coordinator" };
};

function plan(memory: HostMemoryObservation, overrides: Partial<PlanHostMemoryAlertsInput> = {}) {
  return planHostMemoryAlerts({
    nowMs: NOW_MS, host: "sparky", trigger: "hourly", memory, processTableOk: true, processTableReason: null,
    top5Rss: SPARKY_TOP5, orphans: [], runawayHelpers: [], previousState: EMPTY_HOST_MEMORY_ALERT_STATE,
    chiefOfStaff: coordinatorOf, ...overrides,
  });
}

describe("workspaces-alskr: swap_high needs corroborating memory pressure", () => {
  it("the 2026-12-17 sparky sweeps (swap 84% then 100%, 64-83 GiB available, PSI under 1%) raise no alert", () => {
    const first = plan(SPARKY_1812);
    expect(first.alerts).toEqual([]);
    const second = plan(SPARKY_1912, { nowMs: NOW_MS + HOUR_MS, previousState: first.nextState });
    expect(second.alerts).toEqual([]);
  });

  it("swap over the threshold fires when available RAM is at or below the corroboration share of total", () => {
    const result = plan({ ...SPARKY_1912, memAvailableBytes: 26 * GiB, freePct: 21.4 });
    expect(result.alerts.map((a) => a.kind)).toEqual(["swap_high"]);
    expect(must(result.alerts[0]).body).toContain("available RAM 21.4%");
  });

  it("the corroboration thresholds are inclusive: available RAM exactly 25% and PSI some avg60 exactly 10 both fire", () => {
    expect(plan({ ...SPARKY_1912, freePct: 25 }).alerts.map((a) => a.kind)).toEqual(["swap_high"]);
    expect(plan({ ...SPARKY_1912, freePct: 25.01 }).alerts).toEqual([]);
    const psi = (avg60: number): HostMemoryObservation => ({ ...SPARKY_1912, linuxPsi: { some: { avg10: avg60, avg60, avg300: avg60 }, full: null } });
    expect(plan(psi(10)).alerts.map((a) => a.kind)).toEqual(["swap_high"]);
    expect(plan(psi(9.99)).alerts).toEqual([]);
  });

  it("swap over the threshold fires when Linux PSI some avg60 shows memory stalls, even with RAM available", () => {
    const result = plan({ ...SPARKY_1912, linuxPsi: { some: { avg10: 14, avg60: 12, avg300: 6 }, full: null } });
    expect(result.alerts.map((a) => a.kind)).toEqual(["swap_high"]);
    expect(must(result.alerts[0]).body).toContain("PSI some avg60 12");
  });

  it("swap over the threshold fires when macOS reports warn or critical memory pressure", () => {
    const darwin: HostMemoryObservation = { ...SPARKY_1912, platform: "darwin", source: "darwin:sysctl+memory_pressure", linuxPsi: null };
    expect(plan({ ...darwin, memoryPressureLevel: "warn" }).alerts.map((a) => a.kind)).toEqual(["swap_high"]);
    expect(plan({ ...darwin, memoryPressureLevel: "critical" }).alerts.map((a) => a.kind)).toEqual(["swap_high"]);
    expect(plan({ ...darwin, memoryPressureLevel: "normal" }).alerts).toEqual([]);
  });

  it("a corroboration flap while swap stays high does not re-file the standing condition", () => {
    const pressed = { ...SPARKY_1912, swapUsedPct: 90, memAvailableBytes: 26 * GiB, freePct: 21.4 };
    const first = plan(pressed);
    expect(first.alerts).toHaveLength(1);
    const relieved = plan({ ...pressed, memAvailableBytes: 64 * GiB, freePct: 52.6 }, { nowMs: NOW_MS + HOUR_MS, previousState: first.nextState });
    expect(relieved.alerts).toEqual([]);
    const again = plan(pressed, { nowMs: NOW_MS + 2 * HOUR_MS, previousState: relieved.nextState });
    expect(again.alerts).toEqual([]);
  });
});

describe("workspaces-alskr: one pressure condition files one row, to one coordinator", () => {
  const pressed: HostMemoryObservation = { ...SPARKY_1912, swapUsedPct: 92, memAvailableBytes: 26 * GiB, freePct: 21.4 };

  it("routes to the coordinator of the rig owning the largest attributed consumer, never to the top-5 seats", () => {
    const result = plan(pressed);
    expect(result.alerts).toHaveLength(1);
    expect(must(result.alerts[0]).recipients).toEqual(["exec-cos@openrig"]);
    expect(must(result.alerts[0]).routingNote).toContain("pid=7002");
  });

  it("names a single coordinator when the top 5 spans rigs: the rig of the largest attributed consumer", () => {
    const top5 = [
      proc(8001, 9, seatOwner(eztrack, "eztrack", "build-impl1@eztrack")),
      proc(8002, 7, seatOwner(openrig, "openrig", "build-impl2@openrig")),
      proc(8003, 5, seatOwner(openrig, "openrig", "verify-qa@openrig")),
    ];
    expect(must(plan(pressed, { top5Rss: top5 }).alerts[0]).recipients).toEqual(["exec-cos@eztrack"]);
  });

  it("falls back to human@kernel alone when the owning rig has no coordinator, or nothing is attributed", () => {
    const orphanRig = mintRigId("rig_orphan");
    const top5 = [proc(8101, 9, seatOwner(orphanRig, "orphan", "build@orphan")), ...SPARKY_TOP5];
    expect(must(plan(pressed, { top5Rss: top5 }).alerts[0]).recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
    expect(must(plan(pressed, { top5Rss: [proc(8102, 9, unowned)] }).alerts[0]).recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
  });

  it("free_low files one row to the same single coordinator", () => {
    const low = plan({ ...pressed, swapUsedPct: 10, memAvailableBytes: 12 * GiB, freePct: 9.9 });
    expect(low.alerts.map((a) => a.kind)).toEqual(["free_low"]);
    expect(must(low.alerts[0]).recipients).toEqual(["exec-cos@openrig"]);
  });

  it("a service run of three hourly sweeps under one standing condition files exactly one queue row", async () => {
    let nowMs = NOW_MS;
    let state: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const filed: HostMemoryNotice[] = [];
    const seats = [
      { rigId: openrig, rigName: "openrig", seat: "build-arch2@openrig", cwd: "/work/openrig/.workspaces/build-arch2", panePid: 9100 },
      { rigId: openrig, rigName: "openrig", seat: "build-impl2@openrig", cwd: "/work/openrig/.workspaces/build-impl2", panePid: 9200 },
    ];
    const service = new HostMemoryWatchService({
      hostname: "sparky",
      platform: "linux",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => Promise.resolve({
          ok: true,
          rows: [
            { pid: 9100, ppid: 1, uid: 1000, rssBytes: 1048576, ucomm: "claude", startedAt: processStartInstant(9100) },
            { pid: 9101, ppid: 9100, uid: 1000, rssBytes: 3221225472, ucomm: "node", startedAt: processStartInstant(9101) },
            { pid: 9200, ppid: 1, uid: 1000, rssBytes: 1048576, ucomm: "claude", startedAt: processStartInstant(9200) },
            { pid: 9201, ppid: 9200, uid: 1000, rssBytes: 2147483648, ucomm: "node", startedAt: processStartInstant(9201) },
          ],
          skippedRows: 0,
          skippedReasons: [],
        }),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map()),
      },
      memoryReader: { read: () => Promise.resolve(pressed) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: { snapshot: () => Promise.resolve({ seats, worktrees: [], repoRoots: [] }), chiefOfStaff: coordinatorOf },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => state, write: (next) => { state = next; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(nowMs)) },
      monotonicClock: { nowMs: () => nowMs },
      log: vi.fn(),
    });
    for (let sweep = 0; sweep < 3; sweep += 1) {
      expect((await service.runOnce("hourly")).ran).toBe(true);
      nowMs += HOUR_MS;
    }
    expect(filed.map((n) => n.destinationSession)).toEqual(["exec-cos@openrig"]);
    expect(must(filed[0]).tags).toEqual(["host-memory-watch", "swap_high"]);
  });
});

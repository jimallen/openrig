import { UNAVAILABLE_PROCESS_TABLE } from "../src/domain/process-table.js";
// workspaces-alskr class, inotify: one inotify condition files ONE queue row, to the coordinator of the rig owning the largest
// attributed holder (human@kernel otherwise). Holding seats are named in the body with their remedy, never sent a copy.
import { describe, expect, it } from "vitest";
import {
  EMPTY_INOTIFY_ALERT_STATE,
  planInotifyAlert,
  type AttributedInotifyHolder,
  type InotifyAlertState,
  type InotifyWatchReport,
} from "../src/domain/host-inotify-watch.js";
import { HostInotifyWatchService } from "../src/domain/host-inotify-watch-service.js";
import { HOST_MEMORY_WATCH_HUMAN, type HostMemoryNotice, type RigChiefOfStaffResult } from "../src/domain/host-memory-watch.js";
import { instantOf } from "../src/domain/time-values.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { processStartInstant } from "./helpers/process-start-instant.js";

const NOW_MS = Date.parse("2026-12-18T04:00:00Z");
const openrig = mintRigId("rig_openrig");
const eztrack = mintRigId("rig_eztrack");
const COORDINATORS: ReadonlyMap<RigId, string> = new Map([[openrig, "exec-cos@openrig"], [eztrack, "exec-cos@eztrack"]]);
const coordinatorOf = (rig: RigId): RigChiefOfStaffResult => {
  const session = COORDINATORS.get(rig);
  return session ? { ok: true, session, basis: "agent_ref" } : { ok: false, reason: "no_coordinator" };
};

function holder(pid: number, watches: number, rig: RigId | null, rigName: string | null, seat: string | null): AttributedInotifyHolder {
  return {
    pid, watches, executable: "node",
    owner: rig === null ? { rigId: null, rigName: null, seat: null, basis: "unowned" } : { rigId: rig, rigName, seat, basis: "pane_lineage" },
  };
}
function report(holders: readonly AttributedInotifyHolder[]): InotifyWatchReport {
  const used = holders.reduce((sum, h) => sum + h.watches, 0);
  return { used, max: 1000, pct: used / 10, level: used >= 850 ? "critical" : used >= 700 ? "warn" : "ok", topHolders: holders, unreadableProcesses: 0 };
}
function plan(holders: readonly AttributedInotifyHolder[], previous: InotifyAlertState = EMPTY_INOTIFY_ALERT_STATE) {
  return planInotifyAlert({ report: report(holders), previous, nowMs: NOW_MS, host: "sparky", chiefOfStaff: coordinatorOf });
}

describe("one inotify condition, one row, one coordinator", () => {
  it("two seats of one rig holding the watches: only the rig coordinator is a recipient, and both seats are named in the body", () => {
    const alert = plan([holder(9101, 500, openrig, "openrig", "build-arch2@openrig"), holder(9201, 400, openrig, "openrig", "build-impl2@openrig")]).alert;
    expect(alert?.recipients).toEqual(["exec-cos@openrig"]);
    expect(alert?.body).toContain("seat build-arch2@openrig");
    expect(alert?.body).toContain("seat build-impl2@openrig");
    expect(alert?.routingNote).toContain("pid=9101");
  });

  it("holders across rigs: the coordinator of the rig holding the most watches, alone", () => {
    const alert = plan([
      holder(8001, 450, eztrack, "eztrack", "build-impl1@eztrack"),
      holder(8002, 300, openrig, "openrig", "build-impl2@openrig"),
      holder(8003, 150, openrig, "openrig", "verify-qa@openrig"),
    ]).alert;
    expect(alert?.recipients).toEqual(["exec-cos@eztrack"]);
  });

  it("an unattributed largest holder does not take the row from the largest attributed one", () => {
    const alert = plan([holder(8101, 600, null, null, null), holder(8102, 300, openrig, "openrig", "build-impl2@openrig")]).alert;
    expect(alert?.recipients).toEqual(["exec-cos@openrig"]);
  });

  it("falls back to human@kernel alone when the owning rig has no coordinator, or nothing is attributed", () => {
    const orphan = mintRigId("rig_orphan");
    expect(plan([holder(8201, 900, orphan, "orphan", "build@orphan"), holder(8202, 10, openrig, "openrig", "x@openrig")]).alert?.recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
    expect(plan([holder(8301, 900, null, null, null)]).alert?.recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
  });

  it("a service sweep with two seats holding the watches files exactly one queue row, and a standing sweep files none", async () => {
    const filed: HostMemoryNotice[] = [];
    let state: InotifyAlertState = EMPTY_INOTIFY_ALERT_STATE;
    let nowMs = NOW_MS;
    const svc = new HostInotifyWatchService({
      hostname: "sparky",
      reader: { read: () => Promise.resolve({ kind: "ok", maxUserWatches: 1000, holders: [{ pid: 9101, watches: 500 }, { pid: 9201, watches: 400 }], unreadableProcesses: 0 }) },
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => Promise.resolve({
          ok: true,
          rows: [
            { pid: 9100, ppid: 1, uid: 1000, rssBytes: 1048576, ucomm: "claude", startedAt: processStartInstant(9100) },
            { pid: 9101, ppid: 9100, uid: 1000, rssBytes: 1048576, ucomm: "node", startedAt: processStartInstant(9101) },
            { pid: 9200, ppid: 1, uid: 1000, rssBytes: 1048576, ucomm: "claude", startedAt: processStartInstant(9200) },
            { pid: 9201, ppid: 9200, uid: 1000, rssBytes: 1048576, ucomm: "node", startedAt: processStartInstant(9201) },
          ],
          skippedRows: 0,
          skippedReasons: [],
        }),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map()),
      },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({
          seats: [
            { rigId: openrig, rigName: "openrig", seat: "build-arch2@openrig", cwd: "/w/.workspaces/build-arch2", panePid: 9100 },
            { rigId: openrig, rigName: "openrig", seat: "build-impl2@openrig", cwd: "/w/.workspaces/build-impl2", panePid: 9200 },
          ],
          worktrees: [],
          repoRoots: [],
        }),
        chiefOfStaff: coordinatorOf,
      },
      alertLedger: { read: () => state, write: (s) => { state = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: () => undefined }),
      scheduleInterval: () => ({ cancel: () => undefined }),
      clock: { now: () => instantOf(new Date(nowMs)) },
      log: () => undefined,
    });
    expect(await svc.runOnce()).toMatchObject({ ran: true, delivered: ["exec-cos@openrig"] });
    nowMs += 5 * 60_000;
    expect(await svc.runOnce()).toMatchObject({ ran: true, delivered: [] });
    expect(filed.map((n) => n.destinationSession)).toEqual(["exec-cos@openrig"]);
  });
});

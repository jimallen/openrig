import { memoryWatchResult } from "./process-table-fixture.js";
import { UNAVAILABLE_PROCESS_TABLE } from "../src/domain/process-table.js";
// workspaces-goc1 U2 (lane=irreversible): Threat-line, never-kill barrier, PID-reuse re-check,
// kill-alert routing, and isolated real-process dummy-tree proof for host memory/swap watch kill authority.
import { spawn } from "node:child_process";
import { readlinkSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { readProcessTable } from "../src/adapters/node-process-table.js";
import {
  createNodeVerifiedProcessSignaler,
  parseSinglePidPsRow,
} from "../src/adapters/node-verified-process-signaler.js";
import {
  buildProtectedPidSet,
  classifyNeverKill,
  isHostMemoryKillEnabled,
  planHostMemoryKillAlerts,
  planHostMemoryKills,
  type KillExecutionRecord,
  type KillRefusalRecord,
  type KillTargetPid,
  type SignalOutcome,
  type VerifiedProcessSignaler,
} from "../src/domain/host-memory-kill.js";
import {
  ALERT_REMINDER_INTERVAL_MS,
  EMPTY_HOST_MEMORY_ALERT_STATE,
  HOST_MEMORY_WATCH_HUMAN,
  RUNAWAY_HELPER_MIN_BYTES,
  type HostMemoryAlertState,
  type HostMemoryNotice,
  type HostMemoryObservation,
  type HostMemoryWatchReport,
  type ProcessMemoryHeldSample,
  type ProcessMemoryRow,
} from "../src/domain/host-memory-watch.js";
import { HostMemoryWatchService } from "../src/domain/host-memory-watch-service.js";
import { instantOf } from "../src/domain/time-values.js";
import { withTrueStartTimes } from "../src/domain/process-start-clock.js";
import { processStartStampOf } from "../src/domain/process-start-stamp.js";
import { processStartInstant, processStartInstantOfText, psStartText } from "./helpers/process-start-instant.js";
import { ProcessTableUnavailableError } from "../src/domain/process-table.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

const GiB = 1024 * 1024 * 1024;
const NOW_MS = Date.parse("2026-12-06T22:00:00Z");
const SELF_UID = typeof process.getuid === "function" ? process.getuid() : 1000;

const HEALTHY_MEM: HostMemoryObservation = {
  ok: true,
  platform: "darwin",
  source: "darwin:sysctl+memory_pressure",
  swapConfigured: true,
  swapTotalBytes: 6 * GiB,
  swapUsedBytes: 1 * GiB,
  swapFreeBytes: 5 * GiB,
  swapUsedPct: 16.67,
  memTotalBytes: 64 * GiB,
  memAvailableBytes: 40 * GiB,
  freePct: 62.5,
  memoryPressureLevel: "normal",
  memoryPressureFreePct: 62.5,
  linuxPsi: null,
};

function makeRow(overrides: Partial<ProcessMemoryRow> & { pid: number }): ProcessMemoryRow {
  return {
    ppid: 1,
    uid: SELF_UID,
    rssBytes: 64 * 1024 * 1024,
    ucomm: "swift-test",
    startedAt: processStartInstant(NOW_MS - 15 * 60_000),
    executablePath: "/usr/bin/swift-test",
    ...overrides,
  };
}

function emptyCtx(rows: readonly ProcessMemoryRow[]) {
  return {
    seats: [],
    worktrees: [],
    repoRoots: [],
    cwdsByPid: new Map<number, string>(),
    rowsByPid: new Map(rows.map((r) => [r.pid, r])),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("planHostMemoryKills: narrow rules (a) & (b), verified witness, and fail-closed", () => {
  it("selects rule (a) orphan >10m and spares <=10m, non-pid-1, and unverified executables", () => {
    const rows: ProcessMemoryRow[] = [
      // Eligible rule (a) orphan with macOS Xcode toolchain path (MUST be allowed!)
      makeRow({
        pid: 2001,
        ppid: 1,
        ucomm: "swiftpm-testing",
        executablePath: "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftpm-testing-helper",
        startedAt: processStartInstant(NOW_MS - 10 * 60_000 - 1_000),
      }),
      // Descendant of 2001
      makeRow({
        pid: 2002,
        ppid: 2001,
        ucomm: "worker",
        executablePath: "/usr/bin/worker",
        startedAt: processStartInstant(NOW_MS - 5 * 60_000),
      }),
      // Spared: exactly 10m00s
      makeRow({
        pid: 2003,
        ppid: 1,
        ucomm: "swift-build",
        executablePath: "/usr/bin/swift-build",
        startedAt: processStartInstant(NOW_MS - 10 * 60_000),
      }),
      // Spared: ppid !== 1 (subreaper / live parent — Q2)
      makeRow({
        pid: 2004,
        ppid: 42,
        ucomm: "swift-frontend",
        executablePath: "/usr/bin/swift-frontend",
        startedAt: processStartInstant(NOW_MS - 60 * 60_000),
      }),
      // Refused: missing OS executable witness (fail-closed!)
      makeRow({
        pid: 2005,
        ppid: 1,
        ucomm: "swift-test",
        executablePath: undefined,
        startedAt: processStartInstant(NOW_MS - 30 * 60_000),
      }),
      // Spared: foreign UID
      makeRow({
        pid: 2006,
        ppid: 1,
        uid: SELF_UID + 1,
        ucomm: "swift-test",
        executablePath: "/usr/bin/swift-test",
        startedAt: processStartInstant(NOW_MS - 30 * 60_000),
      }),
    ];

    const res = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: new Map(),
      attributionContext: emptyCtx(rows),
    });

    expect(res.plans).toHaveLength(1);
    expect(res.plans[0]).toMatchObject({
      rule: "orphan_gt_10m",
      rootPid: 2001,
      targetExecutable: "swiftpm-testing-helper",
    });
    expect(must(res.plans[0]).targets.map((t) => t.pid)).toEqual([2001, 2002]);
    expect(res.refusals).toEqual([
      expect.objectContaining({ rootPid: 2005, reason: "executable_unverified" }),
    ]);
  });

  it("selects rule (b) >16 GiB via darwin phys_footprint and linux VmRSS+VmSwap, spares exact 16 GiB, and merges overlapping candidate trees", () => {
    const rows: ProcessMemoryRow[] = [
      // Outer rule (a) parent + inner rule (b) child -> merges into one plan
      makeRow({
        pid: 3001,
        ppid: 1,
        ucomm: "swift-test",
        executablePath: "/usr/bin/swift-test",
        startedAt: processStartInstant(NOW_MS - 20 * 60_000),
      }),
      makeRow({
        pid: 3002,
        ppid: 3001,
        rssBytes: 4 * GiB,
        ucomm: "swiftpm-testing",
        executablePath: "/usr/bin/swiftpm-testing-helper",
        startedAt: processStartInstant(NOW_MS - 2 * 60_000),
      }),
      // Standalone live rule (b) helper (ppid != 1, <10m, 17 GiB via VmRSS+VmSwap)
      makeRow({
        pid: 3003,
        ppid: 500,
        rssBytes: 2 * GiB,
        ucomm: "xctest",
        executablePath: "/usr/bin/xctest",
        startedAt: processStartInstant(NOW_MS - 60_000),
      }),
      // Exact 16 GiB -> spared
      makeRow({
        pid: 3004,
        ppid: 500,
        rssBytes: RUNAWAY_HELPER_MIN_BYTES,
        ucomm: "xctest",
        executablePath: "/usr/bin/xctest",
        startedAt: processStartInstant(NOW_MS - 60_000),
      }),
    ];
    const held: Map<number, ProcessMemoryHeldSample> = new Map([
      [3002, { memoryHeldBytes: 208 * GiB, metric: "phys_footprint", physFootprintBytes: 208 * GiB }],
      [3003, { memoryHeldBytes: 17 * GiB, metric: "vm_rss_plus_swap", vmRssBytes: 2 * GiB, vmSwapBytes: 15 * GiB }],
    ]);

    const res = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: held,
      attributionContext: emptyCtx(rows),
    });

    expect(res.plans).toHaveLength(2);
    const plan3003 = res.plans.find((p) => p.rootPid === 3003);
    const plan3001 = res.plans.find((p) => p.rootPid === 3001);
    expect(plan3003).toMatchObject({
      rule: "helper_gt_16gb",
      rssBytes: 2 * GiB,
      memoryHeldBytes: 17 * GiB,
      firedMetric: "vm_rss_plus_swap",
    });
    expect(plan3001?.rules).toEqual(["orphan_gt_10m", "helper_gt_16gb"]);
    expect(plan3001?.targets.map((t) => t.pid)).toEqual([3001, 3002]);
  });

  it("enforces every never-kill category and vetoes the ENTIRE candidate subtree when a descendant is protected", () => {
    const protectedSet: Set<number> = new Set([100, 101, 200]);
    const neverKillSamples: [string, string | undefined, string][] = [
      ["omlx-server", "/usr/local/bin/omlx-server", "never_kill_omlx_server"],
      ["Simulator", "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator", "never_kill_simulator"],
      ["simctl", "/usr/bin/simctl", "never_kill_simulator"],
      ["launchd_sim", "/Library/Developer/CoreSimulator/launchd_sim", "never_kill_simulator"],
      ["CoreSimulatorService", "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulatorService", "never_kill_simulator"],
      ["Xcode", "/Applications/Xcode.app/Contents/MacOS/Xcode", "never_kill_xcode"],
      ["SWBBuildService", "/Applications/Xcode.app/Contents/SharedFrameworks/SwiftBuild.framework/SWBBuildService", "never_kill_xcode"],
      ["claude", "/usr/local/bin/claude", "never_kill_agent_or_daemon"],
      ["codex", "/usr/local/bin/codex", "never_kill_agent_or_daemon"],
      ["pi", "/usr/local/bin/pi", "never_kill_agent_or_daemon"],
      ["agy", "/usr/local/bin/agy", "never_kill_agent_or_daemon"],
      ["openrig", "/usr/local/bin/openrig", "never_kill_agent_or_daemon"],
      ["tmux", "/usr/bin/tmux", "never_kill_agent_or_daemon"],
    ];

    for (const [ucomm, executablePath, expectedReason] of neverKillSamples) {
      expect(classifyNeverKill({ pid: 5000, uid: SELF_UID, ucomm, executablePath }, protectedSet, SELF_UID)).toEqual({
        protected: true,
        reason: expectedReason,
      });
    }
    expect(classifyNeverKill({ pid: 1, uid: SELF_UID, ucomm: "swift-test", executablePath: "/usr/bin/swift-test" }, protectedSet, SELF_UID)).toEqual({
      protected: true,
      reason: "init_or_invalid_pid",
    });
    expect(classifyNeverKill({ pid: 100, uid: SELF_UID, ucomm: "swift-test", executablePath: "/usr/bin/swift-test" }, protectedSet, SELF_UID)).toEqual({
      protected: true,
      reason: "daemon_or_ancestor_or_live_seat",
    });

    // Subtree veto: rule (a) swift-test has a child running SWBBuildService -> whole plan VETOED!
    const rows: ProcessMemoryRow[] = [
      makeRow({ pid: 4001, ppid: 1, ucomm: "swift-test", executablePath: "/usr/bin/swift-test" }),
      makeRow({ pid: 4002, ppid: 4001, ucomm: "SWBBuildService", executablePath: "/Applications/Xcode.app/.../SWBBuildService" }),
      // Rule (a) swift-build is an ancestor of daemonPid -> VETOED!
      makeRow({ pid: 4010, ppid: 1, ucomm: "swift-build", executablePath: "/usr/bin/swift-build" }),
      makeRow({ pid: 4011, ppid: 4010, ucomm: "node", executablePath: "/usr/bin/node" }),
    ];
    const res = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 4011,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: new Map(),
      attributionContext: emptyCtx(rows),
    });
    expect(res.plans).toHaveLength(0);
    expect(res.refusals).toEqual([
      expect.objectContaining({ rootPid: 4001, reason: "never_kill_in_subtree", blockedPid: 4002, blockedReason: "never_kill_xcode" }),
      expect.objectContaining({ rootPid: 4010, reason: "never_kill_in_subtree", blockedPid: 4010, blockedReason: "daemon_or_ancestor_or_live_seat" }),
    ]);
  });

  it("fails closed when processTableOk is false or currentUid is null", () => {
    const rows = [makeRow({ pid: 6001, ppid: 1 })];
    expect(planHostMemoryKills({
      processTableOk: false,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: new Map(),
      attributionContext: emptyCtx(rows),
    }).plans).toEqual([]);
    expect(planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: null,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: new Map(),
      attributionContext: emptyCtx(rows),
    }).plans).toEqual([]);
  });

  it("F1: refuses any descendant with an unverified executable witness (CoreSimulatorService, SimulatorTrampoline) and protects node-run pi agents by seat-pane descendant lineage", () => {
    // 1. Orphan swift-build with CoreSimulatorService descendant whose witness failed (truncated ucomm) -> REFUSED executable_unverified
    const coreSimRows: ProcessMemoryRow[] = [
      makeRow({ pid: 6101, ppid: 1, ucomm: "swift-build", executablePath: "/usr/bin/swift-build" }),
      makeRow({ pid: 6102, ppid: 6101, ucomm: "CoreSimulatorSe", executablePath: undefined }),
    ];
    const coreSimRes = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows: coreSimRows,
      memoryHeldByPid: new Map(),
      attributionContext: emptyCtx(coreSimRows),
    });
    expect(coreSimRes.plans).toHaveLength(0);
    expect(coreSimRes.refusals).toEqual([
      expect.objectContaining({ rootPid: 6101, reason: "executable_unverified", blockedPid: 6102 }),
    ]);

    // 2. Orphan swift-build with SimulatorTrampoline descendant whose witness failed (truncated ucomm) -> REFUSED executable_unverified
    const trampRows: ProcessMemoryRow[] = [
      makeRow({ pid: 6111, ppid: 1, ucomm: "swift-build", executablePath: "/usr/bin/swift-build" }),
      makeRow({ pid: 6112, ppid: 6111, ucomm: "SimulatorTrampo", executablePath: undefined }),
    ];
    const trampRes = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows: trampRows,
      memoryHeldByPid: new Map(),
      attributionContext: emptyCtx(trampRows),
    });
    expect(trampRes.plans).toHaveLength(0);
    expect(trampRes.refusals).toEqual([
      expect.objectContaining({ rootPid: 6111, reason: "executable_unverified", blockedPid: 6112 }),
    ]);

    // 3. Node-run pi agent under a live seat pane: protected by seat-pane descendant lineage, NOT by name ("node").
    //    - A live seat pane (6200 bash) -> node pi agent (6201 /usr/bin/node) -> swift test (6202) -> swiftpm-testing-helper (6203, 20 GiB)
    //    - 6201 (node pi) MUST be in protectedPids and refused by classifyNeverKill; 6203 (rule b >16 GiB) stays killable without touching 6201.
    //    - Meanwhile, an orphan swift-build (6301) with a plain non-seat /usr/bin/node worker (6302) IS planned (proves lineage, not name!).
    //    - And if an orphan swift-build (6401) somehow contains a live seat pane (6402) + its node pi agent (6403), the whole subtree is vetoed!
    const lineageRows: ProcessMemoryRow[] = [
      makeRow({ pid: 6200, ppid: 500, ucomm: "bash", executablePath: "/bin/bash" }),
      makeRow({ pid: 6201, ppid: 6200, ucomm: "node", executablePath: "/usr/bin/node" }),
      makeRow({ pid: 6202, ppid: 6201, ucomm: "swift-test", executablePath: "/usr/bin/swift-test" }),
      makeRow({ pid: 6203, ppid: 6202, ucomm: "swiftpm-testing", executablePath: "/usr/bin/swiftpm-testing-helper", rssBytes: 20 * GiB }),
      makeRow({ pid: 6301, ppid: 1, ucomm: "swift-build", executablePath: "/usr/bin/swift-build" }),
      makeRow({ pid: 6302, ppid: 6301, ucomm: "node", executablePath: "/usr/bin/node" }),
      makeRow({ pid: 6401, ppid: 1, ucomm: "swift-build", executablePath: "/usr/bin/swift-build" }),
      makeRow({ pid: 6402, ppid: 6401, ucomm: "bash", executablePath: "/bin/bash" }),
      makeRow({ pid: 6403, ppid: 6402, ucomm: "node", executablePath: "/usr/bin/node" }),
    ];
    const standaloneProtected = buildProtectedPidSet(99999, [6200], new Map(lineageRows.map((r) => [r.pid, r])));
    expect(standaloneProtected.has(6200)).toBe(true);
    expect(standaloneProtected.has(6201)).toBe(true);
    expect(standaloneProtected.has(6302)).toBe(false);

    const lineageRes = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [6200, 6402],
      rows: lineageRows,
      memoryHeldByPid: new Map([[6203, { memoryHeldBytes: 20 * GiB, metric: "phys_footprint" }]]),
      attributionContext: emptyCtx(lineageRows),
    });
    expect(lineageRes.protectedPids.has(6201)).toBe(true);
    expect(lineageRes.protectedPids.has(6403)).toBe(true);
    expect(classifyNeverKill(must(lineageRows[1]), lineageRes.protectedPids, SELF_UID)).toEqual({
      protected: true,
      reason: "daemon_or_ancestor_or_live_seat",
    });
    expect(classifyNeverKill(must(lineageRows[5]), lineageRes.protectedPids, SELF_UID)).toEqual({
      protected: false,
    });
    expect(lineageRes.plans.map((p) => p.rootPid)).toEqual([6203, 6301]);
    expect(lineageRes.refusals).toEqual([
      expect.objectContaining({ rootPid: 6401, reason: "never_kill_in_subtree", blockedReason: "daemon_or_ancestor_or_live_seat" }),
    ]);
  });

  it("pins R5, R6 (rule a/b name sets), N6 (foreign uid in classifyNeverKill), and N7 (CoreSimulator.framework path rule)", () => {
    // R5: non-swift orphan (ppid=1, >10m, verified witness) MUST be spared.
    // R6: non-helper >16 GiB process (verified witness, including swift-build which is rule-a only) MUST be spared.
    const rows: ProcessMemoryRow[] = [
      makeRow({ pid: 6501, ppid: 1, ucomm: "python3", executablePath: "/usr/bin/python3", startedAt: processStartInstant(NOW_MS - 30 * 60_000) }),
      makeRow({ pid: 6502, ppid: 500, ucomm: "python3", executablePath: "/usr/bin/python3", rssBytes: 20 * GiB }),
      makeRow({ pid: 6503, ppid: 500, ucomm: "swift-build", executablePath: "/usr/bin/swift-build", rssBytes: 20 * GiB }),
    ];
    const res = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: new Map([
        [6502, { memoryHeldBytes: 20 * GiB, metric: "phys_footprint" }],
        [6503, { memoryHeldBytes: 20 * GiB, metric: "phys_footprint" }],
      ]),
      attributionContext: emptyCtx(rows),
    });
    expect(res.plans).toEqual([]);
    expect(res.refusals).toEqual([]);

    // N6: foreign uid directly in classifyNeverKill
    expect(classifyNeverKill({ pid: 6510, uid: SELF_UID + 1, ucomm: "swift-test", executablePath: "/usr/bin/swift-test" }, new Set(), SELF_UID)).toEqual({
      protected: true,
      reason: "foreign_uid",
    });

    // N7: CoreSimulator.framework path check alone (basename not in NEVER_KILL_SIMULATORS)
    expect(classifyNeverKill({
      pid: 6511,
      uid: SELF_UID,
      ucomm: "custom-xpc",
      executablePath: "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/XPCServices/custom-xpc",
    }, new Set(), SELF_UID)).toEqual({
      protected: true,
      reason: "never_kill_simulator",
    });
  });
});

describe("VerifiedProcessSignaler: start-time re-check, PID-reuse abort, and phased kill alerts", () => {
  it("parses single-PID ps output strictly and fails closed on ambiguity", () => {
    const good = ` 4321 1 ${String(SELF_UID)} swiftpm-testing Sun Dec  6 21:00:00 2026\n`;
    expect(parseSinglePidPsRow(good, 4321).ok).toBe(true);
    expect(parseSinglePidPsRow(good, 9999).ok).toBe(false);
    expect(parseSinglePidPsRow("", 4321).ok).toBe(false);
    expect(parseSinglePidPsRow(`${good}${good}`, 4321).ok).toBe(false);
  });

  it("aborts SIGTERM and SIGKILL when startedAt or executable changes (PID reused) or live read fails", async () => {
    const sent: { pid: number; signal: string }[] = [];
    const origStart = psStartText(NOW_MS - 20 * 60_000);
    const reusedStart = psStartText(NOW_MS - 5_000);
    const target: KillTargetPid = {
      pid: 7777,
      ppid: 1,
      uid: SELF_UID,
      ucomm: "swift-test",
      startedAt: origStart,
      executablePath: "/usr/bin/swift-test",
    };

    // 1. PID reused (startedAt shifted) -> refused_identity_changed, 0 signals sent
    const reusedSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/swift-test"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${String(SELF_UID)} swift-test ${reusedStart}\n`),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    const reusedOut = await reusedSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set());
    expect(reusedOut.result).toBe("refused_identity_changed");
    expect(sent).toHaveLength(0);

    // 2. Executable witness changed -> refused_identity_changed on signal AND identity_changed on isStillSameProcess
    const exeChangedSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/node"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${String(SELF_UID)} swift-test ${origStart}\n`),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    expect(await exeChangedSignaler.isStillSameProcess(target, SELF_UID)).toBe("identity_changed");
    const exeOut = await exeChangedSignaler.reverifyAndSignal(target, "SIGKILL", SELF_UID, new Set());
    expect(exeOut.result).toBe("refused_identity_changed");
    expect(sent).toHaveLength(0);

    // 3. Unreadable live ps while process is alive -> refused_unreadable, 0 signals sent
    const unreadableSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map()),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.reject(new Error("ps timeout")),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    const unreadOut = await unreadableSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set());
    expect(unreadOut.result).toBe("refused_unreadable");
    expect(sent).toHaveLength(0);

    // 4. F1 signal-time fail-closed: target.executablePath === null NEVER skips exe check (0 signals!)
    const nullTargetSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map()),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${String(SELF_UID)} worker ${origStart}\n`),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    const nullTarget: KillTargetPid = { ...target, executablePath: null };
    expect(await nullTargetSignaler.isStillSameProcess(nullTarget, SELF_UID)).toBe("unreadable");
    expect(await nullTargetSignaler.reverifyAndSignal(nullTarget, "SIGTERM", SELF_UID, new Set())).toMatchObject({
      result: "refused_unreadable",
      detail: "target_executable_unverified",
    });
    expect(sent).toHaveLength(0);

    // 5. F1 signal-time fail-closed: live executable witness missing -> refused_unreadable (0 signals!)
    expect(await nullTargetSignaler.isStillSameProcess(target, SELF_UID)).toBe("unreadable");
    expect(await nullTargetSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set())).toMatchObject({
      result: "refused_unreadable",
      detail: "live_executable_unverified",
    });
    expect(sent).toHaveLength(0);

    // 5b. W4 direct grace-probe pin: isStillSameProcess with null or blank target witness returns "unreadable"
    //     BEFORE touching OS ps, even when the live process has a valid readable executable witness.
    let gracePsReads = 0;
    const healthyLiveSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/swift-test"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => {
        gracePsReads += 1;
        return Promise.resolve(`7777 1 ${String(SELF_UID)} swift-test ${origStart}\n`);
      },
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    const blankTarget: KillTargetPid = { ...target, executablePath: "   " };
    expect(await healthyLiveSignaler.isStillSameProcess(nullTarget, SELF_UID)).toBe("unreadable");
    expect(await healthyLiveSignaler.isStillSameProcess(blankTarget, SELF_UID)).toBe("unreadable");
    expect(gracePsReads).toBe(0);
    // Positive control on the same signaler: valid matching witness returns "alive_same".
    expect(await healthyLiveSignaler.isStillSameProcess(target, SELF_UID)).toBe("alive_same");
    expect(gracePsReads).toBe(1);

    // 6. I3: foreign uid at signal time -> refused_foreign_uid (0 signals!)
    const foreignUidSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/swift-test"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${String(SELF_UID + 1)} swift-test ${origStart}\n`),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    expect(await foreignUidSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set())).toMatchObject({
      result: "refused_foreign_uid",
    });
    expect(sent).toHaveLength(0);

    // 7. I4 alone (empty protectedPids): signal-time never-kill re-check refuses omlx-server
    const omlxTarget: KillTargetPid = {
      ...target,
      ucomm: "omlx-server",
      executablePath: "/usr/local/bin/omlx-server",
    };
    const omlxSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/local/bin/omlx-server"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${String(SELF_UID)} omlx-server ${origStart}\n`),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    expect(await omlxSignaler.reverifyAndSignal(omlxTarget, "SIGTERM", SELF_UID, new Set())).toMatchObject({
      result: "refused_never_kill",
      detail: "never_kill_omlx_server",
    });
    expect(sent).toHaveLength(0);

    // 8. I5 alone: protectedPids pre-check refuses BEFORE reading OS ps (0 ps calls!)
    let psCalls = 0;
    const precheckSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/swift-test"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => { psCalls += 1; return Promise.reject(new Error("must not be called")); },
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    expect(await precheckSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set([7777]))).toMatchObject({
      result: "refused_never_kill",
      detail: "protected_or_invalid_pid",
    });
    expect(psCalls).toBe(0);
    expect(sent).toHaveLength(0);

    // 9. F5: start-clock failure reads as unreadable (NOT alive_same) and sends 0 signals
    const brokenClockSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/swift-test"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${String(SELF_UID)} swift-test ${origStart}\n`),
      adjustStartTimes: () => Promise.reject(new Error("proc stat failed")),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    expect(await brokenClockSignaler.isStillSameProcess(target, SELF_UID)).toBe("unreadable");
    expect(await brokenClockSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set())).toMatchObject({
      result: "refused_unreadable",
      detail: "start_clock_failed:proc stat failed",
    });
    expect(sent).toHaveLength(0);
  });

  it("F2 + I6: alerts every refusal kind with standing-repeat dedup, words kill summaries truthfully, and drops identity-changed PIDs from grace without calling SIGKILL", async () => {
    const owner = { rigId: null, rigName: null, seat: null, basis: "unowned" as const };
    const baseKill: KillExecutionRecord = {
      rule: "orphan_gt_10m",
      rules: ["orphan_gt_10m"],
      rootPid: 9101,
      descendantPids: [9102],
      targetExecutable: "swift-build",
      rssBytes: 512 * 1024 * 1024,
      memoryHeldBytes: 512 * 1024 * 1024,
      firedMetric: "rss",
      ageMs: 20 * 60_000,
      owner,
      outcomes: [],
    };

    // 1. Only refused_identity_changed -> kind=kill_refused, "nothing signaled", NEVER says "killed"
    const onlyRefused = planHostMemoryKillAlerts({
      host: "stu",
      kills: [{
        ...baseKill,
        descendantPids: [],
        outcomes: [{ pid: 9101, signal: "SIGTERM", result: "refused_identity_changed", detail: "startedAt changed" }],
      }],
      refusals: [],
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
    });
    expect(onlyRefused).toHaveLength(1);
    expect(must(onlyRefused[0]).kind).toBe("kill_refused");
    expect(must(onlyRefused[0]).summary).toContain("nothing signaled");
    expect(must(onlyRefused[0]).summary).toContain("signaled=0, refused_identity_changed=1");
    expect(must(onlyRefused[0]).summary).not.toMatch(/\bkilled\b/i);
    expect(must(onlyRefused[0]).body).not.toMatch(/\bkilled\b/i);

    // 2. Only already_exited -> "nothing signaled", NEVER says "killed"
    const onlyExited = planHostMemoryKillAlerts({
      host: "stu",
      kills: [{
        ...baseKill,
        descendantPids: [],
        outcomes: [{ pid: 9101, signal: "SIGTERM", result: "already_exited" }],
      }],
      refusals: [],
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
    });
    expect(must(onlyExited[0]).summary).toContain("nothing signaled");
    expect(must(onlyExited[0]).summary).toContain("signaled=0, already_exited=1");
    expect(must(onlyExited[0]).summary).not.toMatch(/\bkilled\b/i);

    // 3. Partly killed (1 signaled, 1 refused_identity_changed)
    const partlyKilled = planHostMemoryKillAlerts({
      host: "stu",
      kills: [{
        ...baseKill,
        outcomes: [
          { pid: 9101, signal: "SIGTERM", result: "signaled" },
          { pid: 9102, signal: "SIGTERM", result: "refused_identity_changed" },
        ],
      }],
      refusals: [],
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
    });
    expect(must(partlyKilled[0]).kind).toBe("kill");
    expect(must(partlyKilled[0]).summary).toContain("partly killed");
    expect(must(partlyKilled[0]).summary).toContain("signaled=1, refused_identity_changed=1");

    // 4. All targeted PIDs signaled -> "killed" with exact count
    const allKilled = planHostMemoryKillAlerts({
      host: "stu",
      kills: [{
        ...baseKill,
        outcomes: [
          { pid: 9101, signal: "SIGTERM", result: "signaled" },
          { pid: 9102, signal: "SIGTERM", result: "signaled" },
        ],
      }],
      refusals: [],
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
    });
    expect(must(allKilled[0]).kind).toBe("kill");
    expect(must(allKilled[0]).summary).toContain("killed swift-build pid=9101");
    expect(must(allKilled[0]).summary).toContain("signaled=2");

    // 5. All three plan-time refusal kinds alert (executable_unverified, disabled_by_env, never_kill_in_subtree)
    const allThreeRefusals: KillRefusalRecord[] = [
      {
        rule: "orphan_gt_10m",
        rootPid: 9201,
        ucomm: "swift-build",
        startedAt: psStartText(NOW_MS - 20 * 60_000),
        reason: "executable_unverified",
        blockedPid: 9202,
        rssBytes: 100,
        memoryHeldBytes: 100,
        firedMetric: "rss",
        ageMs: 20 * 60_000,
        owner,
      },
      {
        rule: "orphan_gt_10m",
        rootPid: 9203,
        ucomm: "swift-test",
        startedAt: psStartText(NOW_MS - 20 * 60_000),
        reason: "disabled_by_env",
        rssBytes: 100,
        memoryHeldBytes: 100,
        firedMetric: "rss",
        ageMs: 20 * 60_000,
        owner,
      },
      {
        rule: "orphan_gt_10m",
        rootPid: 9204,
        ucomm: "swift-test",
        startedAt: psStartText(NOW_MS - 20 * 60_000),
        reason: "never_kill_in_subtree",
        blockedPid: 9205,
        blockedReason: "never_kill_simulator",
        rssBytes: 100,
        memoryHeldBytes: 100,
        firedMetric: "rss",
        ageMs: 20 * 60_000,
        owner,
      },
    ];
    const refusalAlerts = planHostMemoryKillAlerts({
      host: "stu",
      kills: [],
      refusals: allThreeRefusals,
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      nowMs: NOW_MS,
    });
    expect(refusalAlerts).toHaveLength(3);
    expect(refusalAlerts.every((a) => a.kind === "kill_refused")).toBe(true);
    expect(must(refusalAlerts[0]).summary).toContain("executable_unverified");
    expect(must(refusalAlerts[1]).summary).toContain("disabled_by_env");
    expect(must(refusalAlerts[2]).summary).toContain("never_kill_simulator");

    // 6. Standing refusal dedup + I6 (grace loop drops identity_changed PID without calling SIGKILL) in HostMemoryWatchService
    let fakeNow = NOW_MS;
    let alertState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const filed: HostMemoryNotice[] = [];
    const signalCalls: { pid: number; signal: string }[] = [];
    const startedOld = psStartText(NOW_MS - 30 * 60_000);
    const psRaw = [
      "PID PPID UID RSS UCOMM STARTED",
      `9301 1 ${String(SELF_UID)} 102400 swift-build ${startedOld}`,
    ].join("\n");

    const makeSvc = (killEnabled: boolean) => new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(psRaw)),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map([[9301, "/usr/bin/swift-build"]])),
      },
      memoryReader: { read: () => Promise.resolve(HEALTHY_MEM) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => alertState, write: (s) => { alertState = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(fakeNow)) },
      monotonicClock: { nowMs: () => fakeNow },
      log: vi.fn(),
      signaler: {
        reverifyAndSignal: (t, signal) => {
          signalCalls.push({ pid: t.pid, signal });
          return Promise.resolve({ pid: t.pid, signal, result: "signaled" });
        },
        isStillSameProcess: () => Promise.resolve("identity_changed"),
      },
      killEnabled,
      currentUid: SELF_UID,
      daemonPid: 99999,
      killGraceMs: 500,
      killPollIntervalMs: 250,
      sleep: (ms) => { fakeNow += ms; return Promise.resolve(); },
    });

    // Standing disabled_by_env: alerts on sweep 1, suppressed 1h later, re-alerts after 6h reminder interval
    await makeSvc(false).runOnce("load");
    expect(filed).toHaveLength(1);
    expect(must(filed[0]).summary).toContain("disabled_by_env");

    fakeNow += 60 * 60_000;
    await makeSvc(false).runOnce("hourly");
    expect(filed).toHaveLength(1);

    fakeNow += ALERT_REMINDER_INTERVAL_MS;
    await makeSvc(false).runOnce("hourly");
    expect(filed).toHaveLength(2);

    // I6: enabled sweep sends SIGTERM; grace sees identity_changed and MUST NOT call reverifyAndSignal(..., "SIGKILL", ...)
    await makeSvc(true).runOnce("hourly");
    expect(signalCalls).toEqual([{ pid: 9301, signal: "SIGTERM" }]);
  });

  it("HostMemoryWatchService executes SIGTERM -> grace -> SIGKILL, honours OPENRIG_HOST_MEMORY_WATCH_KILL=0, calls signaler 0 times on broken process table, and always alerts owning CoS + seat", async () => {
    expect(isHostMemoryKillEnabled(undefined)).toBe(true);
    expect(isHostMemoryKillEnabled("1")).toBe(true);
    expect(isHostMemoryKillEnabled("0")).toBe(false);

    const rigA = mintRigId("rig_eztrack");
    const filed: HostMemoryNotice[] = [];
    const logged: HostMemoryWatchReport[] = [];
    let alertState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const calls: { pid: number; signal: string }[] = [];
    let pollCount = 0;

    const fakeSignaler: VerifiedProcessSignaler = {
      reverifyAndSignal: (target, signal): Promise<SignalOutcome> => {
        calls.push({ pid: target.pid, signal });
        return Promise.resolve({ pid: target.pid, signal, result: "signaled" });
      },
      isStillSameProcess: (target) => {
        pollCount += 1;
        // Root 8001 ignores SIGTERM and stays alive; child 8002 exits immediately after SIGTERM.
        if (target.pid === 8002) return Promise.resolve("exited");
        return Promise.resolve("alive_same");
      },
    };

    const startedOld = psStartText(NOW_MS - 30 * 60_000);
    const psRaw = [
      "PID PPID UID RSS UCOMM STARTED",
      `8001 1 ${String(SELF_UID)} 4194304 swiftpm-testing ${startedOld}`,
      `8002 8001 ${String(SELF_UID)} 102400 worker ${startedOld}`,
    ].join("\n");

    let fakeNow = NOW_MS;
    const makeService = (opts: { killEnabled: boolean; failTable?: boolean }) => new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => opts.failTable
          ? Promise.reject(new ProcessTableUnavailableError("test", new Error("ps failed")))
          : Promise.resolve(psRaw)),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map([
          [8001, "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftpm-testing-helper"],
          [8002, "/usr/bin/worker"],
        ])),
      },
      memoryReader: { read: () => Promise.resolve(HEALTHY_MEM) },
      memoryHeldReader: {
        readForPids: () => Promise.resolve(new Map([
          [8001, { memoryHeldBytes: 208 * GiB, metric: "phys_footprint", physFootprintBytes: 208 * GiB }],
        ])),
      },
      processCwds: () => Promise.resolve({
        ok: true,
        cwds: ["/work/eztrack/.workspaces/build-impl2"],
        processes: [{ pid: 8001, cwd: "/work/eztrack/.workspaces/build-impl2", ppid: 1, startedAt: startedOld, command: "swiftpm-testing-helper" }],
      }),
      ownerLookup: {
        snapshot: () => Promise.resolve({
          seats: [{ rigId: rigA, rigName: "eztrack", seat: "build-impl2@eztrack", cwd: "/work/eztrack/.workspaces/build-impl2", panePid: null }],
          worktrees: [],
          repoRoots: [],
        }),
        chiefOfStaff: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
      },
      watchLog: { append: (r) => { logged.push(r); return Promise.resolve(); } },
      alertLedger: { read: () => alertState, write: (s) => { alertState = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(fakeNow)) },
      monotonicClock: { nowMs: () => fakeNow },
      log: vi.fn(),
      signaler: fakeSignaler,
      killEnabled: opts.killEnabled,
      currentUid: SELF_UID,
      daemonPid: 99999,
      killGraceMs: 500,
      killPollIntervalMs: 250,
      sleep: (ms) => { fakeNow += ms; return Promise.resolve(); },
    });

    // 1. Disabled by env: 0 signals sent, refusal recorded
    const offOut = await makeService({ killEnabled: false }).runOnce("load");
    expect(offOut.ran).toBe(true);
    expect(calls).toHaveLength(0);
    if (offOut.ran) {
      expect(offOut.report.killMode).toBe("disabled_by_env");
      expect(offOut.report.killRefusals).toEqual([expect.objectContaining({ rootPid: 8001, reason: "disabled_by_env" })]);
    }

    // 2. Broken process table: 0 signals sent even with killEnabled=true
    await makeService({ killEnabled: true, failTable: true }).runOnce("load");
    expect(calls).toHaveLength(0);

    // 3. Enabled: SIGTERM on 8001 + 8002 -> grace -> SIGKILL ONLY on 8001 (8002 already exited!)
    filed.length = 0;
    const onOut = await makeService({ killEnabled: true }).runOnce("hourly");
    expect(onOut.ran).toBe(true);
    expect(pollCount).toBeGreaterThan(0);
    expect(calls).toEqual([
      { pid: 8001, signal: "SIGTERM" },
      { pid: 8002, signal: "SIGTERM" },
      { pid: 8001, signal: "SIGKILL" },
    ]);
    expect(filed.map((f) => f.destinationSession)).toEqual(["build-impl2@eztrack", "exec-cos@eztrack"]);
    expect(must(filed[0]).body).toContain("phys_footprint");
    expect(must(filed[0]).body).toContain("208.00 GiB");
    expect(must(filed[0]).body).not.toContain("DO_NOT_LEAK_KILL");
    expect(JSON.stringify(logged)).not.toContain("DO_NOT_LEAK_KILL");

    // Unowned kill alert falls back to human@kernel
    const unownedAlerts = planHostMemoryKillAlerts({
      host: "stu",
      kills: onOut.ran ? (onOut.report.kills ?? []).map((k) => ({
        ...k,
        owner: { rigId: null, rigName: null, seat: null, basis: "unowned" as const },
      })) : [],
      refusals: [],
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
    });
    expect(must(unownedAlerts[0]).recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
  });
});

describe("isolated real-process proof (dummy Node trees only; never touches real rigs/agents/simulators)", () => {
  it.skipIf(process.platform !== "linux")("kills dummy parent (SIGTERM-ignoring) + child via SIGTERM->SIGKILL while leaving a same-PGID sibling ALIVE, and aborts on mismatched start time or protected PID", async () => {
    // Spawn an isolated dummy process group:
    // - sibling: stays alive in the SAME PGID as parent+child (proves no kill(-pgid)!)
    // - parent: ignores SIGTERM (forces SIGKILL escalation) and spawns child
    // - child: sleeps quietly
    const launcherScript = `
      const { spawn } = require("node:child_process");
      const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
      const parent = spawn(process.execPath, ["-e", \`
        process.on("SIGTERM", () => {});
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
        process.stdout.write(String(child.pid) + "\\\\n");
        setInterval(() => {}, 60000);
      \`], { stdio: ["ignore", "pipe", "ignore"] });
      let buf = "";
      parent.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        if (buf.includes("\\n")) {
          const childPid = Number(buf.trim());
          console.log(JSON.stringify({ siblingPid: sibling.pid, parentPid: parent.pid, childPid }));
        }
      });
      setInterval(() => {}, 60000);
    `;
    const launcher = spawn(process.execPath, ["-e", launcherScript], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pids = await new Promise<{ siblingPid: number; parentPid: number; childPid: number }>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => { reject(new Error("dummy launcher timed out")); }, 5_000);
      launcher.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(JSON.parse(out.slice(0, nl)) as { siblingPid: number; parentPid: number; childPid: number });
        }
      });
    });

    try {
      const readRealTarget = async (pid: number): Promise<KillTargetPid> => {
        const raw = await readProcessTable(["-p", String(pid), "-o", "pid=,ppid=,uid=,ucomm=,lstart="], {
          env: { ...process.env, LC_ALL: "C" },
          timeoutMs: 3_000,
        });
        const parsed = parseSinglePidPsRow(raw, pid);
        if (!parsed.ok) throw new Error(`could not read dummy pid ${String(pid)}: ${parsed.detail}`);
        const adjusted = must((await withTrueStartTimes([{ ...parsed.row }]))[0]);
        const exe = readlinkSync(`/proc/${String(pid)}/exe`);
        return {
          pid: adjusted.pid,
          ppid: adjusted.ppid,
          uid: adjusted.uid,
          ucomm: adjusted.ucomm,
          startedAt: processStartStampOf(adjusted.startedAt),
          executablePath: exe,
        };
      };

      const parentTarget = await readRealTarget(pids.parentPid);
      const childTarget = await readRealTarget(pids.childPid);
      const siblingTarget = await readRealTarget(pids.siblingPid);
      expect(isPidAlive(pids.parentPid)).toBe(true);
      expect(isPidAlive(pids.childPid)).toBe(true);
      expect(isPidAlive(pids.siblingPid)).toBe(true);

      const realSignaler = createNodeVerifiedProcessSignaler({
        executablePathsOf: (reqPids) => {
          const map: Map<number, string> = new Map();
          for (const p of reqPids) {
            try { map.set(p, readlinkSync(`/proc/${String(p)}/exe`)); } catch { /* exited */ }
          }
          return Promise.resolve(map);
        },
      });

      // 1. Mismatched start time (simulated PID reuse) -> MUST REFUSE and leave sibling ALIVE
      const staleTarget: KillTargetPid = {
        ...siblingTarget,
        startedAt: psStartText(Date.now() - 3 * 60 * 60_000),
      };
      const reuseOutcome = await realSignaler.reverifyAndSignal(staleTarget, "SIGTERM", SELF_UID, new Set());
      expect(reuseOutcome.result).toBe("refused_identity_changed");
      expect(isPidAlive(pids.siblingPid)).toBe(true);

      // 2. Protected PID -> MUST REFUSE and leave sibling ALIVE
      const protectedOutcome = await realSignaler.reverifyAndSignal(
        siblingTarget,
        "SIGKILL",
        SELF_UID,
        new Set([pids.siblingPid]),
      );
      expect(protectedOutcome.result).toBe("refused_never_kill");
      expect(isPidAlive(pids.siblingPid)).toBe(true);

      // 3. Real SIGTERM on parent (ignores SIGTERM) + child -> child dies, parent escalates to SIGKILL and dies,
      //    while same-PGID sibling stays ALIVE!
      const termParent = await realSignaler.reverifyAndSignal(parentTarget, "SIGTERM", SELF_UID, new Set([process.pid]));
      const termChild = await realSignaler.reverifyAndSignal(childTarget, "SIGTERM", SELF_UID, new Set([process.pid]));
      expect(termParent.result).toBe("signaled");
      expect(termChild.result).toBe("signaled");

      // Wait briefly for child to exit from SIGTERM
      for (let i = 0; i < 20 && isPidAlive(pids.childPid); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isPidAlive(pids.childPid)).toBe(false);
      expect(isPidAlive(pids.parentPid)).toBe(true); // ignored SIGTERM!

      const killParent = await realSignaler.reverifyAndSignal(parentTarget, "SIGKILL", SELF_UID, new Set([process.pid]));
      expect(killParent.result).toBe("signaled");
      for (let i = 0; i < 20 && isPidAlive(pids.parentPid); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isPidAlive(pids.parentPid)).toBe(false);
      // Same-PGID sibling MUST still be alive (proves PID-only signaling, never kill(-pgid))!
      expect(isPidAlive(pids.siblingPid)).toBe(true);
    } finally {
      // Clean up the isolated dummy process group unconditionally.
      for (const p of [pids.childPid, pids.parentPid, pids.siblingPid, launcher.pid]) {
        if (p && p > 1) {
          try { process.kill(p, "SIGKILL"); } catch { /* already gone */ }
        }
      }
    }
  });

  it("x7u4: negative UID (-2, macOS nobody) is protected as foreign_uid, vetoes candidate subtrees, fails closed on negative currentUid, and parses cleanly in parseSinglePidPsRow", async () => {
    const startedOld = psStartText(NOW_MS - 30 * 60_000);
    // 1. Direct negative-UID runaway helper: never-kill barrier classifies as foreign_uid; never planned.
    const negUidRow = makeRow({
      pid: 130,
      ppid: 1,
      uid: -2,
      rssBytes: 20 * GiB,
      ucomm: "swiftpm-testing",
      executablePath: "/usr/bin/swiftpm-testing-helper",
      startedAt: processStartInstantOfText(startedOld),
    });
    expect(classifyNeverKill(negUidRow, new Set(), SELF_UID)).toEqual({ protected: true, reason: "foreign_uid" });

    // 2. Negative-UID child under a same-UID candidate vetoes the ENTIRE subtree (never_kill_in_subtree).
    const sameUidRoot = makeRow({
      pid: 7001,
      ppid: 1,
      uid: SELF_UID,
      rssBytes: 4 * GiB,
      ucomm: "swiftpm-testing",
      executablePath: "/usr/bin/swiftpm-testing-helper",
      startedAt: processStartInstantOfText(startedOld),
    });
    const negUidChild = makeRow({
      pid: 7002,
      ppid: 7001,
      uid: -2,
      rssBytes: 64 * 1024 * 1024,
      ucomm: "nobody_helper",
      executablePath: "/usr/libexec/nobody_helper",
      startedAt: processStartInstantOfText(startedOld),
    });
    const rows = [negUidRow, sameUidRoot, negUidChild];
    const rowsByPid = new Map(rows.map((r) => [r.pid, r]));
    const planned = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: SELF_UID,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows,
      memoryHeldByPid: new Map(),
      attributionContext: { seats: [], worktrees: [], repoRoots: [], cwdsByPid: new Map(), rowsByPid },
    });
    expect(planned.plans).toEqual([]);
    expect(planned.refusals).toEqual([
      expect.objectContaining({
        rootPid: 7001,
        reason: "never_kill_in_subtree",
        blockedPid: 7002,
        blockedReason: "foreign_uid",
      }),
    ]);

    // 3. Defense-in-depth: a negative currentUid (-2) NEVER matches uid=-2 rows.
    const negCurrentUidPlan = planHostMemoryKills({
      processTableOk: true,
      nowMs: NOW_MS,
      currentUid: -2,
      daemonPid: 99999,
      liveSeatPanePids: [],
      rows: [negUidRow],
      memoryHeldByPid: new Map(),
      attributionContext: { seats: [], worktrees: [], repoRoots: [], cwdsByPid: new Map(), rowsByPid: new Map([[130, negUidRow]]) },
    });
    expect(negCurrentUidPlan.plans).toEqual([]);

    // 4. Live single-PID re-verifier parses uid=-2 cleanly and refuses as refused_foreign_uid (never signals).
    const parsedSingle = parseSinglePidPsRow(`  130     1    -2 nobody_svc ${startedOld}\n`, 130);
    expect(parsedSingle).toEqual({
      ok: true,
      row: { pid: 130, ppid: 1, uid: -2, ucomm: "nobody_svc", startedAt: processStartInstantOfText(startedOld) },
    });
    // x7u4-F1: single-PID re-verifier also refuses argv-bearing date-ending lines fail-closed.
    const parsedSingleArgv = parseSinglePidPsRow(
      `  130     1   ${String(SELF_UID)} cron  ${startedOld} /usr/sbin/cron --token=SECRETTEXT --at ${startedOld}\n`,
      130,
    );
    expect(parsedSingleArgv.ok).toBe(false);
    const sentSignals: string[] = [];
    const signaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[130, "/usr/bin/swiftpm-testing-helper"]])),
      readSinglePidPs: () => Promise.resolve(`  130     1    -2 swiftpm-testing ${startedOld}\n`),
      probeAlive: () => "alive",
      sendSignal: (pid, sig) => { sentSignals.push(`${String(pid)}:${sig}`); },
      adjustStartTimes: (items) => Promise.resolve(items),
    });
    const reverify = await signaler.reverifyAndSignal(
      { pid: 130, ppid: 1, uid: SELF_UID, ucomm: "swiftpm-testing", startedAt: startedOld, executablePath: "/usr/bin/swiftpm-testing-helper" },
      "SIGTERM",
      SELF_UID,
      new Set(),
    );
    expect(reverify.result).toBe("refused_foreign_uid");
    expect(reverify.detail).toBe("live_uid=-2");
    expect(sentSignals).toEqual([]);
  });

  it("x7u4: sweep with macOS uid=-2 row succeeds with skippedRows=0 and kills runaway; sweep with 1 truly unparseable row still observes/attributes/alerts while suspending kills fail-closed", async () => {
    const rigA = mintRigId("rig-x7u4-stu");
    const startedOld = psStartText(NOW_MS - 30 * 60_000);
    const highSwapMem: HostMemoryObservation = {
      ...HEALTHY_MEM,
      swapUsedPct: 93.8,
      swapUsedBytes: 5.6 * GiB,
      swapTotalBytes: 6 * GiB,
      memoryPressureLevel: "warn",
    };

    const runSweepWithPs = async (psRaw: string) => {
      const signaled: string[] = [];
      const filed: HostMemoryNotice[] = [];
      const logs: string[] = [];
      let alertState = EMPTY_HOST_MEMORY_ALERT_STATE;
      const service = new HostMemoryWatchService({
        hostname: "stu",
        platform: "darwin",
        processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
          listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(psRaw)),
          homeOf: () => Promise.resolve(undefined),
          codexEnvironmentOf: () => Promise.resolve(undefined),
          executablePathsOf: () => Promise.resolve(new Map([
            [8001, "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftpm-testing-helper"],
            [130, "/usr/libexec/nobody_svc"],
          ])),
        },
        memoryReader: { read: () => Promise.resolve(highSwapMem) },
        memoryHeldReader: {
          readForPids: () => Promise.resolve(new Map([
            [8001, { memoryHeldBytes: 20 * GiB, metric: "phys_footprint", physFootprintBytes: 20 * GiB }],
          ])),
        },
        processCwds: () => Promise.resolve({
          ok: true,
          cwds: ["/work/eztrack/.workspaces/build-impl2"],
          processes: [{ pid: 8001, cwd: "/work/eztrack/.workspaces/build-impl2", ppid: 1, startedAt: startedOld, command: "swiftpm-testing-helper" }],
        }),
        ownerLookup: {
          snapshot: () => Promise.resolve({
            seats: [{ rigId: rigA, rigName: "eztrack", seat: "build-impl2@eztrack", cwd: "/work/eztrack/.workspaces/build-impl2", panePid: null }],
            worktrees: [],
            repoRoots: [],
          }),
          chiefOfStaff: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
        },
        watchLog: { append: () => Promise.resolve() },
        alertLedger: { read: () => alertState, write: (s) => { alertState = s; } },
        alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
        defer: () => ({ cancel: vi.fn() }),
        scheduleInterval: () => ({ cancel: vi.fn() }),
        clock: { now: () => instantOf(new Date(NOW_MS)) },
        monotonicClock: { nowMs: () => NOW_MS },
        log: (line) => { logs.push(line); },
        signaler: {
          reverifyAndSignal: (target, signal) => {
            signaled.push(`${String(target.pid)}:${signal}`);
            return Promise.resolve({ pid: target.pid, signal, result: "signaled" });
          },
          isStillSameProcess: () => Promise.resolve("exited"),
        },
        killEnabled: true,
        currentUid: SELF_UID,
        daemonPid: 99999,
        killGraceMs: 100,
        killPollIntervalMs: 50,
        sleep: () => Promise.resolve(),
      });
      const out = await service.runOnce("load");
      return { out, signaled, filed, logs };
    };

    // Case A (stu shape): negative uid=-2 row + same-UID runaway -> ALL rows parsed (skippedRows=0), kill executes on 8001, never touches 130!
    const stuPs = [
      "  PID  PPID   UID    RSS UCOMM            STARTED",
      `  130     1    -2   1024 nobody_svc       ${startedOld}`,
      ` 8001     1  ${String(SELF_UID)} 4194304 swiftpm-testing ${startedOld}`,
    ].join("\n");
    const caseA = await runSweepWithPs(stuPs);
    expect(caseA.out.ran).toBe(true);
    if (caseA.out.ran) {
      expect(caseA.out.report.processTable).toMatchObject({ ok: true, totalRows: 2, skippedRows: 0 });
      expect(caseA.out.report.top5Rss.map((r) => r.pid)).toEqual([8001, 130]);
      expect(must(caseA.out.report.top5Rss[0]).owner).toMatchObject({ rigName: "eztrack", seat: "build-impl2@eztrack" });
      expect(caseA.signaled).toEqual(["8001:SIGTERM"]);
      expect(caseA.logs.some((line) => line.includes("skipped="))).toBe(false);
    }

    // Case B (partial table with 1 genuinely unparseable row): observation/attribution/alerts STILL work,
    // AND kill authority FAILS CLOSED (0 signals sent) so an invisible skipped row cannot breach never-kill!
    const partialPs = [
      "  PID  PPID   UID    RSS UCOMM            STARTED",
      "corrupted-unparseable-line",
      ` 8001     1  ${String(SELF_UID)} 4194304 swiftpm-testing ${startedOld}`,
    ].join("\n");
    const caseB = await runSweepWithPs(partialPs);
    expect(caseB.out.ran).toBe(true);
    if (caseB.out.ran) {
      expect(caseB.out.report.processTable).toMatchObject({
        ok: true,
        totalRows: 1,
        skippedRows: 1,
        skippedReasons: ["malformed_row_at_line_2"],
        killsSuspendedReason: "partial_process_table",
      });
      expect(caseB.out.report.top5Rss.map((r) => r.pid)).toEqual([8001]);
      expect(must(caseB.out.report.top5Rss[0]).owner).toMatchObject({ rigName: "eztrack", seat: "build-impl2@eztrack" });
      expect(caseB.out.report.orphans).toHaveLength(1);
      expect(caseB.out.report.runawayHelpers).toHaveLength(1);
      // Swap alert STILL routes to owning rig CoS + seat instead of falling back to unowned/probe_unavailable!
      expect(caseB.filed.some((n) => n.tags.includes("swap_high") && n.destinationSession === "exec-cos@eztrack")).toBe(true);
      // Kill authority MUST stand down fail-closed on a partial process table!
      expect(caseB.signaled).toEqual([]);
      expect(caseB.out.report.kills).toEqual([]);
      expect(caseB.logs.some((l) => l.includes("skipped=1") && l.includes("kills_suspended=partial_process_table"))).toBe(true);
    }
  });
});

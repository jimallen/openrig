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
  classifyNeverKill,
  isHostMemoryKillEnabled,
  planHostMemoryKillAlerts,
  planHostMemoryKills,
  type KillTargetPid,
  type SignalOutcome,
  type VerifiedProcessSignaler,
} from "../src/domain/host-memory-kill.js";
import {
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
import { formatPsLstart, withTrueStartTimes } from "../src/domain/process-start-clock.js";
import { ProcessTableUnavailableError } from "../src/domain/process-table.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";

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
    startedAt: formatPsLstart(NOW_MS - 15 * 60_000),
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
        startedAt: formatPsLstart(NOW_MS - 10 * 60_000 - 1_000),
      }),
      // Descendant of 2001
      makeRow({
        pid: 2002,
        ppid: 2001,
        ucomm: "worker",
        executablePath: "/usr/bin/worker",
        startedAt: formatPsLstart(NOW_MS - 5 * 60_000),
      }),
      // Spared: exactly 10m00s
      makeRow({
        pid: 2003,
        ppid: 1,
        ucomm: "swift-build",
        executablePath: "/usr/bin/swift-build",
        startedAt: formatPsLstart(NOW_MS - 10 * 60_000),
      }),
      // Spared: ppid !== 1 (subreaper / live parent — Q2)
      makeRow({
        pid: 2004,
        ppid: 42,
        ucomm: "swift-frontend",
        executablePath: "/usr/bin/swift-frontend",
        startedAt: formatPsLstart(NOW_MS - 60 * 60_000),
      }),
      // Refused: missing OS executable witness (fail-closed!)
      makeRow({
        pid: 2005,
        ppid: 1,
        ucomm: "swift-test",
        executablePath: undefined,
        startedAt: formatPsLstart(NOW_MS - 30 * 60_000),
      }),
      // Spared: foreign UID
      makeRow({
        pid: 2006,
        ppid: 1,
        uid: SELF_UID + 1,
        ucomm: "swift-test",
        executablePath: "/usr/bin/swift-test",
        startedAt: formatPsLstart(NOW_MS - 30 * 60_000),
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
    expect(res.plans[0]!.targets.map((t) => t.pid)).toEqual([2001, 2002]);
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
        startedAt: formatPsLstart(NOW_MS - 20 * 60_000),
      }),
      makeRow({
        pid: 3002,
        ppid: 3001,
        rssBytes: 4 * GiB,
        ucomm: "swiftpm-testing",
        executablePath: "/usr/bin/swiftpm-testing-helper",
        startedAt: formatPsLstart(NOW_MS - 2 * 60_000),
      }),
      // Standalone live rule (b) helper (ppid != 1, <10m, 17 GiB via VmRSS+VmSwap)
      makeRow({
        pid: 3003,
        ppid: 500,
        rssBytes: 2 * GiB,
        ucomm: "xctest",
        executablePath: "/usr/bin/xctest",
        startedAt: formatPsLstart(NOW_MS - 60_000),
      }),
      // Exact 16 GiB -> spared
      makeRow({
        pid: 3004,
        ppid: 500,
        rssBytes: RUNAWAY_HELPER_MIN_BYTES,
        ucomm: "xctest",
        executablePath: "/usr/bin/xctest",
        startedAt: formatPsLstart(NOW_MS - 60_000),
      }),
    ];
    const held = new Map<number, ProcessMemoryHeldSample>([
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
    const protectedSet = new Set<number>([100, 101, 200]);
    const neverKillSamples: Array<[string, string | undefined, string]> = [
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
});

describe("VerifiedProcessSignaler: start-time re-check, PID-reuse abort, and phased kill alerts", () => {
  it("parses single-PID ps output strictly and fails closed on ambiguity", () => {
    const good = ` 4321 1 ${SELF_UID} swiftpm-testing Sun Dec  6 21:00:00 2026\n`;
    expect(parseSinglePidPsRow(good, 4321).ok).toBe(true);
    expect(parseSinglePidPsRow(good, 9999).ok).toBe(false);
    expect(parseSinglePidPsRow("", 4321).ok).toBe(false);
    expect(parseSinglePidPsRow(`${good}${good}`, 4321).ok).toBe(false);
  });

  it("aborts SIGTERM and SIGKILL when startedAt or executable changes (PID reused) or live read fails", async () => {
    const sent: Array<{ pid: number; signal: string }> = [];
    const origStart = formatPsLstart(NOW_MS - 20 * 60_000);
    const reusedStart = formatPsLstart(NOW_MS - 5_000);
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
      readSinglePidPs: () => Promise.resolve(`7777 1 ${SELF_UID} swift-test ${reusedStart}\n`),
      sendSignal: (pid, signal) => { sent.push({ pid, signal }); },
    });
    const reusedOut = await reusedSignaler.reverifyAndSignal(target, "SIGTERM", SELF_UID, new Set());
    expect(reusedOut.result).toBe("refused_identity_changed");
    expect(sent).toHaveLength(0);

    // 2. Executable witness changed -> refused_identity_changed on signal AND identity_changed on isStillSameProcess
    const exeChangedSignaler = createNodeVerifiedProcessSignaler({
      executablePathsOf: () => Promise.resolve(new Map([[7777, "/usr/bin/node"]])),
      probeAlive: () => "alive",
      readSinglePidPs: () => Promise.resolve(`7777 1 ${SELF_UID} swift-test ${origStart}\n`),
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
  });

  it("HostMemoryWatchService executes SIGTERM -> grace -> SIGKILL, honours OPENRIG_HOST_MEMORY_WATCH_KILL=0, calls signaler 0 times on broken process table, and always alerts owning CoS + seat", async () => {
    expect(isHostMemoryKillEnabled(undefined)).toBe(true);
    expect(isHostMemoryKillEnabled("1")).toBe(true);
    expect(isHostMemoryKillEnabled("0")).toBe(false);

    const rigA = mintRigId("rig_eztrack");
    const filed: HostMemoryNotice[] = [];
    const logged: HostMemoryWatchReport[] = [];
    let alertState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const calls: Array<{ pid: number; signal: string }> = [];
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

    const startedOld = formatPsLstart(NOW_MS - 30 * 60_000);
    const psRaw = [
      "PID PPID UID RSS UCOMM STARTED",
      `8001 1 ${SELF_UID} 4194304 swiftpm-testing ${startedOld}`,
      `8002 8001 ${SELF_UID} 102400 worker ${startedOld}`,
    ].join("\n");

    let fakeNow = NOW_MS;
    const makeService = (opts: { killEnabled: boolean; failTable?: boolean }) => new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        snapshot: () => opts.failTable
          ? Promise.reject(new ProcessTableUnavailableError("test", new Error("ps failed")))
          : Promise.resolve(psRaw),
        homeOf: () => Promise.resolve(undefined),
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
      now: () => new Date(fakeNow),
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
    expect(filed[0]!.body).toContain("phys_footprint");
    expect(filed[0]!.body).toContain("208.00 GiB");
    expect(filed[0]!.body).not.toContain("DO_NOT_LEAK_KILL");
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
    expect(unownedAlerts[0]!.recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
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
      const timer = setTimeout(() => reject(new Error("dummy launcher timed out")), 5_000);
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
        if (!parsed.ok) throw new Error(`could not read dummy pid ${pid}: ${parsed.detail}`);
        const adjusted = (await withTrueStartTimes([{ ...parsed.row }]))[0]!;
        const exe = readlinkSync(`/proc/${pid}/exe`);
        return {
          pid: adjusted.pid,
          ppid: adjusted.ppid,
          uid: adjusted.uid,
          ucomm: adjusted.ucomm,
          startedAt: adjusted.startedAt,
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
          const map = new Map<number, string>();
          for (const p of reqPids) {
            try { map.set(p, readlinkSync(`/proc/${p}/exe`)); } catch { /* exited */ }
          }
          return Promise.resolve(map);
        },
      });

      // 1. Mismatched start time (simulated PID reuse) -> MUST REFUSE and leave sibling ALIVE
      const staleTarget: KillTargetPid = {
        ...siblingTarget,
        startedAt: formatPsLstart(Date.now() - 3 * 60 * 60_000),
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
});

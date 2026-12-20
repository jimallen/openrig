import { memoryWatchResult } from "./process-table-fixture.js";
import { UNAVAILABLE_PROCESS_TABLE } from "../src/domain/process-table.js";
// workspaces-goc1 U1: Pure domain, service, and adapter tests for the kernel host memory/swap watch.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOG_MAX_BACKUPS,
  HOST_MEMORY_ALERT_STATE_FILE,
  HOST_MEMORY_WATCH_DIR,
  HOST_MEMORY_WATCH_LOG_FILE,
  fileHostMemoryAlertLedger,
  fileHostMemoryWatchLog,
} from "../src/adapters/file-host-memory-watch-log.js";
import { createNodeHostMemoryReader } from "../src/adapters/node-host-memory-reader.js";
import {
  createNodeProcessMemoryHeldReader,
  decodeDarwinPhysFootprintBase64,
} from "../src/adapters/node-process-memory-held.js";
import {
  EMPTY_HOST_MEMORY_ALERT_STATE,
  HOST_MEMORY_WATCH_HUMAN,
  RUNAWAY_HELPER_MIN_BYTES,
  attributeProcessOwner,
  evaluateHostMemoryProcesses,
  parseDarwinMemoryPressure,
  parseDarwinPressureLevel,
  parseDarwinSwapUsage,
  parseLinuxMeminfo,
  parseLinuxMemoryPressure,
  parseLinuxProcessStatusMemory,
  planHostMemoryAlerts,
  type HostMemoryAlertState,
  type HostMemoryNotice,
  type HostMemoryObservation,
  type HostMemoryWatchReport,
  type ProcessMemoryHeldSample,
  type ProcessMemoryRow,
} from "../src/domain/host-memory-watch.js";
import { HostMemoryWatchService, type TimerHandle } from "../src/domain/host-memory-watch-service.js";
import { instantOf } from "../src/domain/time-values.js";
import { processStartInstant, processStartInstantOfText, psStartText } from "./helpers/process-start-instant.js";
import { parseMemoryWatchProcessTable } from "../src/adapters/node-process-table.js";
import { ProcessTableTooLargeError, ProcessTableUnavailableError, type ProcessTable } from "../src/domain/process-table.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

const GiB = 1024 * 1024 * 1024;
const NOW_MS = Date.parse("2026-12-06T22:00:00Z");

function makeRusageV2Base64(physFootprintBytes: bigint): string {
  const buf = Buffer.alloc(160);
  buf.writeBigUInt64LE(physFootprintBytes, 72);
  return buf.toString("base64");
}

function makeRow(overrides: Partial<ProcessMemoryRow> & { pid: number }): ProcessMemoryRow {
  return {
    ppid: 1,
    uid: 1000,
    rssBytes: 64 * 1024 * 1024,
    ucomm: "node",
    startedAt: processStartInstantOfText("Sun Dec  6 21:00:00 2026"),
    ...overrides,
  };
}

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

describe("parseMemoryWatchProcessTable (fail-closed, argv-free)", () => {
  it("parses macOS and Linux argv-free rows including spaces in ucomm", () => {
    const raw = [
      "    PID    PPID   UID     RSS COMMAND                          STARTED",
      "    101       1   501  102400 Slack Helper             Sun Dec  6 21:00:00 2026",
      "    202     101  1000 2097152 swiftpm-testing          Sun Dec  6 21:45:00 2026",
      "    303       1  1000       0 kworker/0:1              Sun Dec  6 20:00:00 2026",
    ].join("\n");
    const parsed = parseMemoryWatchProcessTable(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]).toMatchObject({
      pid: 101,
      ppid: 1,
      uid: 501,
      rssBytes: 102400 * 1024,
      ucomm: "Slack Helper",
      startedAt: processStartInstantOfText("Sun Dec  6 21:00:00 2026"),
    });
    expect(parsed.rows[1]).toMatchObject({
      pid: 202,
      ppid: 101,
      uid: 1000,
      rssBytes: 2 * GiB,
      ucomm: "swiftpm-testing",
    });
  });

  it("x7u4: parses macOS negative signed UIDs (e.g. nobody=-2) alongside positive UIDs with skippedRows=0", () => {
    const raw = [
      "  PID  PPID   UID    RSS UCOMM            STARTED",
      "    1     0     0   4096 launchd          Mon Dec  7 01:02:03 2026",
      "  130     1    -2   1024 nobody_svc       Mon Dec  7 01:02:03 2026",
      "  512     1   501 102400 swiftpm-testing  Mon Dec  7 01:02:03 2026",
    ].join("\n");
    const parsed = parseMemoryWatchProcessTable(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.skippedRows).toBe(0);
    expect(parsed.skippedReasons).toEqual([]);
    expect(parsed.rows[1]).toMatchObject({
      pid: 130,
      ppid: 1,
      uid: -2,
      rssBytes: 1024 * 1024,
      ucomm: "nobody_svc",
      startedAt: processStartInstantOfText("Mon Dec  7 01:02:03 2026"),
    });
  });

  it("x7u4: skips an individual unparseable row without discarding valid rows, while still failing closed on empty/bad header/all-bad/argv", () => {
    expect(parseMemoryWatchProcessTable("")).toEqual({ ok: false, reason: "empty_output" });
    expect(parseMemoryWatchProcessTable("100 1 501 1024 node Sun Dec  6 21:00:00 2026")).toEqual({
      ok: false,
      reason: "invalid_header",
    });
    expect(parseMemoryWatchProcessTable("PID PPID UID RSS UCOMM STARTED\n")).toEqual({
      ok: false,
      reason: "zero_process_rows",
    });
    // One corrupted row and one invalid-fields row (pid=0) among valid rows: valid rows survive;
    // skippedRows + redacted reasons recorded (never raw text).
    const oneBad = [
      "PID PPID UID RSS UCOMM STARTED",
      "100 1 -0 1024 node Sun Dec  6 21:00:00 2026",
      "corrupted-line-secret-token-xyz",
      "0 0 0 0 kernel_task Sun Dec  6 21:00:00 2026",
      "200 1 501 2048 swift-test Sun Dec  6 21:05:00 2026",
    ].join("\n");
    const partial = parseMemoryWatchProcessTable(oneBad);
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.rows.map((r) => r.pid)).toEqual([100, 200]);
      expect(Object.is(must(partial.rows[0]).uid, 0)).toBe(true);
      expect(partial.skippedRows).toBe(2);
      expect(partial.skippedReasons).toEqual(["malformed_row_at_line_3", "invalid_fields_at_line_4"]);
      expect(JSON.stringify(partial)).not.toContain("secret-token-xyz");
    }
    // All-corrupted non-argv table (0 valid rows, >0 skipped rows) still fails closed.
    const allBad = [
      "PID PPID UID RSS UCOMM STARTED",
      "corrupted-line-only",
    ].join("\n");
    expect(parseMemoryWatchProcessTable(allBad)).toEqual({
      ok: false,
      reason: "malformed_row_at_line_2",
    });
    // F1: rows carrying trailing argv columns fail closed!
    const withArgv = [
      "PID PPID UID RSS UCOMM STARTED COMMAND",
      "100 1 501 1024 node Sun Dec  6 21:00:00 2026 /usr/bin/node --secret=abc",
    ].join("\n");
    expect(parseMemoryWatchProcessTable(withArgv)).toEqual({
      ok: false,
      reason: "malformed_row_at_line_2",
    });
  });

  it("x7u4-F1 (P1): fails the entire snapshot closed on argv-bearing rows (including date-ending argv and mixed tables) while keeping spaced macOS ucomm parsing", () => {
    // Reviewer P1: argv ends in an lstart-shaped date; lazy ucomm MUST NOT swallow argv into ucomm!
    const dateEndingArgv = [
      "PID PPID UID RSS UCOMM STARTED",
      "100 1 501 1024 cron  Sun Dec  6 21:00:00 2026 /usr/sbin/cron --token=SECRETTEXT --at Sun Dec  6 21:00:00 2026",
      "200 1 501 2048 Google Chrome Helper Sun Dec  6 21:05:00 2026",
    ].join("\n");
    const p1 = parseMemoryWatchProcessTable(dateEndingArgv);
    expect(p1).toEqual({ ok: false, reason: "malformed_row_at_line_2" });
    expect(JSON.stringify(p1)).not.toContain("SECRETTEXT");

    // Mixed table where line 2 carries non-date-ending argv and line 3 is a valid row: MUST fail closed, never skip!
    const mixedArgv = [
      "PID PPID UID RSS UCOMM STARTED",
      "100 1 501 1024 node Sun Dec  6 21:00:00 2026 /usr/bin/node --token=SECRETTEXT",
      "200 1 501 2048 Google Chrome Helper Sun Dec  6 21:05:00 2026",
    ].join("\n");
    expect(parseMemoryWatchProcessTable(mixedArgv)).toEqual({
      ok: false,
      reason: "malformed_row_at_line_2",
    });

    // Header declaring trailing COMMAND column after STARTED fails closed even if body rows look 6-column.
    const trailingHeader = [
      "PID PPID UID RSS UCOMM STARTED COMMAND",
      "200 1 501 2048 Google Chrome Helper Sun Dec  6 21:05:00 2026",
    ].join("\n");
    expect(parseMemoryWatchProcessTable(trailingHeader)).toEqual({
      ok: false,
      reason: "unexpected_trailing_column_in_header",
    });

    // Spaced macOS app name (Google Chrome Helper) still parses cleanly with skippedRows=0.
    const spacedMacos = [
      "PID PPID UID RSS UCOMM STARTED",
      "200 1 501 2048 Google Chrome Helper Sun Dec  6 21:05:00 2026",
    ].join("\n");
    const parsed = parseMemoryWatchProcessTable(spacedMacos);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.skippedRows).toBe(0);
      expect(parsed.rows[0]?.ucomm).toBe("Google Chrome Helper");
    }
  });
});

describe("macOS and Linux host memory parsers (fail-closed)", () => {
  it("parses darwin vm.swapusage and memory_pressure -Q accurately, and fails closed on unparseable memory_pressure", () => {
    const swap = parseDarwinSwapUsage("total = 6144.00M  used = 5850.00M  free = 294.00M  (encrypted)\n");
    expect(swap.ok).toBe(true);
    if (swap.ok) {
      expect(swap.swap.swapConfigured).toBe(true);
      expect(swap.swap.swapUsedPct).toBeCloseTo(95.21, 1);
    }
    const zeroSwap = parseDarwinSwapUsage("total = 0.00M  used = 0.00M  free = 0.00M");
    expect(zeroSwap.ok).toBe(true);
    if (zeroSwap.ok) {
      expect(zeroSwap.swap.swapConfigured).toBe(false);
      expect(zeroSwap.swap.swapUsedPct).toBe(0);
    }

    expect(parseDarwinMemoryPressure("The system has 68719476736 (16777216 pages)\nSystem-wide memory free percentage: 14%\n")).toEqual({
      ok: true,
      freePct: 14,
    });
    expect(parseDarwinMemoryPressure("unexpected macOS Sequoia output with no free line")).toEqual({
      ok: false,
      reason: "unparseable_darwin_memory_pressure",
    });
    expect(parseDarwinMemoryPressure("System-wide memory free percentage: 150%")).toEqual({
      ok: false,
      reason: "out_of_range_darwin_memory_pressure",
    });
    expect(parseDarwinPressureLevel("1\n")).toBe("normal");
    expect(parseDarwinPressureLevel("2\n")).toBe("warn");
    expect(parseDarwinPressureLevel("4\n")).toBe("critical");
    expect(parseDarwinPressureLevel("99")).toBeNull();
  });

  it("parses Linux /proc/meminfo, /proc/pressure/memory, and /proc/<pid>/status cleanly and fails closed on incomplete meminfo", () => {
    const meminfo = [
      "MemTotal:       32768000 kB",
      "MemFree:         1000000 kB",
      "MemAvailable:    4915200 kB",
      "SwapTotal:       8192000 kB",
      "SwapFree:        1228800 kB",
    ].join("\n");
    const parsed = parseLinuxMeminfo(meminfo);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.swapConfigured).toBe(true);
      expect(parsed.swapUsedPct).toBe(85);
      expect(parsed.freePct).toBe(15);
    }
    expect(parseLinuxMeminfo("MemTotal: 32768000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n").ok).toBe(false);
    expect(parseLinuxMeminfo("MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 100 kB\nSwapFree: 200 kB\n").ok).toBe(false);

    const psi = parseLinuxMemoryPressure("some avg10=1.25 avg60=0.50 avg300=0.10 total=100\nfull avg10=0.25 avg60=0.10 avg300=0.00 total=20\n");
    expect(psi).toEqual({
      some: { avg10: 1.25, avg60: 0.5, avg300: 0.1 },
      full: { avg10: 0.25, avg60: 0.1, avg300: 0 },
    });
    expect(parseLinuxMemoryPressure("garbage")).toBeNull();

    expect(parseLinuxProcessStatusMemory("Name:\tswiftpm\nVmRSS:\t2097152 kB\nVmSwap:\t15728640 kB\n")).toEqual({
      vmRssBytes: 2 * GiB,
      vmSwapBytes: 15 * GiB,
    });
    expect(parseLinuxProcessStatusMemory("Name:\tshort\n")).toBeNull();
  });
});

describe("node host memory & memory-held adapters", () => {
  it("darwin reader succeeds on valid sysctl + memory_pressure and fails closed when memory_pressure is unparseable", async () => {
    const readerOk = createNodeHostMemoryReader({
      platform: "darwin",
      runCommand: (file, args) => {
        if (file === "/usr/sbin/sysctl" && args[1] === "vm.swapusage") {
          return Promise.resolve("total = 6144.00M  used = 5850.00M  free = 294.00M  (encrypted)");
        }
        if (file === "/usr/bin/memory_pressure") {
          return Promise.resolve("System-wide memory free percentage: 18%\n");
        }
        if (args[1] === "hw.memsize") {
          return Promise.resolve(String(64 * GiB));
        }
        if (args[1] === "kern.memorystatus_vm_pressure_level") {
          return Promise.resolve("2\n");
        }
        return Promise.reject(new Error(`unexpected ${file} ${args.join(" ")}`));
      },
    });
    const okObs = await readerOk.read();
    expect(okObs).toMatchObject({
      ok: true,
      platform: "darwin",
      swapConfigured: true,
      freePct: 18,
      memoryPressureLevel: "warn",
      memoryPressureFreePct: 18,
    });

    const readerBad = createNodeHostMemoryReader({
      platform: "darwin",
      runCommand: (file, args) => {
        if (file === "/usr/sbin/sysctl" && args[1] === "vm.swapusage") {
          return Promise.resolve("total = 6144.00M  used = 100.00M  free = 6044.00M");
        }
        if (file === "/usr/bin/memory_pressure") {
          return Promise.resolve("unknown future macOS format");
        }
        return Promise.resolve("");
      },
    });
    expect(await readerBad.read()).toEqual({
      ok: false,
      platform: "darwin",
      source: "memory_pressure:-Q",
      reason: "unparseable_darwin_memory_pressure",
    });
  });

  it("darwin phys_footprint reader decodes 64-bit ri_phys_footprint (208 GiB) and picks max(rss, phys_footprint)", async () => {
    const footprint208 = BigInt(208) * BigInt(GiB);
    expect(decodeDarwinPhysFootprintBase64(makeRusageV2Base64(footprint208))).toBe(208 * GiB);
    expect(decodeDarwinPhysFootprintBase64(Buffer.alloc(32).toString("base64"))).toBeNull();

    const reader = createNodeProcessMemoryHeldReader({
      platform: "darwin",
      runDarwinRusage: () => Promise.resolve(JSON.stringify([
        [5001, makeRusageV2Base64(footprint208)],
        [5002, makeRusageV2Base64(BigInt(1) * BigInt(GiB))],
      ])),
    });
    const held = await reader.readForPids([
      makeRow({ pid: 5001, rssBytes: 4 * GiB, ucomm: "swiftpm-testing-helper" }),
      makeRow({ pid: 5002, rssBytes: 3 * GiB, ucomm: "xctest" }),
    ]);
    expect(held.get(5001)).toEqual({
      memoryHeldBytes: 208 * GiB,
      metric: "phys_footprint",
      physFootprintBytes: 208 * GiB,
    });
    expect(held.get(5002)).toEqual({
      memoryHeldBytes: 3 * GiB,
      metric: "rss",
      physFootprintBytes: 1 * GiB,
    });
  });

  it("linux memory-held reader computes VmRSS + VmSwap and reports vm_rss_plus_swap", async () => {
    const reader = createNodeProcessMemoryHeldReader({
      platform: "linux",
      readProcStatus: (pid) => {
        if (pid === 7001) return Promise.resolve("VmRSS:\t2097152 kB\nVmSwap:\t15728640 kB\n");
        return Promise.reject(new Error("ENOENT"));
      },
    });
    const held = await reader.readForPids([
      makeRow({ pid: 7001, rssBytes: 2 * GiB, ucomm: "swiftpm-testing" }),
      makeRow({ pid: 7002, rssBytes: 1 * GiB, ucomm: "node" }),
    ]);
    expect(held.get(7001)).toEqual({
      memoryHeldBytes: 17 * GiB,
      metric: "vm_rss_plus_swap",
      vmRssBytes: 2 * GiB,
      vmSwapBytes: 15 * GiB,
    });
    expect(held.has(7002)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("reads live Linux /proc/meminfo and /proc/<self>/status cleanly", async () => {
    const obs = await createNodeHostMemoryReader().read();
    expect(obs.ok).toBe(true);
    if (obs.ok) {
      expect(obs.memTotalBytes).toBeGreaterThan(0);
      expect(obs.freePct).toBeGreaterThanOrEqual(0);
      expect(obs.freePct).toBeLessThanOrEqual(100);
    }
    const selfHeld = await createNodeProcessMemoryHeldReader().readForPids([
      makeRow({ pid: process.pid, rssBytes: 1024 }),
    ]);
    const sample = selfHeld.get(process.pid);
    expect(sample).toBeDefined();
    expect(must(sample).memoryHeldBytes).toBeGreaterThan(0);
  });
});

describe("attribution ladder, orphan/runaway detection, and alert routing", () => {
  const rigA = mintRigId("rig_eztrack");
  const rigB = mintRigId("rig_openrig");

  it("attributes via pane_lineage -> seat_cwd -> worktree_owner -> rig_repo -> unowned (never reads argv)", () => {
    const paneRow = makeRow({ pid: 100, ppid: 1, ucomm: "claude" });
    const childRow = makeRow({ pid: 101, ppid: 100, ucomm: "swift-test" });
    const cwdSeatRow = makeRow({ pid: 201, ppid: 1, ucomm: "swift-build" });
    const wtRow = makeRow({ pid: 301, ppid: 1, ucomm: "swiftpm-testing-helper" });
    const repoRow = makeRow({ pid: 401, ppid: 1, ucomm: "swift-frontend" });
    const unownedRow = makeRow({ pid: 501, ppid: 1, ucomm: "swift-frontend" });

    const rows = [paneRow, childRow, cwdSeatRow, wtRow, repoRow, unownedRow];
    const ctx = {
      seats: [
        { rigId: rigA, rigName: "eztrack", seat: "build-impl1@eztrack", cwd: "/work/eztrack/.workspaces/build-impl1", panePid: 100 },
        { rigId: rigA, rigName: "eztrack", seat: "build-impl2@eztrack", cwd: "/work/eztrack/.workspaces/build-impl2", panePid: null },
        { rigId: rigB, rigName: "openrig", seat: "build-impl3@openrig", cwd: "/work/openrig/.workspaces/build-impl3", panePid: null },
      ],
      worktrees: [
        { path: "/work/openrig/.rig-worktrees/impl3-goc1", rigId: rigB, rigName: "openrig", seat: "build-impl3@openrig" },
      ],
      repoRoots: [
        { rigId: rigA, rigName: "eztrack", repoRoot: "/work/eztrack" },
        { rigId: rigB, rigName: "openrig", repoRoot: "/work/openrig" },
      ],
      cwdsByPid: new Map<number, string>([
        [201, "/work/eztrack/.workspaces/build-impl2/sub"],
        [301, "/work/openrig/.rig-worktrees/impl3-goc1/packages/daemon"],
        [401, "/work/eztrack/Sources"],
        [501, "/tmp"],
      ]),
      rowsByPid: new Map(rows.map((r) => [r.pid, r])),
    };

    expect(attributeProcessOwner(childRow, ctx)).toEqual({
      rigId: rigA, rigName: "eztrack", seat: "build-impl1@eztrack", basis: "pane_lineage",
    });
    expect(attributeProcessOwner(cwdSeatRow, ctx)).toEqual({
      rigId: rigA, rigName: "eztrack", seat: "build-impl2@eztrack", basis: "seat_cwd",
    });
    expect(attributeProcessOwner(wtRow, ctx)).toEqual({
      rigId: rigB, rigName: "openrig", seat: "build-impl3@openrig", basis: "worktree_owner",
    });
    expect(attributeProcessOwner(repoRow, ctx)).toEqual({
      rigId: rigA, rigName: "eztrack", seat: null, basis: "rig_repo",
    });
    expect(attributeProcessOwner(unownedRow, ctx)).toEqual({
      rigId: null, rigName: null, seat: null, basis: "unowned",
    });
  });

  it("attributes by seat cwd when the recorded pane has exited", () => {
    const rig = mintRigId("rig_dobby");
    const child = makeRow({ pid: 80001, ppid: 80000, ucomm: "node" });
    const cwd = "/work/dobby-backend/.workspaces/build-impl";
    const ctx = {
      seats: [{ rigId: rig, rigName: "dobby-backend", seat: "build-impl@dobby-backend", cwd, panePid: 1000 }],
      worktrees: [], repoRoots: [], cwdsByPid: new Map([[child.pid, cwd]]), rowsByPid: new Map([[child.pid, child]]),
    };
    expect(attributeProcessOwner(child, ctx)).toEqual({ rigId: rig, rigName: "dobby-backend", seat: "build-impl@dobby-backend", basis: "seat_cwd" });
  });

  it("workspaces-a5487: reparented (ppid=1) or shared host daemons with a seat cwd are reported unowned and route swap_high to human@kernel, not the seat", async () => {
    const dobbyRig = mintRigId("rig_dobby");
    const seatPaneRow = makeRow({ pid: 1000, ppid: 1, ucomm: "claude" });
    const liveSeatChild = makeRow({ pid: 1001, ppid: 1000, ucomm: "node" });
    // Exact stu incident shape: Podman VM krunkit (ppid=1) started from exec-cos@dobby-backend's cwd.
    const krunkitRow = makeRow({
      pid: 66905,
      ppid: 1,
      rssBytes: 22 * GiB,
      ucomm: "krunkit",
      executablePath: "/opt/homebrew/bin/krunkit",
    });
    // Generic arbitrary reparented daemon (NOT on any executable list) with a seat cwd.
    const genericDaemonRow = makeRow({
      pid: 70001,
      ppid: 1,
      rssBytes: 8 * GiB,
      ucomm: "custom-bg-daemon",
    });
    // Child of a shared host daemon (ppid > 1, parent is gvproxy ppid=1) inheriting the seat cwd.
    const gvproxyRow = makeRow({ pid: 66892, ppid: 1, ucomm: "gvproxy" });
    const gvproxyChildRow = makeRow({ pid: 66893, ppid: 66892, ucomm: "vm-helper" });
    // Child of an unknown detached daemon (ppid > 1) inheriting a live seat's cwd while outside its live pane tree.
    const detachedWorkerRow = makeRow({ pid: 70002, ppid: 70001, ucomm: "custom-worker" });
    // Positive control: non-reparented process (ppid > 1) when seat panePid is unavailable still attributes by seat_cwd.
    const fallbackParentRow = makeRow({ pid: 80000, ppid: 1, ucomm: "zsh" });
    const fallbackChildRow = makeRow({ pid: 80001, ppid: 80000, ucomm: "node" });
    // Positive control: known seat build/test orphan (ppid=1) still attributes by seat_cwd.
    const swiftOrphanRow = makeRow({ pid: 80002, ppid: 1, ucomm: "swift-build" });

    const allRows = [
      seatPaneRow, liveSeatChild, krunkitRow, genericDaemonRow,
      gvproxyRow, gvproxyChildRow, detachedWorkerRow, fallbackParentRow, fallbackChildRow, swiftOrphanRow,
    ];
    const seatCwd = "/work/dobby-backend/.workspaces/exec-cos";
    const fallbackSeatCwd = "/work/dobby-backend/.workspaces/build-impl";
    const ctx = {
      seats: [
        { rigId: dobbyRig, rigName: "dobby-backend", seat: "exec-cos@dobby-backend", cwd: seatCwd, panePid: 1000 },
        { rigId: dobbyRig, rigName: "dobby-backend", seat: "build-impl@dobby-backend", cwd: fallbackSeatCwd, panePid: null },
      ],
      worktrees: [],
      repoRoots: [{ rigId: dobbyRig, rigName: "dobby-backend", repoRoot: "/work/dobby-backend" }],
      cwdsByPid: new Map<number, string>([
        [66905, seatCwd],
        [70001, fallbackSeatCwd],
        [66892, seatCwd],
        [66893, fallbackSeatCwd],
        [70002, seatCwd],
        [80001, fallbackSeatCwd],
        [80002, seatCwd],
      ]),
      rowsByPid: new Map(allRows.map((r) => [r.pid, r])),
    };

    // Detached/reparented/shared daemons MUST NOT be attributed to seat or rig by cwd alone.
    expect(attributeProcessOwner(krunkitRow, ctx)).toEqual({ rigId: null, rigName: null, seat: null, basis: "unowned" });
    expect(attributeProcessOwner(genericDaemonRow, ctx)).toEqual({ rigId: null, rigName: null, seat: null, basis: "unowned" });
    expect(attributeProcessOwner(gvproxyRow, ctx)).toEqual({ rigId: null, rigName: null, seat: null, basis: "unowned" });
    expect(attributeProcessOwner(gvproxyChildRow, ctx)).toEqual({ rigId: null, rigName: null, seat: null, basis: "unowned" });
    expect(attributeProcessOwner(detachedWorkerRow, ctx)).toEqual({ rigId: null, rigName: null, seat: null, basis: "unowned" });

    // Controls: live seat child -> pane_lineage; build orphan -> seat_cwd; non-reparented child without panePid -> seat_cwd.
    expect(attributeProcessOwner(liveSeatChild, ctx)).toEqual({
      rigId: dobbyRig, rigName: "dobby-backend", seat: "exec-cos@dobby-backend", basis: "pane_lineage",
    });
    expect(attributeProcessOwner(swiftOrphanRow, ctx)).toEqual({
      rigId: dobbyRig, rigName: "dobby-backend", seat: "exec-cos@dobby-backend", basis: "seat_cwd",
    });
    expect(attributeProcessOwner(fallbackChildRow, ctx)).toEqual({
      rigId: dobbyRig, rigName: "dobby-backend", seat: "build-impl@dobby-backend", basis: "seat_cwd",
    });

    // End-to-end service sweep: swap_high caused by krunkit (ppid=1, seat cwd) + fseventsd routes ONLY to human@kernel.
    const started = psStartText(NOW_MS - 12 * 60 * 60_000);
    const filed: HostMemoryNotice[] = [];
    let alertState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const service = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.resolve([
          "PID PPID UID RSS UCOMM STARTED",
          `66905 1 501 23068672 krunkit ${started}`,
          `362 1 0 17616076 fseventsd ${started}`,
        ].join("\n"))),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map([[66905, "/opt/homebrew/bin/krunkit"]])),
      },
      memoryReader: { read: () => Promise.resolve({ ...HEALTHY_MEM, swapUsedPct: 86, freePct: 50, memoryPressureLevel: "warn" }) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({
        ok: true,
        cwds: [seatCwd],
        processes: [{ pid: 66905, cwd: seatCwd, ppid: 1, startedAt: started, command: "krunkit" }],
      }),
      ownerLookup: {
        snapshot: () => Promise.resolve({
          seats: [{ rigId: dobbyRig, rigName: "dobby-backend", seat: "exec-cos@dobby-backend", cwd: seatCwd, panePid: 1000 }],
          worktrees: [],
          repoRoots: [{ rigId: dobbyRig, rigName: "dobby-backend", repoRoot: "/work/dobby-backend" }],
        }),
        chiefOfStaff: () => ({ ok: true, session: "exec-cos@dobby-backend", basis: "agent_ref" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => alertState, write: (s) => { alertState = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(NOW_MS)) },
      monotonicClock: { nowMs: () => NOW_MS },
      log: vi.fn(),
    });
    const out = await service.runOnce("hourly");
    expect(out.ran).toBe(true);
    expect(filed.map((n) => n.destinationSession)).toEqual([HOST_MEMORY_WATCH_HUMAN]);
    expect(must(filed[0]).tags).toEqual(["host-memory-watch", "swap_high"]);
    expect(must(filed[0]).body).toContain("pid=66905 ppid=1 comm=krunkit");
    expect(must(filed[0]).body).toContain("owner=unowned");
    expect(must(filed[0]).body).not.toContain("exec-cos@dobby-backend");
  });

  it("enforces strict ppid===1 (O1: ppid 0 and ppid 2 are NOT orphans) + >10m boundary and >16 GiB (with metric)", () => {
    const orphanOld = makeRow({
      pid: 1001,
      ppid: 1,
      rssBytes: 4 * GiB,
      ucomm: "swiftpm-testing",
      executablePath: "/Applications/Xcode.app/.../swiftpm-testing-helper",
      startedAt: processStartInstant(NOW_MS - 10 * 60_000 - 1_000), // 10m01s before NOW_MS
    });
    const orphanExact10m = makeRow({
      pid: 1002,
      ppid: 1,
      rssBytes: 1 * GiB,
      ucomm: "swift-build",
      executablePath: "/usr/bin/swift-build",
      startedAt: processStartInstant(NOW_MS - 10 * 60_000), // exactly 10m00s -> NOT > 10 min
    });
    const ppidZeroRow = makeRow({
      pid: 1005,
      ppid: 0, // O1 pin: ppid === 0 is NOT an orphan
      rssBytes: 512 * 1024 * 1024,
      ucomm: "swift-build",
      executablePath: "/usr/bin/swift-build",
      startedAt: processStartInstant(NOW_MS - 2 * 60 * 60_000),
    });
    const ppidTwoRow = makeRow({
      pid: 1006,
      ppid: 2, // O1 pin: ppid === 2 (e.g. kthreadd / ordinary parent) is NOT an orphan
      rssBytes: 512 * 1024 * 1024,
      ucomm: "swift-test",
      executablePath: "/usr/bin/swift-test",
      startedAt: processStartInstant(NOW_MS - 2 * 60 * 60_000),
    });
    const subreaperChild = makeRow({
      pid: 1003,
      ppid: 42, // Q2: NOT ppid === 1, so NOT classified as rule (a) orphan
      rssBytes: 512 * 1024 * 1024,
      ucomm: "swift-test",
      executablePath: "/usr/bin/swift-test",
      startedAt: processStartInstant(NOW_MS - 2 * 60 * 60_000),
    });
    const runawayExact16 = makeRow({
      pid: 1004,
      ppid: 42,
      rssBytes: RUNAWAY_HELPER_MIN_BYTES, // exactly 16 GiB -> NOT > 16 GiB
      ucomm: "xctest",
      executablePath: "/usr/bin/xctest",
      startedAt: processStartInstant(NOW_MS - 60_000),
    });

    const rows = [orphanOld, orphanExact10m, ppidZeroRow, ppidTwoRow, subreaperChild, runawayExact16];
    const memoryHeldByPid: Map<number, ProcessMemoryHeldSample> = new Map([
      [1001, { memoryHeldBytes: 208 * GiB, metric: "phys_footprint", physFootprintBytes: 208 * GiB }],
    ]);

    const evaluated = evaluateHostMemoryProcesses({
      nowMs: NOW_MS,
      rows,
      memoryHeldByPid,
      attributionContext: {
        seats: [],
        worktrees: [],
        repoRoots: [],
        cwdsByPid: new Map(),
        rowsByPid: new Map(rows.map((r) => [r.pid, r])),
      },
    });

    expect(evaluated.orphans.map((o) => ({ pid: o.pid, exceedsTenMinutes: o.exceedsTenMinutes }))).toEqual([
      { pid: 1001, exceedsTenMinutes: true },
      { pid: 1002, exceedsTenMinutes: false },
    ]);
    expect(evaluated.runawayHelpers).toHaveLength(1);
    expect(evaluated.runawayHelpers[0]).toMatchObject({
      pid: 1001,
      matchedExecutable: "swiftpm-testing-helper",
      rssBytes: 4 * GiB,
      memoryHeldBytes: 208 * GiB,
      memoryHeldMetric: "phys_footprint",
      exceedsSixteenGiB: true,
    });
  });

  it("routes swap>80% and free<20% alerts to owning rig CoS + seat (fallback human@kernel), deduplicates, re-alerts on worsen/6h, and never leaks argv secrets", () => {
    const topProc = {
      pid: 9001,
      ppid: 1,
      uid: 501,
      ucomm: "swiftpm-testing-helper",
      executablePath: "/usr/bin/swiftpm-testing-helper",
      rssBytes: 10 * GiB,
      memoryHeldBytes: 158 * GiB,
      memoryHeldMetric: "phys_footprint" as const,
      startedAt: "Sun Dec  6 21:00:00 2026",
      ageMs: 3_600_000,
      owner: { rigId: rigA, rigName: "eztrack", seat: "build-impl2@eztrack", basis: "worktree_owner" as const },
    };

    const atBoundary = planHostMemoryAlerts({
      nowMs: NOW_MS,
      host: "stu",
      trigger: "hourly",
      memory: { ...HEALTHY_MEM, swapUsedPct: 80, freePct: 20 },
      processTableOk: true,
      processTableReason: null,
      top5Rss: [topProc],
      orphans: [],
      runawayHelpers: [],
      previousState: EMPTY_HOST_MEMORY_ALERT_STATE,
      chiefOfStaff: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
    });
    expect(atBoundary.alerts).toHaveLength(0);

    const breached = planHostMemoryAlerts({
      nowMs: NOW_MS,
      host: "stu",
      trigger: "hourly",
      memory: { ...HEALTHY_MEM, swapUsedPct: 82, freePct: 18 },
      processTableOk: true,
      processTableReason: null,
      top5Rss: [topProc],
      orphans: [],
      runawayHelpers: [],
      previousState: EMPTY_HOST_MEMORY_ALERT_STATE,
      chiefOfStaff: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
    });
    expect(breached.alerts.map((a) => a.kind)).toEqual(["swap_high", "free_low"]);
    // workspaces-alskr: one row per condition, to the owning rig coordinator only (the seat is named in the body).
    expect(must(breached.alerts[0]).recipients).toEqual(["exec-cos@eztrack"]);
    expect(must(breached.alerts[0]).body).toContain("158.00 GiB(phys_footprint)");

    // Steady pressure 1 hour later: deduplicated (no spam)
    const steady = planHostMemoryAlerts({
      nowMs: NOW_MS + 60 * 60_000,
      host: "stu",
      trigger: "hourly",
      memory: { ...HEALTHY_MEM, swapUsedPct: 84, freePct: 16 },
      processTableOk: true,
      processTableReason: null,
      top5Rss: [topProc],
      orphans: [],
      runawayHelpers: [],
      previousState: breached.nextState,
      chiefOfStaff: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
    });
    expect(steady.alerts).toHaveLength(0);

    // Worsened (+10% swap and -5% free): re-alerts
    const worsened = planHostMemoryAlerts({
      nowMs: NOW_MS + 2 * 60 * 60_000,
      host: "stu",
      trigger: "hourly",
      memory: { ...HEALTHY_MEM, swapUsedPct: 93, freePct: 12 },
      processTableOk: true,
      processTableReason: null,
      top5Rss: [topProc],
      orphans: [],
      runawayHelpers: [],
      previousState: steady.nextState,
      chiefOfStaff: () => ({ ok: true, session: "exec-cos@eztrack", basis: "agent_ref" }),
    });
    expect(worsened.alerts.map((a) => a.kind)).toEqual(["swap_high", "free_low"]);

    // Unowned top process falls back to human@kernel
    const unownedAlert = planHostMemoryAlerts({
      nowMs: NOW_MS,
      host: "stu",
      trigger: "load",
      memory: { ...HEALTHY_MEM, swapUsedPct: 91, freePct: 50, memoryPressureLevel: "warn" },
      processTableOk: true,
      processTableReason: null,
      top5Rss: [{ ...topProc, owner: { rigId: null, rigName: null, seat: null, basis: "unowned" } }],
      orphans: [],
      runawayHelpers: [],
      previousState: EMPTY_HOST_MEMORY_ALERT_STATE,
      chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
    });
    expect(must(unownedAlert.alerts[0]).recipients).toEqual([HOST_MEMORY_WATCH_HUMAN]);
  });
});

describe("HostMemoryWatchService lifecycle, fail-closed, single-flight, and log rotation", () => {
  it("fails closed when process table throws and alerts human@kernel without throwing", async () => {
    const filed: HostMemoryNotice[] = [];
    const logged: HostMemoryWatchReport[] = [];
    let state: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;

    const brokenTable: ProcessTable = {
        ...UNAVAILABLE_PROCESS_TABLE,
      listMemoryWatch: () => memoryWatchResult(() => Promise.reject(new ProcessTableTooLargeError("memory-watch", 256 * 1024 * 1024))),
      homeOf: () => Promise.resolve(undefined),
      codexEnvironmentOf: () => Promise.resolve(undefined),
      executablePathsOf: () => Promise.resolve(new Map()),
    };

    const service = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: brokenTable,
      memoryReader: { read: () => Promise.resolve(HEALTHY_MEM) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: (r) => { logged.push(r); return Promise.resolve(); } },
      alertLedger: { read: () => state, write: (s) => { state = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(NOW_MS)) },
      monotonicClock: { nowMs: () => NOW_MS },
      log: vi.fn(),
    });

    const out = await service.runOnce("load");
    expect(out.ran).toBe(true);
    if (!out.ran) return;
    expect(out.report.processTable.ok).toBe(false);
    expect(out.report.top5Rss).toEqual([]);
    expect(out.report.orphans).toEqual([]);
    expect(logged).toHaveLength(1);
    expect(filed).toHaveLength(1);
    expect(must(filed[0]).destinationSession).toBe(HOST_MEMORY_WATCH_HUMAN);
    expect(must(filed[0]).tags).toEqual(["host-memory-watch", "probe_unavailable"]);
  });

  it("never leaks argv secrets into watch.jsonl or alert body, skips overlapping runs, and cancels timers on stop()", async () => {
    const filed: HostMemoryNotice[] = [];
    const logged: HostMemoryWatchReport[] = [];
    let state: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    let releaseSnapshot!: () => void;
    const snapshotGate: Promise<string> = new Promise((resolve) => {
      releaseSnapshot = () => { resolve([
        "PID PPID UID RSS UCOMM STARTED",
        "777 1 501 2097152 swiftpm-testing Sun Dec  6 21:00:00 2026",
      ].join("\n")); };
    });

    const loadCancel = vi.fn();
    const intervalCancel = vi.fn();
    let deferCb: (() => void) | null = null;
    let intervalCb: (() => void) | null = null;

    const service = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => snapshotGate),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map([[777, "/usr/bin/swiftpm-testing-helper"]])),
      },
      memoryReader: { read: () => Promise.resolve({ ...HEALTHY_MEM, swapUsedPct: 95, freePct: 10 }) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: (r) => { logged.push(r); return Promise.resolve(); } },
      alertLedger: { read: () => state, write: (s) => { state = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: (fn): TimerHandle => { deferCb = fn; return { cancel: loadCancel }; },
      scheduleInterval: (fn): TimerHandle => { intervalCb = fn; return { cancel: intervalCancel }; },
      clock: { now: () => instantOf(new Date(NOW_MS)) },
      monotonicClock: { nowMs: () => NOW_MS },
      log: vi.fn(),
    });

    service.start();
    expect(deferCb).not.toBeNull();
    expect(intervalCb).not.toBeNull();

    const first = service.runOnce("load");
    const overlapping = await service.runOnce("hourly");
    expect(overlapping).toEqual({ ran: false, reason: "already_running" });

    releaseSnapshot();
    const firstRes = await first;
    expect(firstRes.ran).toBe(true);
    expect(JSON.stringify(logged)).not.toContain("SECRET_DO_NOT_LEAK");
    expect(JSON.stringify(filed)).not.toContain("SECRET_DO_NOT_LEAK");
    expect(filed.length).toBeGreaterThanOrEqual(2);

    service.stop();
    expect(loadCancel).toHaveBeenCalledTimes(1);
    expect(intervalCancel).toHaveBeenCalledTimes(1);
    expect(await service.runOnce("hourly")).toEqual({ ran: false, reason: "stopped" });
  });

  it("F2 + D4: saves alert state per condition across sweeps (one coordinator row; steady second sweep deduplicates)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "goc1-dedup-"));
    try {
      const rigA = mintRigId("rig_eztrack");
      const filed: HostMemoryNotice[] = [];
      let nowMs = NOW_MS;
      const started = psStartText(NOW_MS - 20 * 60_000);
      const ledger = fileHostMemoryAlertLedger(home);

      const service = new HostMemoryWatchService({
        hostname: "stu",
        platform: "darwin",
        processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
          listMemoryWatch: () => memoryWatchResult(() => Promise.resolve([
            "PID PPID UID RSS UCOMM STARTED",
            `901 1 501 2097152 swiftpm-testing ${started}`,
          ].join("\n"))),
          homeOf: () => Promise.resolve(undefined),
          codexEnvironmentOf: () => Promise.resolve(undefined),
          executablePathsOf: () => Promise.resolve(new Map([[901, "/usr/bin/swiftpm-testing-helper"]])),
        },
        memoryReader: { read: () => Promise.resolve({ ...HEALTHY_MEM, swapUsedPct: 85, freePct: 50, memoryPressureLevel: "warn" }) },
        memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
        processCwds: () => Promise.resolve({
          ok: true,
          cwds: ["/work/eztrack/.workspaces/build-impl2"],
          processes: [{ pid: 901, cwd: "/work/eztrack/.workspaces/build-impl2", ppid: 1, startedAt: started, command: "swiftpm-testing" }],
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
        alertLedger: ledger,
        alertSink: {
          file: (n) => {
            filed.push(n);
            return Promise.resolve();
          },
        },
        defer: () => ({ cancel: vi.fn() }),
        scheduleInterval: () => ({ cancel: vi.fn() }),
        clock: { now: () => instantOf(new Date(nowMs)) },
      monotonicClock: { nowMs: () => nowMs },
        log: vi.fn(),
      });

      // Sweep 1: the rig coordinator alone gets the swap_high row (workspaces-alskr), and swapHigh state is persisted.
      const s1 = await service.runOnce("hourly");
      expect(s1.ran).toBe(true);
      expect(filed.map((n) => n.destinationSession)).toEqual(["exec-cos@eztrack"]);
      expect(ledger.read().swapHigh.active).toBe(true);

      // Sweep 2 (1h later, steady 85% swap): D4 + F2 dedup suppresses re-alert to CoS.
      nowMs += 60 * 60_000;
      const s2 = await service.runOnce("hourly");
      expect(s2.ran).toBe(true);
      expect(filed).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("S2 + S4: advances free_low across sweeps after delivery, and retries on next sweep when EVERY recipient fails", async () => {
    // S2: free_low two-sweep dedup (sweep 1 delivers + advances freeLow; sweep 2 1h later suppresses repeat)
    const freeFiled: HostMemoryNotice[] = [];
    let freeState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    let nowMs = NOW_MS;
    const lowFreeMem: HostMemoryObservation = { ...HEALTHY_MEM, freePct: 12, memoryPressureFreePct: 12 };
    const freeService = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(`PID PPID UID RSS UCOMM STARTED\n10 1 501 1024 sleep ${psStartText(NOW_MS - 60_000)}\n`)),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map()),
      },
      memoryReader: { read: () => Promise.resolve(lowFreeMem) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => freeState, write: (s) => { freeState = s; } },
      alertSink: { file: (n) => { freeFiled.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(nowMs)) },
      monotonicClock: { nowMs: () => nowMs },
      log: vi.fn(),
    });
    await freeService.runOnce("hourly");
    expect(freeFiled).toHaveLength(1);
    expect(must(freeFiled[0]).tags).toEqual(["host-memory-watch", "free_low"]);
    expect(freeState.freeLow.active).toBe(true);
    nowMs += 60 * 60_000;
    await freeService.runOnce("hourly");
    expect(freeFiled).toHaveLength(1);

    // S4: all recipients refused on sweep 1 -> swapHigh state does NOT advance -> sweep 2 retries and delivers
    const retryFiled: HostMemoryNotice[] = [];
    let retryState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    let rejectAll = true;
    const highSwapMem: HostMemoryObservation = { ...HEALTHY_MEM, swapUsedPct: 86, swapUsedBytes: 5.16 * GiB, memoryPressureLevel: "warn" };
    const retryService = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(`PID PPID UID RSS UCOMM STARTED\n10 1 501 1024 sleep ${psStartText(NOW_MS - 60_000)}\n`)),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map()),
      },
      memoryReader: { read: () => Promise.resolve(highSwapMem) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => retryState, write: (s) => { retryState = s; } },
      alertSink: {
        file: (n) => {
          if (rejectAll) return Promise.reject(new Error("queue unavailable"));
          retryFiled.push(n);
          return Promise.resolve();
        },
      },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(nowMs)) },
      monotonicClock: { nowMs: () => nowMs },
      log: vi.fn(),
    });

    await retryService.runOnce("hourly");
    expect(retryFiled).toHaveLength(0);
    expect(retryState.swapHigh.active).toBe(false);

    rejectAll = false;
    nowMs += 60 * 60_000;
    await retryService.runOnce("hourly");
    expect(retryFiled).toHaveLength(1);
    expect(must(retryFiled[0]).tags).toEqual(["host-memory-watch", "swap_high"]);
    expect(retryState.swapHigh.active).toBe(true);
  });

  it("D3 + L3: deduplicates repeated probe_unavailable across sweeps AND a failing watchLog.append never stops the watch", async () => {
    const filed: HostMemoryNotice[] = [];
    const logs: string[] = [];
    let state: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    let nowMs = NOW_MS;

    const service = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.reject(new ProcessTableUnavailableError("test", new Error("ps down")))),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map()),
      },
      memoryReader: { read: () => Promise.resolve(HEALTHY_MEM) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.reject(new Error("ENOSPC disk full")) },
      alertLedger: { read: () => state, write: (s) => { state = s; } },
      alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(nowMs)) },
      monotonicClock: { nowMs: () => nowMs },
      log: (line) => { logs.push(line); },
    });

    // Sweep 1: log throws, yet runOnce still completes (ran: true), files probe_unavailable, and logs non-fatal.
    const r1 = await service.runOnce("load");
    expect(r1.ran).toBe(true);
    expect(filed).toHaveLength(1);
    expect(must(filed[0]).tags).toEqual(["host-memory-watch", "probe_unavailable"]);
    expect(logs.some((l) => l.includes("non-fatal") && l.includes("ENOSPC"))).toBe(true);

    // Sweep 2 (1h later, same error): watch still runs and D3 deduplicates probe_unavailable.
    nowMs += 60 * 60_000;
    const r2 = await service.runOnce("hourly");
    expect(r2.ran).toBe(true);
    expect(filed).toHaveLength(1);
  });

  it("L2: shifts rotated backups (.1 -> .2 -> .3) within maxBackups cap and persists/recovers alert-state.json", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "goc1-log-"));
    try {
      const log = fileHostMemoryWatchLog(home, { maxBytes: 250, maxBackups: 3 });
      const sampleReport: HostMemoryWatchReport = {
        ts: new Date(NOW_MS).toISOString(),
        host: "stu",
        platform: "darwin",
        trigger: "hourly",
        durationMs: 12,
        memory: HEALTHY_MEM,
        processTable: { ok: true, totalRows: 5, cwdReadOk: true, cwdReadReason: null },
        top5Rss: [],
        orphans: [],
        runawayHelpers: [],
        alertsSent: [],
      };
      // 5 appends at >250 B each force 4 rotations across maxBackups=3 (.1, .2, .3; never .4).
      await log.append({ ...sampleReport, durationMs: 1 });
      await log.append({ ...sampleReport, durationMs: 2 });
      await log.append({ ...sampleReport, durationMs: 3 });
      await log.append({ ...sampleReport, durationMs: 4 });
      await log.append({ ...sampleReport, durationMs: 5 });

      const activePath = path.join(home, HOST_MEMORY_WATCH_DIR, HOST_MEMORY_WATCH_LOG_FILE);
      expect(JSON.parse(readFileSync(activePath, "utf8").trim()) as { durationMs: number }).toMatchObject({ durationMs: 5 });
      expect(JSON.parse(readFileSync(`${activePath}.1`, "utf8").trim()) as { durationMs: number }).toMatchObject({ durationMs: 4 });
      expect(JSON.parse(readFileSync(`${activePath}.2`, "utf8").trim()) as { durationMs: number }).toMatchObject({ durationMs: 3 });
      expect(JSON.parse(readFileSync(`${activePath}.3`, "utf8").trim()) as { durationMs: number }).toMatchObject({ durationMs: 2 });
      expect(existsSync(`${activePath}.4`)).toBe(false);
      expect(DEFAULT_LOG_MAX_BACKUPS).toBe(5);

      const ledger = fileHostMemoryAlertLedger(home);
      expect(ledger.read()).toEqual(EMPTY_HOST_MEMORY_ALERT_STATE);
      const written: HostMemoryAlertState = {
        swapHigh: { active: true, lastAlertAtMs: NOW_MS, lastReportedPct: 88 },
        freeLow: { active: false, lastAlertAtMs: null },
        probeUnavailable: { active: false, lastAlertAtMs: null },
      };
      ledger.write(written);
      expect(ledger.read()).toEqual(written);

      // Corrupt file recovers safely to EMPTY_HOST_MEMORY_ALERT_STATE
      writeFileSync(path.join(home, HOST_MEMORY_WATCH_DIR, HOST_MEMORY_ALERT_STATE_FILE), "{not json", "utf8");
      expect(ledger.read()).toEqual(EMPTY_HOST_MEMORY_ALERT_STATE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // workspaces-x7u4 item (2): watch dir (0700), watch.jsonl (0600), rotated backups (0600), and alert-state.json (0600)
  // stay owner-only regardless of umask, tighten pre-existing loose files/dirs, and refuse symlinks (O_NOFOLLOW).
  it.each([
    ["002", 0o002],
    ["000", 0o000],
    ["022", 0o022],
    ["077", 0o077],
  ])("x7u4: writes watch dir 0700 and watch.jsonl + alert-state.json 0600 under umask %s, tightening pre-existing 0775/0664", async (_label, mask) => {
    const home = mkdtempSync(path.join(tmpdir(), "x7u4-mode-"));
    const previousUmask = process.umask(mask);
    try {
      const watchDir = path.join(home, HOST_MEMORY_WATCH_DIR);
      const logPath = path.join(watchDir, HOST_MEMORY_WATCH_LOG_FILE);
      const alertPath = path.join(watchDir, HOST_MEMORY_ALERT_STATE_FILE);

      const sampleReport: HostMemoryWatchReport = {
        ts: new Date(NOW_MS).toISOString(),
        host: "stu",
        platform: "darwin",
        trigger: "hourly",
        durationMs: 10,
        memory: HEALTHY_MEM,
        processTable: { ok: true, totalRows: 5, cwdReadOk: true, cwdReadReason: null },
        top5Rss: [],
        orphans: [],
        runawayHelpers: [],
        alertsSent: [],
      };
      const alertState: HostMemoryAlertState = {
        swapHigh: { active: true, lastAlertAtMs: NOW_MS, lastReportedPct: 93.8 },
        freeLow: { active: false, lastAlertAtMs: null },
        probeUnavailable: { active: false, lastAlertAtMs: null },
      };

      const log = fileHostMemoryWatchLog(home, { maxBytes: 250, maxBackups: 2 });
      const ledger = fileHostMemoryAlertLedger(home);

      await log.append(sampleReport);
      ledger.write(alertState);

      expect(statSync(watchDir).mode & 0o777).toBe(0o700);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
      expect(statSync(alertPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(watchDir).sort()).toEqual([HOST_MEMORY_ALERT_STATE_FILE, HOST_MEMORY_WATCH_LOG_FILE]);

      // Simulate pre-existing loose directory/files written before x7u4 (0775 dir, 0664 files).
      chmodSync(watchDir, 0o775);
      chmodSync(logPath, 0o664);
      chmodSync(alertPath, 0o664);
      expect(statSync(watchDir).mode & 0o777).toBe(0o775);
      expect(statSync(logPath).mode & 0o777).toBe(0o664);
      expect(statSync(alertPath).mode & 0o777).toBe(0o664);

      // Next append rotates loose logPath -> .1 (tightened to 0600) and creates fresh 0600 logPath;
      // next ledger write atomically replaces loose alert-state.json with 0600.
      await log.append({ ...sampleReport, durationMs: 20 });
      ledger.write({ ...alertState, freeLow: { active: true, lastAlertAtMs: NOW_MS, lastReportedPct: 12 } });

      expect(statSync(watchDir).mode & 0o777).toBe(0o700);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
      expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);
      expect(statSync(alertPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(watchDir).sort()).toEqual([
        HOST_MEMORY_ALERT_STATE_FILE,
        HOST_MEMORY_WATCH_LOG_FILE,
        `${HOST_MEMORY_WATCH_LOG_FILE}.1`,
      ]);
    } finally {
      process.umask(previousUmask);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("x7u4: refuses to append to watch.jsonl when watch.jsonl is a symlink (O_NOFOLLOW)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "x7u4-symlink-"));
    try {
      const watchDir = path.join(home, HOST_MEMORY_WATCH_DIR);
      const decoy = path.join(home, "decoy.txt");
      const logPath = path.join(watchDir, HOST_MEMORY_WATCH_LOG_FILE);
      mkdirSync(watchDir, { recursive: true, mode: 0o700 });
      writeFileSync(decoy, "untouched\n", "utf8");
      symlinkSync(decoy, logPath);

      const log = fileHostMemoryWatchLog(home, { maxBytes: 1, maxBackups: 2 });
      const sampleReport: HostMemoryWatchReport = {
        ts: new Date(NOW_MS).toISOString(),
        host: "stu",
        platform: "darwin",
        trigger: "hourly",
        durationMs: 1,
        memory: HEALTHY_MEM,
        processTable: { ok: true, totalRows: 1, cwdReadOk: true, cwdReadReason: null },
        top5Rss: [],
        orphans: [],
        runawayHelpers: [],
        alertsSent: [],
      };
      await expect(log.append(sampleReport)).rejects.toThrow(/refused to follow symlink/);
      await expect(fileHostMemoryWatchLog(home, { maxBytes: 1024 * 1024 }).append(sampleReport)).rejects.toThrow(/refused to follow symlink/);
      expect(readFileSync(decoy, "utf8")).toBe("untouched\n");
      expect(existsSync(`${logPath}.1`)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("x7u4-F1 (P5): full sweep on date-ending argv snapshot fails closed, suspends kills, and never writes SECRETTEXT to watch.jsonl", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "x7u4-p5-"));
    try {
      let alertState = EMPTY_HOST_MEMORY_ALERT_STATE;
      const filed: HostMemoryNotice[] = [];
      const signaled: string[] = [];
      const rawPs = [
        "PID PPID UID RSS UCOMM STARTED",
        "100 1 501 4194304 cron  Sun Dec  6 21:00:00 2026 /usr/sbin/cron --token=SECRETTEXT --at Sun Dec  6 21:00:00 2026",
        "200 1 501 2048 Google Chrome Helper Sun Dec  6 21:05:00 2026",
      ].join("\n");
      const service = new HostMemoryWatchService({
        hostname: "stu",
        platform: "darwin",
        processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
          listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(rawPs)),
          homeOf: () => Promise.resolve(undefined),
          codexEnvironmentOf: () => Promise.resolve(undefined),
          executablePathsOf: () => Promise.resolve(new Map()),
        },
        memoryReader: { read: () => Promise.resolve(HEALTHY_MEM) },
        memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
        processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
        ownerLookup: {
          snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
          chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
        },
        watchLog: fileHostMemoryWatchLog(home),
        alertLedger: { read: () => alertState, write: (s) => { alertState = s; } },
        alertSink: { file: (n) => { filed.push(n); return Promise.resolve(); } },
        defer: () => ({ cancel: vi.fn() }),
        scheduleInterval: () => ({ cancel: vi.fn() }),
        clock: { now: () => instantOf(new Date(NOW_MS)) },
      monotonicClock: { nowMs: () => NOW_MS },
        log: vi.fn(),
        signaler: {
          reverifyAndSignal: (t, sig) => {
            signaled.push(`${String(t.pid)}:${sig}`);
            return Promise.resolve({ pid: t.pid, signal: sig, result: "signaled" });
          },
          isStillSameProcess: () => Promise.resolve("exited"),
        },
        killEnabled: true,
        currentUid: 501,
        daemonPid: 99999,
      });

      const out = await service.runOnce("load");
      expect(out.ran).toBe(true);
      if (out.ran) {
        expect(out.report.processTable).toEqual({ ok: false, totalRows: 0, reason: "malformed_row_at_line_2" });
        expect(out.report.top5Rss).toEqual([]);
        expect(out.report.kills).toEqual([]);
      }
      expect(signaled).toEqual([]);
      const logContent = readFileSync(path.join(home, HOST_MEMORY_WATCH_DIR, HOST_MEMORY_WATCH_LOG_FILE), "utf8");
      expect(logContent).not.toContain("SECRETTEXT");
      expect(JSON.stringify(filed)).not.toContain("SECRETTEXT");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("x7u4-nit1: tightens pre-existing loose rotated backups (.1-.2) to 0600 on append even without triggering rotation", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "x7u4-nit1-"));
    try {
      const watchDir = path.join(home, HOST_MEMORY_WATCH_DIR);
      const logPath = path.join(watchDir, HOST_MEMORY_WATCH_LOG_FILE);
      const sampleReport: HostMemoryWatchReport = {
        ts: new Date(NOW_MS).toISOString(),
        host: "stu",
        platform: "darwin",
        trigger: "hourly",
        durationMs: 1,
        memory: HEALTHY_MEM,
        processTable: { ok: true, totalRows: 1, cwdReadOk: true, cwdReadReason: null },
        top5Rss: [],
        orphans: [],
        runawayHelpers: [],
        alertsSent: [],
      };
      mkdirSync(watchDir, { recursive: true, mode: 0o700 });
      writeFileSync(`${logPath}.1`, '{"ts":"old1"}\n', "utf8");
      writeFileSync(`${logPath}.2`, '{"ts":"old2"}\n', "utf8");
      chmodSync(`${logPath}.1`, 0o644);
      chmodSync(`${logPath}.2`, 0o644);
      const log = fileHostMemoryWatchLog(home, { maxBytes: 1024 * 1024, maxBackups: 3 });
      await log.append(sampleReport);
      expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);
      expect(statSync(`${logPath}.2`).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("x7u4-nit2: refuses symlinked watch directory on log append and alert write without writing or chmodding target", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "x7u4-nit2-"));
    try {
      const targetDir = path.join(home, "real-target");
      mkdirSync(targetDir, { mode: 0o755 });
      chmodSync(targetDir, 0o755);
      symlinkSync(targetDir, path.join(home, HOST_MEMORY_WATCH_DIR));
      const sampleReport: HostMemoryWatchReport = {
        ts: new Date(NOW_MS).toISOString(),
        host: "stu",
        platform: "darwin",
        trigger: "hourly",
        durationMs: 1,
        memory: HEALTHY_MEM,
        processTable: { ok: true, totalRows: 1, cwdReadOk: true, cwdReadReason: null },
        top5Rss: [],
        orphans: [],
        runawayHelpers: [],
        alertsSent: [],
      };
      await expect(fileHostMemoryWatchLog(home).append(sampleReport)).rejects.toThrow(/symlink/i);
      expect(() => { fileHostMemoryAlertLedger(home).write(EMPTY_HOST_MEMORY_ALERT_STATE); }).toThrow(/symlink/i);
      expect(statSync(targetDir).mode & 0o777).toBe(0o755);
      expect(readdirSync(targetDir)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("x7u4-nit3: refuses to follow symlinked alert-state.json on read (returns EMPTY_HOST_MEMORY_ALERT_STATE)", () => {
    const home = mkdtempSync(path.join(tmpdir(), "x7u4-nit3-"));
    try {
      const watchDir = path.join(home, HOST_MEMORY_WATCH_DIR);
      const alertPath = path.join(watchDir, HOST_MEMORY_ALERT_STATE_FILE);
      mkdirSync(watchDir, { recursive: true, mode: 0o700 });
      const decoyAlert = path.join(home, "decoy-alert.json");
      writeFileSync(
        decoyAlert,
        JSON.stringify({
          swapHigh: { active: true, lastAlertAtMs: 12345, lastReportedPct: 99 },
          freeLow: { active: false, lastAlertAtMs: null },
          probeUnavailable: { active: false, lastAlertAtMs: null },
        }),
        "utf8",
      );
      symlinkSync(decoyAlert, alertPath);
      expect(fileHostMemoryAlertLedger(home).read()).toEqual(EMPTY_HOST_MEMORY_ALERT_STATE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("9gts-F7: refuses to follow symlinked watch directory on alert-state.json read (returns EMPTY_HOST_MEMORY_ALERT_STATE)", () => {
    const home = mkdtempSync(path.join(tmpdir(), "9gts-f7-"));
    try {
      const targetDir = path.join(home, "real-watch-dir");
      mkdirSync(targetDir, { mode: 0o700 });
      writeFileSync(
        path.join(targetDir, HOST_MEMORY_ALERT_STATE_FILE),
        JSON.stringify({
          swapHigh: { active: true, lastAlertAtMs: 54321, lastReportedPct: 97 },
          freeLow: { active: false, lastAlertAtMs: null },
          probeUnavailable: { active: false, lastAlertAtMs: null },
        }),
        "utf8",
      );
      symlinkSync(targetDir, path.join(home, HOST_MEMORY_WATCH_DIR));
      expect(fileHostMemoryAlertLedger(home).read()).toEqual(EMPTY_HOST_MEMORY_ALERT_STATE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("9gts-0664: alert-state.json write replaces a pre-existing 0664 file with 0600 even under umask 0002", () => {
    const home = mkdtempSync(path.join(tmpdir(), "9gts-0664-"));
    const prevUmask = process.umask(0o002);
    try {
      const watchDir = path.join(home, HOST_MEMORY_WATCH_DIR);
      const alertPath = path.join(watchDir, HOST_MEMORY_ALERT_STATE_FILE);
      mkdirSync(watchDir, { recursive: true, mode: 0o755 });
      chmodSync(watchDir, 0o755);
      writeFileSync(alertPath, "{}\n", "utf8");
      chmodSync(alertPath, 0o664);
      expect(statSync(alertPath).mode & 0o777).toBe(0o664);

      const ledger = fileHostMemoryAlertLedger(home);
      const nextState: HostMemoryAlertState = {
        swapHigh: { active: true, lastAlertAtMs: NOW_MS, lastReportedPct: 91 },
        freeLow: { active: false, lastAlertAtMs: null },
        probeUnavailable: { active: false, lastAlertAtMs: null },
      };
      ledger.write(nextState);
      expect(statSync(watchDir).mode & 0o777).toBe(0o700);
      expect(statSync(alertPath).mode & 0o777).toBe(0o600);
      expect(ledger.read()).toEqual(nextState);
    } finally {
      process.umask(prevUmask);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("defaults to UNAVAILABLE_PROCESS_TABLE when no processTable is passed (fails closed)", async () => {
    const service = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      memoryReader: { read: () => Promise.resolve(HEALTHY_MEM) },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => EMPTY_HOST_MEMORY_ALERT_STATE, write: vi.fn() },
      alertSink: { file: () => Promise.resolve() },
      defer: () => ({ cancel: vi.fn() }),
      scheduleInterval: () => ({ cancel: vi.fn() }),
      clock: { now: () => instantOf(new Date(NOW_MS)) },
      monotonicClock: { nowMs: () => NOW_MS },
      log: vi.fn(),
    });
    const out = await service.runOnce("load");
    expect(out.ran).toBe(true);
    if (!out.ran) return;
    expect(out.report.processTable.ok).toBe(false);
    expect(new ProcessTableUnavailableError("test", "x").code).toBe("PROCESS_TABLE_UNAVAILABLE");
  });
});

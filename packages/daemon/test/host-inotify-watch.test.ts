// workspaces-rpg53: the host inotify watch check (domain, /proc reader, alert ledger, service). Fakes and temp trees only.
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileHostInotifyAlertLedger, HOST_INOTIFY_ALERT_STATE_FILE, HOST_MEMORY_WATCH_DIR } from "../src/adapters/file-host-memory-watch-log.js";
import { countInotifyWatchLines, createNodeInotifyWatchReader } from "../src/adapters/node-inotify-watch-reader.js";
import {
  EMPTY_INOTIFY_ALERT_STATE,
  INOTIFY_REMINDER_INTERVAL_MS,
  evaluateInotifyWatch,
  heldInotifyLevel,
  inotifyWatchLevel,
  planInotifyAlert,
  type InotifyAlertState,
  type InotifyWatchObservation,
  type InotifyWatchReport,
} from "../src/domain/host-inotify-watch.js";
import { HostInotifyWatchService, type HostInotifyWatchPorts } from "../src/domain/host-inotify-watch-service.js";
import { instantOf } from "../src/domain/time-values.js";
import type { AttributionContext, HostMemoryNotice, ProcessMemoryRow } from "../src/domain/host-memory-watch.js";
import { rigId } from "../src/domain/rig-id.js";
import { processStartInstantOfText } from "./helpers/process-start-instant.js";

const dirs: string[] = [];
/** This process's uid (process.getuid, not the OS account record: the hc-test-isolation census keeps account reads in trusted-scaffold.ts). */
const OWN_UID = typeof process.getuid === "function" ? process.getuid() : -1;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function temp(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const RIG = rigId("rig-1");
const EMPTY_CTX: AttributionContext = { seats: [], worktrees: [], repoRoots: [], cwdsByPid: new Map(), rowsByPid: new Map() };
const row = (pid: number, ucomm: string, ppid = 1): ProcessMemoryRow => ({ pid, ppid, uid: 1000, rssBytes: 0, ucomm, startedAt: processStartInstantOfText("Wed Dec 16 06:00:00 2026") });
/** A seat's tsserver as it runs: tsserver (7) <- typescript-language-server (6) <- claude (5), the seat's pane pid. */
const SEAT_TREE: AttributionContext = {
  seats: [{ rigId: rigId("rig-1"), rigName: "openrig", seat: "verify-sec@openrig", cwd: "/w/.workspaces/verify-sec", panePid: 5 }],
  worktrees: [], repoRoots: [], cwdsByPid: new Map(),
  rowsByPid: new Map([[7, row(7, "node", 6)], [6, row(6, "node", 5)], [5, row(5, "claude", 4)]]),
};
const ok = (max: number, holders: [number, number][]): Extract<InotifyWatchObservation, { kind: "ok" }> =>
  ({ kind: "ok", maxUserWatches: max, holders: holders.map(([pid, watches]) => ({ pid, watches })), unreadableProcesses: 0 });
const report = (used: number, max = 1000): InotifyWatchReport => evaluateInotifyWatch(ok(max, [[10, used]]), EMPTY_CTX);
const noCos = (): { ok: false; reason: string } => ({ ok: false, reason: "no CoS" });

describe("inotifyWatchLevel", () => {
  it("is ok below 70%, warn from 70%, critical from 85%, and critical for a limit that is not positive", () => {
    expect([inotifyWatchLevel(699, 1000), inotifyWatchLevel(700, 1000), inotifyWatchLevel(849, 1000), inotifyWatchLevel(850, 1000), inotifyWatchLevel(1, 0)])
      .toEqual(["ok", "warn", "warn", "critical", "critical"]);
  });
});

describe("heldInotifyLevel (review F1: hysteresis)", () => {
  it("enters at 70% / 85% and leaves only below 65% / 80%", () => {
    expect([
      heldInotifyLevel(699, 1000, "ok"), heldInotifyLevel(700, 1000, "ok"),
      heldInotifyLevel(699, 1000, "warn"), heldInotifyLevel(650, 1000, "warn"), heldInotifyLevel(649, 1000, "warn"),
      heldInotifyLevel(849, 1000, "critical"), heldInotifyLevel(800, 1000, "critical"), heldInotifyLevel(799, 1000, "critical"),
      heldInotifyLevel(649, 1000, "critical"), heldInotifyLevel(1, 0, "ok"),
    ]).toEqual(["ok", "warn", "warn", "warn", "ok", "critical", "critical", "warn", "ok", "critical"]);
  });
});

describe("evaluateInotifyWatch", () => {
  it("sums every holder, ranks the top five by watches and attributes each through its pane lineage", () => {
    const r = evaluateInotifyWatch(ok(1000, [[1, 10], [2, 20], [3, 30], [4, 40], [11, 50], [12, 60], [7, 700], [8, 0]]), SEAT_TREE);
    expect(r.used).toBe(910);
    expect(r.level).toBe("critical");
    expect(r.pct).toBe(91);
    expect(r.topHolders.map((h) => h.pid)).toEqual([7, 12, 11, 4, 3]);
    expect(r.topHolders[0]).toEqual({ pid: 7, watches: 700, executable: "node", owner: { rigId: RIG, rigName: "openrig", seat: "verify-sec@openrig", basis: "pane_lineage" } });
    expect(r.topHolders[1]?.owner.basis).toBe("unowned");
  });
});

describe("planInotifyAlert", () => {
  const plan = (r: InotifyWatchReport, previous: InotifyAlertState, nowMs = 1_000_000) =>
    planInotifyAlert({ report: r, previous, nowMs, host: "sparky", chiefOfStaff: noCos });

  it("alerts on a rise to warn and to critical, and records the level and time", () => {
    const warn = plan(report(700), EMPTY_INOTIFY_ALERT_STATE);
    expect(warn.alert?.kind).toBe("inotify_watches_warn");
    expect(warn.next).toEqual({ level: "warn", lastAlertAtMs: 1_000_000 });
    const critical = plan(report(900), warn.next, 1_000_001);
    expect(critical.alert?.kind).toBe("inotify_watches_critical");
    expect(critical.alert?.summary).toBe("sparky: inotify watches at 90% of the user limit (900 of 1000; critical at 85%)");
  });

  it("stays quiet while a level stands, and reminds once the reminder interval has passed", () => {
    const standing: InotifyAlertState = { level: "warn", lastAlertAtMs: 1_000_000 };
    expect(plan(report(750), standing, 1_000_000 + INOTIFY_REMINDER_INTERVAL_MS - 1)).toEqual({ alert: null, next: standing });
    expect(plan(report(750), standing, 1_000_000 + INOTIFY_REMINDER_INTERVAL_MS).alert?.kind).toBe("inotify_watches_warn");
  });

  it("follows a fall from critical to warn down without a notice, so the warn reminder runs from the last alert", () => {
    const fell = plan(report(750), { level: "critical", lastAlertAtMs: 1_000_000 }, 1_000_500);
    expect(fell).toEqual({ alert: null, next: { level: "warn", lastAlertAtMs: 1_000_000 } });
    expect(plan(report(750), fell.next, 1_000_000 + INOTIFY_REMINDER_INTERVAL_MS).alert?.kind).toBe("inotify_watches_warn");
  });

  it("resets the ledger on recovery to ok, without a notice", () => {
    expect(plan(report(100), { level: "critical", lastAlertAtMs: 5 })).toEqual({ alert: null, next: EMPTY_INOTIFY_ALERT_STATE });
  });

  it("routes one row to the holding rig's Chief of Staff (the seat is named in the body), and to human@kernel when no holder is attributed", () => {
    const attributed = planInotifyAlert({
      report: evaluateInotifyWatch(ok(1000, [[7, 900]]), SEAT_TREE), previous: EMPTY_INOTIFY_ALERT_STATE, nowMs: 1, host: "sparky",
      chiefOfStaff: () => ({ ok: true, session: "exec-cos@openrig", basis: "declared" }),
    });
    // workspaces-g7bo1: one row per condition, to the rig coordinator only.
    expect(attributed.alert?.recipients).toEqual(["exec-cos@openrig"]);
    expect(attributed.alert?.body).toContain("pid 7 node: 900 watches; seat verify-sec@openrig (pane_lineage)");
    expect(plan(report(900), EMPTY_INOTIFY_ALERT_STATE).alert?.recipients).toEqual(["human@kernel"]);
  });
});

describe("createNodeInotifyWatchReader (fake /proc)", () => {
  function fakeProc(max: string | null): string {
    const root = temp("rpg53-proc-");
    if (max !== null) {
      mkdirSync(path.join(root, "sys", "fs", "inotify"), { recursive: true });
      writeFileSync(path.join(root, "sys", "fs", "inotify", "max_user_watches"), `${max}\n`);
    }
    return root;
  }
  function proc(root: string, pid: number, fds: Record<string, { target: string; info?: string }>): void {
    mkdirSync(path.join(root, String(pid), "fd"), { recursive: true });
    mkdirSync(path.join(root, String(pid), "fdinfo"), { recursive: true });
    for (const [fd, { target, info }] of Object.entries(fds)) {
      symlinkSync(target, path.join(root, String(pid), "fd", fd));
      if (info !== undefined) writeFileSync(path.join(root, String(pid), "fdinfo", fd), info);
    }
  }
  const watchLines = (n: number): string => `pos:\t0\nflags:\t00\n${Array.from({ length: n }, (_, i) => `inotify wd:${String(i + 1)} ino:1a sdev:803 mask:fc6 ignored_mask:0\n`).join("")}`;

  it("sums the inotify watches of each process of the user, ignoring other descriptors", async () => {
    const root = fakeProc("524288");
    proc(root, 100, { "3": { target: "anon_inode:inotify", info: watchLines(3) }, "4": { target: "anon_inode:inotify", info: watchLines(2) }, "5": { target: "pipe:[1]", info: watchLines(9) } });
    proc(root, 200, { "3": { target: "socket:[2]" } });
    const obs = await createNodeInotifyWatchReader({ platform: "linux", procRoot: root, uid: OWN_UID }).read();
    expect(obs).toEqual({ kind: "ok", maxUserWatches: 524288, holders: [{ pid: 100, watches: 5 }], unreadableProcesses: 0 });
  });

  it("skips processes of another uid", async () => {
    const root = fakeProc("100");
    proc(root, 100, { "3": { target: "anon_inode:inotify", info: watchLines(3) } });
    expect(await createNodeInotifyWatchReader({ platform: "linux", procRoot: root, uid: OWN_UID + 1 }).read())
      .toEqual({ kind: "ok", maxUserWatches: 100, holders: [], unreadableProcesses: 0 });
  });

  it("is an error, never a zero, when the limit is unreadable or not a positive integer, and unsupported off Linux", async () => {
    const unreadable = await createNodeInotifyWatchReader({ platform: "linux", procRoot: fakeProc(null), uid: 1 }).read();
    expect(unreadable.kind).toBe("error");
    if (unreadable.kind !== "error") throw new Error("not reached: asserted above");
    expect(unreadable.reason).toMatch(/^could not read max_user_watches/);
    expect(await createNodeInotifyWatchReader({ platform: "linux", procRoot: fakeProc("0"), uid: 1 }).read()).toEqual({ kind: "error", reason: "max_user_watches is not a positive integer (0)" });
    expect(await createNodeInotifyWatchReader({ platform: "darwin" }).read()).toEqual({ kind: "unsupported", platform: "darwin" });
  });

  it("counts only inotify wd lines in an fdinfo text", () => {
    expect(countInotifyWatchLines(watchLines(4))).toBe(4);
  });
});

describe("fileHostInotifyAlertLedger", () => {
  it("round-trips the state in an owner-only file, and reads garbage or a missing file as empty", () => {
    const home = temp("rpg53-home-");
    const ledger = fileHostInotifyAlertLedger(home);
    expect(ledger.read()).toEqual(EMPTY_INOTIFY_ALERT_STATE);
    ledger.write({ level: "critical", lastAlertAtMs: 42 });
    expect(ledger.read()).toEqual({ level: "critical", lastAlertAtMs: 42 });
    const file = path.join(home, HOST_MEMORY_WATCH_DIR, HOST_INOTIFY_ALERT_STATE_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, '{"level":"loud","lastAlertAtMs":1}');
    expect(ledger.read()).toEqual(EMPTY_INOTIFY_ALERT_STATE);
  });

  it("reads a symlinked watch folder as empty", () => {
    const home = temp("rpg53-home-");
    const elsewhere = temp("rpg53-elsewhere-");
    writeFileSync(path.join(elsewhere, HOST_INOTIFY_ALERT_STATE_FILE), '{"level":"critical","lastAlertAtMs":1}');
    symlinkSync(elsewhere, path.join(home, HOST_MEMORY_WATCH_DIR));
    expect(fileHostInotifyAlertLedger(home).read()).toEqual(EMPTY_INOTIFY_ALERT_STATE);
  });
});

describe("HostInotifyWatchService", () => {
  function service(over: Partial<HostInotifyWatchPorts> & { observation?: InotifyWatchObservation; failSink?: boolean } = {}) {
    const filed: HostMemoryNotice[] = [];
    const logs: string[] = [];
    let state: InotifyAlertState = EMPTY_INOTIFY_ALERT_STATE;
    const writes: InotifyAlertState[] = [];
    const svc = new HostInotifyWatchService({
      hostname: "sparky",
      reader: { read: () => Promise.resolve(over.observation ?? ok(1000, [[7, 900]])) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: { snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }), chiefOfStaff: noCos },
      alertLedger: { read: () => state, write: (s) => { state = s; writes.push(s); } },
      alertSink: { file: (n) => (over.failSink ? Promise.reject(new Error("queue down")) : (filed.push(n), Promise.resolve())) },
      defer: () => ({ cancel: () => undefined }),
      scheduleInterval: () => ({ cancel: () => undefined }),
      clock: { now: () => instantOf(new Date(1_000_000)) },
      log: (line) => logs.push(line),
      ...over,
    });
    return { svc, filed, logs, writes };
  }

  it("files a notice to each recipient on a rise and advances the ledger", async () => {
    const { svc, filed, writes } = service();
    const out = await svc.runOnce();
    expect(out).toMatchObject({ ran: true, delivered: ["human@kernel"] });
    expect(filed).toEqual([expect.objectContaining({ destinationSession: "human@kernel", sourceSession: "daemon@kernel", tags: ["host-inotify-watch", "inotify_watches_critical"], nudge: false })]);
    expect(writes).toEqual([{ level: "critical", lastAlertAtMs: 1_000_000 }]);
    expect((await svc.runOnce())).toMatchObject({ ran: true, delivered: [] }); // standing: no second notice
  });

  it("keeps the ledger when no recipient got the notice, so the next sweep retries", async () => {
    const { svc, writes, logs } = service({ failSink: true });
    expect(await svc.runOnce()).toMatchObject({ ran: true, delivered: [] });
    expect(writes).toEqual([]);
    expect(logs.some((l) => l.includes("alert delivery failed (inotify_watches_critical -> human@kernel): queue down"))).toBe(true);
  });

  it("logs an unreadable count once per reason and reports nothing; an unsupported platform is silent", async () => {
    const failing = service({ observation: { kind: "error", reason: "could not list /proc: EACCES" } });
    await failing.svc.runOnce();
    await failing.svc.runOnce();
    expect(failing.logs.filter((l) => l.startsWith("[host-inotify-watch] cannot read inotify watches"))).toHaveLength(1);
    expect(failing.filed).toEqual([]);
    const darwin = service({ observation: { kind: "unsupported", platform: "darwin" } });
    expect(await darwin.svc.runOnce()).toEqual({ ran: true, report: null, delivered: [] });
    expect(darwin.logs).toEqual([]);
  });

  // build-arch's review probe (F1): 699 / 701 of 1000 alternating, 12 sweeps five minutes apart, gave 6 notices an hour.
  function hovering(counts: number[]) {
    let i = 0;
    let clock = 1_000_000;
    const lookups: number[] = [];
    const run = service({
      reader: { read: () => Promise.resolve(ok(1000, [[7, counts[i++ % counts.length] ?? 0]])) },
      ownerLookup: { snapshot: () => { lookups.push(i); return Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }); }, chiefOfStaff: noCos },
      clock: { now: () => instantOf(new Date(clock)) },
    });
    return { ...run, lookups, tick: async () => { await run.svc.runOnce(); clock += 5 * 60_000; } };
  }

  it("a count hovering across 70% sends one notice in an hour, not one every other sweep", async () => {
    const h = hovering([699, 701]);
    for (let n = 0; n < 12; n++) await h.tick();
    expect(h.filed.map((f) => f.tags[1])).toEqual(["inotify_watches_warn"]);
  });

  it("a count hovering across 85% after warn sends one critical notice", async () => {
    const h = hovering([720, 849, 851, 849, 851, 849, 851, 849, 851, 849, 851, 849]);
    for (let n = 0; n < 12; n++) await h.tick();
    expect(h.filed.map((f) => f.tags[1])).toEqual(["inotify_watches_warn", "inotify_watches_critical"]);
  });

  it("clears below 65% and alerts again on the next rise past 70%", async () => {
    const h = hovering([701, 640, 701]);
    for (let n = 0; n < 3; n++) await h.tick();
    expect(h.filed.map((f) => f.tags[1])).toEqual(["inotify_watches_warn", "inotify_watches_warn"]);
  });

  it("review N1: a quiet sweep (below 70%, nothing standing) skips the attribution reads; a warn sweep does them", async () => {
    const h = hovering([100, 100, 701]);
    for (let n = 0; n < 3; n++) await h.tick();
    expect(h.lookups).toEqual([3]);
  });

  it("is single-flight and stops", async () => {
    let release: () => void = () => undefined;
    const gate: Promise<void> = new Promise((r) => { release = r; });
    const { svc } = service({ reader: { read: () => gate.then(() => ok(1000, [[1, 1]])) } });
    const first = svc.runOnce();
    expect(await svc.runOnce()).toEqual({ ran: false, reason: "already_running" });
    release();
    await first;
    svc.stop();
    expect(await svc.runOnce()).toEqual({ ran: false, reason: "stopped" });
  });
});

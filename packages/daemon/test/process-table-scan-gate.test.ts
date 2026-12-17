// workspaces-dd32: under host load (stu, 2026-12-12) the daemon ran several process-table scans at once, two of them the same listing, one for 64 s.
// These rows pin the gate's rules by name (domain/process-table-scan-gate.ts) with in-memory scans, then pin that the node table routes every
// snapshot through one gate, with a hermetic `ps` that counts its own runs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CONCURRENT_PROCESS_TABLE_SCANS, ProcessTableScanGate } from "../src/domain/process-table-scan-gate.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { foregroundGroupProgramsOf, nativeInboxListerOf } from "../src/adapters/native-inbox-os.js";
import { must } from "./helpers/must.js";

/** A scan the test finishes by hand; `starts` counts how many times the gate started it. */
function manualScans(): { scan: (label: string) => () => Promise<string>; starts: string[]; finish: (i: number, out: string) => void; fail: (i: number, err: Error) => void } {
  const starts: string[] = [];
  const settles: { resolve: (s: string) => void; reject: (e: Error) => void }[] = [];
  return {
    starts,
    scan: (label) => () => {
      starts.push(label);
      return new Promise<string>((resolve, reject) => { settles.push({ resolve, reject }); });
    },
    finish: (i, out) => { must(settles[i]).resolve(out); },
    fail: (i, err) => { must(settles[i]).reject(err); },
  };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe("ProcessTableScanGate (workspaces-dd32)", () => {
  it("SHARED: callers of one kind who ask before its scan starts share that one scan", async () => {
    const gate = new ProcessTableScanGate(1);
    const m = manualScans();
    const blocker = gate.read("other", m.scan("other"));
    const a = gate.read("lineage", m.scan("lineage-a"));
    const b = gate.read("lineage", m.scan("lineage-b"));
    const c = gate.read("lineage", m.scan("lineage-c"));
    m.finish(0, "other-out");
    await blocker;
    await flush();
    expect(m.starts).toEqual(["other", "lineage-a"]);
    m.finish(1, "table-1");
    expect(await Promise.all([a, b, c])).toEqual(["table-1", "table-1", "table-1"]);
    expect(m.starts).toHaveLength(2);
  });

  it("FRESH: a caller who asks while its kind is running is answered by the NEXT scan, never the running one", async () => {
    const gate = new ProcessTableScanGate();
    const m = manualScans();
    const first = gate.read("lineage", m.scan("lineage-1"));
    await flush();
    const late = gate.read("lineage", m.scan("lineage-2"));
    const later = gate.read("lineage", m.scan("lineage-3"));
    await flush();
    expect(m.starts).toEqual(["lineage-1"]);
    m.finish(0, "before-the-launch");
    expect(await first).toBe("before-the-launch");
    await flush();
    expect(m.starts).toEqual(["lineage-1", "lineage-2"]);
    m.finish(1, "after-the-launch");
    expect(await late).toBe("after-the-launch");
    expect(await later).toBe("after-the-launch");
  });

  it("ONE PER KIND: a kind never has two scans running at once", async () => {
    const gate = new ProcessTableScanGate(5);
    const m = manualScans();
    void gate.read("lineage", m.scan("lineage-1"));
    await flush();
    void gate.read("lineage", m.scan("lineage-2"));
    await flush();
    expect(gate.runningScans()).toBe(1);
    expect(m.starts).toEqual(["lineage-1"]);
  });

  it("CAPPED: at most the cap of kinds run at once; the rest start in the order they were asked for", async () => {
    const gate = new ProcessTableScanGate(2);
    const m = manualScans();
    const reads = [gate.read("lineage", m.scan("lineage")), gate.read("argv", m.scan("argv")), gate.read("start-times", m.scan("start-times")), gate.read("memory-watch", m.scan("memory-watch"))];
    await flush();
    expect(m.starts).toEqual(["lineage", "argv"]);
    expect(gate.runningScans()).toBe(2);
    m.finish(1, "argv-out");
    await flush();
    expect(m.starts).toEqual(["lineage", "argv", "start-times"]);
    expect(gate.runningScans()).toBe(2);
    m.finish(0, "lineage-out");
    await flush();
    expect(m.starts).toEqual(["lineage", "argv", "start-times", "memory-watch"]);
    m.finish(2, "st-out");
    m.finish(3, "mw-out");
    expect(await Promise.all(reads)).toEqual(["lineage-out", "argv-out", "st-out", "mw-out"]);
    expect(gate.runningScans()).toBe(0);
  });

  it("the production cap is 2", () => {
    expect(MAX_CONCURRENT_PROCESS_TABLE_SCANS).toBe(2);
  });

  it("HONEST FAILURE: a failed scan rejects every caller it answers, keeps nothing, and the next ask starts a new scan", async () => {
    const gate = new ProcessTableScanGate(1);
    const m = manualScans();
    const blocker = gate.read("other", m.scan("other"));
    const a = gate.read("lineage", m.scan("lineage-1"));
    const b = gate.read("lineage", m.scan("lineage-1b"));
    m.finish(0, "other-out");
    await blocker;
    await flush();
    expect(m.starts).toEqual(["other", "lineage-1"]);
    const boom = new Error("ps: fixture failure");
    m.fail(1, boom);
    await expect(a).rejects.toBe(boom);
    await expect(b).rejects.toBe(boom);
    await flush();
    const c = gate.read("lineage", m.scan("lineage-2"));
    await flush();
    expect(m.starts).toEqual(["other", "lineage-1", "lineage-2"]);
    m.finish(2, "recovered");
    expect(await c).toBe("recovered");
  });

  it("a scan that throws before it returns a promise rejects its callers and frees its slot", async () => {
    const gate = new ProcessTableScanGate(1);
    const thrown = new Error("spawn threw");
    await expect(gate.read("lineage", () => { throw thrown; })).rejects.toBe(thrown);
    await flush();
    expect(gate.runningScans()).toBe(0);
    expect(await gate.read("argv", () => Promise.resolve("next"))).toBe("next");
  });

  it("refuses a cap that is not a positive integer", () => {
    expect(() => new ProcessTableScanGate(0)).toThrow(RangeError);
    expect(() => new ProcessTableScanGate(1.5)).toThrow(RangeError);
  });
});

describe("the node process table scans through its gate (workspaces-dd32)", () => {
  let scratch: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  /** A hermetic `ps` on PATH that logs each run's arguments, then prints `text` after a short pause (so concurrent asks overlap a running scan). */
  function installCountingPs(text: string): { runs: () => string[] } {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dd32-ps-"));
    const log = path.join(scratch, "runs.log");
    const out = path.join(scratch, "table.txt");
    fs.writeFileSync(out, text);
    fs.writeFileSync(path.join(scratch, "ps"), ["#!/bin/sh", `echo "$*" >> '${log}'`, "/bin/sleep 0.3", `/bin/cat '${out}'`, ""].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", scratch);
    return { runs: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
  }

  it("snapshots of one format asked while it runs share ONE next ps: eight asks, two runs", async () => {
    const ps = installCountingPs("PID PPID\n1 0\n");
    const table = createNodeProcessTable();
    // The first ask starts a scan at once; the seven asked after it started are answered by one scan that starts when it ends (FRESH + SHARED).
    const outs = await Promise.all(Array.from({ length: 8 }, () => table.snapshot("lineage")));
    expect(new Set(outs)).toEqual(new Set(["PID PPID\n1 0\n"]));
    expect(ps.runs()).toEqual(["-Ao pid,ppid,pgid,tpgid,ucomm,lstart,command", "-Ao pid,ppid,pgid,tpgid,ucomm,lstart,command"]);
  });

  it("the native inbox's two readers go through the same table's gate, with their own unchanged ps arguments", async () => {
    const ps = installCountingPs("4242 4242 codex codex --x\n");
    const table = createNodeProcessTable();
    const list = nativeInboxListerOf(table);
    const fg = foregroundGroupProgramsOf(table);
    await Promise.all([list(), list(), list(), fg(4242), fg(4242), fg(4242)]);
    // Two runs of each (the first, then one shared by the two asked while it ran), never three; and their arguments are the ones they always used.
    expect(ps.runs().sort()).toEqual(["-A -ww -o pgid=,tpgid=,comm=,args=", "-A -ww -o pgid=,tpgid=,comm=,args=", "-A -ww -o pid=,ppid=,args=", "-A -ww -o pid=,ppid=,args="]);
  });

  it("the native inbox's formats keep the daemon's locale; the -Ao formats run in the C locale", async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dd32-ps-"));
    const log = path.join(scratch, "locale.log");
    fs.writeFileSync(path.join(scratch, "ps"), ["#!/bin/sh", `echo "$1 \${LC_ALL-unset}" >> '${log}'`, ""].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", scratch);
    vi.stubEnv("LC_ALL", "en_GB.UTF-8");
    const table = createNodeProcessTable();
    await nativeInboxListerOf(table)();
    await foregroundGroupProgramsOf(table)(1);
    await table.snapshot("lineage");
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["-A en_GB.UTF-8", "-A en_GB.UTF-8", "-Ao C"]);
  });

  it("five formats asked at once never run more than the cap of ps at a time", async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dd32-ps-"));
    const dir = scratch;
    // Each run records the number of ps runs alive when it started (a lock-free count by marker files), then pauses.
    fs.writeFileSync(path.join(dir, "ps"), [
      "#!/bin/sh",
      `touch '${dir}/alive.'$$`,
      `ls '${dir}' | grep -c '^alive\\.' >> '${dir}/peaks.log'`,
      "/bin/sleep 0.3",
      `rm -f '${dir}/alive.'$$`,
      "echo 'PID PPID'",
      "",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    const table = createNodeProcessTable();
    await Promise.all((["lineage", "start-times", "memory-watch", "argv", "foreground-groups"] as const).map((f) => table.snapshot(f)));
    const peaks = fs.readFileSync(path.join(dir, "peaks.log"), "utf8").trim().split("\n").map(Number);
    expect(peaks).toHaveLength(5);
    expect(Math.max(...peaks)).toBeLessThanOrEqual(MAX_CONCURRENT_PROCESS_TABLE_SCANS);
  });
});

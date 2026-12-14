import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DarwinProcessFactsIo } from "../src/adapters/darwin-process-facts.js";
import { createNodeProcessTable, parseProcEnviron } from "../src/adapters/node-process-table.js";
import { listNativeProcesses, ProcessTableUnavailableError } from "../src/domain/native-process-lineage.js";
import { defaultListProcessesStrict } from "../src/domain/resume-metadata-refresher.js";
import { UNAVAILABLE_PROCESS_TABLE, type ProcessTable, type ProcessTableFormat } from "../src/domain/process-table.js";

/**
 * workspaces-pocg.3 step 4: the node ProcessTable runs `ps` with the columns the domain parses, in the C locale, and the domain reads "unavailable" when no table is
 * installed. The stub `ps` on PATH writes the arguments and LC_ALL it was run with, then a fixed table.
 */
let scratch: string;
let log: string;

function stubPs(body: string): void {
  fs.writeFileSync(path.join(scratch, "ps"), `#!/bin/sh\nprintf '%s|%s\\n' "$LC_ALL" "$*" >> '${log}'\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "node-process-table-"));
  log = path.join(scratch, "calls.log");
  vi.stubEnv("PATH", scratch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of fs.readdirSync(scratch)) fs.unlinkSync(path.join(scratch, name));
  fs.rmdirSync(scratch);
});

describe("the node ProcessTable", () => {
  it("snapshot('lineage') runs ps for the lineage columns in the C locale", async () => {
    stubPs("echo HEADER");
    await createNodeProcessTable().snapshot("lineage");
    expect(fs.readFileSync(log, "utf8").trim()).toBe("C|-Ao pid,ppid,pgid,tpgid,ucomm,lstart,command");
  });

  it("snapshot('start-times') runs ps for the start-time columns in the C locale", async () => {
    stubPs("echo HEADER");
    await createNodeProcessTable().snapshot("start-times");
    expect(fs.readFileSync(log, "utf8").trim()).toBe("C|-Ao pid,ppid,lstart,command");
  });

  it("homeOf and codexEnvironmentOf read NUL-separated KERN_PROCARGS2 on macOS (immune to argv spoofing, spaces, and PID reuse)", async () => {
    const buildProcArgs2 = (argv: string[], env: string[]): Buffer => {
      const argc = Buffer.alloc(4);
      argc.writeInt32LE(argv.length, 0);
      return Buffer.concat([
        argc,
        Buffer.from("/usr/local/bin/codex\0\0", "utf8"),
        Buffer.from(`${argv.join("\0")}\0`, "utf8"),
        Buffer.from(`${env.join("\0")}\0\0`, "utf8"),
      ]);
    };
    const raw = buildProcArgs2(
      ["codex", "CODEX_HOME=/spoof/argv", "HOME=/spoof/home"],
      ["HOME=/Users/a b/c", "CODEX_HOME=/Users/a b/FOO=1/codex", "PATH=/bin"],
    );
    let idSeq = 0;
    const okDarwin: DarwinProcessFactsIo = {
      run: () => { throw new Error("lsof must not be called for env-only reads"); },
      procArgs2: () => Promise.resolve(raw),
      processIdentity: () => Promise.resolve("4242:501:1700000000:100"),
      executablePath: () => { throw new Error("proc_pidpath must not be called for env-only reads"); },
    };
    const table = createNodeProcessTable({ platform: "darwin", darwin: okDarwin });
    expect(await table.homeOf(4242)).toBe("/Users/a b/c");
    expect(await table.codexEnvironmentOf(4242)).toEqual({
      HOME: "/Users/a b/c",
      CODEX_HOME: "/Users/a b/FOO=1/codex",
    });
    // Never invokes ps eww.
    expect(fs.existsSync(log)).toBe(false);

    // PID reuse between before/after identity probes fails closed to undefined.
    const reusedDarwin: DarwinProcessFactsIo = {
      ...okDarwin,
      processIdentity: () => Promise.resolve(`4242:501:1700000000:${String(++idSeq)}`),
    };
    const reusedTable = createNodeProcessTable({ platform: "darwin", darwin: reusedDarwin });
    expect(await reusedTable.codexEnvironmentOf(4242)).toBeUndefined();
    expect(await reusedTable.homeOf(4242)).toBeUndefined();

    // Invalid pid fails closed without calling probes.
    const neverCalled: DarwinProcessFactsIo = {
      run: () => { throw new Error("forbidden"); },
      procArgs2: () => { throw new Error("forbidden"); },
      processIdentity: () => { throw new Error("forbidden"); },
      executablePath: () => { throw new Error("forbidden"); },
    };
    expect(await createNodeProcessTable({ platform: "darwin", darwin: neverCalled }).codexEnvironmentOf(0)).toBeUndefined();
    expect(await createNodeProcessTable({ platform: "darwin", darwin: neverCalled }).codexEnvironmentOf(-1)).toBeUndefined();
  });

  it("homeOf and codexEnvironmentOf read NUL-separated /proc/<pid>/environ on Linux (never ps eww) and fail closed on unreadable/unsupported platforms", async () => {
    const raw = Buffer.from("FOO=1\0HOME=/home/a b\0CODEX_HOME=/home/a b/BAR=2/.codex\0SECRET=never\0", "utf8");
    expect(parseProcEnviron(raw)).toEqual({ HOME: "/home/a b", CODEX_HOME: "/home/a b/BAR=2/.codex" });
    expect(parseProcEnviron(Buffer.from("HOME=\0CODEX_HOME=\0NO_EQUALS\0HOME!\0CODEX_HOME?\0", "utf8"))).toEqual({});
    expect(parseProcEnviron(Buffer.from("HOME=/real\0HOME=\0", "utf8"))).toEqual({ HOME: "/real" });

    const linuxTable = createNodeProcessTable({
      platform: "linux",
      readProcEnviron: (pid) => (pid === 4242 ? raw : null),
    });
    expect(await linuxTable.homeOf(4242)).toBe("/home/a b");
    expect(await linuxTable.codexEnvironmentOf(4242)).toEqual({ HOME: "/home/a b", CODEX_HOME: "/home/a b/BAR=2/.codex" });
    expect(await linuxTable.codexEnvironmentOf(9999)).toBeUndefined();
    expect(fs.existsSync(log)).toBe(false);

    const linuxNeverCalled = createNodeProcessTable({
      platform: "linux",
      readProcEnviron: () => { throw new Error("readProcEnviron must not be called for invalid pid"); },
    });
    expect(await linuxNeverCalled.codexEnvironmentOf(0)).toBeUndefined();
    expect(await linuxNeverCalled.codexEnvironmentOf(-1)).toBeUndefined();

    const otherTable = createNodeProcessTable({ platform: "win32" });
    expect(await otherTable.codexEnvironmentOf(4242)).toBeUndefined();
  });

  it("real child process on this host: argv CODEX_HOME=/spoof/argv never overrides real NUL-separated env", async () => {
    vi.unstubAllEnvs();
    const realHome = path.join(scratch, "real home");
    const realCodexHome = path.join(scratch, "real codex X=Y home");
    const child = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 15_000)", "CODEX_HOME=/spoof/argv", "HOME=/spoof/home"],
      {
        stdio: "ignore",
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: realHome, CODEX_HOME: realCodexHome },
      },
    );
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error("child did not start");
      const table = createNodeProcessTable();
      expect(await table.codexEnvironmentOf(pid)).toEqual({ HOME: realHome, CODEX_HOME: realCodexHome });
      expect(await table.homeOf(pid)).toBe(realHome);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});

describe("the unavailable ProcessTable", () => {
  it("a reader handed none reads the process table as unavailable, never an empty list of processes", async () => {
    await expect(listNativeProcesses(UNAVAILABLE_PROCESS_TABLE)).rejects.toBeInstanceOf(ProcessTableUnavailableError);
    expect(await UNAVAILABLE_PROCESS_TABLE.homeOf(1)).toBeUndefined();
  });
  // workspaces-hjy1 N1 (verify-qa2): executable paths too, as the port states: unavailable, never an empty map that reads as "no path for these pids".
  it("a reader handed none reads executable paths as unavailable, never an empty map", async () => {
    await expect(UNAVAILABLE_PROCESS_TABLE.executablePathsOf([1])).rejects.toBeInstanceOf(ProcessTableUnavailableError);
  });
});

describe("which snapshot each domain reader asks for", () => {
  function recording(): { table: ProcessTable; formats: ProcessTableFormat[]; paths: number[][] } {
    const formats: ProcessTableFormat[] = [];
    const paths: number[][] = [];
    const table: ProcessTable = {
      snapshot: (format) => { formats.push(format); return Promise.resolve("HEADER\n"); },
      homeOf: () => Promise.resolve(undefined),
      codexEnvironmentOf: () => Promise.resolve(undefined),
      executablePathsOf: (pids) => { paths.push([...pids]); return Promise.resolve(new Map()); },
    };
    return { table, formats, paths };
  }

  it("the native process lister reads the lineage table, and asks for executable paths only of the rows that need one", async () => {
    const seen = recording();
    seen.table.snapshot = (format) => {
      seen.formats.push(format);
      return Promise.resolve(["HEADER", "10 1 10 10 2.1.289 Sun Oct  4 15:21:03 2026 claude --resume token", "11 1 11 11 zsh Sun Oct  4 15:21:03 2026 -zsh"].join("\n"));
    };
    const rows = await listNativeProcesses(seen.table);
    expect(seen.formats).toEqual(["lineage"]);
    expect(rows.map((row) => row.pid)).toEqual([10, 11]);
    expect(seen.paths).toEqual([[10]]);
  });

  it("the resume refresher's strict lister reads the start-times table", async () => {
    const seen = recording();
    expect(await defaultListProcessesStrict(seen.table)).toEqual([]);
    expect(seen.formats).toEqual(["start-times"]);
  });
});

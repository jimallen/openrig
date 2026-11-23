import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { listNativeProcesses, ProcessTableUnavailableError } from "../src/domain/native-process-lineage.js";
import { defaultListProcessesStrict } from "../src/domain/resume-metadata-refresher.js";
import { installProcessTable, installedProcessTable, type ProcessTable, type ProcessTableFormat } from "../src/domain/process-table.js";
import { installRealProcessTable } from "./helpers/process-table.setup.js";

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
  installRealProcessTable();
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

  it("homeOf reads HOME out of `ps eww`, keeping a HOME that holds spaces, and answers undefined when ps says nothing", async () => {
    stubPs("echo 'node app.js FOO=1 HOME=/Users/a b/c PATH=/bin'");
    expect(await createNodeProcessTable().homeOf(4242)).toBe("/Users/a b/c");
    expect(fs.readFileSync(log, "utf8").trim()).toBe("|eww -p 4242 -o command=");
    stubPs("true");
    expect(await createNodeProcessTable().homeOf(4242)).toBeUndefined();
  });
});

describe("the installed ProcessTable", () => {
  it("with none installed, reading the process table is unavailable, never an empty list of processes", async () => {
    installProcessTable(null);
    await expect(listNativeProcesses()).rejects.toBeInstanceOf(ProcessTableUnavailableError);
    expect(await installedProcessTable().homeOf(1)).toBeUndefined();
    expect((await installedProcessTable().executablePathsOf([1])).size).toBe(0);
  });
});

describe("which snapshot each domain reader asks for", () => {
  function recording(): { table: ProcessTable; formats: ProcessTableFormat[]; paths: number[][] } {
    const formats: ProcessTableFormat[] = [];
    const paths: number[][] = [];
    const table: ProcessTable = {
      snapshot: (format) => { formats.push(format); return Promise.resolve("HEADER\n"); },
      homeOf: () => Promise.resolve(undefined),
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
    installProcessTable(seen.table);
    const rows = await listNativeProcesses();
    expect(seen.formats).toEqual(["lineage"]);
    expect(rows.map((row) => row.pid)).toEqual([10, 11]);
    expect(seen.paths).toEqual([[10]]);
  });

  it("the resume refresher's strict lister reads the start-times table", async () => {
    const seen = recording();
    installProcessTable(seen.table);
    expect(await defaultListProcessesStrict()).toEqual([]);
    expect(seen.formats).toEqual(["start-times"]);
  });
});

// workspaces-90r: the whole-process-table reads behind "watchdog count expected 1, got 0" under a full suite. spawnSync's default
// 1 MiB buffer cut `ps -eo args=` short with no exception, and the newest processes (a watchdog armed a moment earlier) were the
// ones lost. These rows drive the helper with a stand-in `ps`, so they hold on any machine and any load.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { processTable } from "./helpers/process-table.js";
import { must } from "./helpers/must.js";

const dir = mkdtempSync(join(tmpdir(), "k90r-ps-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
/** A stand-in `ps`: a shell script with this body. */
const fakePs = (name: string, body: string): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};
const THREE_MIB = 3 * 1024 * 1024;

describe("workspaces-90r: a process table is read whole or not at all", () => {
  it("a table larger than spawnSync's default buffer comes back whole, the last line included", () => {
    // 3 MiB of 1 KiB lines, then the line a caller looks for, last, as the newest process is in a pid-ordered listing.
    const big = fakePs("big", `i=0; line=$(head -c 1023 /dev/zero | tr '\\0' x); while [ $i -lt 3072 ]; do echo "$line"; i=$((i+1)); done; echo "reaper:newest"`);
    const out = processTable(["-eo", "args="], big);
    expect(out.length).toBe(THREE_MIB + "reaper:newest\n".length);
    expect(out.split("\n").filter((l) => l.includes("reaper:newest"))).toHaveLength(1);
    // Control, the defect itself: the same table through spawnSync's default buffer loses its end and only says so in .error.
    const cut = spawnSync(big, ["-eo", "args="], { encoding: "utf8" });
    expect(cut.error && "code" in cut.error ? cut.error.code : undefined).toBe("ENOBUFS");
    expect(cut.stdout.length).toBeLessThan(THREE_MIB);
    expect(cut.stdout.includes("reaper:newest")).toBe(false);
  });

  it("a ps that fails, or is killed, is an error, never an empty or partial table", () => {
    expect(() => processTable(["-eo", "args="], fakePs("fails", "echo partial; exit 1"))).toThrow(/did not complete \(exit 1\)/);
    expect(() => processTable(["-eo", "args="], fakePs("killed", "echo partial; kill -9 $$"))).toThrow(/did not complete \(signal SIGKILL\)/);
    expect(() => processTable(["-eo", "args="], join(dir, "missing"))).toThrow(/did not complete \(ENOENT/);
  });

  it("control: the real ps lists this test's own process", () => {
    const own = processTable(["-axo", "pid="]).split("\n").map((l) => Number(l.trim()));
    expect(own).toContain(process.pid);
  });
});

/** A `spawnSync("ps", [...])` call that lists the whole table with an argument column, and gives no maxBuffer. */
const WHOLE_TABLE = /^-(e|A|a?x)[a-zA-Z]*$/;
function defaultBufferTableReads(source: string): number[] {
  const lines: number[] = [];
  source.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(/spawnSync\(\s*"ps"\s*,\s*\[([^\]]*)\]([^)]*)\)/g)) {
      const args = [...must(m[1]).matchAll(/"([^"]*)"/g)].map((a) => must(a[1]));
      const wholeTable = args.some((a) => WHOLE_TABLE.test(a));
      const argColumn = args.some((a) => /\b(args|command|cmd)\b/.test(a));
      if (wholeTable && argColumn && !(must(m[2])).includes('maxBuffer')) lines.push(i + 1);
    }
  });
  return lines;
}

describe("workspaces-90r: no test reads the whole table's argument lists through spawnSync's default buffer", () => {
  it("every such read goes through processTable (census of the daemon test tree)", () => {
    const root = fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "");
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(join(d, e.name)); }
        else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) files.push(join(d, e.name));
      }
    };
    walk(root);
    let psCalls = 0;
    const found: string[] = [];
    // This file holds the scanner's own fixtures (the lines below), so it is not part of the census it runs.
    for (const file of files.filter((f) => f !== fileURLToPath(import.meta.url))) {
      const text = readFileSync(file, "utf8");
      psCalls += (text.match(/spawnSync\(\s*"ps"/g) ?? []).length;
      for (const line of defaultBufferTableReads(text)) found.push(`${file.slice(root.length + 1)}:${String(line)}`);
    }
    expect(found).toEqual([]);
    // Positive controls: the tree has ps calls to judge, and the scanner flags the very lines this unit replaced.
    expect(psCalls).toBeGreaterThan(5);
    expect(defaultBufferTableReads('const n = spawnSync("ps", ["-eo", "args="], { encoding: "utf8" }).stdout')).toEqual([1]);
    expect(defaultBufferTableReads('x\nconst argvs = spawnSync("ps", ["-axww", "-o", "args"], { encoding: "utf8" }).stdout;')).toEqual([2]);
    expect(defaultBufferTableReads('spawnSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8" })')).toEqual([1]);
    // Not flagged: one process's line, a table with no argument column, a read with its own maxBuffer.
    expect(defaultBufferTableReads('spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" })')).toEqual([]);
    expect(defaultBufferTableReads('spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })')).toEqual([]);
    expect(defaultBufferTableReads('spawnSync("ps", ["-axwwo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })')).toEqual([]);
  });
});

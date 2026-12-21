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

/** A `ps` call (spawnSync, execFileSync, execFile, or execSync's one-string form) that lists the whole table with an argument
 *  column, and gives no maxBuffer: Node's 1 MiB default then cuts it (spawnSync, silently) or throws ENOBUFS (the rest), as gate g239
 *  did (workspaces-q4vrm). */
const WHOLE_TABLE = /^-(e|A|a?x)[a-zA-Z]*$/;
const PS_CALL = /\b(?:spawnSync|execFileSync|execFile)\(\s*"(?:\/bin\/)?ps"\s*,\s*\[([^\]]*)\]([^)]*)\)/g;
const PS_SHELL_CALL = /\bexecSync\(\s*"(?:\/bin\/)?ps ([^"]*)"([^)]*)\)/g;
function defaultBufferTableReads(source: string): number[] {
  const lines: number[] = [];
  source.split("\n").forEach((line, i) => {
    const calls = [
      ...[...line.matchAll(PS_CALL)].map((m) => ({ args: [...must(m[1]).matchAll(/"([^"]*)"/g)].map((a) => must(a[1])), options: must(m[2]) })),
      ...[...line.matchAll(PS_SHELL_CALL)].map((m) => ({ args: must(m[1]).split(/\s+/), options: must(m[2]) })),
    ];
    for (const { args, options } of calls) {
      const wholeTable = args.some((a) => WHOLE_TABLE.test(a));
      const argColumn = args.some((a) => /\b(args|command|cmd)\b/.test(a));
      if (wholeTable && argColumn && !options.includes("maxBuffer")) lines.push(i + 1);
    }
  });
  return lines;
}

describe("workspaces-90r, workspaces-q4vrm: no ps read in the tree takes the whole table's argument lists through the default buffer", () => {
  it("every such read sets a maxBuffer or goes through processTable (census of packages/ and scripts/)", () => {
    const here = fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "");
    const repo = join(here, "..", "..", "..");
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "dist") walk(join(d, e.name)); }
        else if (/\.(ts|tsx|mts|cts|mjs|cjs|js)$/.test(e.name)) files.push(join(d, e.name));
      }
    };
    walk(join(repo, "packages"));
    walk(join(repo, "scripts"));
    let psCalls = 0;
    let scriptPsCalls = 0;
    const found: string[] = [];
    // This file holds the scanner's own fixtures (the lines below), so it is not part of the census it runs.
    for (const file of files.filter((f) => f !== fileURLToPath(import.meta.url))) {
      const text = readFileSync(file, "utf8");
      const calls = [...text.matchAll(PS_CALL)].length + [...text.matchAll(PS_SHELL_CALL)].length;
      psCalls += calls;
      if (file.startsWith(join(repo, "scripts"))) scriptPsCalls += calls;
      for (const line of defaultBufferTableReads(text)) found.push(`${file.slice(repo.length + 1)}:${String(line)}`);
    }
    expect(found).toEqual([]);
    // Positive controls: the tree has ps calls to judge (53 at release-7 45da2320d4, 2 of them in scripts/), and the scanner flags
    // the very lines the two units replaced, in each call shape.
    expect(psCalls).toBeGreaterThan(40);
    expect(scriptPsCalls).toBeGreaterThan(0);
    expect(defaultBufferTableReads('const n = spawnSync("ps", ["-eo", "args="], { encoding: "utf8" }).stdout')).toEqual([1]);
    expect(defaultBufferTableReads('x\nconst argvs = spawnSync("ps", ["-axww", "-o", "args"], { encoding: "utf8" }).stdout;')).toEqual([2]);
    expect(defaultBufferTableReads('spawnSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8" })')).toEqual([1]);
    expect(defaultBufferTableReads('const out = execFileSync("ps", ["-Ao", "pid=,ppid=,command="], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });')).toEqual([1]);
    expect(defaultBufferTableReads('const out = execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" });')).toEqual([1]);
    expect(defaultBufferTableReads('execFileSync("ps", ["-A", "-o", "pid=,args="]).toString()')).toEqual([1]);
    expect(defaultBufferTableReads('const c = execFile("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" }, done);')).toEqual([1]);
    expect(defaultBufferTableReads('return execSync("ps -eo pid,args", { encoding: "utf8" })')).toEqual([1]);
    // Not flagged: one process's line, a table with no argument column, a read with its own maxBuffer.
    expect(defaultBufferTableReads('spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" })')).toEqual([]);
    expect(defaultBufferTableReads('spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })')).toEqual([]);
    expect(defaultBufferTableReads('spawnSync("ps", ["-axwwo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })')).toEqual([]);
    expect(defaultBufferTableReads('execFileSync("ps", ["-A", "-o", "pid=,args="], { maxBuffer: PS_LISTING_MAX_BYTES })')).toEqual([]);
    expect(defaultBufferTableReads('return execSync("ps -eo pid,comm", { encoding: "utf8" })')).toEqual([]);
  });
});

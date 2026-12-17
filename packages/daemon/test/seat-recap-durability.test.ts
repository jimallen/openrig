import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ phase: "", linkCode: "" }));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const content = typeof args[1] === "string" ? args[1] : Buffer.isBuffer(args[1]) ? args[1].toString("utf8") : "";
      if (fault.phase === "write" && content.includes("new recap")) {
        actual.writeFileSync(args[0], "partial new recap");
        throw new Error("injected partial write");
      }
      actual.writeFileSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      if (fault.phase === "fallback-copy" && String(args[1]).endsWith(".md")) {
        actual.writeFileSync(args[1], "partial archive");
        throw new Error("injected fallback copy");
      }
      if (fault.phase === "source") {
        throw Object.assign(new Error("injected unreadable archive source"), { code: "EACCES" });
      }
      if (fault.phase === "archive") {
        actual.writeFileSync(args[1], "partial archive");
        throw new Error("injected archive copy");
      }
      actual.copyFileSync(...args);
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (fault.linkCode) throw Object.assign(new Error("injected unsupported hard link"), { code: fault.linkCode });
      if (fault.phase === "link") throw new Error("injected archive publication failure");
      actual.linkSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fault.phase === "publish" && String(args[1]).endsWith("RECAP.md")) throw new Error("injected publication failure");
      actual.renameSync(...args);
    },
  };
});
import { createNodeSeatRecapShelf } from "../src/adapters/node-seat-recap-shelf.js";
import { listRecapChain as listChain, writeSeatRecap as writeRecap } from "../src/domain/context-packs/seat-recap-store.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const shelf = createNodeSeatRecapShelf();
const writeSeatRecap = (opts: Parameters<typeof writeRecap>[1]) => { writeRecap(shelf, opts); };
const listRecapChain = (dir: string) => listChain(shelf, dir);
const atMs = (ms: number) => ({ now: () => instantOf(new Date(ms)) });

let seatDir: string | undefined;
afterEach(() => { fault.phase = ""; fault.linkCode = ""; if (seatDir) rmSync(seatDir, { recursive: true, force: true }); });

/** workspaces-8wzx: the probe child's node + tsx startup is not what a row bounds, and under a loaded full suite startup alone
 *  outlasted the old 3 s spawnSync timeout. The work bound starts when the child prints its ready line; startup gets the row's own
 *  budget (STARTUP_BOUND_MS, under the row's vitest timeout), so a slow machine no longer reads as a hung probe. */
const WORK_BOUND_MS = 3_000;
const STARTUP_BOUND_MS = 50_000;
interface ProbeResult {
  stdout: string; stderr: string; code: number | null; signal: NodeJS.Signals | null; error?: Error;
  /** Which bound stopped the child, if one did. */
  stoppedFor: "startup" | "work" | null;
  /** Milliseconds from the ready line to the child's exit; null when it never got ready. */
  workMs: number | null;
}

function runProbe(script: string, args: string[], readyLine: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, ...args], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", readyAt: number | null = null, error: Error | undefined;
    let stoppedFor: ProbeResult["stoppedFor"] = null;
    const stop = (why: "startup" | "work") => { stoppedFor = why; child.kill("SIGKILL"); };
    let timer = setTimeout(() => { stop("startup"); }, STARTUP_BOUND_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (readyAt === null && stdout.includes(readyLine)) {
        readyAt = Date.now();
        clearTimeout(timer);
        timer = setTimeout(() => { stop("work"); }, WORK_BOUND_MS);
      }
    });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (err) => { error = err; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, signal, stoppedFor, workMs: readyAt === null ? null : Date.now() - readyAt, ...(error ? { error } : {}) });
    });
  });
}

function seed() {
  seatDir = mkdtempSync(join(tmpdir(), "recap-durability-"));
  writeSeatRecap({ seatDir, content: "## Decisions\nfirst recap", clock: atMs(1) });
  writeSeatRecap({ seatDir, content: "## Decisions\ncurrent recap", clock: atMs(2) });
  return seatDir;
}

describe("recap publication durability", () => {
  it("bounds repeated archive names, preserves the existing recap and reports a collision error", async () => {
    const dir = seed();
    const child = await runProbe(`
      import assert from "node:assert/strict";
      import { createNodeSeatRecapShelf } from "./src/adapters/node-seat-recap-shelf.ts";
      import { MAX_RECAP_ARCHIVE_ATTEMPTS, RecapArchiveCollisionError } from "./src/domain/context-packs/seat-recap-ports.ts";
      import { FakeSeatRecapShelf } from "./test/helpers/seat-recap-fakes.ts";
      const shelf = createNodeSeatRecapShelf();
      console.log("collision-probe-ready");
      let attempts = 0;
      assert.throws(() => shelf.publishCurrent(process.argv[1], "replacement", {
        currentName: "RECAP.md", chainDirName: "recap-superseded",
        archiveNameFor: () => { attempts++; return "RECAP-000000000000002.md"; },
      }), RecapArchiveCollisionError);
      assert.equal(attempts, MAX_RECAP_ARCHIVE_ATTEMPTS);
      const fake = new FakeSeatRecapShelf();
      fake.files.set("/seat/RECAP.md", "current");
      fake.files.set("/seat/recap-superseded/collision.md", "archive");
      let fakeAttempts = 0;
      assert.throws(() => fake.publishCurrent("/seat", "replacement", {
        currentName: "RECAP.md", chainDirName: "recap-superseded",
        archiveNameFor: () => { fakeAttempts++; return "collision.md"; },
      }), RecapArchiveCollisionError);
      assert.equal(fakeAttempts, MAX_RECAP_ARCHIVE_ATTEMPTS);
      assert.equal(fake.files.get("/seat/RECAP.md"), "current");
      assert.equal(fake.files.get("/seat/recap-superseded/collision.md"), "archive");
    `, [dir], "collision-probe-ready");
    expect(child.stdout).toContain("collision-probe-ready");
    expect(child.stoppedFor, child.stderr).toBeNull();
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.code, child.stderr).toBe(0);
    expect(readFileSync(join(dir, "RECAP.md"), "utf8")).toBe("## Decisions\ncurrent recap");
    expect(readFileSync(join(dir, "recap-superseded", "RECAP-000000000000002.md"), "utf8")).toBe("## Decisions\nfirst recap");
    expect(readdirSync(join(dir, "recap-superseded"))).toEqual(["RECAP-000000000000002.md"]);
    expect(readdirSync(dir).sort()).toEqual(["RECAP.md", "recap-superseded"]);
  }, 60_000);

  it("the work bound still stops a probe that never finishes once it is ready (workspaces-8wzx)", async () => {
    const child = await runProbe(`console.log("loop-probe-ready"); for (;;) { /* never ends */ }`, [], "loop-probe-ready");
    expect(child.stdout).toContain("loop-probe-ready");
    expect(child.stoppedFor, child.stderr).toBe("work");
    expect(child.signal).toBe("SIGKILL");
    expect(child.workMs).toBeGreaterThanOrEqual(WORK_BOUND_MS);
  }, 60_000);

  it.each(["EOPNOTSUPP", "ENOTSUP", "EPERM", "EXDEV"])("archives exclusively when links fail with %s", (code) => {
    const dir = seed();
    fault.linkCode = code;
    writeSeatRecap({ seatDir: dir, content: "## Decisions\nnew recap", clock: atMs(2) });
    expect(readFileSync(join(dir, "RECAP.md"), "utf8")).toBe("## Decisions\nnew recap");
    expect(listRecapChain(dir).map(e => readFileSync(e.path, "utf8"))).toEqual(["## Decisions\nfirst recap", "## Decisions\ncurrent recap"]);
    expect(readdirSync(join(dir, "recap-superseded"))).toHaveLength(2);
    expect(readdirSync(dir).sort()).toEqual(["RECAP.md", "recap-superseded"]);
  });

  it.each(["fallback-copy", "publish"])("removes an owned fallback archive after %s failure", (phase) => {
    const dir = seed();
    const chain = listRecapChain(dir);
    fault.linkCode = "EOPNOTSUPP";
    fault.phase = phase;
    expect(() => { writeSeatRecap({ seatDir: dir, content: "## Decisions\nnew recap", clock: atMs(2) }); }).toThrow();
    expect(readFileSync(join(dir, "RECAP.md"), "utf8")).toBe("## Decisions\ncurrent recap");
    expect(listRecapChain(dir)).toEqual(chain);
    expect(readFileSync(must(chain[0]).path, "utf8")).toBe("## Decisions\nfirst recap");
    expect(readdirSync(join(dir, "recap-superseded"))).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual(["RECAP.md", "recap-superseded"]);
  });

  it("preserves a collided archive when the current source cannot be copied", () => {
    const dir = seed();
    const chain = listRecapChain(dir);
    fault.phase = "source";
    expect(() => { writeSeatRecap({ seatDir: dir, content: "## Decisions\nnew recap", clock: atMs(2) }); }).toThrow("unreadable archive source");
    expect(readFileSync(join(dir, "RECAP.md"), "utf8")).toBe("## Decisions\ncurrent recap");
    expect(listRecapChain(dir)).toEqual(chain);
    expect(readFileSync(must(chain[0]).path, "utf8")).toBe("## Decisions\nfirst recap");
    expect(readdirSync(join(dir, "recap-superseded"))).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual(["RECAP.md", "recap-superseded"]);
  });
  for (const phase of ["write", "archive", "link", "publish"]) {
    it(`preserves readable current and prior chain after ${phase} failure`, () => {
      const dir = seed();
      const chain = listRecapChain(dir);
      fault.phase = phase;
      expect(() => { writeSeatRecap({ seatDir: dir, content: "## Decisions\nnew recap", clock: atMs(3) }); }).toThrow();
      expect(readFileSync(join(dir, "RECAP.md"), "utf8")).toBe("## Decisions\ncurrent recap");
      expect(listRecapChain(dir)).toEqual(chain);
      expect(readFileSync(must(chain[0]).path, "utf8")).toBe("## Decisions\nfirst recap");
      expect(readdirSync(join(dir, "recap-superseded"))).toHaveLength(1);
      expect(readdirSync(dir).sort()).toEqual(["RECAP.md", "recap-superseded"]);
    });
  }
  it("publishes all new bytes and archives precisely the previous current", () => {
    const dir = seed();
    writeSeatRecap({ seatDir: dir, content: "## Decisions\nnew recap", clock: atMs(3) });
    expect(readFileSync(join(dir, "RECAP.md"), "utf8")).toBe("## Decisions\nnew recap");
    expect(listRecapChain(dir).map(e => readFileSync(e.path, "utf8"))).toEqual(["## Decisions\nfirst recap", "## Decisions\ncurrent recap"]);
  });
});

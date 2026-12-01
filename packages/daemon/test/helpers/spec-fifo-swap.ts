// workspaces-ah4: stand-ins for a spec file swapped for a FIFO between the judge's check and the read (see seat-spec-guarded-read.test.ts).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { expect } from "vitest";
import type { PathJudgeIo } from "../../src/domain/provider/codex/codex-mcp-servers.js";
import { PERMISSIVE_JUDGE_IO } from "./spec-source-trust.js";

/** A judge io that reports `swapped` (by real path) as the regular file `stand` was before the swap; the real file system otherwise. */
export function judgeSeesRegularFile(swapped: string, stand: string): PathJudgeIo {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return null; } };
  return {
    ...PERMISSIVE_JUDGE_IO,
    lstat: (p) => (real(p) === swapped && fs.lstatSync(p).isFIFO() ? fs.lstatSync(stand) : fs.lstatSync(p)),
    stat: (p) => (real(p) === swapped ? fs.statSync(stand) : fs.statSync(p)),
  };
}

/** Makes a FIFO at `file` and a child that writes `text` into it each time a reader opens it, while it is still a FIFO (so a plain
 *  read returns the text instead of blocking the worker, however many times the code under test reads it); the row's afterEach kills
 *  it. The guarded read opens the FIFO non-blocking only to fstat it and never reads it, so under it the row gets the refusal. */
export function fifoWithWriter(file: string, text: string): ChildProcess {
  expect(spawnSync("mkfifo", [file]).status, "premise: mkfifo made the FIFO").toBe(0);
  return spawn("sh", ["-c", 'while [ -p "$2" ]; do printf "%s" "$1" > "$2" || exit 0; done', "sh", text, file], { stdio: "ignore" });
}

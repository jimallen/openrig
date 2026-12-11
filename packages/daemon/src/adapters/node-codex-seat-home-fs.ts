import { randomBytes } from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import { guardedFileOpsFrom } from "./node-credential-file-ops.js";
import type { CodexSeatHomeFs } from "../domain/provider/codex/codex-seat-home.js";

export const nodeCodexSeatHomeFs: CodexSeatHomeFs = {
  guardedFiles: guardedFileOpsFrom(
    fsSync,
    () => (typeof process.getuid === "function" ? process.getuid() : -1),
    () => randomBytes(6).toString("hex"),
    () => process.pid,
  ),
  readlink: (p) => fs.readlink(p),
  symlink: (target, p) => fs.symlink(target, p),
  link: (src, dest) => fs.link(src, dest),
  unlink: (p) => fs.unlink(p),
  lstat: (p) => fs.lstat(p),
  realpath: (p) => fs.realpath(p),
  mkdir: (p, opts) => fs.mkdir(p, opts),
  copyFile: (src, dest) => fs.copyFile(src, dest),
  readdir: (p) => fs.readdir(p),
};

import fs from "node:fs";
import nodePath from "node:path";
import { randomBytes } from "node:crypto";
import type { SeatHomeAgentsFsOps, SeatHomePathKind } from "../domain/seat-home-agents.js";

function lstatKind(p: string): SeatHomePathKind {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return "symlink";
    if (st.isFile()) return "file";
    if (st.isDirectory()) return "dir";
    return "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function writeAtomic(targetPath: string, content: string): void {
  const dir = nodePath.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = nodePath.join(dir, `.${nodePath.basename(targetPath)}.tmp.${String(process.pid)}.${randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** Concrete `node:fs` adapter implementing the pure domain `SeatHomeAgentsFsOps` port. */
export const nodeSeatHomeAgentsFsOps: SeatHomeAgentsFsOps = {
  lstat: lstatKind,
  readFile: (p) => fs.readFileSync(p, "utf8"),
  mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
  writeFileAtomic: writeAtomic,
  removeFile: (p) => { fs.unlinkSync(p); },
};

// workspaces-rpg53: OS adapter for InotifyWatchReader (domain/host-inotify-watch.ts).
// Linux: fs.inotify.max_user_watches, and for every process of this uid the watches of each inotify descriptor, from
// /proc/<pid>/fdinfo/<fd>. It reads symlink targets (readlink /proc/<pid>/fd/<fd>) and fdinfo text only, never opening a
// descriptor itself. Other platforms have no inotify: "unsupported". A limit or /proc it cannot read is an error, never 0.

import * as fs from "node:fs";
import * as path from "node:path";
import type { InotifyWatchHolder, InotifyWatchObservation, InotifyWatchReader } from "../domain/host-inotify-watch.js";

export interface InotifyWatchReaderDeps {
  readonly platform?: NodeJS.Platform;
  /** The /proc root (tests point it at a fake tree). */
  readonly procRoot?: string;
  /** The watching user's uid (default: this process's). */
  readonly uid?: number;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The inotify watch lines of one fdinfo text. */
export function countInotifyWatchLines(fdinfo: string): number {
  let count = 0;
  for (const line of fdinfo.split("\n")) if (line.startsWith("inotify wd:")) count += 1;
  return count;
}

export function createNodeInotifyWatchReader(deps: InotifyWatchReaderDeps = {}): InotifyWatchReader {
  const platform = deps.platform ?? process.platform;
  const procRoot = deps.procRoot ?? "/proc";
  const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : -1);
  return {
    read(): Promise<InotifyWatchObservation> {
      if (platform !== "linux") return Promise.resolve({ kind: "unsupported", platform });
      let maxUserWatches: number;
      try {
        maxUserWatches = Number(fs.readFileSync(path.join(procRoot, "sys", "fs", "inotify", "max_user_watches"), "utf8").trim());
      } catch (err) {
        return Promise.resolve({ kind: "error", reason: `could not read max_user_watches: ${message(err)}` });
      }
      if (!Number.isInteger(maxUserWatches) || maxUserWatches <= 0) {
        return Promise.resolve({ kind: "error", reason: `max_user_watches is not a positive integer (${String(maxUserWatches)})` });
      }
      let entries: string[];
      try {
        entries = fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
      } catch (err) {
        return Promise.resolve({ kind: "error", reason: `could not list ${procRoot}: ${message(err)}` });
      }
      const holders: InotifyWatchHolder[] = [];
      let unreadableProcesses = 0;
      for (const name of entries) {
        const dir = path.join(procRoot, name);
        let fds: string[];
        try {
          if (fs.statSync(dir).uid !== uid) continue;
          fds = fs.readdirSync(path.join(dir, "fd"));
        } catch {
          unreadableProcesses += 1; // gone mid-read, or not readable: its watches are not counted
          continue;
        }
        let watches = 0;
        for (const fd of fds) {
          let target: string;
          try { target = fs.readlinkSync(path.join(dir, "fd", fd)); } catch { continue; }
          if (target !== "anon_inode:inotify") continue;
          try { watches += countInotifyWatchLines(fs.readFileSync(path.join(dir, "fdinfo", fd), "utf8")); } catch { /* closed while read */ }
        }
        if (watches > 0) holders.push({ pid: Number(name), watches });
      }
      return Promise.resolve({ kind: "ok", maxUserWatches, holders, unreadableProcesses });
    },
  };
}

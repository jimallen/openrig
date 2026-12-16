// workspaces-rrixp: a proof-source watcher test that fails because the host ran out of inotify watches (gate G93: one
// user held 506,991 of 524,288, mostly long-lived TypeScript language servers) looked like a flake: the tests assert the
// claim's state, and the watcher's own cause ("no live watch on N of the watched path(s) ... (inotify watch limit
// reached?)") never reached the log. These helpers put that cause and the user's watch headroom into the failure
// message. They read only symlink targets and /proc/<pid>/fdinfo (never an fd itself) and never throw.

import * as fs from "node:fs";

/** "inotify watches held by uid N: used of max (headroom h)", or why it could not be read. Linux only. */
export function inotifyWatchHeadroom(): string {
  if (process.platform !== "linux") return `inotify headroom: not measured on ${process.platform}`;
  let max: number;
  try {
    max = Number(fs.readFileSync("/proc/sys/fs/inotify/max_user_watches", "utf8").trim());
  } catch (err) {
    return `inotify headroom: could not read max_user_watches (${err instanceof Error ? err.message : String(err)})`;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : -1; // this process's uid; account reads stay in trusted-scaffold.ts
  let used = 0;
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch (err) {
    return `inotify headroom: could not list /proc (${err instanceof Error ? err.message : String(err)}); max_user_watches ${String(max)}`;
  }
  for (const pid of pids) {
    try {
      if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        let target: string;
        try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        if (target !== "anon_inode:inotify") continue;
        try {
          used += fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8").split("\n").filter((line) => line.startsWith("inotify wd:")).length;
        } catch { /* closed while read */ }
      }
    } catch { /* a process gone or not readable is not counted */ }
  }
  return `inotify watches held by uid ${String(uid)}: ${String(used)} of ${String(max)} (headroom ${String(max - used)})`;
}

/** The failure context for a claim that is not "watching": the watcher's own cause, then the watch headroom. */
export function watchFailureContext(observation: { readonly state: string; readonly cause?: string | undefined }): string {
  return `claim ${observation.state}${observation.cause === undefined ? "" : ` (cause: ${observation.cause})`}; ${inotifyWatchHeadroom()}`;
}

/** A message only for an observation that is about to fail a "watching" assertion, so a passing test reads nothing. */
export function unlessWatching(observation: { readonly state: string; readonly cause?: string | undefined }): string | undefined {
  return observation.state === "watching" ? undefined : watchFailureContext(observation);
}

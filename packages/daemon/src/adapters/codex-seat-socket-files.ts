// workspaces-hfdb.3: the seat-home files a Codex socket launch reads and writes (port: CodexSeatSocketFiles). Every check fails
// closed to `false` or `null`, which the launch reads as "launch on paste"; nothing here can fail a launch.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { codexSeatHomePath, codexSeatSocketPath } from "../domain/provider/codex/codex-seat-home.js";
import { CODEX_SEAT_PROFILE_NAME, codexSocketRestartAttemptFile, codexSocketRestartCauseFile, parseCodexSocketRestartCause, type CodexSeatSocketFiles }
  from "../domain/provider/codex/codex-seat-socket-launch.js";
import type { InPlaceRestartIo } from "../domain/seat-restart-in-place.js";
import { writeFileNoFollow } from "./no-follow-write.js";

/** A profile name that is a plain file name: what `-p` takes and what the seat home copies (no separator, no leading dot). */
const PLAIN_PROFILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export class NodeCodexSeatSocketFiles implements CodexSeatSocketFiles {
  private readonly openrigHome: string;
  private readonly uid: number;
  /** The no-follow stat the folder and file checks read; a test substitutes it to show another owner. */
  private readonly lstat: (file: string) => fs.Stats;
  constructor(
    openrigHome: string,
    uid: number = process.getuid?.() ?? -1,
    lstat: (file: string) => fs.Stats = (file) => fs.lstatSync(file),
  ) {
    this.openrigHome = openrigHome;
    this.uid = uid;
    this.lstat = lstat;
  }

  secureSeatHome(home: string): boolean {
    try {
      const st = this.lstat(home);
      if (!st.isDirectory() || st.uid !== this.uid) return false;
      if ((st.mode & 0o077) !== 0) closeFolder(home, st, this.uid);
      return this.ownedFolder(home);
    } catch {
      return false;
    }
  }

  seatPaths(sessionName: string): { home: string; socket: string } {
    return { home: codexSeatHomePath(this.openrigHome, sessionName), socket: codexSeatSocketPath(this.openrigHome, sessionName) };
  }

  prepareRunFolder(home: string): boolean {
    try {
      if (!this.ownedFolder(home)) return false;
      const run = path.join(home, "run");
      try { fs.mkdirSync(run, { mode: 0o700 }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false; }
      const st = this.lstat(run);
      return st.isDirectory() && st.uid === this.uid && (st.mode & 0o077) === 0;
    } catch {
      return false;
    }
  }

  readNamedProfile(home: string, name: string): string | null {
    if (!PLAIN_PROFILE_NAME.test(name) || name === CODEX_SEAT_PROFILE_NAME) return null;
    return readRegularFile(path.join(home, `${name}.config.toml`), "");
  }

  readSeatProfile(home: string): string | null {
    return readRegularFile(path.join(home, `${CODEX_SEAT_PROFILE_NAME}.config.toml`), null);
  }

  writeSeatProfile(home: string, toml: string): void {
    if (!this.ownedFolder(home)) throw new Error(`${home} is not this user's own folder closed to others, so the seat profile was not written`);
    const file = path.join(home, `${CODEX_SEAT_PROFILE_NAME}.config.toml`);
    // hfdb.3 review N2: an existing profile another user owns is refused before it is opened, and again at the opened file; an
    // existing file keeps its mode through O_CREAT, so the write makes it 0600 through the fd before anything is written.
    try {
      if (this.lstat(file).uid !== this.uid) throw new Error(`${file} is not this user's own file, so it was not written`);
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    writeFileNoFollow(file, toml, { owner: this.uid, mode: 0o600 });
  }

  /** A folder, not a link, this user's own, and not writable by group or world (hfdb.3 review N2: 0775 under a umask of 002). */
  private ownedFolder(dir: string): boolean {
    const st = this.lstat(dir);
    return st.isDirectory() && st.uid === this.uid && (st.mode & 0o022) === 0;
  }
}

/** hfdb.3 umask fix: make `dir` 0700 through a descriptor opened without following a link, and only when the opened folder is the one
 *  that was checked (same device and inode) and is this user's. A folder swapped in between is left alone (the check that follows refuses). */
function closeFolder(dir: string, checked: fs.Stats, uid: number): void {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (st.isDirectory() && st.dev === checked.dev && st.ino === checked.ino && st.uid === uid) fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

/** kox5 F1 re-review: the cause record a socket seat's wrapper leaves when a restart ends without paste (codexSocketRestartCauseFile).
 *  Cleared before a respawn (unlink removes a link itself, never its target; absent is the usual case) and read after an unproven
 *  resume, never through a link and never from anything but a regular file. */
export const codexSocketRestartCauseIo: Pick<InPlaceRestartIo, "clearRestartCause" | "prepareRestartCause" | "readRestartCause"> = {
  clearRestartCause(seatHome) {
    for (const file of [codexSocketRestartCauseFile(seatHome), codexSocketRestartAttemptFile(seatHome)]) {
      try { fs.unlinkSync(file); } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") return { cleared: false, reason: code ?? "unlink failed" };
      }
    }
    return { cleared: true };
  },
  prepareRestartCause(seatHome) {
    try {
      const id = randomBytes(16).toString("hex");
      const fd = fs.openSync(codexSocketRestartAttemptFile(seatHome), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.writeFileSync(fd, `${id}\n`); } finally { fs.closeSync(fd); }
      return { ok: true, id };
    } catch (err) {
      return { ok: false, reason: (err as NodeJS.ErrnoException).code ?? "attempt file could not be written" };
    }
  },
  readRestartCause(seatHome, attempt) {
    const text = readRegularFile(codexSocketRestartCauseFile(seatHome), null);
    return text === null ? null : parseCodexSocketRestartCause(text, attempt);
  },
};

/** A regular file's text, never through a link: `absent` when there is no file, null when it is a link, not a regular file or unreadable. */
function readRegularFile(file: string, absent: string | null): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? absent : null;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    return fs.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

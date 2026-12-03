// workspaces-hfdb.3: the seat-home files a Codex socket launch reads and writes (port: CodexSeatSocketFiles). Every check fails
// closed to `false` or `null`, which the launch reads as "launch on paste"; nothing here can fail a launch.
import fs from "node:fs";
import path from "node:path";
import { codexSeatHomePath, codexSeatSocketPath } from "../domain/provider/codex/codex-seat-home.js";
import { CODEX_SEAT_PROFILE_NAME, type CodexSeatSocketFiles } from "../domain/provider/codex/codex-seat-socket-launch.js";

/** A profile name that is a plain file name: what `-p` takes and what the seat home copies (no separator, no leading dot). */
const PLAIN_PROFILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export class NodeCodexSeatSocketFiles implements CodexSeatSocketFiles {
  constructor(
    private readonly openrigHome: string,
    private readonly uid: number = process.getuid?.() ?? -1,
    /** The no-follow stat the folder and file checks read; a test substitutes it to show another owner. */
    private readonly lstat: (file: string) => fs.Stats = (file) => fs.lstatSync(file),
  ) {}

  seatHomeSafe(home: string): boolean {
    try { return this.ownedFolder(home); } catch { return false; }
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
    const file = path.join(home, `${name}.config.toml`);
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? "" : null;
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

  writeSeatProfile(home: string, toml: string): void {
    if (!this.ownedFolder(home)) throw new Error(`${home} is not this user's own folder closed to others, so the seat profile was not written`);
    const file = path.join(home, `${CODEX_SEAT_PROFILE_NAME}.config.toml`);
    const notMine = () => new Error(`${file} is not this user's own file, so it was not written`);
    try { if (this.lstat(file).uid !== this.uid) throw notMine(); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    // As writeFileNoFollow (o9o.123): no link at the last component, no truncation before the checks, a regular file with one link.
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error(`${file} is not a regular file, so it was not written`);
      if (st.nlink > 1) throw new Error(`${file} has more than one hard link (nlink=${st.nlink}), so it was not written`);
      if (st.uid !== this.uid) throw notMine();
      // hfdb.3 review N2: an existing file keeps its mode through O_CREAT, so it is made 0600 here, before anything is written.
      fs.fchmodSync(fd, 0o600);
      fs.ftruncateSync(fd, 0);
      fs.writeFileSync(fd, toml, "utf-8");
    } finally { fs.closeSync(fd); }
  }

  /** A folder, not a link, this user's own, and not writable by group or world (hfdb.3 review N2: 0775 under a umask of 002). */
  private ownedFolder(dir: string): boolean {
    const st = this.lstat(dir);
    return st.isDirectory() && st.uid === this.uid && (st.mode & 0o022) === 0;
  }
}

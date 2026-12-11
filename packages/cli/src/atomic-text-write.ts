import { constants, writeFileSync, unlinkSync, lstatSync, readlinkSync, statSync, chmodSync, chownSync, openSync, closeSync, renameSync, fstatSync, fchmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

/** Publish complete text while retaining the previous file on a failed staged write. */
export function writeTextAtomically(path: string, content: string, label = "file"): void {
  // Keep stream/device semantics, including symlinks to pipes such as /dev/stdout.
  // Probing a FIFO for write access would deliver an empty EOF to its reader.
  const direct = statSync(path, { throwIfNoEntry: false });
  if (direct && !direct.isFile()) {
    writeFileSync(path, content, "utf-8");
    return;
  }
  let target = path;
  // Follow file links just as writeFileSync did; rename the target,
  // never the link. A dangling final target is still created normally.
  for (let depth = 0; ; depth++) {
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (!entry?.isSymbolicLink()) break;
    if (depth >= 40) throw Object.assign(new Error(`Too many ${label} symlinks`), { code: "ELOOP" });
    target = resolve(dirname(target), readlinkSync(target));
  }
  const existing = statSync(target, { throwIfNoEntry: false });
  // Match direct writes: a writable directory must not bypass a read-only
  // target. Opening without truncation also checks native ACL permissions.
  if (existing) closeSync(openSync(target, constants.O_WRONLY));
  const temporary = join(dirname(target), `.openrig.tmp-${randomUUID()}`);
  let owned = false;
  let canFallBack = true;
  try {
    // Atomic replacement requires directory create/rename permission. Keep
    // staged bytes private until the original ownership and mode are restored.
    // A replaced file is staged at 0600 from the start. A new file is created at
    // 0666 so the OS applies the umask or the directory's default ACL, exactly as
    // a direct write would; that mode is recorded, then the file is made 0600
    // before any byte is written and given the recorded mode back at the end.
    const fd = openSync(temporary, "wx", existing ? 0o600 : 0o666);
    owned = true;
    let createdMode = 0o600;
    if (!existing) {
      try {
        createdMode = fstatSync(fd).mode & 0o777;
        fchmodSync(fd, 0o600);
      } catch (error) { closeSync(fd); throw error; }
    }
    // A failed data write must never retry against the original file.
    canFallBack = false;
    try { writeFileSync(fd, content, "utf-8"); } finally { closeSync(fd); }
    canFallBack = true;
    if (existing && process.platform !== "win32") {
      const staged = statSync(temporary);
      if (staged.uid !== existing.uid || staged.gid !== existing.gid) {
        try { chownSync(temporary, existing.uid, existing.gid); }
        catch (error) {
          throw Object.assign(new Error(`Cannot preserve ${label} ownership at ${target}: ${(error as Error).message}`),
            { code: (error as NodeJS.ErrnoException).code });
        }
      }
    }
    // chown may clear permission bits, so apply the final mode afterward.
    chmodSync(temporary, existing ? existing.mode & 0o777 : createdMode);
    renameSync(temporary, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (canFallBack && (code === "EACCES" || code === "EPERM" || code === "EBUSY")) {
      // Preserve setups that permit writing the file but not replacing it,
      // such as an unwritable parent or a single-file bind mount.
      writeFileSync(target, content, "utf-8");
      return;
    }
    throw error;
  } finally {
    if (owned) try { unlinkSync(temporary); } catch { /* Renamed or already removed. */ }
  }
}

// workspaces-egy6.1: the files context's file system as a route sees it. startup.ts builds it once and server.ts puts it on every request's
// context; a route that needs the disk reads it through here, so a missing wiring is one named error, not a cast.
import { isFileIo, type FileIo } from "../domain/files/files-ports.js";

export function fileIoOf(c: { get: (key: string) => unknown }): FileIo {
  const io = c.get("fileIo");
  if (!isFileIo(io)) throw new Error("the file system is not wired into this app (createApp needs fileIo)");
  return io;
}

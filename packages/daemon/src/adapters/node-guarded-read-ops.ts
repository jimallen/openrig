import type { GuardedReadOps } from "../domain/credential-file.js";

/** The Node filesystem operations used by this adapter. */
export interface NodeFsReadLike {
  constants: { O_RDONLY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
  openSync(path: string, flags: number): number;
  fstatSync(fd: number): { isFile(): boolean; nlink: number; uid: number; mode: number; size: number; dev: number; ino: number };
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: null): number;
  closeSync(fd: number): void;
  lstatSync(path: string): { dev: number; ino: number };
  realpathSync(path: string): string;
}

/** GuardedReadOps over a node:fs-shaped module (the adapter passes node:fs). */
export function guardedReadOpsFrom(fs: NodeFsReadLike): GuardedReadOps {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  return {
    realpath: (path) => fs.realpathSync(path),
    openNoFollow: (path) => fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK),
    fstat: (fd) => {
      const st = fs.fstatSync(fd);
      return { isFile: st.isFile(), nlink: st.nlink, uid: st.uid, mode: st.mode, size: st.size, dev: st.dev, ino: st.ino };
    },
    read: (fd, buf, offset, length) => fs.readSync(fd, buf, offset, length, null),
    close: (fd) => { fs.closeSync(fd); },
    pathIdentity: (path) => {
      const l = fs.lstatSync(path);
      return { dev: l.dev, ino: l.ino };
    },
  };
}


// node:fs as the credential rule's file ports (workspaces-iqdj, moved out of domain/credential-file.ts). The rule's procedure branches on
// answers in its own words (NoFollowOpen, NameAt, RealPath, null for absent); this adapter is the one place node's errno codes are read
// and mapped to them. A code it does not recognise maps to the refusing answer ("unreadable", or a throw the procedure refuses on), never
// to "absent". Typed structurally over a node:fs-shaped module so a test can pass node:fs itself or a spread of it.

import type { CredentialFileOps, GuardedFileOps, NameAt, NameUnavailable, NoFollowOpen, OpenedFileFacts, RealPath } from "../domain/credential-file.js";

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** A failed no-follow open in the rule's words: ENOENT is absent; ELOOP (Linux) and EMLINK (macOS) are O_NOFOLLOW meeting a link. */
export function noFollowOpenFailure(err: unknown): NameUnavailable {
  const code = errnoCode(err);
  return code === "ENOENT" ? "absent" : code === "ELOOP" || code === "EMLINK" ? "symlink" : "unreadable";
}

/** The node:fs surface credentialFileOpsFrom uses. */
export interface NodeFsLike {
  constants: { O_RDONLY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
  openSync(path: string, flags: number): number;
  fstatSync(fd: number): { isFile(): boolean; nlink: number; uid: number; mode: number; size: number };
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: null): number;
  fchmodSync(fd: number, mode: number): void;
  closeSync(fd: number): void;
  lstatSync(path: string): { isSymbolicLink(): boolean };
  realpathSync(path: string): string;
}

/** CredentialFileOps over a node:fs-shaped module. */
export function credentialFileOpsFrom(fs: NodeFsLike, currentUid: () => number): CredentialFileOps {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  return {
    openNoFollow: (path): NoFollowOpen => {
      try {
        return { opened: true, fd: fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) };
      } catch (err) {
        return { opened: false, reason: noFollowOpenFailure(err) };
      }
    },
    fstat: (fd): OpenedFileFacts => {
      const st = fs.fstatSync(fd);
      return { isFile: st.isFile(), nlink: st.nlink, uid: st.uid, mode: st.mode, size: st.size };
    },
    read: (fd, buf, offset, length) => fs.readSync(fd, buf, offset, length, null),
    fchmod: (fd, mode) => { fs.fchmodSync(fd, mode); },
    close: (fd) => { fs.closeSync(fd); },
    nameAt: (path): NameAt => {
      try {
        return fs.lstatSync(path).isSymbolicLink() ? "link" : "not_link";
      } catch (err) {
        return errnoCode(err) === "ENOENT" ? "absent" : "unreadable";
      }
    },
    realpath: (path): RealPath => {
      try {
        return { resolved: true, path: fs.realpathSync(path) };
      } catch (err) {
        return { resolved: false, reason: errnoCode(err) === "ENOENT" ? "absent" : "unreadable" };
      }
    },
    currentUid,
  };
}

/** The node:fs surface guardedFileOpsFrom uses. */
export interface NodeFsWriteLike extends NodeFsLike {
  constants: NodeFsLike["constants"] & { O_WRONLY: number; O_CREAT: number; O_EXCL: number };
  openSync(path: string, flags: number, mode?: number): number;
  lstatSync(path: string): { isSymbolicLink(): boolean; mode: number; dev: number; ino: number };
  fstatSync(fd: number): { isFile(): boolean; nlink: number; uid: number; mode: number; size: number; dev: number; ino: number };
  writeFileSync(fd: number, data: string, encoding: "utf-8"): void;
  fsyncSync(fd: number): void;
  renameSync(from: string, to: string): void;
  rmSync(path: string, options: { force: true }): void;
}

/** GuardedFileOps over a node:fs-shaped module (see credentialFileOpsFrom). */
export function guardedFileOpsFrom(fs: NodeFsWriteLike, currentUid: () => number, randomSuffix: () => string, pid: () => number): GuardedFileOps {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  return {
    ...credentialFileOpsFrom(fs, currentUid),
    lstatMode: (path) => {
      try {
        const st = fs.lstatSync(path);
        return { mode: st.mode, isSymbolicLink: st.isSymbolicLink() };
      } catch (err) {
        if (errnoCode(err) === "ENOENT") return null;
        throw err;
      }
    },
    createExclusive: (path, mode) => fs.openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode),
    writeAll: (fd, content) => { fs.writeFileSync(fd, content, "utf-8"); },
    fsync: (fd) => { fs.fsyncSync(fd); },
    rename: (from, to) => { fs.renameSync(from, to); },
    removeQuiet: (path) => { fs.rmSync(path, { force: true }); },
    randomSuffix,
    pid,
    fdIdentity: (fd) => {
      const st = fs.fstatSync(fd);
      return { dev: st.dev, ino: st.ino, nlink: st.nlink };
    },
    pathEntry: (path) => {
      try {
        const st = fs.lstatSync(path);
        return { dev: st.dev, ino: st.ino, isSymbolicLink: st.isSymbolicLink() };
      } catch (err) {
        if (errnoCode(err) === "ENOENT") return null;
        throw err;
      }
    },
  };
}

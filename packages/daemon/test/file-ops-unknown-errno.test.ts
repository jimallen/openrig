// workspaces-iqdj (verify-sec N1): the three "null for absent, throw otherwise" lstat readers answer null only for ENOENT. Any other
// errno, or an error with no code at all, is thrown to the caller (the refusing outcome), never read as an absent entry.
import { describe, expect, it } from "vitest";
import { guardedFileOpsFrom } from "../src/adapters/node-credential-file-ops.js";
import { projectionFileOpsFrom, type NodeFsProjectionLike } from "../src/adapters/skill-catalog-tree-reads.js";

const errno = (code: string): Error => Object.assign(new Error(`synthetic ${code}`), { code });

const unused = (): never => { throw new Error("not used by the lstat readers"); };

/** A file system whose lstatSync throws `error`; nothing else is reached by these readers, and nothing touches the real disk. */
function fsWhoseLstatThrows(error: Error): NodeFsProjectionLike {
  return {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0, O_NONBLOCK: 0, O_WRONLY: 0, O_CREAT: 0, O_EXCL: 0 },
    lstatSync: (): never => { throw error; },
    openSync: unused, fstatSync: unused, readSync: unused, fchmodSync: unused, closeSync: unused, realpathSync: unused,
    writeFileSync: unused, fsyncSync: unused, renameSync: unused, rmSync: unused,
    mkdirSync: unused, mkdtempSync: unused, readdirSync: unused, writeSync: unused,
  };
}

const readers: ReadonlyArray<readonly [string, (error: Error) => (path: string) => unknown]> = [
  ["lstatMode (guardedFileOpsFrom)", (e) => (path) => guardedFileOpsFrom(fsWhoseLstatThrows(e), () => 1000, () => "x", () => 1).lstatMode(path)],
  ["pathEntry (guardedFileOpsFrom)", (e) => (path) => guardedFileOpsFrom(fsWhoseLstatThrows(e), () => 1000, () => "x", () => 1).pathEntry(path)],
  ["entryAt (projectionFileOpsFrom)", (e) => (path) => projectionFileOpsFrom(fsWhoseLstatThrows(e)).entryAt(path)],
];

describe.each(readers)("%s: only ENOENT is absent", (_name, readerWith) => {
  it("control: ENOENT is an absent entry (null)", () => {
    expect(readerWith(errno("ENOENT"))("/nowhere")).toBeNull();
  });

  it("EACCES is thrown, not read as absent", () => {
    const denied = errno("EACCES");
    expect(() => readerWith(denied)("/denied")).toThrow(denied);
  });

  it("an error with no code is thrown, not read as absent", () => {
    const bare = new Error("synthetic failure with no code");
    expect(() => readerWith(bare)("/broken")).toThrow(bare);
  });
});

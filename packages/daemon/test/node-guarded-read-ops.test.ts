import { describe, expect, it, vi } from "vitest";
import { guardedReadOpsFrom, type NodeFsReadLike } from "../src/adapters/node-guarded-read-ops.js";

function filesystem() {
  const stat = { isFile: () => true, nlink: 1, uid: 42, mode: 0o600, size: 3, dev: 7, ino: 11 };
  const fs = {
    constants: { O_RDONLY: 1, O_NOFOLLOW: 2, O_NONBLOCK: 4 },
    openSync: vi.fn(() => 17),
    fstatSync: vi.fn(() => stat),
    readSync: vi.fn(() => 3),
    closeSync: vi.fn(),
    lstatSync: vi.fn(() => ({ dev: 7, ino: 11 })),
    realpathSync: vi.fn(() => "/resolved/file"),
  } satisfies NodeFsReadLike;
  return fs;
}

describe("Node guarded read adapter", () => {
  it("opens the supplied path read-only, without following a link or blocking", () => {
    const fs = filesystem();
    expect(guardedReadOpsFrom(fs).openNoFollow("/input")).toBe(17);
    expect(fs.openSync).toHaveBeenCalledWith("/input", 1 | 2 | 4);
  });

  it("reads and closes the same descriptor and maps its file facts", () => {
    const fs = filesystem();
    const ops = guardedReadOpsFrom(fs);
    const buffer = new Uint8Array(8);
    expect(ops.fstat(17)).toEqual({ isFile: true, nlink: 1, uid: 42, mode: 0o600, size: 3, dev: 7, ino: 11 });
    expect(ops.read(17, buffer, 1, 3)).toBe(3);
    ops.close(17);
    expect(fs.fstatSync).toHaveBeenCalledWith(17);
    expect(fs.readSync).toHaveBeenCalledWith(17, buffer, 1, 3, null);
    expect(fs.closeSync).toHaveBeenCalledWith(17);
  });

  it("uses realpath and the name's own identity", () => {
    const fs = filesystem();
    const ops = guardedReadOpsFrom(fs);
    expect(ops.realpath("/input")).toBe("/resolved/file");
    expect(ops.pathIdentity("/input")).toEqual({ dev: 7, ino: 11 });
    expect(fs.realpathSync).toHaveBeenCalledWith("/input");
    expect(fs.lstatSync).toHaveBeenCalledWith("/input");
  });
});

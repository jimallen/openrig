// workspaces-39r49 L724 M1: pin that node-inotify-watch-reader never opens /proc/<pid>/fd/* descriptors
// (uses readlinkSync on fd/* and readFileSync on fdinfo/* only). Mocked node:fs only; never touches live /proc.
import { describe, expect, it, vi } from "vitest";

const fsCalls = vi.hoisted(() => ({
  openSyncCalls: [] as string[],
  openCalls: [] as string[],
  readFilePaths: [] as string[],
  readlinkPaths: [] as string[],
}));

vi.mock("node:fs", () => {
  const readFileSync = vi.fn((filePath: string) => {
    fsCalls.readFilePaths.push(filePath);
    if (filePath === "/fake-proc/sys/fs/inotify/max_user_watches") return "8192\n";
    if (filePath === "/fake-proc/4242/fdinfo/7") return "pos:\t0\ninotify wd:1 ino:10\ninotify wd:2 ino:20\n";
    throw Object.assign(new Error(`unexpected readFileSync(${filePath})`), { code: "ENOENT" });
  });
  const readdirSync = vi.fn((dirPath: string) => {
    if (dirPath === "/fake-proc") return ["4242", "self"];
    if (dirPath === "/fake-proc/4242/fd") return ["7", "8"];
    throw Object.assign(new Error(`unexpected readdirSync(${dirPath})`), { code: "ENOENT" });
  });
  const statSync = vi.fn((entryPath: string) => {
    if (entryPath === "/fake-proc/4242") return { uid: 1000 };
    throw Object.assign(new Error(`unexpected statSync(${entryPath})`), { code: "ENOENT" });
  });
  const readlinkSync = vi.fn((linkPath: string) => {
    fsCalls.readlinkPaths.push(linkPath);
    if (linkPath === "/fake-proc/4242/fd/7") return "anon_inode:inotify";
    if (linkPath === "/fake-proc/4242/fd/8") return "pipe:[12345]";
    throw Object.assign(new Error(`unexpected readlinkSync(${linkPath})`), { code: "ENOENT" });
  });
  const openSync = vi.fn((targetPath: string) => {
    fsCalls.openSyncCalls.push(targetPath);
    throw new Error(`must never open ${targetPath}`);
  });
  const open = vi.fn((targetPath: string) => {
    fsCalls.openCalls.push(targetPath);
    throw new Error(`must never open ${targetPath}`);
  });
  const closeSync = vi.fn(() => undefined);
  return {
    readFileSync,
    readdirSync,
    statSync,
    readlinkSync,
    openSync,
    open,
    closeSync,
    default: { readFileSync, readdirSync, statSync, readlinkSync, openSync, open, closeSync },
  };
});

import { createNodeInotifyWatchReader } from "../src/adapters/node-inotify-watch-reader.js";

describe("node-inotify-watch-reader never opens /proc/<pid>/fd/* (workspaces-39r49 L724 M1)", () => {
  it("reads symlink targets and fdinfo text without ever calling openSync/open or reading fd/* directly", async () => {
    fsCalls.openSyncCalls.length = 0;
    fsCalls.openCalls.length = 0;
    fsCalls.readFilePaths.length = 0;
    fsCalls.readlinkPaths.length = 0;

    const reader = createNodeInotifyWatchReader({ platform: "linux", procRoot: "/fake-proc", uid: 1000 });
    const observation = await reader.read();

    expect(observation).toEqual({
      kind: "ok",
      maxUserWatches: 8192,
      holders: [{ pid: 4242, watches: 2 }],
      unreadableProcesses: 0,
    });
    expect(fsCalls.openSyncCalls).toEqual([]);
    expect(fsCalls.openCalls).toEqual([]);
    expect(fsCalls.readlinkPaths).toEqual(["/fake-proc/4242/fd/7", "/fake-proc/4242/fd/8"]);
    expect(fsCalls.readFilePaths.some((p) => p.includes("/fd/"))).toBe(false);
    expect(fsCalls.readFilePaths).toEqual([
      "/fake-proc/sys/fs/inotify/max_user_watches",
      "/fake-proc/4242/fdinfo/7",
    ]);
  });
});

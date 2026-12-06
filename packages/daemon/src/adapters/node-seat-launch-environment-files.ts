import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, statSync, symlinkSync } from "node:fs";
import type { SeatLaunchEnvironmentFiles } from "../domain/seat-launch-environment.js";

/** Production filesystem adapter for SeatLaunchEnvironment and launchExecutable. */
export const nodeSeatLaunchEnvironmentFiles: SeatLaunchEnvironmentFiles = {
  readText: (filePath) => readFileSync(filePath, "utf8"),
  readFirstLine: (filePath) => {
    const fd = openSync(filePath, "r");
    try {
      const bytes = Buffer.alloc(512);
      return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf8").split("\n")[0]!;
    } finally {
      closeSync(fd);
    }
  },
  isExecutableFile: (filePath) => {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  },
  realpath: (filePath) => realpathSync(filePath),
  mkdirp: (dirPath) => {
    mkdirSync(dirPath, { recursive: true });
  },
  symlink: (target, linkPath) => {
    symlinkSync(target, linkPath);
  },
  readlink: (linkPath) => readlinkSync(linkPath),
  readdir: (dirPath) => readdirSync(dirPath),
};

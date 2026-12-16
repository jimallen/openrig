import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, statSync, symlinkSync } from "node:fs";
import type { RigLinkClaim, SeatLaunchEnvironmentFiles } from "../domain/seat-launch-environment.js";
import { errnoCode } from "./node-errno.js";

/** workspaces-ca02.4: the rig link's answer, mapped here once. EEXIST is exists; any other failure is rethrown exactly as it came. */
export function rigLinkClaimOf(attempt: () => void): RigLinkClaim {
  try {
    attempt();
    return { kind: "made" };
  } catch (err) {
    if (errnoCode(err) === "EEXIST") return { kind: "exists" };
    throw err;
  }
}

/** Production filesystem adapter for SeatLaunchEnvironment and launchExecutable. */
export const nodeSeatLaunchEnvironmentFiles: SeatLaunchEnvironmentFiles = {
  readText: (filePath) => readFileSync(filePath, "utf8"),
  readFirstLine: (filePath) => {
    const fd = openSync(filePath, "r");
    try {
      const bytes = Buffer.alloc(512);
      const text = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf8");
      const newline = text.indexOf("\n");
      return newline === -1 ? text : text.slice(0, newline);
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
  claimLink: (target, linkPath) => rigLinkClaimOf(() => { symlinkSync(target, linkPath); }),
  readlink: (linkPath) => readlinkSync(linkPath),
  readdir: (dirPath) => readdirSync(dirPath),
};

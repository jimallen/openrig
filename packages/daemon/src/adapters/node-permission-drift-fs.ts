import fs from "node:fs";
import nodePath from "node:path";
import type { HostEnvVars } from "../domain/host-environment.js";
import type { PermissionDriftFs } from "../domain/permission-drift.js";
import { ClaudePermissionModeCache } from "../domain/permission-drift-observer.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { readResultOf } from "./node-file-io.js";

export type AccessSync = (path: string, mode?: number) => void;

function commandAvailable(env: HostEnvVars, command: string): boolean {
  const pathValue = env["PATH"];
  if (!pathValue) return false;
  for (const entry of pathValue.split(nodePath.delimiter)) {
    if (!entry) continue;
    try {
      fs.accessSync(nodePath.join(entry, command), fs.constants.X_OK);
      return true;
    } catch {
      // Try the next PATH entry.
    }
  }
  return false;
}

export function createNodePermissionDriftFs(input: {
  env: HostEnvVars;
  permissionModes?: ClaudePermissionModeCache;
  accessSync?: AccessSync;
}): PermissionDriftFs {
  // Never warmed here, so its loader is never asked: a cache that cannot be read is UNKNOWN.
  const permissionModes = input.permissionModes ?? new ClaudePermissionModeCache(() => Promise.resolve(null), nodeMonotonicClock);
  const accessSync = input.accessSync ?? ((path: string, mode?: number) => {
    fs.accessSync(path, mode);
  });
  return {
    readFile: (path) => readResultOf(() => fs.readFileSync(path, "utf8")),
    cwdReadable: (path) => {
      try {
        accessSync(path, fs.constants.R_OK);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM") return false;
        throw error;
      }
    },
    commandAvailable: (command) => commandAvailable(input.env, command),
    claudePermissionModes: () => permissionModes.read(),
  };
}

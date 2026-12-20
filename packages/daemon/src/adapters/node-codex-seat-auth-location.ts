// workspaces-fuenh: metadata-only Node adapter for CodexSeatAuthLocation.
// Inspects `<seatHome>/auth.json` via lstatSync + readlinkSync only; NEVER opens or reads auth file contents.
import fs from "node:fs";
import path from "node:path";
import type { CodexSeatAuthLocation, CodexSeatAuthTarget } from "../domain/seat-login-homes/seat-login-homes.js";

export const nodeCodexSeatAuthLocation: CodexSeatAuthLocation = {
  inspect(seatHome: string): CodexSeatAuthTarget {
    const authPath = path.join(seatHome, "auth.json");
    let st: fs.Stats;
    try {
      st = fs.lstatSync(authPath);
    } catch {
      return { kind: "absent" };
    }
    if (st.isSymbolicLink()) {
      try {
        return { kind: "symlink", targetPath: fs.readlinkSync(authPath) };
      } catch {
        return { kind: "absent" };
      }
    }
    if (st.isFile()) {
      return { kind: "own_file" };
    }
    return { kind: "absent" };
  },
};

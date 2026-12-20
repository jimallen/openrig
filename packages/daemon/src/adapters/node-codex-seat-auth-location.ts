// workspaces-fuenh: metadata-only Node adapter for CodexSeatAuthLocation.
// Translates `<seatHome>/auth.json` lstatSync + readlinkSync metadata into domain CodexSeatAuthTarget facts;
// owns all filesystem link resolution at the adapter edge and NEVER opens or reads auth file contents.
import fs from "node:fs";
import path from "node:path";
import type { CodexSeatAuthLocation, CodexSeatAuthTarget } from "../domain/seat-login-homes/seat-login-homes.js";

export const nodeCodexSeatAuthLocation: CodexSeatAuthLocation = {
  resolve(seatHome: string): CodexSeatAuthTarget {
    const authPath = path.join(seatHome, "auth.json");
    let st: fs.Stats;
    try {
      st = fs.lstatSync(authPath);
    } catch {
      return { kind: "shared_default" };
    }
    if (st.isSymbolicLink()) {
      try {
        const targetPath = fs.readlinkSync(authPath);
        const targetHome = path.dirname(path.resolve(seatHome, targetPath));
        return targetHome === seatHome
          ? { kind: "seat_owned", home: seatHome }
          : { kind: "external_home", home: targetHome };
      } catch {
        return { kind: "shared_default" };
      }
    }
    if (st.isFile()) {
      return { kind: "seat_owned", home: seatHome };
    }
    return { kind: "shared_default" };
  },
};

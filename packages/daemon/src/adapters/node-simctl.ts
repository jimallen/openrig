// workspaces-pocg.3 step 4: the node implementation of the domain's SimctlExec (domain/simulator-lifecycle.ts): the real `xcrun simctl <args>`, bounded.
import { execFile } from "node:child_process";
import type { SimctlExec } from "../domain/simulator-lifecycle.js";

export const nodeSimctlExec: SimctlExec = (args) => {
  const timeout = args[0] === "erase" ? 120_000 : 20_000;
  return new Promise((resolve, reject) => {
    execFile("xcrun", ["simctl", ...args], { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (!err) { resolve(String(stdout)); return; }
      const failure: Error = err;
      reject(failure);
    });
  });
};

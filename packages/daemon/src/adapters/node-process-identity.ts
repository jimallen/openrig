// This Node process behind the domain ProcessIdentity port (workspaces-43k2.76 C0). The domain declares ProcessIdentity
// (domain/time-values.ts) and never reads process.pid or Date.now() itself; the composition root passes this.
import type { ProcessIdentity } from "../domain/time-values.js";

export const nodeProcessIdentity: ProcessIdentity = {
  pid: process.pid,
  now: () => Date.now(),
};

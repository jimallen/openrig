// default-home.ts — whether an OpenRig home is the account's own default state directory (`<account home>/.openrig`). Pure path rule.
//
// One rule for two guards: OF-208 lets only the default home's daemon run the real `xcrun simctl`, and workspaces-06u5 (decision D2) lets
// only a home that is NOT the default one open the loopback test listener. `userHome` is the account's home from the OS, not `$HOME`, so
// a harness that re-points HOME at a scratch directory is not mistaken for the real user.

import { join as joinPath, resolve as resolvePath } from "node:path";

/** Whether `openrigHome` is `<userHome>/.openrig`, compared as resolved paths. An empty argument is never the default home. */
export function isDefaultOpenRigHome(input: { userHome: string; openrigHome: string }): boolean {
  if (!input.userHome || !input.openrigHome) return false;
  return resolvePath(input.openrigHome) === resolvePath(joinPath(input.userHome, ".openrig"));
}

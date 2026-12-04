// default-home.ts — whether an OpenRig home is the account's own default state directory (`<account home>/.openrig`). Pure path rule.
//
// One rule for two guards: OF-208 lets only the default home's daemon run the real `xcrun simctl`, and workspaces-06u5 (decision D2) lets
// only a home that is NOT the default one open the loopback test listener. `userHome` is the account's home from the OS, not `$HOME`, so
// a harness that re-points HOME at a scratch directory is not mistaken for the real user.

import { join as joinPath, resolve as resolvePath } from "node:path";

/**
 * Whether `openrigHome` is `<userHome>/.openrig`, compared as resolved paths. An empty argument is never the default home.
 *
 * workspaces-06u5 N3: with `realPath` (the caller's adapter: where the OS opens a path), the two are also compared as real paths, so a
 * symlinked alias of the default home is the default home. A path the adapter cannot resolve fails closed: it counts as the default
 * home, which only ever withholds the loopback test listener (D2).
 */
export function isDefaultOpenRigHome(input: { userHome: string; openrigHome: string; realPath?: (path: string) => string }): boolean {
  if (!input.userHome || !input.openrigHome) return false;
  const defaultHome = joinPath(input.userHome, ".openrig");
  if (resolvePath(input.openrigHome) === resolvePath(defaultHome)) return true;
  if (!input.realPath) return false;
  try {
    return input.realPath(input.openrigHome) === input.realPath(defaultHome);
  } catch {
    return true;
  }
}

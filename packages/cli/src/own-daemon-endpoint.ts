// own-daemon-endpoint.ts — where this host's own daemon listens, for this home's clients (workspaces-06u5).
//
// The daemon listens only on this host's tailnet address (an explicit bind: one of them, D1; a test home: the loopback test listener, D2),
// and with no tailnet address it has no listener (D6). A client asks the daemon's own rule (resolveBindPlan, through the narrow
// `@openrig/daemon/daemon-endpoint` surface) with the inputs the daemon reads, so the client dials exactly where the listener is. This
// adapter only gathers those inputs: the interfaces, OPENRIG_TEST_LISTENER, the bind host and whether this home is the default one.

import { realpathSync } from "node:fs";
import { networkInterfaces, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  endpointOfBindPlan,
  isDefaultOpenRigHome,
  isOwnHostAddress,
  resolveBindPlan,
  tailnetAddressAmong,
  tailnetAddressesAmong,
  type DaemonEndpoint,
} from "@openrig/daemon/daemon-endpoint";
import { getOpenRigHome } from "./openrig-compat.js";

export type { DaemonEndpoint } from "@openrig/daemon/daemon-endpoint";

export interface OwnDaemonEndpointInput {
  port: number;
  /** The bind host the daemon is (or will be) given: --host, daemon.host from the config file, or OPENRIG_BIND_HOST. */
  bindHost?: string | undefined;
  /** This host's interface addresses; production reads os.networkInterfaces(). */
  interfaces?: readonly { address: string; internal: boolean }[];
  /** OPENRIG_TEST_LISTENER as the daemon will see it; production reads the environment. */
  testListener?: string | undefined;
  /** The account's home (the OS's, not $HOME) and this OpenRig home; production reads both. */
  userHome?: string;
  openrigHome?: string;
}

/**
 * Where the OS opens `path` (workspaces-06u5 N3): the real path of its longest existing prefix, then the parts that do not exist yet.
 * Throws when it cannot say (a dangling link, a `..` in the missing part, any error but ENOENT); the caller then fails closed.
 */
export function homeRealPath(path: string): string {
  let current = isAbsolute(path) ? path : resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      const step = basename(current);
      if (parent === current || step === ".." || step === ".") throw error;
      missing.unshift(step);
      current = parent;
    }
  }
}

function hostInterfaces(): { address: string; internal: boolean }[] {
  return Object.values(networkInterfaces()).flatMap((addrs) => addrs ?? []);
}

/** Where this home's daemon listens on this host, or none with the daemon's own reason (no tailnet address, or a refused bind). */
export function ownDaemonEndpoint(input: OwnDaemonEndpointInput): DaemonEndpoint {
  const interfaces = input.interfaces ?? hostInterfaces();
  const plan = resolveBindPlan({
    bindHostEnv: input.bindHost,
    routingHostEnv: undefined,
    tailscaleIp: tailnetAddressAmong(interfaces),
    hostTailnetAddresses: tailnetAddressesAmong(interfaces),
    testListenerEnv: "testListener" in input ? input.testListener : process.env["OPENRIG_TEST_LISTENER"],
    defaultHome: isDefaultOpenRigHome({
      userHome: input.userHome ?? userInfo().homedir,
      openrigHome: input.openrigHome ?? getOpenRigHome(),
      realPath: homeRealPath,
    }),
  });
  return endpointOfBindPlan(plan, input.port);
}

/**
 * Whether a daemon URL (or a bare host) names this machine: a loopback name or one of this host's own interface addresses, its tailnet
 * address included. The daemon listens only on the tailnet address, so a "local daemon" check by loopback alone would call this host's
 * own daemon remote. An unparseable URL is not this host.
 */
export function isOwnHostUrl(urlOrHost: string, interfaces: readonly { address: string }[] = hostInterfaces()): boolean {
  let host = urlOrHost;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrHost)) {
    try { host = new URL(urlOrHost).hostname; } catch { return false; }
  }
  return isOwnHostAddress(host, interfaces);
}

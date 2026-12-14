// workspaces-pocg.3: the node implementation of the domain's HostEnvironment port (domain/host-environment.ts). It answers as node:os does and judges
// nothing. The terminal host's kind is not node's to know: the composition root passes the one fact it holds (the chosen terminal adapter's kind).
import os from "node:os";
import type { HostEnvironment, HostKind } from "../domain/host-environment.js";
import { getCompatibleOpenRigPath, getOpenRigHome, resolveSharedDocsRigsRoot } from "../openrig-compat.js";
import { TMUX_CLIENT_ENV_KEYS } from "./tmux-server.js";

export function createNodeHostEnvironment(hostKind: () => HostKind): HostEnvironment {
  return {
    homeDir: () => os.homedir(),
    accountHomeDir: () => os.userInfo().homedir,
    openrigHome: () => getOpenRigHome(),
    statePath: (name) => getCompatibleOpenRigPath(name),
    sharedDocsRigsRoot: () => resolveSharedDocsRigsRoot(),
    tempDir: () => os.tmpdir(),
    hostKind,
    environment: () => process.env,
    terminalClientVariables: () => TMUX_CLIENT_ENV_KEYS,
  };
}

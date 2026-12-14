import os from "node:os";
import { TMUX_CLIENT_ENV_KEYS } from "../../src/adapters/tmux-server.js";
import { join } from "node:path";
import { getCompatibleOpenRigPath, getDefaultOpenRigPath, getOpenRigHome, resolveSharedDocsRigsRoot } from "../../src/openrig-compat.js";

/** Where a test's hosts.yaml is: the default the daemon used before the path became a parameter (the OpenRig home, read per call), so a test that points OPENRIG_HOME at a scratch folder still reads that folder. */
export const testHostRegistryPath = (): string => getDefaultOpenRigPath("hosts.yaml");
/** Where a test's shared-docs rigs folder is: what the daemon resolved before the root became a parameter (OPENRIG_SHARED_DOCS_ROOT, else the OpenRig home's shared-docs, read per call), so a test that points either at a scratch folder still reads that folder. */
export const testSharedDocsRigsRoot = (): string => resolveSharedDocsRigsRoot();
/** The state-folder answers a restore-check test used before they became a host's: the real OpenRig home and the legacy fallback, read per call (so OPENRIG_HOME at a scratch folder is followed). */
export const testStateHost = (): Pick<HostEnvironment, "openrigHome" | "statePath"> => ({ openrigHome: () => getOpenRigHome(), statePath: (name) => getCompatibleOpenRigPath(name) });
import type { HostEnvironment, HostKind } from "../../src/domain/host-environment.js";

/** A HostEnvironment for a test: each answer is fixed, and no test silently reads the real host's home. The home and the account's home answer fixture folders
 *  (a test that needs the real one passes it; hc-test-isolation forbids asking the account database). The temp directory answers the real one: tests
 *  make real scratch folders in it. The environment answers empty, so no test reads the real process environment by accident (workspaces-ilu0). */
export function fixedHostEnvironment(over: Partial<{ homeDir: string; accountHomeDir: string; openrigHome: string; statePath: (name: string) => string; sharedDocsRigsRoot: string; tempDir: string; hostKind: HostKind; environment: Readonly<Record<string, string | undefined>>; terminalClientVariables: readonly string[] }> = {}): HostEnvironment {
  return {
    homeDir: () => over.homeDir ?? "/fixture/home",
    accountHomeDir: () => over.accountHomeDir ?? "/fixture/account-home",
    openrigHome: () => over.openrigHome ?? "/fixture/home/.openrig",
    // The fixed answer for a state path: under the fixed home, never the legacy home (no test reads the real folder).
    statePath: (name) => over.statePath?.(name) ?? join(over.openrigHome ?? "/fixture/home/.openrig", name),
    sharedDocsRigsRoot: () => over.sharedDocsRigsRoot ?? join(over.openrigHome ?? "/fixture/home/.openrig", "shared-docs", "rigs"),
    tempDir: () => over.tempDir ?? os.tmpdir(),
    hostKind: () => over.hostKind ?? "tmux",
    environment: () => over.environment ?? {},
    // The real terminal adapter's names, so a test reads the scrub the daemon applies (workspaces-43k2.69).
    terminalClientVariables: () => over.terminalClientVariables ?? TMUX_CLIENT_ENV_KEYS,
  };
}

/** workspaces-o5hv: the host for a test that launches or hands over a seat, which may be a Codex seat. A Codex seat's own CODEX_HOME is made
 *  under the OpenRig home, and a launch now refuses when it cannot be made (it no longer falls back to the shared home), so this host answers
 *  the run's fixture-scoped OpenRig home (test/hermetic-env.setup.ts: a fresh temp folder, read per call) instead of the fixed "/fixture"
 *  folder that does not exist. Every other answer is the fixed one, and an hc double still answers hc. */
export function launchHostOf(adapter: object = {}): HostEnvironment {
  return { ...hostOfAdapter(adapter), openrigHome: () => getOpenRigHome() };
}

/** The HostEnvironment a test terminal double answers as: its own `hostKind` when it carries one (an hc stand-in), tmux otherwise. Startup builds the same
 *  from the real adapter (createNodeHostEnvironment(() => tmuxAdapter.hostKind)). */
export function hostOfAdapter(adapter: object): HostEnvironment {
  return { ...fixedHostEnvironment(), hostKind: () => (Reflect.get(adapter, "hostKind") === "hc" ? "hc" : "tmux") }; // read when asked: a test may make its double an hc host after the service is built
}

import os from "node:os";
import type { HostEnvironment, HostKind } from "../../src/domain/host-environment.js";

/** A HostEnvironment for a test: each answer is fixed, and no test silently reads the real host's home. The home and the account's home answer fixture folders
 *  (a test that needs the real one passes it; hc-test-isolation forbids asking the account database). The temp directory answers the real one: tests
 *  make real scratch folders in it. The environment answers empty, so no test reads the real process environment by accident (workspaces-ilu0). */
export function fixedHostEnvironment(over: Partial<{ homeDir: string; accountHomeDir: string; openrigHome: string; tempDir: string; hostKind: HostKind; environment: Readonly<Record<string, string | undefined>> }> = {}): HostEnvironment {
  return {
    homeDir: () => over.homeDir ?? "/fixture/home",
    accountHomeDir: () => over.accountHomeDir ?? "/fixture/account-home",
    openrigHome: () => over.openrigHome ?? "/fixture/home/.openrig",
    tempDir: () => over.tempDir ?? os.tmpdir(),
    hostKind: () => over.hostKind ?? "tmux",
    environment: () => over.environment ?? {},
  };
}

/** The HostEnvironment a test terminal double answers as: its own `hostKind` when it carries one (an hc stand-in), tmux otherwise. Startup builds the same
 *  from the real adapter (createNodeHostEnvironment(() => tmuxAdapter.hostKind)). */
export function hostOfAdapter(adapter: object): HostEnvironment {
  return { ...fixedHostEnvironment(), hostKind: () => (Reflect.get(adapter, "hostKind") === "hc" ? "hc" : "tmux") }; // read when asked: a test may make its double an hc host after the service is built
}

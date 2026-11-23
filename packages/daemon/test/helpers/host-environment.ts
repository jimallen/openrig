import os from "node:os";
import type { HostEnvironment, HostKind } from "../../src/domain/host-environment.js";

/** A HostEnvironment for a test: each answer is fixed. A member left out answers as the real host does, except the account's home: a test never asks the
 *  account database (hc-test-isolation), so that one answers a fixed fixture folder. */
export function fixedHostEnvironment(over: Partial<{ homeDir: string; accountHomeDir: string; tempDir: string; hostKind: HostKind }> = {}): HostEnvironment {
  return {
    homeDir: () => over.homeDir ?? os.homedir(),
    accountHomeDir: () => over.accountHomeDir ?? "/fixture/account-home",
    tempDir: () => over.tempDir ?? os.tmpdir(),
    hostKind: () => over.hostKind ?? "tmux",
  };
}

/** The HostEnvironment a test terminal double answers as: its own `hostKind` when it carries one (an hc stand-in), tmux otherwise. Startup builds the same
 *  from the real adapter (createNodeHostEnvironment(() => tmuxAdapter.hostKind)). */
export function hostOfAdapter(adapter: object): HostEnvironment {
  return { ...fixedHostEnvironment(), hostKind: () => (Reflect.get(adapter, "hostKind") === "hc" ? "hc" : "tmux") }; // read when asked: a test may make its double an hc host after the service is built
}

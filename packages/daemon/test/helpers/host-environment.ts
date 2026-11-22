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

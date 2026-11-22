import os from "node:os";
import type { HostEnvironment, HostKind } from "../../src/domain/host-environment.js";

/** A HostEnvironment for a test: each answer is fixed, and a member left out answers as the real host does. */
export function fixedHostEnvironment(over: Partial<{ homeDir: string; accountHomeDir: string; tempDir: string; hostKind: HostKind }> = {}): HostEnvironment {
  return {
    homeDir: () => over.homeDir ?? os.homedir(),
    accountHomeDir: () => over.accountHomeDir ?? os.userInfo().homedir,
    tempDir: () => over.tempDir ?? os.tmpdir(),
    hostKind: () => over.hostKind ?? "tmux",
  };
}

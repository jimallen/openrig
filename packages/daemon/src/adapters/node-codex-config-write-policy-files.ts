import fs from "node:fs";
import path from "node:path";
import type { HostEnvironment } from "../domain/host-environment.js";
import {
  createCodexConfigWritePolicy,
  judgeInstalled,
  type CodexConfigWritePolicy,
  type CodexConfigWritePolicyFacts,
} from "../domain/provider/codex/codex-config-write-policy.js";

/** Canonicalize `p`; the nearest existing ancestor is resolved when `p` does not exist yet. */
export function canonicalizeBestEffort(p: string): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function readPackageNameFromDisk(dir: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8")) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

function readSymlinkTargetFromDisk(p: string): string | undefined {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : undefined;
  } catch {
    return undefined;
  }
}

function passwdHome(host: Pick<HostEnvironment, "accountHomeDir">): string | null {
  try {
    const home = host.accountHomeDir();
    return home ? home : null;
  } catch {
    return null;
  }
}

/**
 * The policy for the daemon's start-up, and the one line saying what it judged and why, so a misjudged install shows
 * at start-up rather than at the first refused write. `moduleDir` is the directory of the start-up module (`dist/`
 * in a build); the code root is its parent.
 */
export function startupCodexConfigWritePolicy(
  moduleDir: string,
  openrigHome: string,
  host: Pick<HostEnvironment, "homeDir" | "accountHomeDir">,
  log: (line: string) => void = (line) => { console.log(line); },
): CodexConfigWritePolicy {
  const codeRoot = path.resolve(moduleDir, "..");
  const facts: CodexConfigWritePolicyFacts = {
    codeRoot,
    openrigHome,
    hostHome: passwdHome(host),
    processHome: host.homeDir(),
    readPackageName: readPackageNameFromDisk,
    canonicalize: canonicalizeBestEffort,
    symlinkTarget: readSymlinkTargetFromDisk,
  };
  const judged = judgeInstalled(facts);
  log(`[openrig] codex config write policy: ${judged.installed ? "installed daemon" : "not the installed daemon"} (${judged.reason}); code root ${codeRoot}, OPENRIG_HOME ${openrigHome}, account home ${facts.hostHome ?? "unreadable"}`);
  return createCodexConfigWritePolicy(facts);
}

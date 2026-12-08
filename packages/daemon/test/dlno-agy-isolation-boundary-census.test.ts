// workspaces-dlno.4: boundary census for agy per-seat HOME isolation, dlno.1 fence mutual exclusion,
// pure domain layering, startup wiring parity, and AGY_STATE_FOLDER credential protection.
// Threat line: Disabling the oc6z/dlno.1 global-hooks refusal without active symlink-free per-seat HOME isolation —
// or leaking an unguarded BASH_ENV into child test runners — lets operator hooks/permissions execute inside seats
// or corrupts child-process HOME.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderChildHomeRestoreScript } from "../src/domain/provider/agy/agy-seat-home.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");

function checkDomainPurity(text: string): string[] {
  const hits: string[] = [];
  if (/from\s+["'](?:node:)?fs(?:\/promises)?["']/.test(text)) hits.push("node:fs import");
  if (/from\s+["'](?:node:)?child_process["']/.test(text)) hits.push("node:child_process import");
  if (/from\s+["'][^"']*\/adapters\//.test(text)) hits.push("adapter import");
  return hits;
}

function checkRestoreScriptContract(text: string): string[] {
  const missing: string[] = [];
  if (!text.includes("unset BASH_ENV")) missing.push("unset BASH_ENV");
  if (!/\[ "\$\{?HOME(?::-)?\}?" = /.test(text)) missing.push("guarded HOME check");
  if (!/\[ "\$\{?XDG_CONFIG_HOME(?::-)?\}?" = /.test(text)) missing.push("guarded XDG_CONFIG_HOME check");
  return missing;
}

describe("workspaces-dlno.4 agy isolation boundary census (threat: disabling the oc6z/dlno.1 global-hooks refusal without active symlink-free per-seat HOME isolation — or leaking an unguarded BASH_ENV into child test runners — lets operator hooks/permissions execute inside seats or corrupts child-process HOME)", () => {
  it("keeps domain/provider/agy/agy-seat-home.ts pure (zero node:fs, child_process, or adapter imports)", () => {
    const domainSrc = read("packages/daemon/src/domain/provider/agy/agy-seat-home.ts");
    expect(checkDomainPurity(domainSrc)).toEqual([]);
    // Positive controls for the purity scanner
    expect(checkDomainPurity('import fs from "node:fs";')).toEqual(["node:fs import"]);
    expect(checkDomainPurity('import { x } from "../../../adapters/foo.js";')).toEqual(["adapter import"]);
  });

  it("enforces guarded restore-child-home.sh with unconditional unset BASH_ENV and checks positive/negative controls", () => {
    const rendered = renderChildHomeRestoreScript({
      seatHome: "/openrig/state/agy/impl@rig/home",
      seatXdgConfigHome: "/openrig/state/agy/impl@rig/home/.config",
      daemonHome: "/home/op",
      daemonXdgConfigHome: "/home/op/.config",
    });
    expect(checkRestoreScriptContract(rendered)).toEqual([]);
    // Negative control: dropping unset BASH_ENV is caught
    expect(checkRestoreScriptContract('if [ "${HOME:-}" = x ]; then export HOME=y; fi')).toContain("unset BASH_ENV");
  });

  it("gates dlno.1 fence lift in agy-protocol.ts strictly on perSeatHomeActive and enforces symlink lstat checks and exact conversation matching on per-seat home & copy-in", () => {
    const protocolSrc = read("packages/daemon/src/adapters/agy-protocol.ts");
    expect(protocolSrc).toContain("prepareAgyPerSeatHome");
    expect(protocolSrc).toContain("copyAgyConversationIntoSeatHome");
    expect(protocolSrc).toContain("matchesAgyConversationEntry");
    expect(protocolSrc).not.toContain("entry.startsWith(prefix)");
    expect(protocolSrc).toContain("perSeatHomeActive");
    expect(protocolSrc).toContain("fsOps.lstat");
  });

  it("wires daemonHome, per-seat home setup, preflight, and Option 3B explicit skill projection in parity across AgyRuntimeAdapter, AgyResumeAdapter, and startup.ts", () => {
    const runtimeSrc = read("packages/daemon/src/adapters/agy-runtime-adapter.ts");
    const resumeSrc = read("packages/daemon/src/adapters/agy-resume.ts");
    const startupSrc = read("packages/daemon/src/startup.ts");

    for (const [label, src] of [
      ["agy-runtime-adapter.ts", runtimeSrc],
      ["agy-resume.ts", resumeSrc],
    ] as const) {
      expect(src, label).toContain("isAgyPerSeatHomeActive");
      expect(src, label).toContain("prepareAgyPerSeatHome");
      expect(src, label).toContain("copyAgyConversationIntoSeatHome");
      expect(src, label).toContain("projectAgyExplicitSkills");
      expect(src, label).toContain("perSeatHomeActive");
    }

    expect(runtimeSrc).toContain("preflightAgyPerSeatHome");
    expect(runtimeSrc).toContain("preflightAgyExplicitSkills");
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?daemonHome/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\([\s\S]*?daemonHome/);
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?explicitSkillSources/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\([\s\S]*?explicitSkillSources/);
    expect(startupSrc).toMatch(/new AgyResumeAdapter\([\s\S]*?guardedRead:\s*nodeGuardedReadOps/);
    expect(startupSrc).toMatch(/new AgyRuntimeAdapter\([\s\S]*?guardedRead:\s*nodeGuardedReadOps/);
  });

  it("protects AGY_STATE_FOLDER ('state/agy') in instanceCredentialPaths", () => {
    const credSrc = read("packages/daemon/src/domain/instance-credential-paths.ts");
    expect(credSrc).toContain("AGY_STATE_FOLDER");
    expect(credSrc).toMatch(/AGY_STATE_FOLDER: string\s*=\s*path\.join\(["']state["'],\s*["']agy["']\)/);
  });
});

// workspaces-q0ygw.3.2 (EDG P3b): positional census pinning every site across packages/{daemon,cli,tui,ui}/src
// that decides a guarded_exec allowlist rule, executable safety rule, or tracked-spec provenance rule.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SRC_DIRS = ["packages/daemon/src", "packages/cli/src", "packages/tui/src", "packages/ui/src"] as const;

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function filesMatching(pattern: RegExp): string[] {
  const matched: string[] = [];
  for (const relDir of SRC_DIRS) {
    for (const file of walkTs(path.join(REPO_ROOT, relDir))) {
      const rel = path.relative(REPO_ROOT, file).replaceAll(path.sep, "/");
      if (pattern.test(readFileSync(file, "utf8"))) matched.push(rel);
    }
  }
  return matched.sort();
}

describe("workspaces-q0ygw.3.2 positional census", () => {
  it("only domain/workflow/workflow-guarded-exec-policy.ts decides allowlist parsing, matching, executable safety, and zero-trust policy verdicts", () => {
    expect(filesMatching(/\bfunction\s+(?:parseAllowedCommandsConfig|matchesAllowedCommand|isAllowedGuardedExecutable|evaluateGuardedExecPolicy)\b/)).toEqual([
      "packages/daemon/src/domain/workflow/workflow-guarded-exec-policy.ts",
    ]);
    expect(filesMatching(/\bFORBIDDEN_GUARDED_EXEC_EXECUTABLES\b/)).toEqual([
      "packages/daemon/src/domain/workflow/ports.ts",
      "packages/daemon/src/domain/workflow/workflow-guarded-exec-policy.ts",
    ]);
  });

  it("only adapters/node-workflow-provenance.ts inspects on-disk/git workflow spec provenance and only adapters/settings-guarded-exec-policy-reader.ts reads operator policy", () => {
    expect(filesMatching(/\bclass\s+NodeWorkflowSpecProvenanceReader\b|\bimplements\s+WorkflowSpecProvenanceReader\b/)).toEqual([
      "packages/daemon/src/adapters/node-workflow-provenance.ts",
    ]);
    expect(filesMatching(/\bclass\s+SettingsGuardedExecPolicyReader\b|\bimplements\s+GuardedExecPolicyReader\b/)).toEqual([
      "packages/daemon/src/adapters/settings-guarded-exec-policy-reader.ts",
    ]);
    expect(filesMatching(/\bclass\s+NodeGuardedExecutableResolver\b|\bimplements\s+GuardedExecutableResolver\b/)).toEqual([
      "packages/daemon/src/adapters/node-guarded-executable-resolver.ts",
    ]);
  });

  it("only domain/workflow/workflow-spec-cache.ts parses guarded_exec YAML and only domain/workflow/workflow-validator.ts enforces step-0 guarded_exec refusal", () => {
    expect(filesMatching(/\bWORKFLOW_GUARDED_EXEC_KEYS\b/)).toEqual([
      "packages/daemon/src/domain/workflow/ports.ts",
      "packages/daemon/src/domain/workflow/workflow-spec-cache.ts",
    ]);
    expect(filesMatching(/\bguarded_exec_step0_forbidden\b/)).toEqual([
      "packages/daemon/src/domain/workflow/workflow-validator.ts",
    ]);
  });
});

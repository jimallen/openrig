// workspaces-q0ygw.3.1 (EDG P3a): positional census pinning the single authoritative decision site for each new Phase 3a rule across
// packages/{daemon,cli,tui,ui}/src.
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

describe("workspaces-q0ygw.3.1 positional census", () => {
  it("only domain/edg/edg-validator.ts mints GraphSpec/ContinuationGraphSpec and validates continuation/guarded_exec profiles", () => {
    expect(filesMatching(/\bas\s+(?:GraphSpec|ContinuationGraphSpec)\b/)).toEqual([
      "packages/daemon/src/domain/edg/edg-validator.ts",
    ]);
    expect(filesMatching(/\bfunction\s+validate(?:Graph|ContinuationGraph|GuardedExecGuard)\b/)).toEqual([
      "packages/daemon/src/domain/edg/edg-validator.ts",
    ]);
    expect(filesMatching(/SUCCESSOR_REF_PREFIX/)).toEqual([
      "packages/daemon/src/domain/edg/edg-types.ts",
      "packages/daemon/src/domain/edg/edg-validator.ts",
      "packages/daemon/src/domain/edg/ports.ts",
      "packages/daemon/src/edg-surface.ts",
    ]);
  });

  it("only domain/edg/edg-guards.ts evaluates queue_exit_eq / acceptance_verdict_in and resolves QueueItemTarget / RigActionSpec", () => {
    expect(filesMatching(/\bcase\s+"(?:queue_exit_eq|acceptance_verdict_in)"/)).toEqual([
      "packages/daemon/src/domain/edg/edg-guards.ts",
      "packages/daemon/src/domain/edg/edg-validator.ts",
    ]);
    expect(filesMatching(/\bfunction\s+resolve(?:QueueItemTarget|RigAction)\b/)).toEqual([
      "packages/daemon/src/domain/edg/edg-guards.ts",
    ]);
  });

  it("only domain/edg/edg-certificate.ts mints SubstitutionCertificate and only domain/edg/edg-run.ts parses edgRun bypassedBoundary", () => {
    expect(filesMatching(/\bfunction\s+certificateFor\b/)).toEqual([
      "packages/daemon/src/domain/edg/edg-certificate.ts",
    ]);
    expect(filesMatching(/\bBYPASSED_BOUNDARY_SET\b/)).toEqual([
      "packages/daemon/src/domain/edg/edg-run.ts",
    ]);
  });
});

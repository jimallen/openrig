// workspaces-q0ygw.3.3 (EDG P3d): positional census pinning every site across packages/{daemon,cli,tui,ui}/src
// that defines the closed-state queue helper (`isClosedState`) or fires/commits EDG queue continuations.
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

describe("workspaces-q0ygw.3.3 positional census", () => {
  it("only domain/queue/queue-states.ts defines isClosedState and isOpenState", () => {
    expect(filesMatching(/\bfunction\s+(?:isClosedState|isOpenState)\b/)).toEqual([
      "packages/daemon/src/domain/queue/queue-states.ts",
    ]);
  });

  it("only domain/edg-continuation/edg-continuation-service.ts decides continuation transitions and only adapters/sqlite-edg-continuation-composition.ts commits them", () => {
    expect(filesMatching(/\bfunction\s+(?:decideContinuationTransition|validateContinuationWatchedScope|bindContinuationWireRoot)\b/)).toEqual([
      "packages/daemon/src/domain/edg-continuation/edg-continuation-service.ts",
    ]);
    expect(filesMatching(/\bclass\s+SqliteEdgContinuationCommitter\b|\bimplements\s+EdgContinuationCommitter\b/)).toEqual([
      "packages/daemon/src/adapters/sqlite-edg-continuation-composition.ts",
    ]);
  });

  it("QueueRepository never imports domain/edg or domain/edg-continuation (INV-QUEUE-DECOUPLED)", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages/daemon/src/domain/queue-repository.ts"), "utf8");
    expect(src).not.toMatch(/domain\/edg|\.\.?\/edg(?:-continuation)?\//);
  });
});

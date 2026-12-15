// workspaces-ueusm (43k2 G21, F508): positional census for GraphRun brand minting and edgRun document parsing.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("workspaces-ueusm positional census", () => {
  it("only domain/edg/edg-run.ts mints GraphRun or parses edgRun documents across packages/*/src", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const srcDirs = ["packages/daemon/src", "packages/cli/src", "packages/tui/src", "packages/ui/src"];
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const brandMintFiles: string[] = [];
    const edgRunDocFiles: string[] = [];
    for (const relDir of srcDirs) {
      for (const file of walk(path.join(repoRoot, relDir))) {
        const rel = path.relative(repoRoot, file).replaceAll(path.sep, "/");
        const content = readFileSync(file, "utf8");
        if (/\bas\s+GraphRun\b|\b__edgValidatedRun\b/.test(content)) brandMintFiles.push(rel);
        if (/\bedgRun\b/.test(content)) edgRunDocFiles.push(rel);
      }
    }
    expect(brandMintFiles).toEqual(["packages/daemon/src/domain/edg/edg-run.ts"]);
    expect(edgRunDocFiles).toEqual(["packages/daemon/src/domain/edg/edg-run.ts"]);
  });
});

import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  estimateSeatPrefixFootprint,
  extractSkillFrontmatterBytes,
  MCP_TOOL_SCHEMA_HEURISTIC_TOKENS,
} from "../src/domain/seat-prefix-footprint.js";
import { rigPreflight } from "../src/domain/rigspec-preflight.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const SPECS_DIR = resolve(PACKAGE_DIR, "specs");

describe("HarnessTax 3E.1 — pure domain seat prefix token footprint estimator", () => {
  it("extracts only YAML frontmatter bytes for progressive-disclosure skills", () => {
    const md = "---\nname: demo\ndescription: short summary\n---\n\n" + "body ".repeat(500);
    const fmBytes = extractSkillFrontmatterBytes(md);
    expect(fmBytes).toBeLessThan(100);
    expect(fmBytes).toBe(Buffer.byteLength("---\nname: demo\ndescription: short summary\n---\n", "utf8"));
  });

  it("reports deferred ~0 MCP eager prefix for Claude Code and explicit heuristics for eager runtimes", () => {
    const claude = estimateSeatPrefixFootprint({
      logicalId: "dev.build",
      runtime: "claude-code",
      cultureBytes: 400,
      guidanceAndStartupBytes: 800,
      skillsFrontmatterBytes: 200,
      allowlistedMcpToolCount: 3,
      staticMcpFragmentCount: 1,
    });
    expect(claude.mcpHeuristicTokens).toBe(0);
    expect(claude.mcpNote).toContain("deferred");
    expect(claude.totalEstimatedTokens).toBe(100 + 200 + 50);

    const pi = estimateSeatPrefixFootprint({
      logicalId: "dev.pi",
      runtime: "pi",
      cultureBytes: 400,
      guidanceAndStartupBytes: 800,
      skillsFrontmatterBytes: 200,
      allowlistedMcpToolCount: 2,
      staticMcpFragmentCount: 0,
    });
    expect(pi.mcpHeuristicTokens).toBe(2 * MCP_TOOL_SCHEMA_HEURISTIC_TOKENS);
    expect(pi.mcpNote).toContain("heuristic estimate");
    expect(pi.totalEstimatedTokens).toBe(100 + 200 + 50 + 2 * MCP_TOOL_SCHEMA_HEURISTIC_TOKENS);

    const unbounded = estimateSeatPrefixFootprint({
      logicalId: "res.synth",
      runtime: "codex",
      cultureBytes: 0,
      guidanceAndStartupBytes: 0,
      skillsFrontmatterBytes: 0,
      allowlistedMcpToolCount: 0,
      staticMcpFragmentCount: 1,
    });
    expect(unbounded.mcpHeuristicTokens).toBe(0);
    expect(unbounded.mcpNote).toContain("unbounded static fragment");
  });

  it("rigPreflight emits seatFootprints only when includeFootprints is true and stays backward-compatible when omitted", async () => {
    const starterDir = join(SPECS_DIR, "rigs/launch/starter");
    const yaml = readFileSync(join(starterDir, "rig.yaml"), "utf8");
    const fsOps = lexicalAgentFs({
      readFile: (p: string) => readFileSync(p, "utf8"),
      exists: (p: string) => existsSync(p),
    });
    const baseInput = {
      host: fixedHostEnvironment(),
      rigSpecYaml: yaml,
      rigRoot: starterDir,
      cwdOverride: starterDir,
      fsOps,
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS,
    };

    const withoutFootprints = await rigPreflight(baseInput);
    expect(withoutFootprints.ready).toBe(true);
    expect(withoutFootprints.seatFootprints).toBeUndefined();

    const withFootprints = await rigPreflight({ ...baseInput, includeFootprints: true });
    expect(withFootprints.ready).toBe(true);
    expect(withFootprints.seatFootprints?.map((f) => f.logicalId)).toEqual(["dev.build", "dev.review"]);
    for (const f of withFootprints.seatFootprints ?? []) {
      expect(f.cultureTokens).toBeGreaterThan(0);
      expect(f.totalEstimatedTokens).toBeGreaterThan(0);
      // Starter coding/QA seats have no default MCP after Wave 1 (1A).
      expect(f.mcpNote).toBe("none");
    }
  });
});

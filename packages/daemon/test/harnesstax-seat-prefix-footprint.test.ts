import fs from "node:fs";
import os from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  auditSeatPrefixFootprints,
  estimateSeatPrefixFootprint,
  extractSkillFrontmatterBytes,
  MCP_TOOL_SCHEMA_HEURISTIC_TOKENS,
} from "../src/domain/seat-prefix-footprint.js";
import { rigPreflight } from "../src/domain/rigspec-preflight.js";
import { guardedAgentRefFsOps } from "../src/adapters/node-guarded-file-reader.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { must } from "./helpers/must.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const SPECS_DIR = resolve(PACKAGE_DIR, "specs");

describe("HarnessTax 3E.1 (U5) — pure domain seat prefix token footprint estimator & guarded reads", () => {
  const temps: string[] = [];
  afterAll(() => {
    for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
  });

  it("extracts only YAML frontmatter bytes for progressive-disclosure skills", () => {
    const md = "---\nname: demo\ndescription: short summary\n---\n\n" + "body ".repeat(500);
    const fmBytes = extractSkillFrontmatterBytes(md);
    expect(fmBytes).toBeLessThan(100);
    expect(fmBytes).toBe(Buffer.byteLength("---\nname: demo\ndescription: short summary\n---\n", "utf8"));
  });

  it("F4: reports mcpEstimatedTokens (deferred=0 on Claude, heuristic on allowlisted, null + mcpUnbounded=true on static fragments)", () => {
    const claude = estimateSeatPrefixFootprint({
      logicalId: "dev.build",
      runtime: "claude-code",
      cultureBytes: 400,
      guidanceAndStartupBytes: 800,
      skillsFrontmatterBytes: 200,
      allowlistedMcpToolCount: 3,
      staticMcpFragmentCount: 1,
    });
    expect(claude.mcpEstimatedTokens).toBe(0);
    expect(claude.mcpUnbounded).toBe(false);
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
    expect(pi.mcpEstimatedTokens).toBe(2 * MCP_TOOL_SCHEMA_HEURISTIC_TOKENS);
    expect(pi.mcpUnbounded).toBe(false);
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
    expect(unbounded.mcpEstimatedTokens).toBeNull();
    expect(unbounded.mcpUnbounded).toBe(true);
    expect(unbounded.mcpNote).toContain("unbounded static fragment");

    const advisories = auditSeatPrefixFootprints([pi, unbounded], 500);
    expect(advisories.some((a) => a.kind === "prefix_budget_exceeded" && a.logicalId === "dev.pi")).toBe(true);
    expect(advisories.some((a) => a.kind === "mcp_prefix_unbounded" && a.logicalId === "res.synth")).toBe(true);
  });

  it("rigPreflight emits seatFootprints only when opted in and preserves exact warning order (kills warning-order mutant)", async () => {
    const starterDir = join(SPECS_DIR, "rigs/launch/starter");
    const yaml = fs.readFileSync(join(starterDir, "rig.yaml"), "utf8");
    const fsOps = lexicalAgentFs({
      readFile: (p: string) => fs.readFileSync(p, "utf8"),
      exists: (p: string) => fs.existsSync(p),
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
    expect(withFootprints.warnings).toEqual(withoutFootprints.warnings);
    expect(withFootprints.warnings.length).toBeGreaterThanOrEqual(2);
    // Pin exact emission order: permission_policy discovery warnings appear in member order at the tail.
    const policyIndices = withFootprints.warnings
      .map((w, idx) => (w.includes("permission_policy") ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(policyIndices.length).toBe(2);
    expect(withFootprints.warnings[must(policyIndices[0])]).toContain("dev.build");
    expect(withFootprints.warnings[must(policyIndices[1])]).toContain("dev.review");

    expect(withFootprints.seatFootprints?.map((f) => f.logicalId)).toEqual(["dev.build", "dev.review"]);
    for (const f of withFootprints.seatFootprints ?? []) {
      expect(f.cultureTokens).toBeGreaterThan(0);
      expect(f.totalEstimatedTokens).toBeGreaterThan(0);
      expect(f.mcpUnbounded).toBe(false);
      expect(f.unmeasuredFiles).toEqual([]);
      expect(f.mcpNote).toBe("none");
    }

    // Pin relative order across warning families: permission_policy discovery warnings
    // MUST precede model_overrides discovery warnings (kills warning-order swap mutant).
    const multiFamilyYaml = yaml.replace(
      "    edges:",
      [
        "      - id: probe",
        '        agent_ref: "local:../../../agents/development/qa"',
        "        runtime: pi",
        "        profile: default",
        '        cwd: "."',
        "        model_overrides:",
        "          openai-codex:",
        "            gpt-6-luna:",
        "              contextWindow: 820000",
        "    edges:",
      ].join("\n"),
    );
    const multiRes = await rigPreflight({ ...baseInput, rigSpecYaml: multiFamilyYaml, includeFootprints: true });
    expect(multiRes.ready).toBe(true);
    const permIndices = multiRes.warnings
      .map((w, idx) => (w.includes("permission_policy") ? idx : -1))
      .filter((idx) => idx >= 0);
    const overrideIndices = multiRes.warnings
      .map((w, idx) => (w.includes("model_overrides") ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(permIndices.length).toBeGreaterThan(0);
    expect(overrideIndices.length).toBeGreaterThan(0);
    expect(Math.max(...permIndices)).toBeLessThan(Math.min(...overrideIndices));
  });

  it("F3: refuses to count symlinked startup files escaping outside resolved spec sources and reports missing files", async () => {
    const tmp = fs.mkdtempSync(join(os.tmpdir(), "htax-u5-guarded-"));
    temps.push(tmp);
    const outsideFile = join(tmp, "outside-secret.md");
    fs.writeFileSync(outsideFile, "X".repeat(40_000), "utf8");

    const rigDir = join(tmp, "rig");
    const agentDir = join(rigDir, "agents", "worker");
    fs.mkdirSync(join(agentDir, "guidance"), { recursive: true });
    fs.writeFileSync(join(rigDir, "CULTURE.md"), "# Team culture\n", "utf8");
    fs.writeFileSync(join(agentDir, "guidance", "role.md"), "# Worker role\n", "utf8");
    fs.symlinkSync(outsideFile, join(agentDir, "guidance", "leaked.md"));
    fs.writeFileSync(
      join(agentDir, "agent.yaml"),
      [
        "name: worker",
        'version: "1.0.0"',
        "resources:",
        "  guidance:",
        "    - id: role",
        "      path: guidance/role.md",
        "profiles:",
        "  default:",
        "    uses:",
        "      guidance: [role]",
        "startup:",
        "  files:",
        "    - path: guidance/role.md",
        "      delivery_hint: send_text",
        "      required: true",
        "    - path: guidance/leaked.md",
        "      delivery_hint: send_text",
        "      required: false",
        "    - path: guidance/missing.md",
        "      delivery_hint: send_text",
        "      required: false",
      ].join("\n"),
      "utf8",
    );
    const rigYaml = [
      'version: "0.2"',
      "name: guarded-test",
      "culture_file: CULTURE.md",
      "pods:",
      "  - id: dev",
      "    label: Dev",
      "    members:",
      "      - id: build",
      '        agent_ref: "local:agents/worker"',
      "        runtime: claude-code",
      "        profile: default",
      '        cwd: "."',
      "    edges: []",
      "edges: []",
    ].join("\n");
    fs.writeFileSync(join(rigDir, "rig.yaml"), rigYaml, "utf8");

    const realFsOps = {
      readFile: (p: string) => fs.readFileSync(p, "utf8"),
      exists: (p: string) => fs.existsSync(p),
      ...guardedAgentRefFsOps,
      agentsReleaseRoot: "/nonexistent-openrig-test-agents-release/current",
    };

    const result = await rigPreflight({
      host: fixedHostEnvironment(),
      rigSpecYaml: rigYaml,
      rigRoot: rigDir,
      cwdOverride: rigDir,
      fsOps: realFsOps,
      includeFootprints: true,
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      catalogGitReads: NODE_CATALOG_GIT_READS,
      catalogTreeReads: NODE_CATALOG_TREE_READS,
    });

    const seat = result.seatFootprints?.find((f) => f.logicalId === "dev.build");
    expect(seat).toBeDefined();
    // The 40,000-byte outside file (~10,000 tokens) MUST NOT be counted!
    expect(must(seat).guidanceAndStartupTokens).toBeLessThan(100);
    expect(must(seat).unmeasuredFiles.some((entry) => entry.includes("leaked.md") && entry.includes("escapes resolved spec sources"))).toBe(true);
    expect(must(seat).unmeasuredFiles.some((entry) => entry.includes("missing.md") && entry.includes("not_found"))).toBe(true);
  });
});

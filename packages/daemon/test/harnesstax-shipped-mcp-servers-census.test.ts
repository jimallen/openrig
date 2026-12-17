import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveAgentRef } from "../src/domain/agent-resolver.js";
import { resolveNodeConfig } from "../src/domain/profile-resolver.js";
import { planProjection } from "../src/domain/projection-planner.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import type { RigSpec, RigSpecPod, RigSpecPodMember } from "../src/domain/rigspec-types.js";

const SPECS_ROOT = fileURLToPath(new URL("../specs", import.meta.url));
const fsOps = lexicalAgentFs({ readFile: (p: string) => readFileSync(p, "utf8"), exists: existsSync });

const OPT_IN_MCP_ROLES = new Set(["analyst", "synthesizer", "pm", "advisor.lead"]);
const EXPECTED_OPT_IN_SERVERS = ["context7", "exa"] as const;

export function parseClaudeMcpServers(rawJson: string): string[] {
  const parsed: unknown = JSON.parse(rawJson);
  if (typeof parsed !== "object" || parsed === null || !("mcpServers" in parsed)) {
    return [];
  }
  const { mcpServers } = parsed as { mcpServers?: unknown };
  if (typeof mcpServers !== "object" || mcpServers === null || Array.isArray(mcpServers)) {
    return [];
  }
  return Object.keys(mcpServers).sort();
}

export function parseClaudeEnabledMcpServers(rawJson: string): string[] {
  const parsed: unknown = JSON.parse(rawJson);
  if (typeof parsed !== "object" || parsed === null || !("enabledMcpjsonServers" in parsed)) {
    return [];
  }
  const { enabledMcpjsonServers } = parsed as { enabledMcpjsonServers?: unknown };
  if (!Array.isArray(enabledMcpjsonServers)) {
    return [];
  }
  return enabledMcpjsonServers.filter((item): item is string => typeof item === "string").sort();
}

export function parseCodexMcpServers(rawToml: string): string[] {
  const names: Set<string> = new Set();
  for (const rawLine of rawToml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const match = /^\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*\]$/.exec(line);
    if (!match) continue;
    const name = match[1] ?? match[2] ?? match[3];
    if (name) names.add(name);
  }
  return [...names].sort();
}

export function parsePiMcpServers(rawJson: string): string[] {
  return parseClaudeMcpServers(rawJson);
}

export interface RoleMcpInventory {
  claudeMcpServers: string[];
  claudeEnabledMcpServers: string[];
  codexMcpServers: string[];
  piMcpServers: string[];
}

export function assertExactRoleMcpServers(
  roleLabel: string,
  actual: RoleMcpInventory,
  expectedServers: readonly string[],
): void {
  const expected = [...expectedServers].sort();
  expect(actual.claudeMcpServers, `${roleLabel}: Claude claude_mcp_fragment servers`).toEqual(expected);
  expect(actual.claudeEnabledMcpServers, `${roleLabel}: Claude claude_settings_fragment enabledMcpjsonServers`).toEqual(expected);
  expect(actual.codexMcpServers, `${roleLabel}: Codex codex_config_fragment [mcp_servers.*]`).toEqual(expected);
  // Pi ships no default MCP fragments; if a role ever attaches one it must still match expected.
  if (actual.piMcpServers.length > 0) {
    expect(actual.piMcpServers, `${roleLabel}: Pi MCP fragment servers`).toEqual(expected);
  }
}

function walkAgentYamls(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkAgentYamls(full));
    } else if (entry === "agent.yaml") {
      out.push(full);
    }
  }
  return out.sort();
}

function inspectRoleForRuntime(
  agentDir: string,
  runtime: "claude-code" | "codex" | "pi",
  cwd: string,
): {
  roleName: string;
  claudeMcp: string[];
  claudeEnabled: string[];
  codexMcp: string[];
  piMcp: string[];
} {
  const agent = resolveAgentRef(`local:${agentDir}`, SPECS_ROOT, fsOps);
  if (!agent.ok) throw new Error(`resolveAgentRef failed for ${agentDir}: ${JSON.stringify(agent)}`);
  const roleName = agent.resolved.spec.name;
  const profileName = Object.keys(agent.resolved.spec.profiles)[0] ?? "default";
  const member: RigSpecPodMember = {
    id: "seat",
    agentRef: `local:${agentDir}`,
    profile: profileName,
    runtime,
    cwd: ".",
  };
  const pod: RigSpecPod = { id: "pod", label: "Pod", members: [member], edges: [] };
  const rig: RigSpec = { version: "0.2", name: "mcp-census", pods: [pod], edges: [] };
  const resolved = resolveNodeConfig({
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
    catalogGitReads: NODE_CATALOG_GIT_READS,
    catalogTreeReads: NODE_CATALOG_TREE_READS,
    pluginHome: "/fixture/home/.openrig",
    env: {},
    baseSpec: agent.resolved,
    importedSpecs: agent.imports,
    collisions: agent.collisions,
    profileName,
    specRoot: SPECS_ROOT,
    cwdOverride: cwd,
    homedir: homedir(),
    systemSkills: [],
    member,
    pod,
    rig,
  });
  if (!resolved.ok) throw new Error(`resolveNodeConfig failed for ${agentDir} (${runtime}): ${resolved.errors.join("; ")}`);

  const projection = planProjection({
    host: fixedHostEnvironment(),
    config: resolved.config,
    collisions: agent.collisions,
    fsOps,
  });
  if (!projection.ok) throw new Error(`planProjection failed for ${agentDir} (${runtime}): ${projection.errors.join("; ")}`);

  const claudeMcp: Set<string> = new Set();
  const claudeEnabled: Set<string> = new Set();
  const codexMcp: Set<string> = new Set();
  const piMcp: Set<string> = new Set();

  for (const entry of projection.plan.entries) {
    if (entry.category !== "runtime_resource") continue;
    expect(existsSync(entry.absolutePath), `missing projected fragment ${entry.absolutePath}`).toBe(true);
    const raw = readFileSync(entry.absolutePath, "utf8");
    if (entry.resourceType === "claude_mcp_fragment") {
      for (const s of parseClaudeMcpServers(raw)) claudeMcp.add(s);
    } else if (entry.resourceType === "claude_settings_fragment") {
      for (const s of parseClaudeEnabledMcpServers(raw)) claudeEnabled.add(s);
    } else if (entry.resourceType === "codex_config_fragment") {
      for (const s of parseCodexMcpServers(raw)) codexMcp.add(s);
    } else if (entry.resourceType === "pi_mcp_fragment") {
      for (const s of parsePiMcpServers(raw)) piMcp.add(s);
    }
  }

  return {
    roleName,
    claudeMcp: [...claudeMcp].sort(),
    claudeEnabled: [...claudeEnabled].sort(),
    codexMcp: [...codexMcp].sort(),
    piMcp: [...piMcp].sort(),
  };
}

describe("HarnessTax 1A (U2) — shipped role MCP server census", () => {
  it("resolves every shipped role's Claude, Codex, and Pi MCP fragments and pins exact server names", () => {
    const cwd = existingRigRoot("harnesstax-u2-mcp-census");
    const agentFiles = walkAgentYamls(SPECS_ROOT).filter(
      (file) => resolve(dirname(file)) !== resolve(join(SPECS_ROOT, "agents", "shared")),
    );
    // Positive control: every concrete shipped agent role is in scope.
    expect(agentFiles.length).toBeGreaterThanOrEqual(18);

    const seenOptIn: string[] = [];
    const seenStripped: string[] = [];

    for (const file of agentFiles) {
      const relDir = relative(SPECS_ROOT, dirname(file));
      const claude = inspectRoleForRuntime(relDir, "claude-code", cwd);
      const codex = inspectRoleForRuntime(relDir, "codex", cwd);
      const pi = inspectRoleForRuntime(relDir, "pi", cwd);

      const expected = OPT_IN_MCP_ROLES.has(claude.roleName) ? EXPECTED_OPT_IN_SERVERS : [];
      assertExactRoleMcpServers(
        `${claude.roleName} (${relDir})`,
        {
          claudeMcpServers: claude.claudeMcp,
          claudeEnabledMcpServers: claude.claudeEnabled,
          codexMcpServers: codex.codexMcp,
          piMcpServers: pi.piMcp,
        },
        expected,
      );
      if (expected.length > 0) seenOptIn.push(claude.roleName);
      else seenStripped.push(claude.roleName);
    }

    expect(seenOptIn.sort()).toEqual([...OPT_IN_MCP_ROLES].sort());
    expect(seenStripped.length).toBeGreaterThanOrEqual(14);
  });

  it("negative controls: fails on a missing server or an unexpected extra server, and ignores whitespace-only edits", () => {
    // Missing server (e.g., exa removed from Codex TOML fragment)
    const missingExaToml = parseCodexMcpServers("[mcp_servers.context7]\nurl = \"https://mcp.context7.com/mcp\"\n");
    expect(() => { assertExactRoleMcpServers("synthesizer", {
      claudeMcpServers: ["context7", "exa"],
      claudeEnabledMcpServers: ["context7", "exa"],
      codexMcpServers: missingExaToml,
      piMcpServers: [],
    }, EXPECTED_OPT_IN_SERVERS); }).toThrow();

    // Missing server in Claude JSON fragment
    const missingContext7Json = parseClaudeMcpServers(JSON.stringify({ mcpServers: { exa: { type: "http" } } }));
    expect(() => { assertExactRoleMcpServers("analyst", {
      claudeMcpServers: missingContext7Json,
      claudeEnabledMcpServers: ["context7", "exa"],
      codexMcpServers: ["context7", "exa"],
      piMcpServers: [],
    }, EXPECTED_OPT_IN_SERVERS); }).toThrow();

    // Extra server attached to a coding/review/queue role
    const extraServerToml = parseCodexMcpServers("[mcp_servers.exa]\nurl = \"https://mcp.exa.ai/mcp\"\n");
    expect(() => { assertExactRoleMcpServers("implementer", {
      claudeMcpServers: [],
      claudeEnabledMcpServers: [],
      codexMcpServers: extraServerToml,
      piMcpServers: [],
    }, []); }).toThrow();

    const extraServerPi = parsePiMcpServers(JSON.stringify({ mcpServers: { context7: { command: "npx" } } }));
    expect(() => { assertExactRoleMcpServers("reviewer", {
      claudeMcpServers: [],
      claudeEnabledMcpServers: [],
      codexMcpServers: [],
      piMcpServers: extraServerPi,
    }, []); }).toThrow();

    // Whitespace-only control in TOML and JSON fragments still passes
    const spacedToml = parseCodexMcpServers("\n  [  mcp_servers.exa  ] # comment\nurl = \"https://mcp.exa.ai/mcp\"\n\n[mcp_servers.context7]\nurl = \"https://mcp.context7.com/mcp\"\n  \n");
    const spacedJson = parseClaudeMcpServers("{\n  \"mcpServers\" : {\n    \"exa\" : {},\n    \"context7\" : {}\n  }\n}\n");
    const spacedSettings = parseClaudeEnabledMcpServers("{\n  \"enabledMcpjsonServers\" : [ \"exa\" , \"context7\" ]\n}\n");
    expect(() => { assertExactRoleMcpServers("synthesizer", {
      claudeMcpServers: spacedJson,
      claudeEnabledMcpServers: spacedSettings,
      codexMcpServers: spacedToml,
      piMcpServers: [],
    }, EXPECTED_OPT_IN_SERVERS); }).not.toThrow();
  });
});

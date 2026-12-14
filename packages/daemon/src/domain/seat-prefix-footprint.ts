// Pure domain estimator & offline auditor for a seat's static boot/prefix token footprint (HarnessTax 3E.1).
//
// Domain core: zero I/O, zero adapter/infrastructure imports. Uses the shared
// estimateTokensFromBytes(bytes) = ceil(bytes / 4) rule for real on-disk files,
// measures only SKILL.md YAML frontmatter for progressive-disclosure skills, and
// labels MCP prefix overhead honestly (deferred ~0 on Claude Code; explicit
// heuristic estimate on allowlisted eager servers; flagged unbounded with null
// estimate on static fragments with unknown server tool counts).
import { estimateTokensFromBytes } from "./context-packs/ports.js";

/** Conservative unmeasured heuristic for one eagerly loaded MCP tool schema. */
export const MCP_TOOL_SCHEMA_HEURISTIC_TOKENS = 180;

/** Default soft advisory budget per seat boot prefix (advisory only; never blocks launch or audit). */
export const DEFAULT_PREFIX_SOFT_BUDGET_TOKENS = 4_000;

export interface SeatPrefixFootprintInput {
  readonly logicalId: string;
  readonly runtime: string;
  readonly cultureBytes: number;
  readonly guidanceAndStartupBytes: number;
  readonly skillsFrontmatterBytes: number;
  /** Number of declared per-seat allowlisted MCP tools (`mcp_servers.*.enabled_tools`). */
  readonly allowlistedMcpToolCount: number;
  /** Number of static runtime MCP fragments selected (`claude_mcp_fragment`, `codex_config_fragment`). */
  readonly staticMcpFragmentCount: number;
  /** Files referenced by the seat that could not be measured (missing, unreadable, or outside spec sources). */
  readonly unmeasuredFiles?: readonly string[];
}

export interface SeatPrefixFootprint {
  readonly logicalId: string;
  readonly runtime: string;
  readonly cultureTokens: number;
  readonly guidanceAndStartupTokens: number;
  readonly skillsMetadataTokens: number;
  /** Heuristic estimate; `null` when unbounded static MCP fragments prevent a numeric estimate. */
  readonly mcpEstimatedTokens: number | null;
  /** True when eager static MCP fragments with unknown tool counts make MCP prefix overhead unbounded. */
  readonly mcpUnbounded: boolean;
  readonly mcpNote: string;
  readonly totalEstimatedTokens: number;
  readonly unmeasuredFiles: readonly string[];
}

export interface SeatPrefixFootprintAdvisory {
  readonly kind: "prefix_budget_exceeded" | "mcp_prefix_unbounded" | "prefix_file_unmeasured";
  readonly logicalId: string;
  readonly message: string;
  readonly typicalFix: string;
}

/**
 * Progressive-disclosure skills inject only YAML frontmatter (`name` + `description`)
 * into the always-loaded boot prefix. Return UTF-8 byte length of the leading
 * `--- ... ---` block (or the whole string if no frontmatter fence exists).
 */
export function extractSkillFrontmatterBytes(markdown: string): number {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (normalized.startsWith("---\n")) {
    const close = normalized.indexOf("\n---\n", 4);
    if (close !== -1) {
      return Buffer.byteLength(normalized.slice(0, close + 5), "utf8");
    }
    const closeEof = normalized.endsWith("\n---") ? normalized.length : -1;
    if (closeEof !== -1) {
      return Buffer.byteLength(normalized, "utf8");
    }
  }
  return Buffer.byteLength(markdown, "utf8");
}

export function estimateSeatPrefixFootprint(input: SeatPrefixFootprintInput): SeatPrefixFootprint {
  const cultureTokens = estimateTokensFromBytes(Math.max(0, input.cultureBytes));
  const guidanceAndStartupTokens = estimateTokensFromBytes(Math.max(0, input.guidanceAndStartupBytes));
  const skillsMetadataTokens = estimateTokensFromBytes(Math.max(0, input.skillsFrontmatterBytes));

  let mcpEstimatedTokens: number | null = 0;
  let mcpUnbounded = false;
  let mcpNote = "none";

  const hasAnyMcp = input.allowlistedMcpToolCount > 0 || input.staticMcpFragmentCount > 0;
  if (hasAnyMcp) {
    if (input.runtime === "claude-code") {
      mcpEstimatedTokens = 0;
      mcpNote = "deferred by Claude Code tool search (~0 eager prefix; unmeasured)";
    } else if (input.allowlistedMcpToolCount > 0 && input.staticMcpFragmentCount === 0) {
      mcpEstimatedTokens = input.allowlistedMcpToolCount * MCP_TOOL_SCHEMA_HEURISTIC_TOKENS;
      mcpNote = `heuristic estimate (${String(input.allowlistedMcpToolCount)} allowlisted tool(s) x ${String(MCP_TOOL_SCHEMA_HEURISTIC_TOKENS)}; unmeasured)`;
    } else if (input.allowlistedMcpToolCount > 0 && input.staticMcpFragmentCount > 0) {
      mcpEstimatedTokens = null;
      mcpUnbounded = true;
      mcpNote = `unbounded (${String(input.allowlistedMcpToolCount)} allowlisted tool(s) + ${String(input.staticMcpFragmentCount)} unbounded static fragment(s); tool count unknown without server probe)`;
    } else {
      mcpEstimatedTokens = null;
      mcpUnbounded = true;
      mcpNote = `unbounded static fragment(s) (${String(input.staticMcpFragmentCount)}; tool count unknown without server probe)`;
    }
  }

  return {
    logicalId: input.logicalId,
    runtime: input.runtime,
    cultureTokens,
    guidanceAndStartupTokens,
    skillsMetadataTokens,
    mcpEstimatedTokens,
    mcpUnbounded,
    mcpNote,
    totalEstimatedTokens: cultureTokens + guidanceAndStartupTokens + skillsMetadataTokens + (mcpEstimatedTokens ?? 0),
    unmeasuredFiles: [...(input.unmeasuredFiles ?? [])],
  };
}

/**
 * Pure advisory audit over per-seat prefix footprints against a configurable soft budget.
 * Never blocks launch or validation — returns advisory findings only.
 */
export function auditSeatPrefixFootprints(
  footprints: readonly SeatPrefixFootprint[],
  softBudgetTokens: number = DEFAULT_PREFIX_SOFT_BUDGET_TOKENS,
): SeatPrefixFootprintAdvisory[] {
  const budget = Math.max(1, Math.floor(softBudgetTokens));
  const advisories: SeatPrefixFootprintAdvisory[] = [];
  for (const f of footprints) {
    if (f.totalEstimatedTokens > budget) {
      advisories.push({
        kind: "prefix_budget_exceeded",
        logicalId: f.logicalId,
        message: `${f.logicalId} (${f.runtime}): estimated boot prefix ~${String(f.totalEstimatedTokens)} tokens exceeds soft budget of ${String(budget)} tokens (culture=${String(f.cultureTokens)}, startup=${String(f.guidanceAndStartupTokens)}, skills=${String(f.skillsMetadataTokens)}, mcp=${String(f.mcpEstimatedTokens === null ? "unbounded" : f.mcpEstimatedTokens)}).`,
        typicalFix: "Trim always-loaded culture/startup guidance, move detail into on-demand skills, or raise --budget if intentional.",
      });
    }
    if (f.mcpUnbounded) {
      advisories.push({
        kind: "mcp_prefix_unbounded",
        logicalId: f.logicalId,
        message: `${f.logicalId} (${f.runtime}): MCP prefix overhead is unbounded (${f.mcpNote}).`,
        typicalFix: "Strip default static MCP fragments from non-research roles or replace with allowlisted per-seat mcp_servers.*.enabled_tools.",
      });
    }
    for (const file of f.unmeasuredFiles) {
      advisories.push({
        kind: "prefix_file_unmeasured",
        logicalId: f.logicalId,
        message: `${f.logicalId} (${f.runtime}): boot prefix file could not be measured: ${file}.`,
        typicalFix: "Ensure the referenced guidance/startup/skill file exists as a regular file inside the resolved spec sources.",
      });
    }
  }
  return advisories;
}

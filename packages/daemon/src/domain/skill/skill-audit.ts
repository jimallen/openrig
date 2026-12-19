import { basename, join, resolve, dirname } from "node:path";
import { sha256Hex } from "../files/ports.js";
import type { Clock } from "../time-values.js";
import {
  discoverSkillsWithProvenance,
  type SkillDiscoveryFiles,
  type SkillDiscoveryPaths,
  type SkillProvenanceEntry,
  type SkillProvenanceResult,
  type SkillRejection,
} from "./skill-discovery.js";
import type { MirrorDriftSafeResult } from "./skill-mirror-drift.js";
import { FRESHNESS_WINDOW_DAYS, isPastFreshnessWindow } from "../verified-freshness.js";

export interface SkillAuditEntry {
  id: string;
  path: string;
  sourceKind: string;
  sourceRoot: string;
  shadowed: boolean;
  stage: string | null;
  verified: VerifiedStatus;
  contentHash: string;
  state: "active" | "stale" | "legacy" | "exempt";
  owner: string | null;
  sourceRef: string | null;
  /** The installed plugin this copy is byte-identical to, when it is one of OpenRig's bundled skills. */
  bundledFrom: { plugin: string; version: string } | null;
  findings: AuditFinding[];
}

export type VerifiedStatus =
  | { status: "verified"; date: string; source: string }
  | { status: "bare_verified"; date: string }
  | { status: "missing_verified" }
  | { status: "stale_verified"; date: string; source: string }
  // A bundled copy is verified by the plugin release that shipped it; it has no date to expire.
  | { status: "bundled"; plugin: string; version: string };

/** One installed plugin's skills directory, with the plugin version that the projected copies came from. */
export interface BundledSkillSource {
  plugin: string;
  version: string;
  skillsDir: string;
}

export interface AuditFinding {
  class: "missing_provenance" | "missing_verified" | "bare_verified" | "stale_verified" | "mirror_drift";
  file: string;
  reason: string;
  remediation: string;
}

function isExempt(frontmatter: Record<string, unknown>, body: string): boolean {
  if (frontmatter["status"] === "historical-reference") return true;
  if (/^\s*>\s*\*?\*?legacy/im.test(body)) return true;
  return false;
}

function isSelfReferential(source: string, skillPath: string): boolean {
  const trimmed = source.trim().replace(/\/+$/, "");
  if (trimmed === "SKILL.md" || trimmed === "./SKILL.md") return true;

  const skillMd = join(skillPath, "SKILL.md");
  const normalizedSkillPath = resolve(skillPath);
  const normalizedSkillMd = resolve(skillMd);

  if (trimmed === normalizedSkillPath || trimmed === normalizedSkillMd) return true;
  if (trimmed === skillPath || trimmed === skillMd) return true;

  try {
    const resolved = resolve(trimmed);
    if (resolved === normalizedSkillPath || resolved === normalizedSkillMd) return true;
  } catch { /* not a valid path */ }

  try {
    const resolvedFromSkill = resolve(skillPath, trimmed);
    if (resolvedFromSkill === normalizedSkillPath || resolvedFromSkill === normalizedSkillMd) return true;
  } catch { /* not a valid path */ }

  try {
    const resolvedFromParent = resolve(dirname(skillPath), trimmed);
    if (resolvedFromParent === normalizedSkillPath || resolvedFromParent === normalizedSkillMd) return true;
  } catch { /* not a valid path */ }

  if (trimmed.endsWith("/SKILL.md") && normalizedSkillMd.endsWith(trimmed)) return true;
  return false;
}

function scalarToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toString();
  return "";
}

function extractVerified(frontmatter: Record<string, unknown>, skillPath: string, clock: Clock): VerifiedStatus {
  const topVerified = frontmatter["verified"];
  if (typeof topVerified === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})\s+against\s+(.+)$/i.exec(topVerified.trim());
    if (match) {
      const dateStr = match[1];
      const source = match[2];
      if (dateStr === undefined || source === undefined) {
        throw new Error("Expected date and source capture groups in verified frontmatter");
      }
      if (isValidDate(dateStr) && !isSelfReferential(source, skillPath)) {
        return checkStaleness(dateStr, source.trim(), clock);
      }
      return { status: "bare_verified", date: dateStr };
    }
  }

  const meta = frontmatter["metadata"] as Record<string, unknown> | undefined;
  const openrig = meta?.["openrig"] as Record<string, unknown> | undefined;
  const lastVerified = openrig?.["last_verified"];
  if (!lastVerified) return { status: "missing_verified" };

  const dateStr = scalarToString(lastVerified).trim();
  if (!isValidDate(dateStr)) {
    return { status: "bare_verified", date: dateStr };
  }

  const rawSource = openrig["source_evidence"] ?? openrig["sourced_from"];
  const realSource = extractRealSource(rawSource, skillPath);
  if (!realSource) {
    return { status: "bare_verified", date: dateStr };
  }

  return checkStaleness(dateStr, realSource, clock);
}

function extractRealSource(rawSource: unknown, skillPath: string): string | null {
  if (!rawSource) return null;
  const candidates = Array.isArray(rawSource)
    ? rawSource.map((s) => scalarToString(s).trim()).filter(Boolean)
    : [scalarToString(rawSource).trim()];
  const real = candidates.filter((c) => c.length > 0 && !isSelfReferential(c, skillPath));
  return real.length > 0 ? real.join("; ") : null;
}

function isValidDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const d = new Date(dateStr);
  return !isNaN(d.getTime());
}

function checkStaleness(dateStr: string, source: string, clock: Clock): VerifiedStatus {
  const verifiedDate = new Date(dateStr);
  if (isNaN(verifiedDate.getTime())) {
    return { status: "bare_verified", date: dateStr };
  }
  if (isPastFreshnessWindow(verifiedDate, new Date(clock.now()))) {
    return { status: "stale_verified", date: dateStr, source };
  }
  return { status: "verified", date: dateStr, source };
}

export interface SkillAuditFiles {
  exists(path: string): boolean;
  readdir(path: string): string[];
  stat(path: string): { isFile(): boolean; isDirectory(): boolean };
  isSymbolicLink(path: string): boolean;
  readBytes(path: string): Buffer;
  readText(path: string): string;
}

function hashSkillFolder(files: SkillAuditFiles, skillPath: string): string {
  let entries: string[];
  try { entries = files.readdir(skillPath).sort(); } catch { return ""; }
  const parts: string[] = [];
  for (const entry of entries) {
    const fullPath = join(skillPath, entry);
    let stat;
    try { stat = files.stat(fullPath); } catch { continue; }
    if (!stat.isFile()) continue;
    try {
      const content = files.readBytes(fullPath);
      parts.push(`${entry}:${sha256Hex(content)}`);
    } catch { continue; }
  }
  return sha256Hex(parts.join("\n"));
}

const PLUGIN_MANIFESTS = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];

/** The installed plugins under pluginsDir (OPENRIG_HOME/plugins) that ship skills. The daemon projects
 *  bundled skills from these directories, so they are the reference for a projected copy's bytes. */
export function listBundledSkillSources(pluginsDir: string, files: SkillAuditFiles): BundledSkillSource[] {
  let plugins: string[];
  try { plugins = files.readdir(pluginsDir).sort(); } catch { return []; }
  const sources: BundledSkillSource[] = [];
  for (const plugin of plugins) {
    const skillsDir = join(pluginsDir, plugin, "skills");
    if (!files.exists(skillsDir)) continue;
    const version = PLUGIN_MANIFESTS.map((rel) => {
      try {
        const parsed = JSON.parse(files.readText(join(pluginsDir, plugin, rel))) as { version?: unknown };
        return typeof parsed.version === "string" ? parsed.version : null;
      } catch { return null; }
    }).find((v) => v !== null);
    if (version) sources.push({ plugin, version, skillsDir });
  }
  return sources;
}

/** Every file under dir, relative to it; dir itself may be a symlink. A symlinked directory inside it is
 *  listed as an entry but never walked, so a link cycle (`a -> .`) can't run away, and a copy holding one
 *  can't match a plugin's plain files. */
function listFilesRecursive(filesPort: SkillAuditFiles, dir: string, prefix = ""): string[] {
  let entries: string[];
  try { entries = filesPort.readdir(dir).sort(); } catch { return []; }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    let stat;
    try { stat = filesPort.stat(full); } catch { continue; }
    if (stat.isDirectory() && !filesPort.isSymbolicLink(full)) files.push(...listFilesRecursive(filesPort, full, join(prefix, entry)));
    else if (stat.isDirectory() || stat.isFile()) files.push(join(prefix, entry));
  }
  return files;
}

// The projection writes this marker beside the plugin's files (plugin-vendor-service GLOBAL_VENDOR_VERSION).
const PROJECTION_MARKER = ".openrig-vendor-version";

/** A copy is bundled when the same-named skill in an installed plugin exists, the copy holds exactly the
 *  plugin's files (plus the projection's version marker), and every one has identical bytes. An edited,
 *  added or missing file means the copy is audited like any other skill. */
function matchBundledSource(filesPort: SkillAuditFiles, skillPath: string, sources: BundledSkillSource[]): BundledSkillSource | null {
  for (const source of sources) {
    const pluginSkill = join(source.skillsDir, basename(skillPath));
    const files = listFilesRecursive(filesPort, pluginSkill);
    if (!files.includes("SKILL.md")) continue;
    if (listFilesRecursive(filesPort, skillPath).some((rel) => rel !== PROJECTION_MARKER && !files.includes(rel))) continue;
    const identical = files.every((rel) => {
      try { return filesPort.readBytes(join(pluginSkill, rel)).equals(filesPort.readBytes(join(skillPath, rel))); }
      catch { return false; }
    });
    if (identical) return source;
  }
  return null;
}

export interface MirrorDriftResult {
  stale: boolean;
  changes: string[];
}

export interface SkillAuditResult {
  entries: SkillAuditEntry[];
  mirrorDriftFindings: AuditFinding[];
}

export function auditSkills(
  entries: SkillProvenanceEntry[],
  opts: { files: SkillAuditFiles; clock: Clock; mirrorDrift?: MirrorDriftResult | undefined; bundledSources?: BundledSkillSource[] },
): SkillAuditResult {
  const mirrorDriftFindings: AuditFinding[] = [];
  if (opts.mirrorDrift?.stale) {
    for (const change of opts.mirrorDrift.changes) {
      mirrorDriftFindings.push({
        class: "mirror_drift",
        file: change,
        reason: "Product source differs from canonical mirror",
        remediation: "Run scripts/mirror-skills.mjs to sync the canonical mirror",
      });
    }
  }
  const results = entries.map((entry) => {
    const fm = entry.frontmatter as Record<string, unknown>;
    const meta = fm["metadata"] as Record<string, unknown> | undefined;
    const openrig = meta?.["openrig"] as Record<string, unknown> | undefined;

    const stage = openrig?.["stage"] ? scalarToString(openrig["stage"]) || null : null;
    const bundled = matchBundledSource(opts.files, entry.path, opts.bundledSources ?? []);
    const bundledFrom = bundled ? { plugin: bundled.plugin, version: bundled.version } : null;
    // A bundled copy's provenance is the plugin that shipped it; frontmatter values still win where present.
    const owner = openrig?.["owner"] ? scalarToString(openrig["owner"]) || null : bundled ? bundled.plugin : null;
    const rawSourceRef = openrig?.["source_ref"] ?? openrig?.["version"];
    const sourceRef = rawSourceRef
      ? scalarToString(rawSourceRef) || null
      : bundled ? `${bundled.plugin}@${bundled.version}` : null;
    const verified: VerifiedStatus = bundled
      ? { status: "bundled", plugin: bundled.plugin, version: bundled.version }
      : extractVerified(fm, entry.path, opts.clock);
    const contentHash = hashSkillFolder(opts.files, entry.path);
    const exempt = isExempt(fm, entry.body);

    const findings: AuditFinding[] = [];

    if (!exempt && !entry.shadowed) {
      if (!sourceRef) {
        findings.push({
          class: "missing_provenance",
          file: join(entry.path, "SKILL.md"),
          reason: "No source_ref or version in frontmatter metadata",
          remediation: "Add metadata.openrig.source_ref or metadata.openrig.version to SKILL.md frontmatter",
        });
      }
      if (!owner) {
        findings.push({
          class: "missing_provenance",
          file: join(entry.path, "SKILL.md"),
          reason: "No owner in frontmatter metadata",
          remediation: "Add metadata.openrig.owner to SKILL.md frontmatter",
        });
      }

      if (verified.status === "missing_verified") {
        findings.push({
          class: "missing_verified",
          file: join(entry.path, "SKILL.md"),
          reason: "No verified date in frontmatter",
          remediation: "Add metadata.openrig.last_verified with date and metadata.openrig.source_evidence with the verification source",
        });
      } else if (verified.status === "bare_verified") {
        findings.push({
          class: "bare_verified",
          file: join(entry.path, "SKILL.md"),
          reason: `Verified date ${verified.date} has no evidence source -- a bare date cannot prove freshness`,
          remediation: "Add metadata.openrig.source_evidence naming the real verification source (not the SKILL.md filepath)",
        });
      } else if (verified.status === "stale_verified") {
        findings.push({
          class: "stale_verified",
          file: join(entry.path, "SKILL.md"),
          reason: `Verified date ${verified.date} is past the ${String(FRESHNESS_WINDOW_DAYS)}-day freshness window`,
          remediation: `Re-verify against ${verified.source} and update metadata.openrig.last_verified`,
        });
      }
    }

    const state: SkillAuditEntry["state"] = exempt
      ? "exempt"
      : fm["status"] === "legacy" || fm["status"] === "historical-reference"
        ? "legacy"
        : findings.some((f) => f.class === "stale_verified" || f.class === "bare_verified")
          ? "stale"
          : "active";

    return {
      id: entry.id,
      path: entry.path,
      sourceKind: entry.sourceKind,
      sourceRoot: entry.sourceRoot,
      shadowed: entry.shadowed,
      stage,
      verified,
      contentHash,
      state,
      owner,
      sourceRef,
      bundledFrom,
      findings,
    };
  });

  return { entries: results, mirrorDriftFindings };
}

/** Port for checking canonical skill mirror drift in a source checkout. */
export interface SkillAuditMirrorDriftPort {
  check(repoRoot?: string): Promise<MirrorDriftSafeResult>;
}

/** Inputs identifying the workspace, home, installed plugins, and optional mirror root to audit. */
export interface RunSkillAuditInput {
  readonly homedir: string;
  readonly cwd: string;
  readonly pluginsDir: string;
  readonly mirrorRepoRoot?: string | undefined;
}

/** Injected ports required by the cross-runtime skill audit orchestration. */
export interface RunSkillAuditDeps {
  readonly discoveryFiles: SkillDiscoveryFiles;
  readonly auditFiles: SkillAuditFiles;
  readonly clock: Clock;
  readonly mirrorDrift: SkillAuditMirrorDriftPort;
  readonly discover?: ((paths: SkillDiscoveryPaths) => SkillProvenanceResult) | undefined;
}

/** Authoritative cross-runtime skill audit report combining discovery, dedup, drift, and non-shadowed finding totals. */
export interface SkillAuditReport {
  readonly entries: SkillAuditEntry[];
  readonly mirrorDriftFindings: AuditFinding[];
  readonly mirrorDriftError: string | undefined;
  readonly mirrorDriftSkipped: string | undefined;
  readonly totalFindings: number;
  readonly rejected: SkillRejection[];
}

/**
 * Run the authoritative cross-runtime skill audit:
 * 1. Discover skills for `claude-code` first, then `codex`.
 * 2. Deduplicate by skill path with `claude-code` precedence.
 * 3. Compose mirror drift safely via the injected drift port.
 * 4. Audit all deduplicated skills against installed bundled plugin sources and the injected clock.
 * 5. Compute `totalFindings` excluding shadowed entries and including mirror-drift findings.
 */
export async function runSkillAudit(input: RunSkillAuditInput, deps: RunSkillAuditDeps): Promise<SkillAuditReport> {
  const discover =
    deps.discover ?? ((paths: SkillDiscoveryPaths) => discoverSkillsWithProvenance(paths, deps.discoveryFiles));
  const claudeResult = discover({ runtime: "claude-code", homedir: input.homedir, cwd: input.cwd });
  const codexResult = discover({ runtime: "codex", homedir: input.homedir, cwd: input.cwd });

  const seenPaths: Set<string> = new Set();
  const allSkills: SkillProvenanceEntry[] = [];
  for (const s of claudeResult.skills) {
    seenPaths.add(s.path);
    allSkills.push(s);
  }
  for (const s of codexResult.skills) {
    if (!seenPaths.has(s.path)) {
      seenPaths.add(s.path);
      allSkills.push(s);
    }
  }

  let mirrorDrift: MirrorDriftResult | undefined;
  let mirrorDriftError: string | undefined;
  let mirrorDriftSkipped: string | undefined;
  try {
    const driftResult = await deps.mirrorDrift.check(input.mirrorRepoRoot);
    if (!driftResult.ok) {
      mirrorDriftError = driftResult.reason;
    } else if (driftResult.skipped) {
      mirrorDriftSkipped = driftResult.reason;
    } else {
      mirrorDrift = { stale: driftResult.stale, changes: driftResult.changes };
    }
  } catch (err) {
    mirrorDriftError = `Mirror drift check unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }

  const auditResult = auditSkills(allSkills, {
    files: deps.auditFiles,
    clock: deps.clock,
    mirrorDrift,
    bundledSources: listBundledSkillSources(input.pluginsDir, deps.auditFiles),
  });
  const totalFindings =
    auditResult.entries.filter((e) => !e.shadowed).reduce((sum, e) => sum + e.findings.length, 0) +
    auditResult.mirrorDriftFindings.length;
  const rejected = [...claudeResult.rejected, ...codexResult.rejected];

  return {
    entries: auditResult.entries,
    mirrorDriftFindings: auditResult.mirrorDriftFindings,
    mirrorDriftError,
    mirrorDriftSkipped,
    totalFindings,
    rejected,
  };
}

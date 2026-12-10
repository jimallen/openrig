// workspaces-pocg.32.3 (U3, F003): scope-audit tree reading inside the scope domain context.
// The audit graph and mission/slice audit report are pure functions of the mission tree as read
// through the narrow ScopeAuditTreeReader port (satisfied by createNodeFileIo().reader in adapters
// and by an in-memory fake in tests). A shadowed node file (both SPEC.md and README.md) is always
// reported as a finding, never silently dropped.
import * as path from "node:path";
import * as YAML from "yaml";
import { attestationLineage, type AttestationLineage } from "./attestation-lineage.generated.js";
import { NOTES_FILE_PRECEDENCE, resolveNodeFile, resolveNotesFile } from "./node-file.js";
import {
  type AuditFinding,
  classifyScopeItem,
  deriveMissionDependencyGraph,
  type MissionDependencyGraph,
  type ScopeAuditResult,
  sliceStatusIsActive,
} from "./scope-audit.js";
import { decodeUtf8, type FileReader } from "../files/files-ports.js";

/** Narrow read-only filesystem port needed to audit a mission tree (structurally satisfied by FileReader). */
export type ScopeAuditTreeReader = Pick<
  FileReader,
  "exists" | "readBytes" | "readDirectory" | "facts" | "isReadable"
>;

export type ScopeAuditSliceLookup = (
  sliceName: string,
  missionName: string,
) => { readonly proofPacket?: unknown; readonly rawStatus?: string | null } | null | undefined;

export interface MissionTreeAuditReport {
  ok: boolean;
  mission: {
    name: string;
    railStatus: ScopeAuditResult["railStatus"];
    frontmatterError: ScopeAuditResult["frontmatterError"];
    findings: ScopeAuditResult["findings"];
  };
  slices: Array<{
    name: string;
    railStatus: ScopeAuditResult["railStatus"];
    frontmatterError: ScopeAuditResult["frontmatterError"];
    findings: ScopeAuditResult["findings"];
    attestations?: AttestationLineage;
  }>;
  graph: MissionDependencyGraph;
  totalFindings: number;
}

export function extractFrontmatterRaw(content: string): string | null {
  if (!content.startsWith("---")) return null;
  const match = /^---\s*\n([\s\S]*?)\n---/.exec(content);
  return match ? match[1]! : null;
}

function readTextOrNull(reader: Pick<ScopeAuditTreeReader, "readBytes">, filePath: string): string | null {
  const res = reader.readBytes(filePath);
  return res.kind === "read" ? decodeUtf8(res.bytes) : null;
}

function directoryHasEntries(reader: Pick<ScopeAuditTreeReader, "readDirectory">, dir: string): boolean {
  const res = reader.readDirectory(dir);
  if (res.kind !== "listed") return false;
  return res.entries.some((entry) => !entry.name.startsWith("."));
}

function readNodeFrontmatter(
  reader: Pick<ScopeAuditTreeReader, "exists" | "readBytes">,
  dir: string,
): Record<string, unknown> {
  const nodeFile = resolveNodeFile(reader, dir);
  if (!nodeFile) return {};
  const content = readTextOrNull(reader, nodeFile);
  if (content === null) return {};
  try {
    const raw = extractFrontmatterRaw(content);
    if (raw === null) return {};
    const parsed: unknown = YAML.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function nodeId(frontmatter: Record<string, unknown>): string | null {
  const value = frontmatter["id"] ?? frontmatter["dotId"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Pure mission dependency graph derivation over the ScopeAuditTreeReader port. The graph is
 *  advisory: malformed or stale data becomes an advisory and never prevents a response. */
export function buildAuditDependencyGraph(
  reader: Pick<ScopeAuditTreeReader, "exists" | "readBytes" | "readDirectory">,
  missionName: string,
  missionDir: string,
): MissionDependencyGraph {
  const missionFrontmatter = readNodeFrontmatter(reader, missionDir);
  const slices: Array<{
    id: string | null;
    name: string;
    dependsOn: unknown;
    active: boolean;
    ordinal: number;
  }> = [];

  for (const bucket of ["slices", "closed"] as const) {
    const root = path.join(missionDir, bucket);
    if (!reader.exists(root)) continue;
    const listed = reader.readDirectory(root);
    if (listed.kind !== "listed") continue;
    for (const entry of listed.entries) {
      if (entry.kind !== "directory") continue;
      const match = /^(\d+)-(.+)$/.exec(entry.name);
      if (!match) continue;
      const frontmatter = readNodeFrontmatter(reader, path.join(root, entry.name));
      const status = typeof frontmatter["status"] === "string" ? frontmatter["status"].toLowerCase() : "";
      slices.push({
        id: nodeId(frontmatter),
        name: entry.name,
        dependsOn: frontmatter["depends_on"],
        active: bucket === "slices" && sliceStatusIsActive(status),
        ordinal: Number(match[1]),
      });
    }
  }
  slices.sort((a, b) => a.ordinal - b.ordinal || a.name.localeCompare(b.name));

  return deriveMissionDependencyGraph({
    mission: {
      id: nodeId(missionFrontmatter),
      name: missionName,
      dependsOn: missionFrontmatter["depends_on"],
    },
    slices,
  });
}

// OPR.0.4.4.19 FR-10 (C1 backstop input) — list the slice's proof/ markdown
// artifacts with raw frontmatter. Media files are exempt by construction.
// Undefined when the dir is absent/unreadable so the classifier stays inert.
function listProofArtifactsForAudit(
  reader: Pick<ScopeAuditTreeReader, "exists" | "readBytes" | "readDirectory">,
  proofDir: string,
): Array<{ path: string; frontmatterRaw: string | null }> | undefined {
  if (!reader.exists(proofDir)) return undefined;
  const listed = reader.readDirectory(proofDir);
  if (listed.kind !== "listed") return undefined;
  const artifacts: Array<{ path: string; frontmatterRaw: string | null }> = [];
  for (const entry of listed.entries) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    const artifactPath = path.join(proofDir, entry.name);
    const content = readTextOrNull(reader, artifactPath);
    if (content === null) return undefined;
    artifacts.push({ path: artifactPath, frontmatterRaw: extractFrontmatterRaw(content) });
  }
  return artifacts;
}

/**
 * Advisory-only: a work node carrying BOTH authored files. The daemon twin of the CLI finding of the
 * same name — same contract, separate code, because the daemon cannot import packages/cli.
 *
 * SPEC.md wins and nothing blocks. The point is that a shadowed README.md is invisible otherwise,
 * and any surface still reading the legacy name is reading the OTHER file.
 */
export function shadowedNodeFileFinding(
  reader: Pick<ScopeAuditTreeReader, "exists">,
  dir: string,
  level: "mission" | "slice",
): AuditFinding | null {
  if (!reader.exists(path.join(dir, "SPEC.md")) || !reader.exists(path.join(dir, "README.md"))) return null;
  return {
    kind: "shadowed_node_file",
    severity: "low",
    path: dir,
    message: `${level} has BOTH SPEC.md and README.md; SPEC.md is the authored node file and wins, so README.md is shadowed and any surface still reading the legacy name sees different content.`,
    remediation: "Fold anything still needed from README.md into SPEC.md and remove the shadowed file. Advisory only — nothing is blocked.",
  };
}

/** Audit a mission directory and its active slices purely through ScopeAuditTreeReader. */
export function auditMissionTree(
  reader: ScopeAuditTreeReader,
  input: {
    missionName: string;
    missionDir: string;
    lookupSlice: ScopeAuditSliceLookup;
  },
): MissionTreeAuditReport {
  const { missionName, missionDir, lookupSlice } = input;
  const missionReadme = resolveNodeFile(reader, missionDir) ?? path.join(missionDir, "SPEC.md");
  const missionProgress = path.join(missionDir, "PROGRESS.md");
  const missionNotesResolution = resolveNotesFile(reader, missionDir);
  const missionNotesPath = missionNotesResolution?.path
    ?? path.join(missionDir, NOTES_FILE_PRECEDENCE[0]);
  const missionReadmeExists = reader.exists(missionReadme);
  const missionProgressExists = reader.exists(missionProgress);
  const graph = buildAuditDependencyGraph(reader, missionName, missionDir);

  let missionResult: ScopeAuditResult;
  if (!missionReadmeExists && missionProgressExists) {
    missionResult = {
      railStatus: "malformed",
      findings: [{
        kind: "orphan_progress",
        severity: "high",
        path: missionDir,
        message: "PROGRESS.md exists but no SPEC.md or legacy README.md (orphan progress rail, no backing scope item)",
        remediation: "Add SPEC.md with frontmatter id, or remove the orphan PROGRESS.md",
      }],
      frontmatterError: null,
    };
  } else {
    const missionReadmeText = missionReadmeExists ? readTextOrNull(reader, missionReadme) : null;
    const missionFm = missionReadmeText !== null ? extractFrontmatterRaw(missionReadmeText) : null;
    missionResult = classifyScopeItem({
      id: null,
      path: missionDir,
      readmeFrontmatterRaw: missionFm,
      progressFileExists: missionProgressExists,
      readmeOnlyMarker: false,
      isActiveRelease: true,
      level: "mission",
      missionNotesResolution,
      missionNotesPath,
    });
  }

  const slicesDir = path.join(missionDir, "slices");
  const missionShadow = shadowedNodeFileFinding(reader, missionDir, "mission");
  if (missionShadow) missionResult.findings.push(missionShadow);

  const sliceResults: Array<{ name: string; result: ScopeAuditResult; attestations?: AttestationLineage | undefined }> = [];

  if (reader.exists(slicesDir)) {
    const listedSlices = reader.readDirectory(slicesDir);
    if (listedSlices.kind === "listed") {
      for (const dirEntry of listedSlices.entries) {
        const entry = dirEntry.name;
        const sliceDir = path.join(slicesDir, entry);
        const sliceFacts = reader.facts(sliceDir);
        if (sliceFacts.kind === "unreadable" || sliceFacts.kind !== "directory") continue;
        const sliceReadme = resolveNodeFile(reader, sliceDir) ?? path.join(sliceDir, "SPEC.md");
        const sliceProgress = path.join(sliceDir, "PROGRESS.md");
        const proofFile = path.join(sliceDir, "PROOF.md");
        const proofDir = path.join(sliceDir, "proof");

        if (!reader.exists(sliceReadme)) {
          if (reader.exists(sliceProgress)) {
            sliceResults.push({
              name: entry,
              result: {
                railStatus: "malformed",
                findings: [{
                  kind: "orphan_progress",
                  severity: "high",
                  path: sliceDir,
                  message: "PROGRESS.md exists but no SPEC.md or legacy README.md (orphan progress rail, no backing scope item)",
                  remediation: "Add SPEC.md with frontmatter id, or remove the orphan PROGRESS.md",
                }],
                frontmatterError: null,
              },
            });
          } else {
            const noReadmeResult = classifyScopeItem({
              id: null,
              path: sliceDir,
              readmeFrontmatterRaw: null,
              progressFileExists: false,
              readmeOnlyMarker: false,
              isActiveRelease: true,
              level: "slice",
            });
            sliceResults.push({ name: entry, result: noReadmeResult });
          }
          continue;
        }

        const sliceReadmeContent = readTextOrNull(reader, sliceReadme) ?? "";
        const sliceFm = extractFrontmatterRaw(sliceReadmeContent);
        const readmeOnlyMarker = sliceFm !== null && /^progress_rail\s*:\s*readme-only/m.test(sliceFm);
        const indexedSlice = lookupSlice(entry, missionName);
        const implPrdPath = path.join(sliceDir, "IMPLEMENTATION-PRD.md");
        const implPrdExists = reader.exists(implPrdPath);

        const sliceResult = classifyScopeItem({
          id: null,
          path: sliceDir,
          readmeFrontmatterRaw: sliceFm,
          progressFileExists: reader.exists(sliceProgress),
          readmeOnlyMarker,
          isActiveRelease: true,
          level: "slice",
          proofFileExists: reader.exists(proofFile),
          proofFilePath: proofFile,
          proofDirExists: reader.exists(proofDir),
          proofDirPath: proofDir,
          proofDirHasEntries: directoryHasEntries(reader, proofDir),
          hasProofPacket: indexedSlice?.proofPacket !== null && indexedSlice?.proofPacket !== undefined,
          sliceStatus: indexedSlice?.rawStatus ?? null,
          // OPR.0.4.4.19 FR-10 backstop inputs (parity with the CLI builder).
          proofArtifacts: listProofArtifactsForAudit(reader, proofDir),
          implementationPrdExists: implPrdExists,
          // OPR.0.4.4.23 convention-section advisory inputs (parity with the CLI builder).
          nodeFileName: path.basename(sliceReadme) as "SPEC.md" | "README.md",
          readmeContent: sliceReadmeContent,
          implementationPrdContent: implPrdExists ? readTextOrNull(reader, implPrdPath) : null,
        });

        if (!/^\d{2}-/.test(entry)) {
          sliceResult.findings.push({
            kind: "id_convention_violation",
            severity: "high",
            path: sliceDir,
            message: `Directory "${entry}" does not match the NN-slug slice naming convention (e.g. 01-my-slice)`,
            remediation: "Rename to NN-slug format or move out of slices/",
          });
        }

        sliceResults.push({ name: entry, result: sliceResult, attestations: attestationLineage(sliceFm) });
      }
    }
  }

  for (const sr of sliceResults) {
    const shadow = shadowedNodeFileFinding(reader, path.join(slicesDir, sr.name), "slice");
    if (shadow) sr.result.findings.push(shadow);
  }

  const allFindings = [
    ...missionResult.findings,
    ...sliceResults.flatMap((s) => s.result.findings),
  ];
  const hardFindings = allFindings.filter((f) => f.severity === "high");

  return {
    ok: hardFindings.length === 0,
    mission: {
      name: missionName,
      railStatus: missionResult.railStatus,
      frontmatterError: missionResult.frontmatterError,
      findings: missionResult.findings,
    },
    slices: sliceResults.map((s) => ({
      name: s.name,
      railStatus: s.result.railStatus,
      frontmatterError: s.result.frontmatterError,
      findings: s.result.findings,
      // OPR.0.5.0.18 — amendment lineage (present only when re-stamped).
      ...(s.attestations ? { attestations: s.attestations } : {}),
    })),
    graph,
    totalFindings: allFindings.length,
  };
}

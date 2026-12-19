// workspaces-43k2.94 (U17 F237): Pure domain unit tests for runSkillAudit cross-runtime
// orchestration — zero HTTP/Hono, zero real filesystem, zero real mirror subprocesses.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  runSkillAudit,
  type SkillAuditFiles,
  type SkillAuditMirrorDriftPort,
} from "../src/domain/skill/skill-audit.js";
import type {
  SkillDiscoveryFiles,
  SkillDiscoveryPaths,
  SkillProvenanceEntry,
  SkillProvenanceResult,
} from "../src/domain/skill/skill-discovery.js";
import type { MirrorDriftSafeResult } from "../src/domain/skill/skill-mirror-drift.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";

const FIXED_CLOCK: Clock = { now: () => parseInstant("2026-12-19T00:00:00.000Z") };

function buildMemoryTree(files: Record<string, string>): Map<string, Set<string>> {
  const dirs: Map<string, Set<string>> = new Map();
  const addDirChild = (dir: string, child: string) => {
    let set = dirs.get(dir);
    if (!set) {
      set = new Set();
      dirs.set(dir, set);
    }
    set.add(child);
  };
  for (const filePath of Object.keys(files)) {
    let cur = filePath;
    let parent = path.dirname(cur);
    while (parent !== cur) {
      addDirChild(parent, path.basename(cur));
      cur = parent;
      parent = path.dirname(cur);
    }
  }
  return dirs;
}

function makeMemoryAuditFiles(files: Record<string, string>): SkillAuditFiles {
  const dirs = buildMemoryTree(files);
  return {
    exists: (p: string) => p in files || dirs.has(p),
    readdir: (p: string) => {
      const set = dirs.get(p);
      if (!set) throw new Error(`ENOENT dir: ${p}`);
      return [...set].sort();
    },
    stat: (p: string) => {
      const isFile = p in files;
      const isDir = !isFile && dirs.has(p);
      if (!isFile && !isDir) throw new Error(`ENOENT: ${p}`);
      return { isFile: () => isFile, isDirectory: () => isDir };
    },
    isSymbolicLink: () => false,
    readText: (p: string) => {
      const val = files[p];
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return val;
    },
    readBytes: (p: string) => {
      const val = files[p];
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return Buffer.from(val, "utf8");
    },
  };
}

function makeMemoryDiscoveryFiles(files: Record<string, string>): SkillDiscoveryFiles {
  const dirs = buildMemoryTree(files);
  const auditFs = makeMemoryAuditFiles(files);
  return {
    pathExists: (p: string) => auditFs.exists(p),
    readEntries: (p: string) =>
      auditFs.readdir(p).map((name) => {
        const full = path.join(p, name);
        const isDir = dirs.has(full) && !(full in files);
        return { name, isDirectory: () => isDir };
      }),
    lstat: (p: string) => {
      const isFile = p in files;
      const isDir = !isFile && dirs.has(p);
      if (!isFile && !isDir) throw new Error(`ENOENT: ${p}`);
      return {
        isDirectory: () => isDir,
        isFile: () => isFile,
        isSymbolicLink: () => false,
        mode: isDir ? 0o040755 : 0o100644,
      };
    },
    realpath: (p: string) => p,
    readText: (p: string) => auditFs.readText(p),
  };
}

function makeProvenanceEntry(overrides: Partial<SkillProvenanceEntry> & { id: string; path: string }): SkillProvenanceEntry {
  return {
    sourceRoot: "/home/.claude/skills",
    sourceKind: "runtime_user",
    shadowed: false,
    frontmatter: {
      name: overrides.id,
      description: "Test skill",
    },
    body: "# Body\n",
    ...overrides,
  };
}

function staticDrift(result: MirrorDriftSafeResult): SkillAuditMirrorDriftPort {
  return { check: () => Promise.resolve(result) };
}

describe("runSkillAudit cross-runtime domain orchestration (workspaces-43k2.94)", () => {
  it("runs claude-code discovery before codex, deduplicates by path with claude-code precedence, and concatenates rejections", async () => {
    const sharedPath = "/home/.openrig/skills/shared-skill";
    const claudeOnlyPath = "/home/.claude/skills/claude-only";
    const codexOnlyPath = "/home/.agents/skills/codex-only";
    const seenOrder: string[] = [];

    const discover = (paths: SkillDiscoveryPaths): SkillProvenanceResult => {
      seenOrder.push(paths.runtime);
      if (paths.runtime === "claude-code") {
        return {
          skills: [
            makeProvenanceEntry({
              id: "shared-skill",
              path: sharedPath,
              sourceKind: "shared_user",
              frontmatter: {
                name: "shared-skill",
                description: "Claude version wins",
                metadata: {
                  openrig: {
                    owner: "claude-owner",
                    source_ref: "v1",
                    last_verified: "2026-12-01",
                    source_evidence: "docs/claude.md",
                  },
                },
              },
            }),
            makeProvenanceEntry({
              id: "claude-only",
              path: claudeOnlyPath,
              sourceKind: "runtime_user",
              frontmatter: {
                name: "claude-only",
                description: "Claude only",
                metadata: {
                  openrig: {
                    owner: "claude-owner",
                    source_ref: "v1",
                    last_verified: "2026-12-01",
                    source_evidence: "docs/claude.md",
                  },
                },
              },
            }),
          ],
          rejected: [{ path: "/home/.claude/skills/bad-claude", reason: "missing description" }],
        };
      }
      return {
        skills: [
          makeProvenanceEntry({
            id: "shared-skill",
            path: sharedPath,
            sourceKind: "rig_bundled",
            frontmatter: {
              name: "shared-skill",
              description: "Codex duplicate must lose",
              metadata: {
                openrig: {
                  owner: "codex-owner",
                  source_ref: "v2",
                },
              },
            },
          }),
          makeProvenanceEntry({
            id: "codex-only",
            path: codexOnlyPath,
            sourceKind: "runtime_user",
            frontmatter: {
              name: "codex-only",
              description: "Codex only",
              metadata: {
                openrig: {
                  owner: "codex-owner",
                  source_ref: "v1",
                  last_verified: "2026-12-01",
                  source_evidence: "docs/codex.md",
                },
              },
            },
          }),
        ],
        rejected: [{ path: "/home/.agents/skills/bad-codex", reason: "invalid yaml" }],
      };
    };

    const auditFiles = makeMemoryAuditFiles({
      [`${sharedPath}/SKILL.md`]: "# shared\n",
      [`${claudeOnlyPath}/SKILL.md`]: "# claude\n",
      [`${codexOnlyPath}/SKILL.md`]: "# codex\n",
    });

    const report = await runSkillAudit(
      { homedir: "/home", cwd: "/ws", pluginsDir: "/plugins" },
      {
        discoveryFiles: makeMemoryDiscoveryFiles({}),
        auditFiles,
        clock: FIXED_CLOCK,
        mirrorDrift: staticDrift({ ok: true, skipped: false, stale: false, changes: [] }),
        discover,
      },
    );

    expect(seenOrder).toEqual(["claude-code", "codex"]);
    expect(report.entries.map((e) => e.path)).toEqual([sharedPath, claudeOnlyPath, codexOnlyPath]);
    expect(report.entries[0]?.owner).toBe("claude-owner");
    expect(report.entries[0]?.sourceKind).toBe("shared_user");
    expect(report.entries[0]?.findings).toEqual([]);
    expect(report.totalFindings).toBe(0);
    expect(report.rejected).toEqual([
      { path: "/home/.claude/skills/bad-claude", reason: "missing description" },
      { path: "/home/.agents/skills/bad-codex", reason: "invalid yaml" },
    ]);
  });

  it("excludes shadowed skills from totalFindings while counting non-shadowed and mirror-drift findings", async () => {
    const activeBrokenPath = "/home/.claude/skills/active-broken";
    const shadowedBrokenPath = "/home/.openrig/skills/shadowed-broken";
    const auditFiles = makeMemoryAuditFiles({
      [`${activeBrokenPath}/SKILL.md`]: "# broken\n",
      [`${shadowedBrokenPath}/SKILL.md`]: "# shadowed\n",
    });

    const report = await runSkillAudit(
      { homedir: "/home", cwd: "/ws", pluginsDir: "/plugins", mirrorRepoRoot: "/repo" },
      {
        discoveryFiles: makeMemoryDiscoveryFiles({}),
        auditFiles,
        clock: FIXED_CLOCK,
        mirrorDrift: staticDrift({
          ok: true,
          skipped: false,
          stale: true,
          changes: ["skills/_canonical/foo/SKILL.md", "skills/_canonical/bar/SKILL.md"],
        }),
        discover: (paths) =>
          paths.runtime === "claude-code"
            ? {
                skills: [
                  makeProvenanceEntry({ id: "active-broken", path: activeBrokenPath, shadowed: false }),
                  makeProvenanceEntry({ id: "shadowed-broken", path: shadowedBrokenPath, shadowed: true }),
                ],
                rejected: [],
              }
            : { skills: [], rejected: [] },
      },
    );

    const activeEntry = report.entries.find((e) => e.path === activeBrokenPath);
    const shadowedEntry = report.entries.find((e) => e.path === shadowedBrokenPath);
    expect(activeEntry?.findings).toHaveLength(3);
    expect(shadowedEntry?.shadowed).toBe(true);
    expect(shadowedEntry?.findings).toEqual([]);
    expect(report.mirrorDriftFindings).toHaveLength(2);
    // 3 from activeEntry + 2 from mirrorDriftFindings = 5 (shadowed excluded).
    expect(report.totalFindings).toBe(5);
    expect(report.mirrorDriftError).toBeUndefined();
    expect(report.mirrorDriftSkipped).toBeUndefined();
  });

  it("maps mirror-drift skipped, non-ok error, and thrown port failures cleanly without aborting the audit", async () => {
    const emptyDiscover = (): SkillProvenanceResult => ({ skills: [], rejected: [] });
    const baseDeps = {
      discoveryFiles: makeMemoryDiscoveryFiles({}),
      auditFiles: makeMemoryAuditFiles({}),
      clock: FIXED_CLOCK,
      discover: emptyDiscover,
    };

    const skippedReport = await runSkillAudit(
      { homedir: "/home", cwd: "/ws", pluginsDir: "/plugins", mirrorRepoRoot: "/installed" },
      { ...baseDeps, mirrorDrift: staticDrift({ ok: true, skipped: true, reason: "no scripts/mirror-skills.mjs" }) },
    );
    expect(skippedReport.mirrorDriftSkipped).toBe("no scripts/mirror-skills.mjs");
    expect(skippedReport.mirrorDriftError).toBeUndefined();
    expect(skippedReport.mirrorDriftFindings).toEqual([]);

    const errorReport = await runSkillAudit(
      { homedir: "/home", cwd: "/ws", pluginsDir: "/plugins", mirrorRepoRoot: "/broken" },
      { ...baseDeps, mirrorDrift: staticDrift({ ok: false, reason: "Mirror source not found" }) },
    );
    expect(errorReport.mirrorDriftError).toBe("Mirror source not found");
    expect(errorReport.mirrorDriftSkipped).toBeUndefined();
    expect(errorReport.mirrorDriftFindings).toEqual([]);

    const thrownReport = await runSkillAudit(
      { homedir: "/home", cwd: "/ws", pluginsDir: "/plugins", mirrorRepoRoot: "/boom" },
      {
        ...baseDeps,
        mirrorDrift: {
          check: () => Promise.reject(new Error("spawn ENOENT")),
        },
      },
    );
    expect(thrownReport.mirrorDriftError).toBe("Mirror drift check unavailable: spawn ENOENT");
    expect(thrownReport.mirrorDriftFindings).toEqual([]);
  });

  it("runs full in-memory discovery across claude-code and codex, matches bundled plugins, and honors injected Clock", async () => {
    const bundledSkill =
      "---\nname: openrig-skills\ndescription: Bundled index\nmetadata:\n  openrig:\n    stage: shipped\n---\n\n# Bundled\n";
    const staleSkill =
      "---\nname: stale-codex\ndescription: Old codex skill\nmetadata:\n  openrig:\n    owner: team\n    source_ref: v1\n    last_verified: 2025-01-01\n    source_evidence: docs/old.md\n---\n\n# Old\n";

    const vfs: Record<string, string> = {
      "/plugins/openrig-core/.claude-plugin/plugin.json": JSON.stringify({ name: "openrig-core", version: "0.2.0" }),
      "/plugins/openrig-core/skills/openrig-skills/SKILL.md": bundledSkill,
      "/home/.claude/skills/openrig-skills/SKILL.md": bundledSkill,
      "/home/.claude/skills/openrig-skills/.openrig-vendor-version": "0.2.0\n",
      "/home/.agents/skills/openrig-skills/SKILL.md": bundledSkill,
      "/home/.agents/skills/openrig-skills/.openrig-vendor-version": "0.2.0\n",
      "/home/.agents/skills/stale-codex/SKILL.md": staleSkill,
    };

    const report = await runSkillAudit(
      { homedir: "/home", cwd: "/ws", pluginsDir: "/plugins" },
      {
        discoveryFiles: makeMemoryDiscoveryFiles(vfs),
        auditFiles: makeMemoryAuditFiles(vfs),
        clock: FIXED_CLOCK,
        mirrorDrift: staticDrift({ ok: true, skipped: true, reason: "not a source checkout" }),
      },
    );

    expect(report.entries.map((e) => e.path)).toEqual([
      "/home/.claude/skills/openrig-skills",
      "/home/.agents/skills/openrig-skills",
      "/home/.agents/skills/stale-codex",
    ]);
    expect(report.entries[0]?.bundledFrom).toEqual({ plugin: "openrig-core", version: "0.2.0" });
    expect(report.entries[1]?.bundledFrom).toEqual({ plugin: "openrig-core", version: "0.2.0" });
    expect(report.entries[2]?.verified.status).toBe("stale_verified");
    expect(report.entries[2]?.findings.map((f) => f.class)).toEqual(["stale_verified"]);
    expect(report.totalFindings).toBe(1);
  });

  it("keeps routes/skills.ts GET /audit thin by delegating cross-runtime orchestration to runSkillAudit", () => {
    const daemonRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const routeSource = readFileSync(path.join(daemonRoot, "src/routes/skills.ts"), "utf8");
    const auditIdx = routeSource.indexOf('router.get("/audit"');
    expect(auditIdx).toBeGreaterThan(-1);
    const auditSection = routeSource.slice(auditIdx);
    expect(auditSection).toContain("runSkillAudit");
    expect(auditSection).not.toContain("discoverSkillsWithProvenance");
    expect(auditSection).not.toContain("seenPaths");
    expect(auditSection).not.toContain("listBundledSkillSources");
    expect(auditSection).not.toContain(".shadowed");
  });
});

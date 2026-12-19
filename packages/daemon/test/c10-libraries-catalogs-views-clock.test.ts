// workspaces-43k2.76 C10 (HEX-005 residual - libraries, catalogs and views):
// 1. Fake-clock proofs for all 11 F109 no-seam sites (RED at base 2554286dcc -> GREEN after C10).
// 2. TypeScript AST census over all 14 C10 domain files: 0 ambient clock/process reads, 0 hidden defaults + positive controls.
// 3. TypeScript AST wiring verification for C10's composition-root instantiations in startup.ts and adapters/routes.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import type { AgentImageShelf } from "../src/domain/agent-images/agent-image-ports.js";
import type { AgentImageManifest } from "../src/domain/agent-images/agent-image-types.js";
import { LegacyBundleAssembler, type AssemblerFsOps } from "../src/domain/bundle/bundle-assembler.js";
import { normalizeLegacyBundleManifest } from "../src/domain/bundle/bundle-types.js";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import type { ContextPackShelf } from "../src/domain/context-packs/context-pack-ports.js";
import {
  recordManagedWidthReceipt,
  type ContinuityHistoryWriter,
  type ContinuityJobsRegistrar,
} from "../src/domain/continuity-policy-materializer.js";
import { diagnoseRuntimePosture, type PermissionDriftFs } from "../src/domain/permission-drift.js";
import { PodBundleAssembler, type PodAssemblerFsOps } from "../src/domain/pod-bundle-assembler.js";
import { auditSkills, type SkillAuditFiles } from "../src/domain/skill/skill-audit.js";
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import type { SkillProvenanceEntry } from "../src/domain/skill/skill-discovery.js";
import { parseInstant, type Clock } from "../src/domain/time-values.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";

const DAEMON_ROOT = path.resolve(import.meta.dirname, "..");
const FIXED_INSTANT = parseInstant("2031-04-05T06:07:08.900Z");
const FIXED_CLOCK: Clock = { now: () => FIXED_INSTANT };

const SAMPLE_IMAGE_MANIFEST_YAML = [
  "schema_version: 1",
  "name: starter",
  'version: "1"',
  "runtime: claude-code",
  "source_seat: dev@rig",
  "source_session_id: sess-1",
  "source_resume_token: tok-1",
  'created_at: "2026-01-01T00:00:00.000Z"',
  "files: []",
].join("\n");

function makeFakeAgentImageShelf(fileFacts: { sizeBytes: number; modifiedMs: number } | null = null): {
  shelf: AgentImageShelf;
  pins: Map<string, string>;
  installs: Map<string, string>;
} {
  const manifests: Map<string, string> = new Map([["/lib/starter", SAMPLE_IMAGE_MANIFEST_YAML]]);
  const stats: Map<string, string> = new Map();
  const pins: Map<string, string> = new Map();
  const installs: Map<string, string> = new Map();

  const shelf: AgentImageShelf = {
    imageDirectoryNames: (rootPath) => {
      if (rootPath !== "/lib") return [];
      const names: string[] = [];
      for (const dir of manifests.keys()) {
        if (path.dirname(dir) === rootPath) names.push(path.basename(dir));
      }
      return names;
    },
    hasImageDirectory: (dir) => manifests.has(dir),
    hasManifest: (dir) => manifests.has(dir),
    readManifestText: (dir) => {
      const text = manifests.get(dir);
      if (text === undefined) throw new Error(`missing manifest at ${dir}`);
      return text;
    },
    factsOf: () => fileFacts,
    readStatsText: (dir) => stats.get(dir) ?? null,
    writeStatsText: (dir, text) => {
      stats.set(dir, text);
    },
    isPinned: (dir) => pins.has(dir),
    pin: (dir, stampText) => {
      pins.set(dir, stampText);
    },
    unpin: (dir) => {
      pins.delete(dir);
    },
    install: (dir, plan) => {
      if (manifests.has(dir)) return { kind: "exists" };
      manifests.set(dir, plan.manifestText);
      stats.set(dir, plan.statsText);
      installs.set(dir, plan.manifestText);
      return { kind: "installed" };
    },
    discard: (dir) => {
      manifests.delete(dir);
      stats.delete(dir);
      pins.delete(dir);
    },
  };

  return { shelf, pins, installs };
}

function makeFakeContextPackShelf(fileFacts: { sizeBytes: number; modifiedMs: number } | null = null): ContextPackShelf {
  const manifestYaml = [
    "name: demo-pack",
    "version: 1",
    "taxonomy: world",
    "purpose: Demo pack",
    "files:",
    "  - path: notes.md",
    "    role: notes",
    "    summary: Demo notes",
  ].join("\n");
  return {
    rootPlace: () => ({ kind: "one" }),
    rootExists: (rootPath) => rootPath === "/packs",
    subdirectoryNames: (dir) => (dir === "/packs" ? ["demo"] : []),
    hasManifest: (dir) => dir === "/packs/demo",
    physicalLocation: (target) => target,
    readManifestText: (dir) => {
      if (dir !== "/packs/demo") throw new Error(`unexpected pack dir: ${dir}`);
      return manifestYaml;
    },
    readFileText: () => "",
    factsOf: () => fileFacts,
    removePack: () => { return; },
    sourceExists: () => false,
    entryAt: () => "absent",
    readSource: () => ({ kind: "failed", message: "unused" }),
    placementOf: () => "free",
    namespaceSegment: () => "absent",
    placePack: () => ({ kind: "placed" }),
  };
}

function makeMemoryAssemblerFs(files: Record<string, string>): AssemblerFsOps {
  const store: Map<string, string> = new Map(Object.entries(files));
  return {
    readFile: (p) => {
      const value = store.get(p);
      if (value === undefined) throw new Error(`missing: ${p}`);
      return value;
    },
    exists: (p) => store.has(p),
    mkdirp: () => { return; },
    writeFile: (p, content) => {
      store.set(p, content);
    },
    copyDir: () => { return; },
  };
}

function makeMemoryPodAssemblerFs(files: Record<string, string>): PodAssemblerFsOps {
  const store: Map<string, string | Uint8Array> = new Map(Object.entries(files));
  const readRaw = (p: string): string | Uint8Array => {
    const value = store.get(p);
    if (value === undefined) throw new Error(`missing: ${p}`);
    return value;
  };
  return {
    readFile: (p) => {
      const v = readRaw(p);
      return typeof v === "string" ? v : Buffer.from(v).toString("utf8");
    },
    readFileBuffer: (p) => {
      const v = readRaw(p);
      return typeof v === "string" ? Buffer.from(v, "utf8") : v;
    },
    readVendoredFile: (_requested, resolvedPath) => {
      const content = String(readRaw(resolvedPath));
      const raw = Buffer.from(content, "utf8");
      return {
        ok: true,
        realPath: path.resolve(resolvedPath),
        bytes: raw.byteLength,
        content,
        raw,
        mode: 0o644,
      };
    },
    resolveVendoredPath: (p) => ({ kind: "real", path: path.resolve(p) }),
    realpath: (p) => path.resolve(p),
    readPersonaFile: (p) => String(readRaw(p)),
    exists: (p) => store.has(p),
    mkdirp: () => { return; },
    writeFile: (p, content) => {
      store.set(p, content);
    },
    copyDir: () => { return; },
    listFiles: () => [],
  };
}

function makeFakeAuditFiles(): SkillAuditFiles {
  return {
    exists: () => false,
    readdir: () => [],
    stat: () => ({ isFile: () => false, isDirectory: () => false }),
    isSymbolicLink: () => false,
    readBytes: () => Buffer.alloc(0),
    readText: () => "",
  };
}

describe("C10 F109 no-seam sites: fake Clock controls every wall-clock timestamp", () => {
  it("site 1: AgentImageLibraryService.pin stamps .pinned from injected Clock", () => {
    const { shelf, pins } = makeFakeAgentImageShelf();
    const service = new AgentImageLibraryService({
      roots: [{ path: "/lib", sourceType: "user_file" }],
      shelf,
      clock: FIXED_CLOCK,
    });
    service.scan();
    service.pin("agent-image:starter:1");
    expect(pins.get("/lib/starter")).toBe(`${FIXED_INSTANT}\n`);
  });

  it("site 2: AgentImageLibraryService.pinPending stamps .pinned from injected Clock", () => {
    const { shelf, pins } = makeFakeAgentImageShelf();
    const service = new AgentImageLibraryService({
      roots: [{ path: "/lib", sourceType: "user_file" }],
      shelf,
      clock: FIXED_CLOCK,
    });
    const manifest: AgentImageManifest = {
      name: "pending-img",
      version: "1",
      runtime: "claude-code",
      sourceSeat: "dev@rig",
      sourceSessionId: "sess-2",
      sourceResumeToken: "tok-2",
      createdAt: "2026-01-01T00:00:00.000Z",
      files: [],
    };
    const receipt = service.installPending("/lib", manifest, new Map());
    service.pinPending(receipt);
    expect(pins.get("/lib/pending-img")).toBe(`${FIXED_INSTANT}\n`);
  });

  it("site 3: AgentImageLibraryService.readImageEntry falls back to injected Clock when mtime is unavailable", () => {
    const { shelf } = makeFakeAgentImageShelf();
    const service = new AgentImageLibraryService({
      roots: [{ path: "/lib", sourceType: "user_file" }],
      shelf,
      clock: FIXED_CLOCK,
    });
    service.scan();
    const entry = service.get("agent-image:starter:1");
    expect(entry?.updatedAt).toBe(FIXED_INSTANT);
  });

  it("site 3 (R94 F1): AgentImageLibraryService.readImageEntry preserves negative pre-1970 file mtimes instead of substituting Clock", () => {
    const { shelf } = makeFakeAgentImageShelf({ sizeBytes: 128, modifiedMs: -1 });
    const service = new AgentImageLibraryService({
      roots: [{ path: "/lib", sourceType: "user_file" }],
      shelf,
      clock: FIXED_CLOCK,
    });
    service.scan();
    const entry = service.get("agent-image:starter:1");
    expect(entry?.updatedAt).toBe(new Date(-1).toISOString());
    expect(entry?.updatedAt).not.toBe(FIXED_INSTANT);
  });

  it("site 4: LegacyBundleAssembler.assemble stamps manifest.createdAt from injected Clock", () => {
    const legacySpecYaml = [
      "schema_version: 1",
      "name: test-rig",
      'version: "1.0"',
      "nodes:",
      "  - id: dev",
      "    runtime: claude-code",
      "edges: []",
    ].join("\n");
    const assembler = new LegacyBundleAssembler({
      fsOps: makeMemoryAssemblerFs({ "/rig/rig.yaml": legacySpecYaml }),
      clock: FIXED_CLOCK,
    });
    const manifest = assembler.assemble({
      specPath: "/rig/rig.yaml",
      packages: [],
      outputDir: "/out",
      bundleName: "legacy-b",
      bundleVersion: "1.0.0",
    });
    expect(manifest.createdAt).toBe(FIXED_INSTANT);
  });

  it("site 5: normalizeLegacyBundleManifest defaults missing created_at from injected Clock", () => {
    const manifest = normalizeLegacyBundleManifest(
      {
        schema_version: 1,
        name: "legacy-b",
        version: "1.0.0",
        rig_spec: "rig.yaml",
        packages: [],
      },
      FIXED_CLOCK,
    );
    expect(manifest.createdAt).toBe(FIXED_INSTANT);
  });

  it("site 6: ContextPackLibraryService.readPackEntry falls back to injected Clock when mtime is unavailable", () => {
    const service = new ContextPackLibraryService({
      roots: [{ path: "/packs", sourceType: "user_file" }],
      shelf: makeFakeContextPackShelf(),
      clock: FIXED_CLOCK,
    });
    service.scan();
    const entry = service.getByRef("demo");
    expect(entry?.updatedAt).toBe(FIXED_INSTANT);
  });

  it("site 6 (R94 F1): ContextPackLibraryService.readPackEntry preserves negative pre-1970 file mtimes instead of substituting Clock", () => {
    const service = new ContextPackLibraryService({
      roots: [{ path: "/packs", sourceType: "user_file" }],
      shelf: makeFakeContextPackShelf({ sizeBytes: 64, modifiedMs: -1 }),
      clock: FIXED_CLOCK,
    });
    service.scan();
    const entry = service.getByRef("demo");
    expect(entry?.updatedAt).toBe(new Date(-1).toISOString());
    expect(entry?.updatedAt).not.toBe(FIXED_INSTANT);
  });

  it("site 7: recordManagedWidthReceipt defaults evaluatedAt from injected Clock", () => {
    const recorded: Parameters<ContinuityHistoryWriter["record"]>[0][] = [];
    const jobs: ContinuityJobsRegistrar = {
      register: () => ({ jobId: "job-1", created: false }),
      listExactTuple: () => [
        {
          jobId: "job-1",
          state: "active",
          requiresJobId: null,
          specYaml: "generated_by: continuity-policy-materializer\ncontinuity_mode: managed-compaction\n",
          watchedFileGeneration: "gen-1",
        },
      ],
    };
    const history: ContinuityHistoryWriter = {
      record: (entry) => {
        recorded.push(entry);
      },
    };
    const result = recordManagedWidthReceipt(
      {
        sessionName: "seat@rig",
        occupantGeneration: "gen-1",
        postRestoreUsedPercentage: 40,
        saturationBoundPercentage: 80,
      },
      jobs,
      history,
      FIXED_CLOCK,
    );
    expect(result?.jobId).toBe("job-1");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.evaluatedAt).toBe(FIXED_INSTANT);
  });

  it("site 8: diagnoseRuntimePosture stamps observedAt from injected Clock", () => {
    const fs: PermissionDriftFs = {
      readFile: () => ({ kind: "unreadable", absent: true, message: "missing" }),
      cwdReadable: () => true,
      commandAvailable: () => true,
      claudePermissionModes: () => null,
    };
    const diagnostic = diagnoseRuntimePosture({
      runtime: "pi",
      cwd: "/work",
      applied: null,
      fs,
      clock: FIXED_CLOCK,
    });
    expect(diagnostic.observedAt).toBe(FIXED_INSTANT);
  });

  it("site 9: PodBundleAssembler.assemble stamps manifest.createdAt from injected Clock", () => {
    const podSpecYaml = [
      'version: "0.2"',
      "name: pod-rig",
      "pods:",
      "  - id: ops",
      "    label: Ops",
      "    members:",
      "      - id: term",
      "        agent_ref: builtin:terminal",
      "        profile: none",
      "        runtime: terminal",
      '        cwd: "."',
      "    edges: []",
      "edges: []",
    ].join("\n");
    const assembler = new PodBundleAssembler({
      fsOps: makeMemoryPodAssemblerFs({ "/rig/rig.yaml": podSpecYaml }),
      clock: FIXED_CLOCK,
    });
    const result = assembler.assemble({
      rigRoot: "/rig",
      rigSpecPath: "/rig/rig.yaml",
      outputDir: "/out",
      bundleName: "pod-b",
      bundleVersion: "1.0.0",
    });
    expect(result.manifest.createdAt).toBe(FIXED_INSTANT);
  });

  it("site 10: auditSkills checkStaleness compares verified date against injected Clock", () => {
    const entry: SkillProvenanceEntry = {
      id: "demo-skill",
      path: "/skills/demo-skill",
      sourceKind: "rig_bundled",
      sourceRoot: "/skills",
      shadowed: false,
      frontmatter: {
        name: "demo-skill",
        description: "Demo skill",
        verified: "2026-06-01 against docs/spec.md",
        metadata: { openrig: { owner: "team", source_ref: "v1" } },
      },
      body: "# Demo",
    };
    const freshClock: Clock = { now: () => parseInstant("2026-06-15T00:00:00.000Z") };
    const staleClock: Clock = { now: () => parseInstant("2026-12-01T00:00:00.000Z") };

    const freshAudit = auditSkills([entry], { files: makeFakeAuditFiles(), clock: freshClock });
    expect(freshAudit.entries[0]?.verified.status).toBe("verified");

    const futureEntry: SkillProvenanceEntry = {
      ...entry,
      frontmatter: {
        name: "demo-skill",
        description: "Demo skill",
        verified: "2030-01-01 against docs/spec.md",
        metadata: { openrig: { owner: "team", source_ref: "v1" } },
      },
    };
    const staleFutureClock: Clock = { now: () => parseInstant("2031-01-01T00:00:00.000Z") };
    const staleAudit = auditSkills([futureEntry], { files: makeFakeAuditFiles(), clock: staleFutureClock });
    expect(staleAudit.entries[0]?.verified.status).toBe("stale_verified");

    const staleOldAudit = auditSkills([entry], { files: makeFakeAuditFiles(), clock: staleClock });
    expect(staleOldAudit.entries[0]?.verified.status).toBe("stale_verified");
  });

  it("site 11: reconcileSkillLoadout writes manifest.updatedAt from injected Clock", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "c10-skill-reconcile-"));
    try {
      const root = realpathSync(tempDir);
      const catalogRoot = path.join(root, "catalog");
      const skillSourceDir = path.join(catalogRoot, "demo-skill");
      const workDir = path.join(root, "work");
      mkdirSync(skillSourceDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      execFileSync("git", ["-C", root, "init", "-q"], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "config", "user.email", "test@openrig.invalid"], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "config", "user.name", "OpenRig Test"], { env: hermeticGitEnv() });
      writeFileSync(path.join(catalogRoot, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem:\n  []\n", "utf8");
      writeFileSync(
        path.join(skillSourceDir, "SKILL.md"),
        "---\nname: demo-skill\ndescription: Use when testing C10 clock.\n---\n\n# Demo Skill\n",
        "utf8",
      );
      execFileSync("git", ["-C", root, "add", "."], { env: hermeticGitEnv() });
      execFileSync("git", ["-C", root, "commit", "-qm", "fixture"], { env: hermeticGitEnv() });

      const resolved = resolveSkillLoadout({
        catalogRoot,
        projectSkills: ["demo-skill"],
        catalogGitReads: NODE_CATALOG_GIT_READS,
        catalogTreeReads: NODE_CATALOG_TREE_READS,
        pathJudgeIo: UNJUDGED_CATALOG_ROOT,
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const result = reconcileSkillLoadout({
        loadout: resolved.loadout,
        runtime: "claude-code",
        cwd: workDir,
        apply: true,
        catalogGitReads: NODE_CATALOG_GIT_READS,
        catalogTreeReads: NODE_CATALOG_TREE_READS,
        fileOps: NODE_PROJECTION_FILE_OPS,
        clock: FIXED_CLOCK,
      });
      expect(result.ok).toBe(true);
      expect(result.applied).toBe(true);
      expect(JSON.parse(readFileSync(result.manifestPath, "utf8"))).toMatchObject({ updatedAt: FIXED_INSTANT });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// ---- TypeScript AST census over all 14 C10 domain files ----

const C10_DOMAIN_FILES: readonly string[] = [
  "src/domain/active-lens-store.ts",
  "src/domain/agent-images/agent-image-library-service.ts",
  "src/domain/agent-images/snapshot-capturer.ts",
  "src/domain/bundle/bundle-assembler.ts",
  "src/domain/bundle/bundle-types.ts",
  "src/domain/context-packs/context-pack-library-service.ts",
  "src/domain/continuity-policy-materializer.ts",
  "src/domain/files/file-write-service.ts",
  "src/domain/permission-drift.ts",
  "src/domain/plugin-copy-prune.ts",
  "src/domain/pod-bundle-assembler.ts",
  "src/domain/skill/skill-audit.ts",
  "src/domain/skill/skill-catalog.ts",
  "src/domain/view-projector.ts",
];

interface AmbientFinding {
  file: string;
  line: number;
  kind: "new Date()" | "Date.now()" | "process.pid" | "process.stderr" | "hidden-clock-default";
}

function scanAmbientClocksAndDefaults(source: string, file: string): AmbientFinding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const findings: AmbientFinding[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const containsAmbientClock = (node: ts.Node): boolean => {
    let found = false;
    const walk = (n: ts.Node): void => {
      if (found) return;
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Date" && (!n.arguments || n.arguments.length === 0)) {
        found = true;
        return;
      }
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Date" && n.name.text === "now") {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return found;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date" && (!node.arguments || node.arguments.length === 0)) {
      findings.push({ file, line: lineOf(node), kind: "new Date()" });
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Date" && node.expression.name.text === "now") {
      findings.push({ file, line: lineOf(node), kind: "Date.now()" });
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "process" && (node.name.text === "pid" || node.name.text === "stderr")) {
      findings.push({ file, line: lineOf(node), kind: node.name.text === "pid" ? "process.pid" : "process.stderr" });
    }
    if (ts.isParameter(node) && node.initializer && containsAmbientClock(node.initializer)) {
      findings.push({ file, line: lineOf(node), kind: "hidden-clock-default" });
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && containsAmbientClock(node.right)) {
      findings.push({ file, line: lineOf(node), kind: "hidden-clock-default" });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

describe("C10 TypeScript AST census over all 14 domain files", () => {
  it("positive control catches re-added = () => new Date(), ?? (() => new Date()), Date.now(), process.pid and process.stderr", () => {
    const sample = [
      "export function bad(now = () => new Date(), ms = Date.now) {",
      "  const fallback = opt ?? (() => new Date());",
      "  const epoch = Date.now();",
      "  const pid = process.pid;",
      "  process.stderr.write('x');",
      "  // new Date() Date.now() process.pid in comments do not match",
      '  const literal = "new Date() Date.now()";',
      "  const parsed = new Date(1700000000000);",
      "  return [now, ms, fallback, epoch, pid, literal, parsed];",
      "}",
    ].join("\n");
    const findings = scanAmbientClocksAndDefaults(sample, "positive-control.ts");
    const kinds = findings.map((f) => f.kind);
    expect(kinds).toContain("new Date()");
    expect(kinds).toContain("Date.now()");
    expect(kinds).toContain("process.pid");
    expect(kinds).toContain("process.stderr");
    expect(kinds.filter((k) => k === "hidden-clock-default").length).toBeGreaterThanOrEqual(3);
  });

  it("reports 0 ambient clock/process calls and 0 hidden defaults across all 14 C10 domain files", () => {
    const allFindings: AmbientFinding[] = [];
    for (const relPath of C10_DOMAIN_FILES) {
      const source = readFileSync(path.join(DAEMON_ROOT, relPath), "utf8");
      allFindings.push(...scanAmbientClocksAndDefaults(source, relPath));
    }
    expect(allFindings).toEqual([]);
  });

  it("uses shared Clock port (no raw () => Date | Instant | string | number clock callback seams) across all 14 C10 domain files", () => {
    const findRawClockCallbacks = (source: string, file: string): string[] => {
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const hits: string[] = [];
      const isRawClockFn = (typeNode: ts.TypeNode | undefined): boolean => {
        if (!typeNode) return false;
        if (ts.isParenthesizedTypeNode(typeNode)) return isRawClockFn(typeNode.type);
        if (ts.isUnionTypeNode(typeNode)) return typeNode.types.some((t) => isRawClockFn(t));
        if (ts.isFunctionTypeNode(typeNode) && typeNode.parameters.length === 0) {
          const ret = typeNode.type.getText(sf);
          return ret === "Date" || ret === "Instant" || ret === "string" || ret === "number";
        }
        return false;
      };
      const visit = (node: ts.Node): void => {
        if ((ts.isPropertySignature(node) || ts.isParameter(node)) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock") && isRawClockFn(node.type)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push(`${file}:${String(line)}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return hits;
    };

    expect(
      findRawClockCallbacks(
        "export interface Bad { now?: () => Date; clock?: () => string; }\nexport function f(now?: () => Instant, clock?: () => number) {}",
        "probe.ts",
      ),
    ).toEqual(["probe.ts:1", "probe.ts:1", "probe.ts:2", "probe.ts:2"]);

    const hits: string[] = [];
    for (const relPath of C10_DOMAIN_FILES) {
      const source = readFileSync(path.join(DAEMON_ROOT, relPath), "utf8");
      hits.push(...findRawClockCallbacks(source, relPath));
    }
    expect(hits).toEqual([]);
  });
});

// ---- TypeScript AST wiring verification for composition roots ----

function hasNamedClockProp(arg: ts.Expression | undefined, expectedIdentifier: string): boolean {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  return arg.properties.some((prop) => {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "clock") {
      return ts.isIdentifier(prop.initializer) && prop.initializer.text === expectedIdentifier;
    }
    return false;
  });
}

function findWiredCalls(
  source: string,
  file: string,
  target: { kind: "new" | "call"; name: string; clockArgIndex: number; clockProp?: string; expectedIdentifier: string },
): { total: number; unwiredLines: number[] } {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let total = 0;
  const unwiredLines: number[] = [];
  const visit = (node: ts.Node): void => {
    const matchesNew = target.kind === "new" && ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === target.name;
    const matchesCall = target.kind === "call" && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === target.name;
    if (matchesNew || matchesCall) {
      total++;
      const args = node.arguments ?? [];
      const arg = args[target.clockArgIndex];
      const wired = target.clockProp
        ? hasNamedClockProp(arg, target.expectedIdentifier)
        : Boolean(arg && ts.isIdentifier(arg) && arg.text === target.expectedIdentifier);
      if (!wired) {
        unwiredLines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { total, unwiredLines };
}

describe("C10 composition-root AST wiring verification", () => {
  it("positive control catches a construction missing clock: systemClock", () => {
    const bad = "const lib = new AgentImageLibraryService({ roots, shelf });";
    const res = findWiredCalls(bad, "probe.ts", {
      kind: "new",
      name: "AgentImageLibraryService",
      clockArgIndex: 0,
      clockProp: "clock",
      expectedIdentifier: "systemClock",
    });
    expect(res).toEqual({ total: 1, unwiredLines: [1] });
  });

  it("wires systemClock at every C10 startup.ts composition-root site", () => {
    const startupSource = readFileSync(path.join(DAEMON_ROOT, "src/startup.ts"), "utf8");
    const checks: { kind: "new" | "call"; name: string; clockArgIndex: number; clockProp?: string }[] = [
      { kind: "call", name: "composeViewProjector", clockArgIndex: 3, clockProp: "clock" },
      { kind: "new", name: "BundleSourceResolver", clockArgIndex: 0, clockProp: "clock" },
      { kind: "new", name: "ContextPackLibraryService", clockArgIndex: 0, clockProp: "clock" },
      { kind: "new", name: "AgentImageLibraryService", clockArgIndex: 0, clockProp: "clock" },
      { kind: "call", name: "composeSnapshotCapturer", clockArgIndex: 0, clockProp: "clock" },
      { kind: "call", name: "reconcileSkillLoadout", clockArgIndex: 0, clockProp: "clock" },
      { kind: "new", name: "FileWriteService", clockArgIndex: 0, clockProp: "clock" },
      { kind: "new", name: "ActiveLensStore", clockArgIndex: 0, clockProp: "clock" },
      { kind: "call", name: "recordManagedWidthReceipt", clockArgIndex: 3 },
      { kind: "new", name: "PermissionDriftObserver", clockArgIndex: 0, clockProp: "clock" },
    ];
    for (const check of checks) {
      const res = findWiredCalls(startupSource, "src/startup.ts", { ...check, expectedIdentifier: "systemClock" });
      expect(res.total, `${check.name} should be present in startup.ts`).toBeGreaterThanOrEqual(1);
      expect(res.unwiredLines, `${check.name} in startup.ts must pass systemClock`).toEqual([]);
    }
  });

  it("wires systemClock at C10 adapter, route, server and surface composition roots", () => {
    const targets: { file: string; kind: "new" | "call"; name: string; clockArgIndex: number; clockProp?: string }[] = [
      { file: "src/server.ts", kind: "new", name: "PermissionDriftObserver", clockArgIndex: 0, clockProp: "clock" },
      { file: "src/context-pack-audit-surface.ts", kind: "new", name: "ContextPackLibraryService", clockArgIndex: 0, clockProp: "clock" },
      { file: "src/routes/bundles.ts", kind: "new", name: "PodBundleAssembler", clockArgIndex: 0, clockProp: "clock" },
      { file: "src/routes/bundles.ts", kind: "new", name: "BundleAssembler", clockArgIndex: 0, clockProp: "clock" },
      { file: "src/routes/bundles.ts", kind: "call", name: "writeIntegrity", clockArgIndex: 3 },
      { file: "src/routes/bundles.ts", kind: "call", name: "normalizeBundleManifest", clockArgIndex: 1 },
      { file: "src/routes/skills.ts", kind: "call", name: "runSkillAudit", clockArgIndex: 1, clockProp: "clock" },
      { file: "src/adapters/node-bundle-io.ts", kind: "new", name: "BundleArchive", clockArgIndex: 0, clockProp: "clock" },
      { file: "src/adapters/claude-code-adapter.ts", kind: "call", name: "pruneDroppedPluginFiles", clockArgIndex: 0, clockProp: "clock" },
      { file: "src/adapters/codex-runtime-adapter.ts", kind: "call", name: "pruneDroppedPluginFiles", clockArgIndex: 0, clockProp: "clock" },
      { file: "../cli/src/commands/skill.ts", kind: "call", name: "reconcileSkillLoadout", clockArgIndex: 0, clockProp: "clock" },
      { file: "../cli/src/commands/context.ts", kind: "call", name: "reconcileSkillLoadout", clockArgIndex: 0, clockProp: "clock" },
    ];
    for (const target of targets) {
      const source = readFileSync(path.join(DAEMON_ROOT, target.file), "utf8");
      const res = findWiredCalls(source, target.file, { ...target, expectedIdentifier: "systemClock" });
      expect(res.total, `${target.name} should be present in ${target.file}`).toBeGreaterThanOrEqual(1);
      expect(res.unwiredLines, `${target.name} in ${target.file} must pass systemClock`).toEqual([]);
    }
  });
});

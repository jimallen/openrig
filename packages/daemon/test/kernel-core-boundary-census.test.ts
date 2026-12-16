import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { auditCoreImports, auditKernelImports, compilerResolver, validateMembers, valueOnlyIssues } from "./helpers/kernel-core-boundary.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const domain = path.join(repo, "packages/daemon/src/domain");
const rawConfig: unknown = JSON.parse(readFileSync(path.join(repo, "local/architecture/domain-contexts.json"), "utf8"));
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}
if (typeof rawConfig !== "object" || rawConfig === null || !("kernelMembers" in rawConfig) || !("enforcedCoreContexts" in rawConfig)
  || !isStringArray(rawConfig.kernelMembers) || !isStringArray(rawConfig.enforcedCoreContexts)) {
  throw new Error("Invalid domain context configuration");
}
const config = { kernelMembers: rawConfig.kernelMembers, enforcedCoreContexts: rawConfig.enforcedCoreContexts };
const project = ts.readConfigFile(path.join(repo, "packages/daemon/tsconfig.json"), (file) => ts.sys.readFile(file));
const options = ts.parseJsonConfigFileContent(project.config, ts.sys, path.join(repo, "packages/daemon")).options;
const resolve = compilerResolver(options, ts.sys);
const virtualRoot = path.resolve("/kernel-census-control");
const virtualFile = path.join(virtualRoot, "one.ts");
const allowed = path.join(virtualRoot, "member.ts");
const outside = path.join(virtualRoot, "outside.ts");
const files = new Set([virtualFile, allowed, outside, path.join(virtualRoot, "seat/seat.ts"), path.join(virtualRoot, "seat/ports.ts")]);
const host: ts.ModuleResolutionHost = { fileExists: (name) => files.has(path.resolve(name)), readFile: () => "", directoryExists: () => true, realpath: (name) => name };
const virtualResolve = compilerResolver({ module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, baseUrl: virtualRoot, paths: { "@k/*": ["*"] } }, host);
const members = new Set([virtualFile, allowed]);

describe("kernel member and core context boundary census", () => {
  it("keeps the seat and seat-messaging core contracts enforced", () => {
    expect(config.enforcedCoreContexts).toContain("seat");
    expect(config.enforcedCoreContexts).toContain("seat-messaging"); // 43k2.37
  });

  it("keeps the provider core contract enforced", () => {
    expect(config.enforcedCoreContexts).toContain("provider");
  });

  it("keeps the queue, bundle and terminal core contracts enforced", () => {
    // 43k2.38
    expect(config.enforcedCoreContexts).toContain("queue");
    expect(config.enforcedCoreContexts).toContain("bundle");
    expect(config.enforcedCoreContexts).toContain("terminal");
  });

  it.each(["restore", "workspace", "user-settings", "workflow"])("keeps the %s core contract enforced", (context) => {
    expect(config.enforcedCoreContexts).toContain(context);
  });

  // 43k2.40: each of the remaining small contexts stays enforced; dropping any one from the list fails here.
  it.each([
    "skill",
    "permission-policy",
    "seat-tasks",
    "agent-images",
    "topology",
    "hosts",
    "seat-identity",
    "policies",
    "gateway",
    "proof",
    "health",
    "files",
    "scope",
    "slices",
    "context-packs",
    "network",
    "worktree",
    "model-divergence",
  ])("keeps the %s core contract enforced", (context) => {
    expect(config.enforcedCoreContexts).toContain(context);
  });

  it("checks a nonempty, unique list of existing value-only members and all their resolved dependencies", () => {
    const issues = validateMembers(domain, config.kernelMembers, resolve);
    expect(config.kernelMembers.length).toBeGreaterThan(0);
    expect(issues).toEqual([]);
  });

  it("fails closed on empty, duplicate, missing, and non-value members", () => {
    expect(validateMembers(domain, [], resolve)).not.toEqual([]);
    expect(validateMembers(domain, ["startup-block.ts", "startup-block.ts"], resolve)).toContain("kernel list contains duplicates");
    expect(validateMembers(domain, ["missing-kernel-member.ts"], resolve)).not.toEqual([]);
    expect(valueOnlyIssues(virtualFile, "export function sideEffect() { return 1; }")).not.toEqual([]);
    const fixture = mkdtempSync(path.join(tmpdir(), "kernel-member-census-"));
    try {
      writeFileSync(path.join(fixture, "bad.ts"), "export function sideEffect() { return 1; }");
      expect(validateMembers(fixture, ["bad.ts"], () => undefined)).toEqual(expect.arrayContaining([expect.stringContaining("FunctionDeclaration")]));
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    ["import", 'import { x } from "./outside.js";'],
    ["import type", 'import type { X } from "./outside.js";'],
    ["export from", 'export { x } from "./outside.js";'],
    ["import type query", 'type X = import("./outside.js").X;'],
    ["dynamic import", 'void import("./outside.js");'],
    ["require", 'require("./outside.js");'],
    ["import equals", 'import x = require("./outside.js");'],
    ["package alias", 'import type { X } from "@k/outside";'],
  ])("detects a nonmember through %s", (_label, source) => {
    expect(auditKernelImports(virtualFile, source, members, virtualResolve)).toEqual(expect.arrayContaining([expect.stringContaining("nonmember")]));
  });

  it("accepts an actual member and rejects unresolved and nonliteral imports", () => {
    expect(auditKernelImports(virtualFile, 'import type { X } from "./member.js";', members, virtualResolve)).toEqual([]);
    expect(auditKernelImports(virtualFile, 'import type { X } from "@k/member";', members, virtualResolve)).toEqual([]);
    expect(auditKernelImports(virtualFile, 'import type { X } from "./missing.js";', members, virtualResolve)).not.toEqual([]);
    expect(auditKernelImports(virtualFile, "import(name); require(name);", members, virtualResolve)).toHaveLength(2);
  });

  it("enforces an opted-in context through its actual ports and rejects bypasses", () => {
    const core = path.join(virtualRoot, "core.ts");
    const seat = path.join(virtualRoot, "seat/seat.ts");
    const port = path.join(virtualRoot, "seat/ports.ts");
    const fakeResolve = (spec: string): string | undefined => spec === "seat" ? seat : spec === "ports" ? port : undefined;
    expect(auditCoreImports(core, 'import { value } from "seat";', virtualRoot, new Set(["seat"]), fakeResolve)).not.toEqual([]);
    expect(auditCoreImports(core, 'import { value } from "ports";', virtualRoot, new Set(["seat"]), fakeResolve)).toEqual([]);
    expect(auditCoreImports(core, 'import { value } from "seat";', virtualRoot, new Set(), fakeResolve)).toEqual([]);
  });

  it.each([
    ["import type", 'import type { X } from "seat";'],
    ["export from", 'export { x } from "seat";'],
    ["import type query", 'type X = import("seat").X;'],
    ["dynamic import", 'void import("seat");'],
    ["require", 'require("seat");'],
  ])("detects a core bypass through %s", (_label, source) => {
    const core = path.join(virtualRoot, "core.ts");
    const seat = path.join(virtualRoot, "seat/seat.ts");
    expect(auditCoreImports(core, source, virtualRoot, new Set(["seat"]), () => seat)).not.toEqual([]);
  });

  it("resolves path aliases before enforcing an opted-in context", () => {
    expect(auditCoreImports(virtualFile, 'import type { X } from "@k/seat/seat";', virtualRoot, new Set(["seat"]), virtualResolve)).not.toEqual([]);
    expect(auditCoreImports(virtualFile, 'import type { X } from "@k/seat/ports";', virtualRoot, new Set(["seat"]), virtualResolve)).toEqual([]);
  });

  it("rejects unresolved and nonliteral core imports without mistaking node builtins for unresolved aliases", () => {
    const core = path.join(virtualRoot, "core.ts");
    expect(auditCoreImports(core, 'import "@missing/alias";', virtualRoot, new Set(), () => undefined)).not.toEqual([]);
    expect(auditCoreImports(core, "import(name);", virtualRoot, new Set(), () => undefined)).not.toEqual([]);
    expect(auditCoreImports(core, 'import "node:fs";', virtualRoot, new Set(), () => undefined)).toEqual([]);
  });

  it("reports every current core-to-context bypass for the architecture assessment", () => {
    const entries = readdirSync(domain, { withFileTypes: true });
    const allContexts = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
    const names = new Set(config.kernelMembers);
    const coreFiles = entries.filter((entry) => entry.isFile() && /\.[cm]?tsx?$/.test(entry.name) && !names.has(entry.name));
    const issues = coreFiles.flatMap((entry) => {
      const file = path.join(domain, entry.name);
      return auditCoreImports(file, readFileSync(file, "utf8"), domain, allContexts, resolve);
    });
    expect(coreFiles.length).toBeGreaterThan(0);
    expect(allContexts.size).toBeGreaterThan(0);
    console.info(`DDD-001 core assessment: ${String(coreFiles.length)} core files; ${String(allContexts.size)} contexts; ${String(issues.length)} bypasses`);
  });

  it("checks all core files against the declared enforced contexts", () => {
    const enforced = new Set(config.enforcedCoreContexts);
    expect(enforced.size).toBe(config.enforcedCoreContexts.length);
    for (const context of enforced) {
      expect(readdirSync(domain, { withFileTypes: true }).some((e) => e.isDirectory() && e.name === context)).toBe(true);
      expect(existsSync(path.join(domain, context, "ports.ts"))).toBe(true);
    }
    const names = new Set(config.kernelMembers);
    const coreFiles = readdirSync(domain, { withFileTypes: true }).filter((e) => e.isFile() && /\.[cm]?tsx?$/.test(e.name) && !names.has(e.name));
    const issues = coreFiles.flatMap((entry) => {
      const file = path.join(domain, entry.name);
      return auditCoreImports(file, readFileSync(file, "utf8"), domain, enforced, resolve);
    });
    expect(coreFiles.length).toBeGreaterThan(0);
    expect(issues).toEqual([]);
  });

  // workspaces-39r49 L601 (H4, H5, H8, list-shrink): pin helper positive controls and the declared kernel member list.
  it("valueOnlyIssues rejects a non-literal const initializer (H4)", () => {
    expect(valueOnlyIssues(virtualFile, "export const x = { a: 1 };")).not.toEqual([]);
  });

  it("valueOnlyIssues rejects a value import declaration (H5)", () => {
    expect(valueOnlyIssues(virtualFile, 'import { x } from "./member.js";')).not.toEqual([]);
    expect(valueOnlyIssues(virtualFile, 'import type { X } from "./member.js";')).toEqual([]);
    expect(valueOnlyIssues(virtualFile, 'import { type X } from "./member.js";')).toEqual([]);
  });

  it("validateMembers rejects a member path inside a subdirectory (H8)", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "kernel-member-subdir-"));
    try {
      mkdirSync(path.join(fixture, "sub"), { recursive: true });
      writeFileSync(path.join(fixture, "sub", "ok.ts"), "export type X = string;\n");
      expect(validateMembers(fixture, ["sub/ok.ts"], () => undefined)).toContain("invalid or missing kernel member: sub/ok.ts");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("keeps the declared shared kernel members in domain-contexts.json (list-shrink)", () => {
    for (const member of ["types.ts", "agent-activity.ts", "context-usage-types.ts", "lifecycle-state-types.ts", "session-source-types.ts", "startup-block.ts"]) {
      expect(config.kernelMembers).toContain(member);
    }
  });
});

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DAEMON_SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

/**
 * Closed allowlist of files permitted to call `RigSpecSchema.normalize(...)` directly
 * (with their exact site counts, so stale allowlist entries fail loudly).
 *
 * Every live daemon spec reader MUST go through `resolveRigSpecForHost(...)` instead.
 */
const ALLOWED_RAW_NORMALIZE_SITES: Readonly<Record<string, { count: number; reason: string }>> = {
  "domain/rigspec-schema.ts": {
    count: 1,
    reason: "Canonical resolveRigSpecForHost chokepoint itself",
  },
  "domain/pod-bundle-assembler.ts": {
    count: 2,
    reason: "Portable bundle packaging/serialization must preserve canonical base spec + hosts: across hosts",
  },
  "domain/bundle/bundle-create-decision.ts": {
    count: 1,
    reason: "Portable bundle configurationId computed from base packaged spec (moved from routes/bundles.ts, 43k2.50.9)",
  },
  "adapters/offline-spec-footprint-audit.ts": {
    count: 1,
    reason: "Offline CLI static footprint audit with no daemon or host identity",
  },
};

/**
 * Every live daemon spec reader that normalizes/executes a pod-aware RigSpec for this host
 * MUST import and call `resolveRigSpecForHost`.
 */
const REQUIRED_HOST_RESOLVING_READERS: readonly string[] = [
  "domain/rigspec-instantiator.ts",
  "domain/seat-mcp-servers.ts",
  "domain/rig-spec-source-service.ts",
  "domain/rigspec-preflight.ts",
  "domain/rig-expansion-service.ts",
  "domain/bootstrap-orchestrator.ts",
  "routes/startup.ts",
];

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

function isRigSpecSchemaSpecifier(specifier: string): boolean {
  return /(?:^|\/)rigspec-schema(?:\.js|\.ts)?$/.test(specifier);
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAwaitExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function getMemberAccess(expr: ts.Expression): { object: ts.Expression; property: string } | null {
  const unwrapped = unwrapExpr(expr);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return { object: unwrapped.expression, property: unwrapped.name.text };
  }
  if (ts.isElementAccessExpression(unwrapped) && ts.isStringLiteral(unwrapped.argumentExpression)) {
    return { object: unwrapped.expression, property: unwrapped.argumentExpression.text };
  }
  return null;
}

function isRigSpecSchemaDynamicImport(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr);
  if (!ts.isCallExpression(unwrapped) || unwrapped.expression.kind !== ts.SyntaxKind.ImportKeyword) {
    return false;
  }
  const firstArg = unwrapped.arguments[0];
  return firstArg !== undefined && ts.isStringLiteral(firstArg) && isRigSpecSchemaSpecifier(firstArg.text);
}

interface ScanFindings {
  rawNormalizeLines: number[];
  callsResolveRigSpecForHost: boolean;
}

export function scanSourceForRawRigSpecNormalize(sourceText: string, fileName: string): ScanFindings {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const schemaIdentifiers: Set<string> = new Set();
  const namespaceIdentifiers: Set<string> = new Set();
  const resolverIdentifiers: Set<string> = new Set();

  const isModuleExpr = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpr(expr);
    if (ts.isIdentifier(unwrapped) && namespaceIdentifiers.has(unwrapped.text)) return true;
    return isRigSpecSchemaDynamicImport(unwrapped);
  };

  const isSchemaExpr = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpr(expr);
    if (ts.isIdentifier(unwrapped) && schemaIdentifiers.has(unwrapped.text)) return true;
    const member = getMemberAccess(unwrapped);
    return member !== null && member.property === "RigSpecSchema" && isModuleExpr(member.object);
  };

  const isResolverExpr = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpr(expr);
    if (ts.isIdentifier(unwrapped) && resolverIdentifiers.has(unwrapped.text)) return true;
    const member = getMemberAccess(unwrapped);
    return member !== null && member.property === "resolveRigSpecForHost" && isModuleExpr(member.object);
  };

  const bindModuleTarget = (target: ts.BindingName): void => {
    if (ts.isObjectBindingPattern(target)) {
      for (const el of target.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const exported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
        const local = el.name.text;
        if (exported === "RigSpecSchema") schemaIdentifiers.add(local);
        if (exported === "resolveRigSpecForHost") resolverIdentifiers.add(local);
      }
    } else if (ts.isIdentifier(target)) {
      namespaceIdentifiers.add(target.text);
    }
  };

  // First pass: collect every static and dynamic binding to RigSpecSchema / resolveRigSpecForHost
  // imported from rigspec-schema.js (including namespace aliases, inline dynamic imports, and .then callbacks).
  function collectBindings(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text;
      if (isRigSpecSchemaSpecifier(mod) && node.importClause?.namedBindings) {
        const nb = node.importClause.namedBindings;
        if (ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            const exported = el.propertyName ? el.propertyName.text : el.name.text;
            const local = el.name.text;
            if (exported === "RigSpecSchema") schemaIdentifiers.add(local);
            if (exported === "resolveRigSpecForHost") resolverIdentifiers.add(local);
          }
        } else if (ts.isNamespaceImport(nb)) {
          namespaceIdentifiers.add(nb.name.text);
        }
      }
    }

    if (
      (ts.isClassDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === "RigSpecSchema" &&
      isRigSpecSchemaSpecifier(fileName)
    ) {
      schemaIdentifiers.add("RigSpecSchema");
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (isModuleExpr(node.initializer)) {
        bindModuleTarget(node.name);
      } else if (isSchemaExpr(node.initializer) && ts.isIdentifier(node.name)) {
        schemaIdentifiers.add(node.name.text);
      } else if (isResolverExpr(node.initializer) && ts.isIdentifier(node.name)) {
        resolverIdentifiers.add(node.name.text);
      }
    }

    // `import("./rigspec-schema.js").then((m) => ...)` / `.then(({ RigSpecSchema }) => ...)`
    if (ts.isCallExpression(node)) {
      const member = getMemberAccess(node.expression);
      if (member !== null && member.property === "then" && isRigSpecSchemaDynamicImport(member.object)) {
        const cb = node.arguments[0];
        if (cb !== undefined && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0]) {
          bindModuleTarget(cb.parameters[0].name);
        }
      }
    }

    ts.forEachChild(node, collectBindings);
  }
  collectBindings(sf);

  const rawNormalizeLines: number[] = [];
  let callsResolveRigSpecForHost = false;

  function visitCalls(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (isResolverExpr(expr)) {
        callsResolveRigSpecForHost = true;
      }

      // Raw `<RigSpecSchema>.normalize(...)`, `<ns>.RigSpecSchema.normalize(...)`,
      // `(await import("./rigspec-schema.js")).RigSpecSchema.normalize(...)`, bracket access, etc.
      const callMember = getMemberAccess(expr);
      if (callMember !== null && callMember.property === "normalize" && isSchemaExpr(callMember.object)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        rawNormalizeLines.push(line);
      }
    }
    ts.forEachChild(node, visitCalls);
  }
  visitCalls(sf);

  return { rawNormalizeLines, callsResolveRigSpecForHost };
}

/**
 * Scan composition roots (`startup.ts`, `server.ts`) to ensure `specHostSelector`
 * never falls back to `os.hostname()`, `hostname()`, or `process.env`.
 */
export function scanSpecHostSelectorForForbiddenSources(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];

  function inspectNode(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "hostname") {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      violations.push(`${fileName}:${String(line)}: specHostSelector must not read .hostname()`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "hostname") {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      violations.push(`${fileName}:${String(line)}: specHostSelector must not call hostname()`);
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "process" &&
      node.name.text === "env"
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      violations.push(`${fileName}:${String(line)}: specHostSelector must not read process.env directly`);
    }
    ts.forEachChild(node, inspectNode);
  }

  function findSelectors(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "specHostSelector" && node.initializer) {
      inspectNode(node.initializer);
    }
    ts.forEachChild(node, findSelectors);
  }
  findSelectors(sf);
  return violations;
}

describe("workspaces-j6qm.2: daemon spec-reader host-overlay AST census", () => {
  it("forbids raw RigSpecSchema.normalize calls outside the closed allowlist and requires every live daemon spec reader to resolve via resolveRigSpecForHost", () => {
    const files = collectTsFiles(DAEMON_SRC_ROOT);
    expect(files.length).toBeGreaterThan(100);

    const violations: string[] = [];
    const allowlistObserved: Map<string, number> = new Map();
    const readerResolved: Map<string, boolean> = new Map();

    for (const fullPath of files) {
      const rel = path.relative(DAEMON_SRC_ROOT, fullPath).split(path.sep).join("/");
      const text = fs.readFileSync(fullPath, "utf8");
      const findings = scanSourceForRawRigSpecNormalize(text, rel);

      if (findings.rawNormalizeLines.length > 0) {
        const allowed = ALLOWED_RAW_NORMALIZE_SITES[rel];
        if (!allowed) {
          violations.push(`${rel}: raw RigSpecSchema.normalize() bypass at line(s) ${findings.rawNormalizeLines.join(", ")} — route through resolveRigSpecForHost()`);
        } else {
          allowlistObserved.set(rel, findings.rawNormalizeLines.length);
          if (findings.rawNormalizeLines.length !== allowed.count) {
            violations.push(`${rel}: allowlisted raw RigSpecSchema.normalize() count changed (${String(findings.rawNormalizeLines.length)}, expected ${String(allowed.count)})`);
          }
        }
      }

      if (REQUIRED_HOST_RESOLVING_READERS.includes(rel)) {
        readerResolved.set(rel, findings.callsResolveRigSpecForHost);
        if (!findings.callsResolveRigSpecForHost) {
          violations.push(`${rel}: live daemon spec reader does not call resolveRigSpecForHost()`);
        }
      }
    }

    for (const [allowedRel, entry] of Object.entries(ALLOWED_RAW_NORMALIZE_SITES)) {
      if ((allowlistObserved.get(allowedRel) ?? 0) !== entry.count) {
        violations.push(`${allowedRel}: stale allowlist entry (expected ${String(entry.count)}, saw ${String(allowlistObserved.get(allowedRel) ?? 0)})`);
      }
    }

    for (const requiredRel of REQUIRED_HOST_RESOLVING_READERS) {
      if (!readerResolved.has(requiredRel)) {
        violations.push(`${requiredRel}: required live daemon spec reader file not found`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("self-test: catches synthetic static, aliased, namespace, and dynamic-import RigSpecSchema.normalize bypasses", () => {
    const staticBypass = `
      import { RigSpecSchema } from "./rigspec-schema.js";
      export function read(raw: Record<string, unknown>) { return RigSpecSchema.normalize(raw); }
    `;
    expect(scanSourceForRawRigSpecNormalize(staticBypass, "synthetic-static.ts").rawNormalizeLines).toEqual([3]);

    const aliasBypass = `
      import { RigSpecSchema as PodRigSpecSchema } from "./rigspec-schema.js";
      export function read(raw: Record<string, unknown>) { return PodRigSpecSchema.normalize(raw); }
    `;
    expect(scanSourceForRawRigSpecNormalize(aliasBypass, "synthetic-alias.ts").rawNormalizeLines).toEqual([3]);

    const nsBypass = `
      import * as SchemaMod from "../domain/rigspec-schema.js";
      export function read(raw: Record<string, unknown>) { return SchemaMod.RigSpecSchema.normalize(raw); }
    `;
    expect(scanSourceForRawRigSpecNormalize(nsBypass, "synthetic-ns.ts").rawNormalizeLines).toEqual([3]);

    const dynamicBypass = `
      export async function read(raw: Record<string, unknown>) {
        const { RigSpecSchema: PodSchema } = await import("./rigspec-schema.js");
        return PodSchema.normalize(raw);
      }
    `;
    expect(scanSourceForRawRigSpecNormalize(dynamicBypass, "synthetic-dynamic.ts").rawNormalizeLines).toEqual([4]);

    const inlineDynamicBypass = `
      export async function read(raw: Record<string, unknown>) {
        return (await import("./rigspec-schema.js")).RigSpecSchema.normalize(raw);
      }
    `;
    expect(scanSourceForRawRigSpecNormalize(inlineDynamicBypass, "synthetic-inline-dynamic.ts").rawNormalizeLines).toEqual([3]);

    const dynamicNsBypass = `
      export async function read(raw: Record<string, unknown>) {
        const mod = await import("./rigspec-schema.js");
        return mod.RigSpecSchema.normalize(raw);
      }
    `;
    expect(scanSourceForRawRigSpecNormalize(dynamicNsBypass, "synthetic-dynamic-ns.ts").rawNormalizeLines).toEqual([4]);

    const dynamicAliasBypass = `
      export async function read(raw: Record<string, unknown>) {
        const S = (await import("./rigspec-schema.js")).RigSpecSchema;
        return S.normalize(raw);
      }
    `;
    expect(scanSourceForRawRigSpecNormalize(dynamicAliasBypass, "synthetic-dynamic-alias.ts").rawNormalizeLines).toEqual([4]);

    const dynamicThenBypass = `
      export function read(raw: Record<string, unknown>) {
        return import("./rigspec-schema.js").then((m) => m.RigSpecSchema.normalize(raw));
      }
    `;
    expect(scanSourceForRawRigSpecNormalize(dynamicThenBypass, "synthetic-dynamic-then.ts").rawNormalizeLines).toEqual([3]);

    const cleanResolver = `
      import { resolveRigSpecForHost } from "./rigspec-schema.js";
      export function read(raw: Record<string, unknown>) { return resolveRigSpecForHost(raw, { hostName: "stu" }); }
    `;
    const clean = scanSourceForRawRigSpecNormalize(cleanResolver, "synthetic-clean.ts");
    expect(clean.rawNormalizeLines).toEqual([]);
    expect(clean.callsResolveRigSpecForHost).toBe(true);
  });

  it("H1 guard: composition-root specHostSelector in startup.ts and server.ts never reads os.hostname() or process.env", () => {
    for (const rel of ["startup.ts", "server.ts"]) {
      const text = fs.readFileSync(path.join(DAEMON_SRC_ROOT, rel), "utf8");
      expect(scanSpecHostSelectorForForbiddenSources(text, rel)).toEqual([]);
    }

    const osHostnameMutant = `
      import os from "node:os";
      const specHostSelector = () => ({ hostName: os.hostname(), selfHostId: null });
    `;
    expect(scanSpecHostSelectorForForbiddenSources(osHostnameMutant, "synthetic-h1.ts")).toHaveLength(1);

    const envMutant = `
      const specHostSelector = () => ({ hostName: process.env.HOSTNAME ?? null, selfHostId: null });
    `;
    expect(scanSpecHostSelectorForForbiddenSources(envMutant, "synthetic-h1-env.ts")).toHaveLength(1);
  });
});

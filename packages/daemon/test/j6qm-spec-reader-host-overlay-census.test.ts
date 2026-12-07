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
  "routes/bundles.ts": {
    count: 1,
    reason: "Portable bundle configurationId computed from base packaged spec",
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

interface ScanFindings {
  rawNormalizeLines: number[];
  callsResolveRigSpecForHost: boolean;
}

export function scanSourceForRawRigSpecNormalize(sourceText: string, fileName: string): ScanFindings {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const schemaIdentifiers = new Set<string>();
  const namespaceIdentifiers = new Set<string>();
  const resolverIdentifiers = new Set<string>();

  // First pass: collect every static and dynamic binding to RigSpecSchema / resolveRigSpecForHost
  // imported from rigspec-schema.js.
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
      let init: ts.Expression = node.initializer;
      while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) {
        init = init.expression;
      }
      const firstArg = ts.isCallExpression(init) ? init.arguments[0] : undefined;
      if (
        ts.isCallExpression(init) &&
        init.expression.kind === ts.SyntaxKind.ImportKeyword &&
        firstArg !== undefined &&
        ts.isStringLiteral(firstArg) &&
        isRigSpecSchemaSpecifier(firstArg.text)
      ) {
        if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const exported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            const local = el.name.text;
            if (exported === "RigSpecSchema") schemaIdentifiers.add(local);
            if (exported === "resolveRigSpecForHost") resolverIdentifiers.add(local);
          }
        } else if (ts.isIdentifier(node.name)) {
          namespaceIdentifiers.add(node.name.text);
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
      // Direct `resolveRigSpecForHost(...)` or `ns.resolveRigSpecForHost(...)`
      if (ts.isIdentifier(expr) && resolverIdentifiers.has(expr.text)) {
        callsResolveRigSpecForHost = true;
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        expr.name.text === "resolveRigSpecForHost" &&
        ts.isIdentifier(expr.expression) &&
        namespaceIdentifiers.has(expr.expression.text)
      ) {
        callsResolveRigSpecForHost = true;
      }

      // Raw `<RigSpecSchema>.normalize(...)` or `<ns>.RigSpecSchema.normalize(...)`
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === "normalize") {
        const receiver = expr.expression;
        const isDirect = ts.isIdentifier(receiver) && schemaIdentifiers.has(receiver.text);
        const isNamespaced =
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === "RigSpecSchema" &&
          ts.isIdentifier(receiver.expression) &&
          namespaceIdentifiers.has(receiver.expression.text);
        if (isDirect || isNamespaced) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          rawNormalizeLines.push(line);
        }
      }
    }
    ts.forEachChild(node, visitCalls);
  }
  visitCalls(sf);

  return { rawNormalizeLines, callsResolveRigSpecForHost };
}

describe("workspaces-j6qm.2: daemon spec-reader host-overlay AST census", () => {
  it("forbids raw RigSpecSchema.normalize calls outside the closed allowlist and requires every live daemon spec reader to resolve via resolveRigSpecForHost", () => {
    const files = collectTsFiles(DAEMON_SRC_ROOT);
    expect(files.length).toBeGreaterThan(100);

    const violations: string[] = [];
    const allowlistObserved = new Map<string, number>();
    const readerResolved = new Map<string, boolean>();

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
            violations.push(`${rel}: allowlisted raw RigSpecSchema.normalize() count changed (${findings.rawNormalizeLines.length}, expected ${allowed.count})`);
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
        violations.push(`${allowedRel}: stale allowlist entry (expected ${entry.count}, saw ${allowlistObserved.get(allowedRel) ?? 0})`);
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

    const cleanResolver = `
      import { resolveRigSpecForHost } from "./rigspec-schema.js";
      export function read(raw: Record<string, unknown>) { return resolveRigSpecForHost(raw, { hostName: "stu" }); }
    `;
    const clean = scanSourceForRawRigSpecNormalize(cleanResolver, "synthetic-clean.ts");
    expect(clean.rawNormalizeLines).toEqual([]);
    expect(clean.callsResolveRigSpecForHost).toBe(true);
  });
});

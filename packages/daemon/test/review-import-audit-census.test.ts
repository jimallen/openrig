// OPR.0.4.6.MH5 C5 — the arch-P1 IMPORT-AUDIT static test (the FAC-1
// commit-4 pattern): the C1 module boundary made MECHANICAL so it survives
// every future editor.
//
// The Q2 purity discipline: the local review composer is a PURE function
// over LOCAL state — network I/O never enters the review domain. MH-5's
// fleet composer is the ONE sanctioned exception (the sibling aggregate's
// fan-out shell), so: every module under domain/review/ EXCEPT the fleet
// module must import NO hosts TRANSPORT/REGISTRY module and no node
// network primitive.
//
// ALLOWLISTED for everyone: domain/hosts/fanout-contract.js — a ZERO-I/O
// shared CONTRACT module whose own header pins "defined ONCE, imported
// everywhere, never retyped" (types.ts imports PerHostStatus from it; the
// boundary this audit defends is network I/O + registry reads, not a
// types-only contract).

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";

const REVIEW_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/domain/review");
const FLEET_MODULE = "fleet-compose.ts";

/** Transport/registry/I-O import specifiers forbidden in the pure review
 *  domain. fanout-contract is deliberately NOT here (see header). */
const FORBIDDEN_SPECIFIERS = [
  // workspaces-o9o.161: the doorway to another daemon is the domain's RemoteDaemonClient port; its HTTP adapter sits in adapters/.
  "hosts/remote-daemon-client",
  "adapters/remote-daemon-http",
  "hosts/remote-daemon-http",
  "hosts/hosts-registry-reader",
  "hosts/read-through",
  "node:http",
  "node:https",
  "node:net",
  "undici",
];

// workspaces-43k2.18: other contexts reach hosts through its published ports.ts (Jim's Q001 rule), which only re-exports. A specifier
// of hosts/ports therefore names no module; each name imported through it is resolved to the hosts module ports.ts re-exports it
// from, and the checks below judge that module. Both ports.ts and the audited files are read as TypeScript syntax trees, so comments,
// strings and neighbouring statements cannot hide or fake an import. A form that names no re-export (side-effect, default, namespace,
// export *, dynamic import, require, import =, or a name ports.ts does not re-export by name) resolves to an UNRESOLVED marker, which
// no check accepts: the boundary cannot be dodged through the facade.
const HOSTS_DIR = path.join(REVIEW_DIR, "../hosts");
const HOSTS_PORTS = path.join(HOSTS_DIR, "ports.ts");
const UNRESOLVED = "hosts/ports.js#UNRESOLVED:";

function parse(fileName: string, source: string): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** exported name -> the module behind it, as "hosts/<path from hosts/>" (normalised, so ./x/fanout-contract.js stays x/). */
function hostsPortsReExports(): Map<string, string> {
  const map: Map<string, string> = new Map();
  for (const statement of parse(HOSTS_PORTS, readFileSync(HOSTS_PORTS, "utf-8")).statements) {
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
    const target = path.posix.normalize(path.posix.join("hosts", statement.moduleSpecifier.text));
    for (const element of statement.exportClause.elements) map.set(element.name.text, target);
  }
  return map;
}

/** Whether a specifier written in a review module names hosts/ports (any spelling: .js, .ts, none, a longer relative path). */
function isHostsPorts(spec: string): boolean {
  if (!spec.startsWith(".")) return false;
  return path.resolve(REVIEW_DIR, spec).replace(/\.(js|ts)$/, "") === HOSTS_PORTS.replace(/\.ts$/, "");
}

function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const reExports = hostsPortsReExports();
  const named = (names: readonly string[]): string[] =>
    names.map((name) => { const target = reExports.get(name); return target ? `../${target}` : `${UNRESOLVED}${name}`; });
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (!isHostsPorts(spec)) specs.push(spec);
      else if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (!clause) specs.push(`${UNRESOLVED}side-effect`);
        else {
          if (clause.name) specs.push(`${UNRESOLVED}default`);
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) specs.push(`${UNRESOLVED}namespace`);
          // "import {} from" binds nothing but still evaluates the module (verbatimModuleSyntax keeps it): the side-effect form.
          if (bindings && ts.isNamedImports(bindings)) {
            if (bindings.elements.length === 0 && !clause.name) specs.push(`${UNRESOLVED}empty-bindings`);
            else specs.push(...named(bindings.elements.map((e) => (e.propertyName ?? e.name).text)));
          }
        }
      } else {
        const clause = node.exportClause;
        if (!clause) specs.push(`${UNRESOLVED}export-star`);
        else if (ts.isNamespaceExport(clause)) specs.push(`${UNRESOLVED}namespace`);
        else if (clause.elements.length === 0) specs.push(`${UNRESOLVED}empty-bindings`); // "export {} from" also evaluates the module
        else specs.push(...named(clause.elements.map((e) => (e.propertyName ?? e.name).text)));
      }
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) specs.push(isHostsPorts(arg.text) ? `${UNRESOLVED}dynamic` : arg.text);
      else specs.push(`${UNRESOLVED}computed-specifier`);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const spec = node.argument.literal.text;
      if (!isHostsPorts(spec)) specs.push(spec);
      else {
        const q = node.qualifier;
        const first = q === undefined ? undefined : ts.isIdentifier(q) ? q.text : ts.isIdentifier(q.left) ? q.left.text : undefined;
        specs.push(...(first ? named([first]) : [`${UNRESOLVED}import-type`]));
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression)) {
      const spec = node.moduleReference.expression.text;
      specs.push(isHostsPorts(spec) ? `${UNRESOLVED}import-equals` : spec);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse("audited.ts", source));
  return specs;
}

describe("MH-5 P1 — the review-domain import boundary (static audit)", () => {
  const files = readdirSync(REVIEW_DIR).filter((f) => f.endsWith(".ts"));

  it("an import through hosts/ports resolves to the hosts module behind each name (the facade hides nothing)", () => {
    expect(importSpecifiers('import type { PerHostStatus } from "../hosts/ports.js";')).toEqual(["../hosts/fanout-contract.js"]);
    expect(importSpecifiers('import { resolveHost, LOCAL_HOST_ID as L } from "../hosts/ports.js";'))
      .toEqual(["../hosts/hosts-registry-reader.js", "../hosts/fanout-contract.js"]);
    expect(importSpecifiers('import { type RemoteDaemonClient } from "../hosts/ports.js";')).toEqual(["../hosts/remote-daemon-client.js"]);
    expect(importSpecifiers('type C = import("../hosts/ports.js").RemoteDaemonClient;')).toEqual(["../hosts/remote-daemon-client.js"]);
    expect(importSpecifiers('import * as hosts from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}namespace`]);
    expect(importSpecifiers('import hosts from "../hosts/ports";')).toEqual([`${UNRESOLVED}default`]);
    expect(importSpecifiers('import "../hosts/ports.js";')).toEqual([`${UNRESOLVED}side-effect`]);
    expect(importSpecifiers('import {} from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}empty-bindings`]);
    expect(importSpecifiers('export {} from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}empty-bindings`]);
    expect(importSpecifiers('import { notPublished } from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}notPublished`]);
    expect(importSpecifiers('const h = import("../hosts/ports.js");')).toEqual([`${UNRESOLVED}dynamic`]);
    expect(importSpecifiers('export * from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}export-star`]);
    // Comments and neighbouring statements neither hide an import nor lend it their names (verify-qa F1).
    expect(importSpecifiers('// export { PerHostStatus }\nimport * as hosts from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}namespace`]);
    expect(importSpecifiers('export const x = { PerHostStatus }\nimport { resolveHost } from "../hosts/ports.js";'))
      .toEqual(["../hosts/hosts-registry-reader.js"]);
  });

  it("the review dir is non-empty and carries the fleet module (the audit is not vacuous)", () => {
    expect(files.length).toBeGreaterThan(1);
    expect(files).toContain(FLEET_MODULE);
  });

  it("every review-domain module EXCEPT the fleet module imports no hosts transport/registry or network primitive", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (file === FLEET_MODULE) continue;
      const specs = importSpecifiers(readFileSync(path.join(REVIEW_DIR, file), "utf-8"));
      for (const spec of specs) {
        if (FORBIDDEN_SPECIFIERS.some((f) => spec.includes(f))) {
          offenders.push(`${file} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the fleet module IS the transport importer (the boundary is real, not a dead rule)", () => {
    const specs = importSpecifiers(readFileSync(path.join(REVIEW_DIR, FLEET_MODULE), "utf-8"));
    expect(specs.some((s) => s.includes("hosts/remote-daemon-client"))).toBe(true);
    expect(specs.some((s) => s.includes("hosts/hosts-registry-reader"))).toBe(true);
  });

  it("outside the fleet module, hosts/ imports are AT MOST the zero-I/O fanout contract", () => {
    for (const file of files) {
      if (file === FLEET_MODULE) continue;
      const specs = importSpecifiers(readFileSync(path.join(REVIEW_DIR, file), "utf-8"));
      const hostsImports = specs.filter((s) => s.includes("/hosts/") || s.startsWith("hosts/"));
      for (const spec of hostsImports) {
        expect(spec).toContain("hosts/fanout-contract");
      }
    }
  });
});

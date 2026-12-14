import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";

type Resolver = (specifier: string, from: string) => string | undefined;
interface Dependency { specifier: string | null; line: number }

/** Resolve the same module forms and tsconfig path aliases as the TypeScript compiler. */
export function compilerResolver(options: ts.CompilerOptions, host: ts.ModuleResolutionHost): Resolver {
  return (specifier, from) => {
    const resolved = ts.resolveModuleName(specifier, from, options, host).resolvedModule;
    return resolved ? path.resolve(resolved.resolvedFileName) : undefined;
  };
}

function dependencies(file: string, source: string): Dependency[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: Dependency[] = [];
  const visit = (node: ts.Node): void => {
    let target: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) target = node.moduleSpecifier;
    else if (ts.isImportTypeNode(node)) target = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument;
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) target = node.moduleReference.expression;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) target = node.arguments[0] ?? node;
    if (target) found.push({ specifier: ts.isStringLiteralLike(target) ? target.text : null, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

export function auditKernelImports(file: string, source: string, members: ReadonlySet<string>, resolve: Resolver): string[] {
  return dependencies(file, source).flatMap(({ specifier, line }) => {
    if (specifier === null) return [`${file}:${String(line)}: nonliteral import`];
    const target = resolve(specifier, file);
    if (!target) return [`${file}:${String(line)}: unresolved ${specifier}`];
    return members.has(target) ? [] : [`${file}:${String(line)}: nonmember ${specifier} -> ${target}`];
  });
}

function literal(node: ts.Expression | undefined): boolean {
  if (!node) return false;
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isParenthesizedExpression(node)) return literal(node.expression);
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return true;
  return ts.isArrayLiteralExpression(node) && node.elements.every(literal);
}

/** Kernel files declare types and literal values, never behavior, adapters, or I/O. */
export function valueOnlyIssues(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return sf.statements.flatMap((node) => {
    let valid = ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      valid = !!clause && (clause.phaseModifier === ts.SyntaxKind.TypeKeyword || (!clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every((item) => item.isTypeOnly)));
    }
    if (ts.isExportDeclaration(node)) valid = node.isTypeOnly;
    if (ts.isVariableStatement(node)) valid = (node.declarationList.flags & ts.NodeFlags.Const) !== 0 && node.declarationList.declarations.every((item) => literal(item.initializer));
    return valid ? [] : [`${file}:${String(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)}: ${ts.SyntaxKind[node.kind]}`];
  });
}

export function validateMembers(domain: string, names: readonly string[], resolve: Resolver): string[] {
  const issues: string[] = [];
  if (names.length === 0) issues.push("kernel list is empty");
  if (new Set(names).size !== names.length) issues.push("kernel list contains duplicates");
  const members = new Set(names.map((name) => path.resolve(domain, name)));
  for (const name of names) {
    const file = path.resolve(domain, name);
    if (path.dirname(file) !== path.resolve(domain) || !/\.[cm]?tsx?$/.test(name) || !existsSync(file)) {
      issues.push(`invalid or missing kernel member: ${name}`);
      continue;
    }
    const source = readFileSync(file, "utf8");
    issues.push(...valueOnlyIssues(file, source), ...auditKernelImports(file, source, members, resolve));
  }
  return issues;
}

/** The root-minus-kernel is core. Opted-in contexts admit only their own ports.ts. */
export function auditCoreImports(file: string, source: string, domain: string, contexts: ReadonlySet<string>, resolve: Resolver): string[] {
  return dependencies(file, source).flatMap(({ specifier, line }) => {
    if (specifier === null) return [`${file}:${String(line)}: nonliteral import`];
    const target = resolve(specifier, file);
    if (!target) return isBuiltin(specifier) ? [] : [`${file}:${String(line)}: unresolved ${specifier}`];
    const relative = path.relative(domain, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return [];
    const pieces = relative.split(path.sep);
    const context = pieces[0];
    if (!context || pieces.length < 2 || !contexts.has(context)) return [];
    return pieces.length === 2 && pieces[1] === "ports.ts" ? [] : [`${file}:${String(line)}: ${context} bypass ${specifier}`];
  });
}

// workspaces-oi4t.23.519.20: esbuild drops every type and doc comment, so the generated hook transport would be unchecked JavaScript. This module
// puts the types back: the source map leads from each function, variable and class field of the bundle to its TypeScript original, whose
// declared type is written above it as JSDoc. It adds comments only, and throws rather than leave something untyped that its source types.
import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { transformSync } from "esbuild";
import ts from "typescript";

/**
 * @typedef {ts.FunctionLikeDeclaration | ts.VariableDeclaration | ts.PropertyDeclaration} Declared
 * @typedef {{ module: string, name: string } | { local: ts.InterfaceDeclaration | ts.TypeAliasDeclaration }} TypeOrigin
 * @typedef {{ sourceFile: ts.SourceFile, declared: Map<string, Declared>, types: Map<string, TypeOrigin> }} Source
 */

/**
 * @param {ts.Node} node
 * @returns {node is Declared}
 */
function isDeclared(node) {
  return (ts.isFunctionLike(node) && "body" in node && node.body !== undefined) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node);
}

/** Where esbuild maps a declaration: its name, the constructor keyword, or the start of a nameless function.
 * @param {Declared} node
 * @param {ts.SourceFile} file */
function anchor(node, file) {
  if (ts.isConstructorDeclaration(node)) return file.text.indexOf("constructor", node.getStart(file));
  return (node.name ?? node).getStart(file);
}

/** What names a declaration within its file: its kind and where it is.
 * @param {Declared} node
 * @param {number} position */
function declaredKey(node, position) {
  return `${ts.isVariableDeclaration(node) ? "variable" : ts.isPropertyDeclaration(node) ? "field" : "function"}@${String(position)}`;
}

/** @param {ts.InterfaceDeclaration | ts.TypeAliasDeclaration} node */
function isExported(node) {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

/** A module path as an import in the bundle names it.
 * @param {string} outputDirectory
 * @param {string} file */
function importPath(outputDirectory, file) {
  return relative(outputDirectory, file).split(sep).join("/").replace(/\.ts$/, ".js");
}

/**
 * The types a source file can name, and where each is declared.
 * @param {ts.SourceFile} file
 * @param {string} outputDirectory
 */
function typeOrigins(file, outputDirectory) {
  /** @type {Map<string, TypeOrigin>} */
  const origins = new Map();
  for (const statement of file.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      const name = statement.name.text;
      origins.set(name, isExported(statement) ? { module: importPath(outputDirectory, file.fileName), name } : { local: statement });
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      origins.set(statement.name.text, { module: importPath(outputDirectory, file.fileName), name: statement.name.text });
    } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const from = statement.moduleSpecifier.text;
      const module = from.startsWith(".") ? importPath(outputDirectory, resolve(dirname(file.fileName), from)) : from;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) origins.set(element.name.text, { module, name: (element.propertyName ?? element.name).text });
    }
  }
  return origins;
}

/**
 * @param {string} path
 * @param {string} outputDirectory
 * @returns {Source}
 */
function readSource(path, outputDirectory) {
  const sourceFile = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  /** @type {Map<string, Declared>} */
  const declared = new Map();
  /** @param {ts.Node} node */
  const collect = (node) => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (isDeclared(node)) declared.set(declaredKey(node, anchor(node, sourceFile)), node);
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);
  return { sourceFile, declared, types: typeOrigins(sourceFile, outputDirectory) };
}

/** The leftmost name of a type reference: http in http.Agent.
 * @param {ts.Node} name
 * @returns {string | null} */
function leadingName(name) {
  if (ts.isQualifiedName(name)) return leadingName(name.left);
  if (ts.isPropertyAccessExpression(name)) return leadingName(name.expression);
  return ts.isIdentifier(name) ? name.text : null;
}

/** The classes the bundle itself declares: a type that names one means the class in the bundle, not the one in the source module.
 * @param {ts.SourceFile} bundle */
function bundledClasses(bundle) {
  /** @type {Set<string>} */
  const names = new Set();
  /** @param {ts.Node} node */
  const collect = (node) => {
    if (ts.isClassDeclaration(node) && node.name) names.add(node.name.text);
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isClassExpression(node.initializer)) names.add(node.name.getText(bundle));
    ts.forEachChild(node, collect);
  };
  collect(bundle);
  return names;
}

/** Types as JSDoc text, with the imports and typedefs that text needs.
 * @param {ReadonlySet<string>} classes */
function typeWriter(classes) {
  const printer = ts.createPrinter({ removeComments: true });
  /** @type {Map<string, { origin: TypeOrigin, line: string }>} */
  const named = new Map();
  /**
   * @param {Source} source
   * @param {ts.Node} node
   * @returns {string}
   */
  const text = (source, node) => {
    /** @param {ts.Node} part */
    const collect = (part) => {
      const name = ts.isTypeReferenceNode(part) ? leadingName(part.typeName) : ts.isExpressionWithTypeArguments(part) ? leadingName(part.expression) : null;
      if (name !== null) declare(source, name);
      ts.forEachChild(part, collect);
    };
    collect(node);
    return printer.printNode(ts.EmitHint.Unspecified, node, source.sourceFile).replace(/\s*\n\s*/g, " ");
  };
  /**
   * @param {Source} source
   * @param {ts.InterfaceDeclaration | ts.TypeAliasDeclaration} declaration
   */
  const localType = (source, declaration) => {
    if (ts.isTypeAliasDeclaration(declaration)) return text(source, declaration.type);
    const members = declaration.members.map((member) => text(source, member).replace(/;$/, "")).join("; ");
    const inherited = (declaration.heritageClauses ?? []).flatMap((clause) => clause.types.map((type) => `${text(source, type)} & `));
    return `${inherited.join("")}{ ${members} }`;
  };
  /**
   * @param {Source} source
   * @param {string} name
   */
  const declare = (source, name) => {
    const origin = source.types.get(name);
    if (!origin || classes.has(name)) return;
    const known = named.get(name);
    if (known) {
      const same = "local" in origin ? "local" in known.origin && origin.local === known.origin.local
        : "module" in known.origin && origin.module === known.origin.module && origin.name === known.origin.name;
      if (!same) throw new Error(`Two source types share the name ${name} in the generated transport`);
      return;
    }
    const entry = { origin, line: "" };
    named.set(name, entry);
    entry.line = "local" in origin ? `/** @typedef {${localType(source, origin.local)}} ${name} */`
      : `/** @import { ${origin.name === name ? name : `${origin.name} as ${name}`} } from "${origin.module}" */`;
  };
  return { text, header: () => [...named.values()].map((entry) => `${entry.line}\n`).join("") };
}

/**
 * @param {ts.FunctionLikeDeclaration} generated
 * @param {ts.FunctionLikeDeclaration} original
 * @param {(node: ts.Node) => string} text
 */
function functionTags(generated, original, text) {
  if (generated.parameters.length !== original.parameters.length) throw new Error(`Generated parameters differ from their source: ${original.getText().slice(0, 80)}`);
  const tags = (original.typeParameters ?? []).map((type) => `@template ${type.constraint ? `{${text(type.constraint)}} ` : ""}${type.name.text}`);
  for (const [index, parameter] of original.parameters.entries()) {
    if (!parameter.type) continue;
    const binding = generated.parameters[index]?.name;
    const name = binding && ts.isIdentifier(binding) ? binding.text : `param${String(index)}`;
    tags.push(`@param {${text(parameter.type)}} ${parameter.questionToken || parameter.initializer ? `[${name}]` : name}`);
  }
  if (original.type) tags.push(`@returns {${text(original.type)}}`);
  return tags;
}

/**
 * @param {ts.VariableDeclaration | ts.PropertyDeclaration} original
 * @param {(node: ts.Node) => string} text
 */
function valueTags(original, text) {
  const isField = ts.isPropertyDeclaration(original);
  if (original.type) return [`@type {${text(original.type)}${isField && original.questionToken ? " | undefined" : ""}}`];
  return isField && original.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword) ? ["@readonly"] : [];
}

/** The node a comment goes before: the whole statement or property when the declaration is all it holds.
 * @param {Declared} generated
 * @param {boolean} variableIsTyped */
function commentTarget(generated, variableIsTyped) {
  const { parent } = generated;
  if (ts.isPropertyAssignment(parent)) return parent;
  const variable = ts.isVariableDeclaration(generated) ? generated : ts.isVariableDeclaration(parent) && !variableIsTyped ? parent : null;
  const list = variable?.parent;
  return list && ts.isVariableDeclarationList(list) && list.declarations.length === 1 && ts.isVariableStatement(list.parent) ? list.parent : generated;
}

/** TypeScript reads a comment that follows other code on its line only before an expression or a variable, so a member starts a line of its own.
 * @param {string} code
 * @param {ts.Node} target
 * @param {number} position
 * @param {readonly string[]} tags
 */
function comment(code, target, position, tags) {
  const line = code.slice(code.lastIndexOf("\n", position - 1) + 1, position);
  const indent = /^\s*/.exec(line)?.[0] ?? "";
  if (line !== indent && !ts.isPropertyAssignment(target) && !ts.isClassElement(target)) return `/** ${tags.join(" ")} */ `;
  const start = line === indent ? "" : `\n${indent}`;
  if (tags.length === 1) return `${start}/** ${tags.join("")} */\n${indent}`;
  return `${start}/**\n${tags.map((tag) => `${indent} * ${tag}\n`).join("")}${indent} */\n${indent}`;
}

/** The code alone, without comments or layout, to compare two texts of one program.
 * @param {string} code */
export function codeWithoutComments(code) {
  return transformSync(code, { loader: "js", format: "esm", target: "esnext", minifyWhitespace: true, legalComments: "none" }).code;
}

/**
 * The bundle with the types of its source as JSDoc.
 * @param {{ code: string, map: string, outputDirectory: string }} bundle the esbuild output, its source map, and the absolute directory it is written to
 * @returns {string}
 */
export function withSourceTypes({ code, map, outputDirectory }) {
  const sourceMap = new SourceMap(JSON.parse(map));
  const bundle = ts.createSourceFile("bundle.mjs", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const writer = typeWriter(bundledClasses(bundle));
  /** @type {Map<string, Source>} */
  const sources = new Map();
  /** @param {Declared} generated */
  const originalOf = (generated) => {
    const position = bundle.getLineAndCharacterOfPosition(anchor(generated, bundle));
    const entry = sourceMap.findEntry(position.line, position.character);
    if ("originalSource" in entry && entry.generatedLine === position.line && entry.generatedColumn === position.character) {
      const path = resolve(outputDirectory, entry.originalSource);
      const source = sources.get(path) ?? readSource(path, outputDirectory);
      sources.set(path, source);
      const node = source.declared.get(declaredKey(generated, source.sourceFile.getPositionOfLineAndCharacter(entry.originalLine, entry.originalColumn)));
      if (node) return { source, node };
    }
    throw new Error(`No source declaration for generated line ${String(position.line + 1)}: ${generated.getText(bundle).slice(0, 80)}`);
  };
  /** @type {{ position: number, text: string }[]} */
  const comments = [];
  /** @param {ts.Node} generated */
  const visit = (generated) => {
    // esbuild turns a class declaration into a variable that holds the class; the class body carries the types.
    const holdsClass = ts.isVariableDeclaration(generated) && generated.initializer !== undefined && ts.isClassExpression(generated.initializer);
    if (isDeclared(generated) && !holdsClass) {
      const { source, node } = originalOf(generated);
      /** @param {ts.Node} type */
      const text = (type) => writer.text(source, type);
      /** @type {string[]} */
      let tags = [];
      if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) tags = valueTags(node, text);
      else if (!ts.isVariableDeclaration(generated) && !ts.isPropertyDeclaration(generated)) tags = functionTags(generated, node, text);
      if (tags.length > 0) {
        const variableIsTyped = ts.isVariableDeclaration(node.parent) && node.parent.type !== undefined;
        const target = commentTarget(generated, variableIsTyped);
        const position = target.getStart(bundle);
        comments.push({ position, text: comment(code, target, position, tags) });
      }
    }
    ts.forEachChild(generated, visit);
  };
  visit(bundle);
  let typed = code;
  for (const { position, text } of comments.sort((a, b) => b.position - a.position)) typed = typed.slice(0, position) + text + typed.slice(position);
  typed = writer.header() + typed;
  if (codeWithoutComments(typed) !== codeWithoutComments(code)) throw new Error("Writing the types changed the generated code");
  return typed;
}

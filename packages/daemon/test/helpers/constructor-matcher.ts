import ts from "typescript";

/** Resolve the ordinary import and local aliases used by constructor censuses. */
export function constructorMatcher(file: ts.SourceFile, service: string, nodes: (file: ts.SourceFile) => ts.Node[]): (node: ts.Node) => node is ts.NewExpression {
  const aliases: Set<string> = new Set([service]);
  const namespaces: Set<string> = new Set();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === service) aliases.add(element.name.text);
    }
  }
  for (const node of nodes(file)) {
    if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isAwaitExpression(node.initializer)) continue;
    const call = node.initializer.expression;
    if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword || !call.arguments[0] || !ts.isStringLiteral(call.arguments[0])) continue;
    if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
    if (ts.isObjectBindingPattern(node.name)) for (const element of node.name.elements) if (ts.isIdentifier(element.name) && (element.propertyName ?? element.name).getText(file) === service) aliases.add(element.name.text);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes(file)) {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) continue;
      const value = node.initializer;
      const isAlias = (ts.isIdentifier(value) && aliases.has(value.text)) ||
        (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && namespaces.has(value.expression.text) && value.name.text === service);
      if (isAlias && !aliases.has(node.name.text)) { aliases.add(node.name.text); grew = true; }
    }
  }
  return (node): node is ts.NewExpression => ts.isNewExpression(node) && ((ts.isIdentifier(node.expression) && aliases.has(node.expression.text)) ||
    (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && namespaces.has(node.expression.expression.text) && node.expression.name.text === service));
}

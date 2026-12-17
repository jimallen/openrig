// workspaces-q0ygw.5 (verify-sec N3) & workspaces-u54x5: positional no-git & child_process census across
// every file under packages/daemon/src and packages/daemon/assets. Dynamically discovers the full population
// (never a hardcoded list), resolves child_process bindings across ESM/CJS/require/module.require/createRequire/
// getBuiltinModule/loader wrappers/dynamic import/re-exports/local aliases, and pins that no Phase 1 Code Mode
// file or transitive local dependency spawns git or invokes child_process outside the declared node-worker and
// read-only `rig` sites in src/adapters/code-mode-executor.ts — without flagging RegExp#exec or unrelated `.exec()`.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const CODE_FILE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const CODE_MODE_PATH = /code[-_]mode/i;
const CODE_MODE_MODULE_REF = /code-mode-(?:exec|executor|mcp-server|worker|ast-guard|extension)/;
const CHILD_PROCESS_SPECIFIER = /^(?:node:)?child_process$/;
const NODE_MODULE_SPECIFIER = /^(?:node:)?module$/;
const CHILD_PROCESS_SPAWN_NAMES: ReadonlySet<string> = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);

export const DECLARED_CODE_MODE_CHILD_PROCESS_FILES: readonly string[] = [
  "src/adapters/code-mode-executor.ts",
];

/**
 * q0ygw.9b: the only files that may name ws.gitRead. It is served by the in-process confined reader (runConfinedGitRead),
 * never by a program, so the name is no longer a proxy for a git spawn: the child_process, spawn-site, GIT_* and
 * "git"-literal rules below are what keep git out, and the reader's files fall inside the population they scan.
 */
export const DECLARED_GIT_READ_REFERENCE_FILES: readonly string[] = [
  "assets/plugins/openrig-core/hooks/scripts/code-mode-ast-guard.cjs",
  "assets/plugins/openrig-core/hooks/scripts/code-mode-worker.cjs",
  "assets/plugins/openrig-core/pi/code-mode-extension.cjs",
  "src/adapters/code-mode-executor.ts",
  "src/adapters/code-mode-mcp-server.ts",
];

export const DECLARED_CODE_MODE_SPAWN_SITES: readonly string[] = [
  "src/adapters/code-mode-executor.ts:spawn(binary)",
  "src/adapters/code-mode-executor.ts:spawn(this.nodeBinary)",
  'src/adapters/code-mode-executor.ts:spawnBoundedChild("rig")',
];

export interface CodeModeNoGitCensusReport {
  readonly scannedPopulationCount: number;
  readonly codeModePopulation: readonly string[];
  readonly gitReadReferencesAcrossDaemon: readonly string[];
  readonly gitBinaryReferencesAcrossDaemon: readonly string[];
  readonly gitEnvOrLiteralViolations: readonly string[];
  readonly childProcessImportFiles: readonly string[];
  readonly spawnCallSites: readonly string[];
}

type BindingValue =
  | { readonly kind: "cp_module" }
  | { readonly kind: "cp_spawn"; readonly spawnName: string }
  | { readonly kind: "node_module" }
  | { readonly kind: "create_require" }
  | { readonly kind: "require_fn" }
  | { readonly kind: "get_builtin_fn" }
  | { readonly kind: "local_module"; readonly targetRel: string }
  | { readonly kind: "spawn_wrapper"; readonly wrapperName: string }
  | { readonly kind: "object_map"; readonly props: ReadonlyMap<string, BindingValue> };

interface ModuleExports {
  isChildProcessModule: boolean;
  defaultExport: BindingValue | null;
  readonly namedExports: Map<string, BindingValue>;
  readonly starReExports: Set<string>;
}

function bindingEquals(a: BindingValue | undefined, b: BindingValue | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "cp_spawn":
      return b.kind === "cp_spawn" && a.spawnName === b.spawnName;
    case "local_module":
      return b.kind === "local_module" && a.targetRel === b.targetRel;
    case "spawn_wrapper":
      return b.kind === "spawn_wrapper" && a.wrapperName === b.wrapperName;
    case "object_map": {
      if (b.kind !== "object_map" || a.props.size !== b.props.size) return false;
      for (const [k, v] of a.props) {
        if (!bindingEquals(v, b.props.get(k))) return false;
      }
      return true;
    }
    default:
      return true;
  }
}

function walkCodeFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCodeFiles(full));
    else if (entry.isFile() && CODE_FILE_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

function parseFileAst(rel: string, text: string): ts.SourceFile {
  const kind = /\.(?:js|mjs|cjs)$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur: ts.Expression = node;
  for (;;) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isAwaitExpression(cur)) cur = cur.expression;
    else return cur;
  }
}

function stringLiteralValue(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  const inner = unwrapExpr(node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text;
  return null;
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return stringLiteralValue(name.expression);
  return null;
}

function moduleExportNameText(name: ts.ModuleExportName): string {
  return name.text;
}

function isRuntimeImportDecl(node: ts.ImportDeclaration): boolean {
  if (node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) return false;
  const named = node.importClause?.namedBindings;
  if (
    !node.importClause?.name &&
    named !== undefined &&
    ts.isNamedImports(named) &&
    named.elements.length > 0 &&
    named.elements.every((el) => el.isTypeOnly)
  ) {
    return false;
  }
  return true;
}

function resolveLocalModule(daemonRoot: string, fromRel: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const fromDir = path.dirname(path.join(daemonRoot, fromRel));
  const rawTarget = path.resolve(fromDir, specifier);
  const candidates: string[] = [rawTarget];
  if (rawTarget.endsWith(".js")) {
    candidates.push(rawTarget.slice(0, -3) + ".ts", rawTarget.slice(0, -3) + ".tsx");
  } else if (rawTarget.endsWith(".mjs")) {
    candidates.push(rawTarget.slice(0, -4) + ".mts");
  } else if (rawTarget.endsWith(".cjs")) {
    candidates.push(rawTarget.slice(0, -4) + ".cts");
  } else if (!CODE_FILE_EXT.test(rawTarget)) {
    candidates.push(
      `${rawTarget}.ts`,
      `${rawTarget}.tsx`,
      `${rawTarget}.mts`,
      `${rawTarget}.js`,
      `${rawTarget}.mjs`,
      `${rawTarget}.cjs`,
      path.join(rawTarget, "index.ts"),
      path.join(rawTarget, "index.tsx"),
      path.join(rawTarget, "index.mts"),
      path.join(rawTarget, "index.js"),
      path.join(rawTarget, "index.mjs"),
      path.join(rawTarget, "index.cjs"),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const rel = path.relative(daemonRoot, candidate).replaceAll(path.sep, "/");
      if ((rel.startsWith("src/") || rel.startsWith("assets/")) && CODE_FILE_EXT.test(rel)) {
        return rel;
      }
    }
  }
  return null;
}

function resolveModuleSpecifierValue(
  daemonRoot: string,
  fromRel: string,
  spec: string | null,
): BindingValue | null {
  if (spec === null) return null;
  if (CHILD_PROCESS_SPECIFIER.test(spec)) return { kind: "cp_module" };
  if (NODE_MODULE_SPECIFIER.test(spec)) return { kind: "node_module" };
  const targetRel = resolveLocalModule(daemonRoot, fromRel, spec);
  if (targetRel !== null) return { kind: "local_module", targetRel };
  return null;
}

function isProcessExpr(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner) && inner.text === "process") return true;
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "process") {
    const root = unwrapExpr(inner.expression);
    if (ts.isIdentifier(root) && (root.text === "globalThis" || root.text === "global")) return true;
  }
  return false;
}

function isModuleOrGlobalRequire(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner) && inner.text === "require") return true;
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "require") {
    const obj = unwrapExpr(inner.expression);
    if (ts.isIdentifier(obj) && (obj.text === "module" || obj.text === "globalThis" || obj.text === "global")) {
      return true;
    }
  }
  if (ts.isElementAccessExpression(inner) && stringLiteralValue(inner.argumentExpression) === "require") {
    const obj = unwrapExpr(inner.expression);
    if (ts.isIdentifier(obj) && (obj.text === "module" || obj.text === "globalThis" || obj.text === "global")) {
      return true;
    }
  }
  return false;
}

function isGetBuiltinModuleAccess(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "getBuiltinModule") {
    return isProcessExpr(inner.expression);
  }
  if (ts.isElementAccessExpression(inner) && stringLiteralValue(inner.argumentExpression) === "getBuiltinModule") {
    return isProcessExpr(inner.expression);
  }
  return false;
}

function lookupExport(
  exportTable: ReadonlyMap<string, ModuleExports>,
  targetRel: string,
  propName: string,
  visited: Set<string> = new Set(),
): BindingValue | null {
  if (visited.has(targetRel)) return null;
  visited.add(targetRel);
  const mod = exportTable.get(targetRel);
  if (!mod) return null;
  if (propName === "default") {
    if (mod.defaultExport) return mod.defaultExport;
    if (mod.isChildProcessModule) return { kind: "cp_module" };
  }
  const direct = mod.namedExports.get(propName);
  if (direct) return direct;
  if (mod.isChildProcessModule && CHILD_PROCESS_SPAWN_NAMES.has(propName)) {
    return { kind: "cp_spawn", spawnName: propName };
  }
  if (mod.defaultExport) {
    const fromDefault = resolveProperty(mod.defaultExport, propName, exportTable, visited);
    if (fromDefault) return fromDefault;
  }
  for (const starTarget of mod.starReExports) {
    const fromStar = lookupExport(exportTable, starTarget, propName, visited);
    if (fromStar) return fromStar;
  }
  return null;
}

function resolveProperty(
  recv: BindingValue,
  propName: string,
  exportTable: ReadonlyMap<string, ModuleExports>,
  visited?: Set<string>,
): BindingValue | null {
  if (recv.kind === "cp_module") {
    if (propName === "default") return { kind: "cp_module" };
    if (CHILD_PROCESS_SPAWN_NAMES.has(propName)) return { kind: "cp_spawn", spawnName: propName };
    return null;
  }
  if (recv.kind === "node_module") {
    if (propName === "default") return { kind: "node_module" };
    if (propName === "createRequire") return { kind: "create_require" };
    return null;
  }
  if (recv.kind === "object_map") {
    return recv.props.get(propName) ?? null;
  }
  if (recv.kind === "local_module") {
    return lookupExport(exportTable, recv.targetRel, propName, visited ? new Set(visited) : new Set());
  }
  return null;
}

function resolveExpr(
  expr: ts.Expression,
  daemonRoot: string,
  rel: string,
  bindings: ReadonlyMap<string, BindingValue>,
  exportTable: ReadonlyMap<string, ModuleExports>,
): BindingValue | null {
  const inner = unwrapExpr(expr);
  if (isModuleOrGlobalRequire(inner)) return { kind: "require_fn" };
  if (isGetBuiltinModuleAccess(inner)) return { kind: "get_builtin_fn" };

  if (ts.isIdentifier(inner)) {
    return bindings.get(inner.text) ?? null;
  }

  if (ts.isConditionalExpression(inner)) {
    return (
      resolveExpr(inner.whenTrue, daemonRoot, rel, bindings, exportTable) ??
      resolveExpr(inner.whenFalse, daemonRoot, rel, bindings, exportTable)
    );
  }

  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind;
    if (
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return (
        resolveExpr(inner.left, daemonRoot, rel, bindings, exportTable) ??
        resolveExpr(inner.right, daemonRoot, rel, bindings, exportTable)
      );
    }
    if (op === ts.SyntaxKind.CommaToken) {
      return resolveExpr(inner.right, daemonRoot, rel, bindings, exportTable);
    }
  }

  if (ts.isPropertyAccessExpression(inner)) {
    const recv = resolveExpr(inner.expression, daemonRoot, rel, bindings, exportTable);
    if (!recv) return null;
    return resolveProperty(recv, inner.name.text, exportTable);
  }

  if (ts.isElementAccessExpression(inner)) {
    const propName = stringLiteralValue(inner.argumentExpression);
    if (propName === null) return null;
    const recv = resolveExpr(inner.expression, daemonRoot, rel, bindings, exportTable);
    if (!recv) return null;
    return resolveProperty(recv, propName, exportTable);
  }

  if (ts.isObjectLiteralExpression(inner)) {
    let spreadCp = false;
    const props: Map<string, BindingValue> = new Map();
    for (const prop of inner.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const val = resolveExpr(prop.expression, daemonRoot, rel, bindings, exportTable);
        if (val?.kind === "cp_module") spreadCp = true;
        else if (val?.kind === "object_map") {
          for (const [k, v] of val.props) props.set(k, v);
        }
      } else if (ts.isPropertyAssignment(prop)) {
        const name = propertyNameText(prop.name);
        if (name !== null) {
          const val = resolveExpr(prop.initializer, daemonRoot, rel, bindings, exportTable);
          if (val) props.set(name, val);
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const val = bindings.get(prop.name.text);
        if (val) props.set(prop.name.text, val);
      }
    }
    if (spreadCp) return { kind: "cp_module" };
    if (props.size > 0) return { kind: "object_map", props };
    return null;
  }

  if (ts.isCallExpression(inner)) {
    const callee = unwrapExpr(inner.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      return resolveModuleSpecifierValue(daemonRoot, rel, stringLiteralValue(inner.arguments[0]));
    }
    // fn.bind(...) preserves cp_spawn / spawn_wrapper
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "bind") {
      const target = resolveExpr(callee.expression, daemonRoot, rel, bindings, exportTable);
      if (target?.kind === "cp_spawn" || target?.kind === "spawn_wrapper") return target;
    }
    if (ts.isElementAccessExpression(callee) && stringLiteralValue(callee.argumentExpression) === "bind") {
      const target = resolveExpr(callee.expression, daemonRoot, rel, bindings, exportTable);
      if (target?.kind === "cp_spawn" || target?.kind === "spawn_wrapper") return target;
    }
    const calleeVal = resolveExpr(callee, daemonRoot, rel, bindings, exportTable);
    if (calleeVal?.kind === "create_require") return { kind: "require_fn" };
    if (calleeVal?.kind === "require_fn" || calleeVal?.kind === "get_builtin_fn") {
      return resolveModuleSpecifierValue(daemonRoot, rel, stringLiteralValue(inner.arguments[0]));
    }
  }

  return null;
}

function bindPattern(
  pattern: ts.BindingName,
  value: BindingValue,
  bindings: Map<string, BindingValue>,
  exportTable: ReadonlyMap<string, ModuleExports>,
): boolean {
  let changed = false;
  if (ts.isIdentifier(pattern)) {
    if (!bindingEquals(bindings.get(pattern.text), value)) {
      bindings.set(pattern.text, value);
      changed = true;
    }
    return changed;
  }
  if (ts.isObjectBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (el.dotDotDotToken) {
        if (value.kind === "cp_module" && ts.isIdentifier(el.name)) {
          if (!bindingEquals(bindings.get(el.name.text), value)) {
            bindings.set(el.name.text, value);
            changed = true;
          }
        }
        continue;
      }
      const propName = el.propertyName
        ? propertyNameText(el.propertyName)
        : ts.isIdentifier(el.name)
          ? el.name.text
          : null;
      if (propName === null) continue;
      const propVal = resolveProperty(value, propName, exportTable);
      if (propVal && bindPattern(el.name, propVal, bindings, exportTable)) {
        changed = true;
      }
    }
  }
  return changed;
}

function functionBodyForwardsParamToLoader(
  fn: ts.FunctionLikeDeclaration,
  daemonRoot: string,
  rel: string,
  bindings: ReadonlyMap<string, BindingValue>,
  exportTable: ReadonlyMap<string, ModuleExports>,
): boolean {
  if (!fn.body || fn.parameters.length === 0) return false;
  const firstParam = fn.parameters[0];
  if (!firstParam || !ts.isIdentifier(firstParam.name)) return false;
  const paramName = firstParam.name.text;
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined;
      if (arg0 && ts.isIdentifier(arg0) && arg0.text === paramName) {
        const callee = unwrapExpr(node.expression);
        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          found = true;
          return;
        }
        const calleeVal = resolveExpr(callee, daemonRoot, rel, bindings, exportTable);
        if (calleeVal?.kind === "require_fn" || calleeVal?.kind === "get_builtin_fn") {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}

function functionBodyForwardsParamToSpawn(
  fn: ts.FunctionLikeDeclaration,
  daemonRoot: string,
  rel: string,
  bindings: ReadonlyMap<string, BindingValue>,
  exportTable: ReadonlyMap<string, ModuleExports>,
): boolean {
  if (!fn.body || fn.parameters.length === 0) return false;
  const paramNames: Set<string> = new Set();
  for (const p of fn.parameters) {
    if (ts.isIdentifier(p.name)) paramNames.add(p.name.text);
  }
  if (paramNames.size === 0) return false;
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined;
      if (arg0 && ts.isIdentifier(arg0) && paramNames.has(arg0.text)) {
        const calleeVal = resolveExpr(node.expression, daemonRoot, rel, bindings, exportTable);
        if (calleeVal?.kind === "cp_spawn" || calleeVal?.kind === "spawn_wrapper") {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}

function analyzeFileBindings(
  sf: ts.SourceFile,
  daemonRoot: string,
  rel: string,
  exportTable: ReadonlyMap<string, ModuleExports>,
): { readonly bindings: Map<string, BindingValue>; readonly exportsChanged: boolean } {
  const bindings: Map<string, BindingValue> = new Map();
  const modExports = exportTable.get(rel);
  let exportsChanged = false;

  const setBinding = (name: string, val: BindingValue): boolean => {
    if (!bindingEquals(bindings.get(name), val)) {
      bindings.set(name, val);
      return true;
    }
    return false;
  };

  const setNamedExport = (name: string, val: BindingValue): void => {
    if (!modExports) return;
    if (!bindingEquals(modExports.namedExports.get(name), val)) {
      modExports.namedExports.set(name, val);
      exportsChanged = true;
    }
  };

  const setDefaultExport = (val: BindingValue): void => {
    if (!modExports) return;
    if (!bindingEquals(modExports.defaultExport ?? undefined, val)) {
      modExports.defaultExport = val;
      exportsChanged = true;
    }
    if (val.kind === "cp_module" && !modExports.isChildProcessModule) {
      modExports.isChildProcessModule = true;
      exportsChanged = true;
    }
  };

  for (let pass = 0; pass < 16; pass++) {
    const pass = { changed: false };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && isRuntimeImportDecl(node)) {
        const spec = stringLiteralValue(node.moduleSpecifier);
        const modVal = resolveModuleSpecifierValue(daemonRoot, rel, spec);
        if (modVal && node.importClause) {
          if (node.importClause.name) {
            const defVal =
              modVal.kind === "local_module"
                ? (lookupExport(exportTable, modVal.targetRel, "default") ?? modVal)
                : modVal;
            if (setBinding(node.importClause.name.text, defVal)) pass.changed = true;
          }
          const named = node.importClause.namedBindings;
          if (named && ts.isNamespaceImport(named)) {
            if (setBinding(named.name.text, modVal)) pass.changed = true;
          } else if (named && ts.isNamedImports(named)) {
            for (const el of named.elements) {
              if (el.isTypeOnly) continue;
              const importedName = el.propertyName ? moduleExportNameText(el.propertyName) : el.name.text;
              const propVal = resolveProperty(modVal, importedName, exportTable);
              if (propVal && setBinding(el.name.text, propVal)) pass.changed = true;
            }
          }
        }
      } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
        if (node.moduleSpecifier) {
          const spec = stringLiteralValue(node.moduleSpecifier);
          const modVal = resolveModuleSpecifierValue(daemonRoot, rel, spec);
          if (modVal && modExports) {
            if (!node.exportClause) {
              if (modVal.kind === "cp_module" && !modExports.isChildProcessModule) {
                modExports.isChildProcessModule = true;
                exportsChanged = true;
              } else if (modVal.kind === "local_module" && !modExports.starReExports.has(modVal.targetRel)) {
                modExports.starReExports.add(modVal.targetRel);
                exportsChanged = true;
              }
            } else if (ts.isNamespaceExport(node.exportClause)) {
              setNamedExport(node.exportClause.name.text, modVal);
            } else if (ts.isNamedExports(node.exportClause)) {
              for (const el of node.exportClause.elements) {
                if (el.isTypeOnly) continue;
                const importedName = el.propertyName ? moduleExportNameText(el.propertyName) : el.name.text;
                const exportedName = el.name.text;
                const propVal = resolveProperty(modVal, importedName, exportTable);
                if (propVal) setNamedExport(exportedName, propVal);
              }
            }
          }
        } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            if (el.isTypeOnly) continue;
            const localName = el.propertyName ? moduleExportNameText(el.propertyName) : el.name.text;
            const exportedName = el.name.text;
            const val = bindings.get(localName);
            if (val) setNamedExport(exportedName, val);
          }
        }
      } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
        const val = resolveExpr(node.expression, daemonRoot, rel, bindings, exportTable);
        if (val) setDefaultExport(val);
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrapExpr(node.initializer);
        if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(node.name)) {
          if (functionBodyForwardsParamToLoader(init, daemonRoot, rel, bindings, exportTable)) {
            if (setBinding(node.name.text, { kind: "require_fn" })) pass.changed = true;
          } else if (functionBodyForwardsParamToSpawn(init, daemonRoot, rel, bindings, exportTable)) {
            if (setBinding(node.name.text, { kind: "spawn_wrapper", wrapperName: node.name.text })) pass.changed = true;
          }
        } else {
          const val = resolveExpr(init, daemonRoot, rel, bindings, exportTable);
          if (val && bindPattern(node.name, val, bindings, exportTable)) pass.changed = true;
        }
        // Exported variable declarations: `export const run = ...`
        const varList = node.parent;
        const varStmt = ts.isVariableDeclarationList(varList) ? varList.parent : undefined;
        const isExported =
          varStmt !== undefined &&
          ts.isVariableStatement(varStmt) &&
          varStmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
        if (isExported && ts.isIdentifier(node.name)) {
          const val = bindings.get(node.name.text);
          if (val) setNamedExport(node.name.text, val);
        }
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        const fnName = node.name.text;
        if (functionBodyForwardsParamToLoader(node, daemonRoot, rel, bindings, exportTable)) {
          if (setBinding(fnName, { kind: "require_fn" })) pass.changed = true;
        } else if (functionBodyForwardsParamToSpawn(node, daemonRoot, rel, bindings, exportTable)) {
          if (setBinding(fnName, { kind: "spawn_wrapper", wrapperName: fnName })) pass.changed = true;
        }
        const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
        if (isExported) {
          const val = bindings.get(fnName);
          if (val) setNamedExport(fnName, val);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const left = unwrapExpr(node.left);
        const val = resolveExpr(node.right, daemonRoot, rel, bindings, exportTable);
        if (val) {
          if (ts.isIdentifier(left)) {
            if (setBinding(left.text, val)) pass.changed = true;
          } else if (ts.isPropertyAccessExpression(left)) {
            const obj = unwrapExpr(left.expression);
            if (ts.isIdentifier(obj) && obj.text === "module" && left.name.text === "exports") {
              setDefaultExport(val);
            } else if (ts.isIdentifier(obj) && obj.text === "exports") {
              setNamedExport(left.name.text, val);
            } else if (
              ts.isPropertyAccessExpression(obj) &&
              ts.isIdentifier(obj.expression) &&
              obj.expression.text === "module" &&
              obj.name.text === "exports"
            ) {
              setNamedExport(left.name.text, val);
            }
          } else if (ts.isElementAccessExpression(left)) {
            const propName = stringLiteralValue(left.argumentExpression);
            const obj = unwrapExpr(left.expression);
            if (propName !== null) {
              if (ts.isIdentifier(obj) && obj.text === "exports") {
                setNamedExport(propName, val);
              } else if (
                ts.isPropertyAccessExpression(obj) &&
                ts.isIdentifier(obj.expression) &&
                obj.expression.text === "module" &&
                obj.name.text === "exports"
              ) {
                setNamedExport(propName, val);
              }
            }
          }
        }
      } else if (ts.isCallExpression(node)) {
        // Handle `import("node:child_process").then((cp) => ...)` and `.then(({ exec }) => ...)`
        const callee = unwrapExpr(node.expression);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "then") {
          const promiseVal = resolveExpr(callee.expression, daemonRoot, rel, bindings, exportTable);
          const cb = node.arguments[0] ? unwrapExpr(node.arguments[0]) : undefined;
          if (promiseVal && cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
            const param0 = cb.parameters[0];
            if (param0 && bindPattern(param0.name, promiseVal, bindings, exportTable)) pass.changed = true;
          }
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (!pass.changed) break;
  }

  return { bindings, exportsChanged };
}

function collectRuntimeModuleSpecifiers(
  sf: ts.SourceFile,
  daemonRoot: string,
  rel: string,
  bindings: ReadonlyMap<string, BindingValue>,
  exportTable: ReadonlyMap<string, ModuleExports>,
): {
  readonly specifiers: string[];
  readonly importsNodeCodeModeExecutor: boolean;
} {
  const specifiers: string[] = [];
  let importsNodeCodeModeExecutor = false;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isRuntimeImportDecl(node)) {
      const spec = stringLiteralValue(node.moduleSpecifier);
      if (spec !== null) {
        specifiers.push(spec);
        const named = node.importClause?.namedBindings;
        if (
          named &&
          ts.isNamedImports(named) &&
          named.elements.some((el) => !el.isTypeOnly && el.name.text === "NodeCodeModeExecutor")
        ) {
          importsNodeCodeModeExecutor = true;
        }
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      const spec = stringLiteralValue(node.moduleSpecifier);
      if (spec !== null) specifiers.push(spec);
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = stringLiteralValue(node.arguments[0]);
        if (spec !== null) specifiers.push(spec);
      } else {
        const calleeVal = resolveExpr(callee, daemonRoot, rel, bindings, exportTable);
        if (calleeVal?.kind === "require_fn" || calleeVal?.kind === "get_builtin_fn") {
          const spec = stringLiteralValue(node.arguments[0]);
          if (spec !== null) specifiers.push(spec);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { specifiers, importsNodeCodeModeExecutor };
}

function formatSpawnCallee(val: BindingValue, callee: ts.Expression): string {
  if (val.kind === "spawn_wrapper") return val.wrapperName;
  if (val.kind !== "cp_spawn") return "unknown";
  let rawName: string | null = null;
  if (ts.isIdentifier(callee)) rawName = callee.text;
  else if (ts.isPropertyAccessExpression(callee)) rawName = callee.name.text;
  else if (ts.isElementAccessExpression(callee)) rawName = stringLiteralValue(callee.argumentExpression);
  if (rawName === val.spawnName) return val.spawnName;
  return `${val.spawnName}[via:${rawName ?? "expr"}]`;
}

function collectSpawnCallSites(
  sf: ts.SourceFile,
  daemonRoot: string,
  rel: string,
  bindings: ReadonlyMap<string, BindingValue>,
  exportTable: ReadonlyMap<string, ModuleExports>,
): string[] {
  const sites: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      const directVal = resolveExpr(callee, daemonRoot, rel, bindings, exportTable);
      if (directVal?.kind === "cp_spawn" || directVal?.kind === "spawn_wrapper") {
        const arg0 = node.arguments[0] ? node.arguments[0].getText(sf).trim() : "";
        sites.push(`${rel}:${formatSpawnCallee(directVal, callee)}(${arg0})`);
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === "call" || callee.name.text === "apply")
      ) {
        const fnVal = resolveExpr(callee.expression, daemonRoot, rel, bindings, exportTable);
        if (fnVal?.kind === "cp_spawn" || fnVal?.kind === "spawn_wrapper") {
          const label = fnVal.kind === "cp_spawn" ? fnVal.spawnName : fnVal.wrapperName;
          const cmdArg = node.arguments[1] ? node.arguments[1].getText(sf).trim() : "";
          sites.push(`${rel}:${label}[via:${callee.name.text}](${cmdArg})`);
        } else if (callee.name.text === "apply") {
          const recv = unwrapExpr(callee.expression);
          if (ts.isIdentifier(recv) && recv.text === "Reflect") {
            const targetArg = node.arguments[0];
            if (targetArg) {
              const targetVal = resolveExpr(targetArg, daemonRoot, rel, bindings, exportTable);
              if (targetVal?.kind === "cp_spawn" || targetVal?.kind === "spawn_wrapper") {
                const label = targetVal.kind === "cp_spawn" ? targetVal.spawnName : targetVal.wrapperName;
                const argsArg = node.arguments[2] ? node.arguments[2].getText(sf).trim() : "";
                sites.push(`${rel}:${label}[via:Reflect.apply](${argsArg})`);
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return sites;
}

export function runCodeModeNoGitPositionalCensus(daemonRoot: string): CodeModeNoGitCensusReport {
  const allFiles = [
    ...walkCodeFiles(path.join(daemonRoot, "src")),
    ...walkCodeFiles(path.join(daemonRoot, "assets")),
  ]
    .map((f) => path.relative(daemonRoot, f).replaceAll(path.sep, "/"))
    .sort();

  const fileText: Map<string, string> = new Map();
  const fileAst: Map<string, ts.SourceFile> = new Map();
  const emptyExports: Map<string, ModuleExports> = new Map();
  const gitReadReferencesAcrossDaemon: string[] = [];
  const gitBinaryReferencesAcrossDaemon: string[] = [];
  const codeModeSet: Set<string> = new Set();

  for (const rel of allFiles) {
    const text = fs.readFileSync(path.join(daemonRoot, rel), "utf8");
    fileText.set(rel, text);
    if (/\bgitRead\b/.test(text)) gitReadReferencesAcrossDaemon.push(rel);
    if (/\bgitBinary\b/.test(text)) gitBinaryReferencesAcrossDaemon.push(rel);

    if (CODE_MODE_PATH.test(rel)) {
      codeModeSet.add(rel);
      continue;
    }
    if (CODE_MODE_MODULE_REF.test(text) || text.includes("NodeCodeModeExecutor")) {
      const sf = parseFileAst(rel, text);
      fileAst.set(rel, sf);
      const { bindings } = analyzeFileBindings(sf, daemonRoot, rel, emptyExports);
      const { specifiers, importsNodeCodeModeExecutor } = collectRuntimeModuleSpecifiers(
        sf,
        daemonRoot,
        rel,
        bindings,
        emptyExports,
      );
      // Include any file that imports code-mode-exec/*, code-mode-mcp-server, code-mode-worker, code-mode-extension,
      // or NodeCodeModeExecutor (excluding runtime launchers that only import path helpers, and excluding the
      // Bash hook guard rig-body-guard.cjs which imports code-mode-ast-guard.cjs while guarding git shell hooks).
      if (
        importsNodeCodeModeExecutor ||
        specifiers.some((s) => /code-mode-exec(?:\/|$)|code-mode-(?:mcp-server|worker|extension)/.test(s))
      ) {
        codeModeSet.add(rel);
      }
    }
  }

  // Transitive closure over local runtime imports/requires/re-exports starting from the code-mode population.
  const queue = [...codeModeSet];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (rel === undefined) break;
    const text = fileText.get(rel) ?? fs.readFileSync(path.join(daemonRoot, rel), "utf8");
    const sf = fileAst.get(rel) ?? parseFileAst(rel, text);
    fileAst.set(rel, sf);
    const { bindings } = analyzeFileBindings(sf, daemonRoot, rel, emptyExports);
    const { specifiers } = collectRuntimeModuleSpecifiers(sf, daemonRoot, rel, bindings, emptyExports);
    for (const spec of specifiers) {
      const resolved = resolveLocalModule(daemonRoot, rel, spec);
      if (resolved && !codeModeSet.has(resolved)) {
        codeModeSet.add(resolved);
        queue.push(resolved);
      }
    }
  }

  const codeModePopulation = [...codeModeSet].sort();

  // Cross-file fixed-point export & binding analysis so re-exports (`export { ... } from "node:child_process"`,
  // `export * from "node:child_process"`, CJS `module.exports = ...`) resolve into every consumer.
  const exportTable: Map<string, ModuleExports> = new Map();
  for (const rel of codeModePopulation) {
    exportTable.set(rel, {
      isChildProcessModule: false,
      defaultExport: null,
      namedExports: new Map(),
      starReExports: new Set(),
    });
  }

  const bindingsByFile: Map<string, Map<string, BindingValue>> = new Map();
  const maxCrossFilePasses = codeModePopulation.length + 4;
  for (let pass = 0; pass < maxCrossFilePasses; pass++) {
    let anyExportChanged = false;
    for (const rel of codeModePopulation) {
      const text = fileText.get(rel) ?? fs.readFileSync(path.join(daemonRoot, rel), "utf8");
      const sf = fileAst.get(rel) ?? parseFileAst(rel, text);
      fileAst.set(rel, sf);
      const { bindings, exportsChanged } = analyzeFileBindings(sf, daemonRoot, rel, exportTable);
      bindingsByFile.set(rel, bindings);
      if (exportsChanged) anyExportChanged = true;
    }
    if (!anyExportChanged) break;
  }

  const gitEnvOrLiteralViolations: string[] = [];
  const childProcessImportFiles: Set<string> = new Set();
  const spawnCallSites: string[] = [];

  for (const rel of codeModePopulation) {
    const text = fileText.get(rel) ?? fs.readFileSync(path.join(daemonRoot, rel), "utf8");
    if (/\bGIT_(?:DIR|WORK_TREE|CONFIG_|CEILING_DIRECTORIES|ALTERNATE_OBJECT_DIRECTORIES)\b/.test(text)) {
      gitEnvOrLiteralViolations.push(`${rel}:GIT_*_env`);
    }

    const sf = fileAst.get(rel) ?? parseFileAst(rel, text);
    const bindings = bindingsByFile.get(rel) ?? new Map<string, BindingValue>();
    const { specifiers } = collectRuntimeModuleSpecifiers(sf, daemonRoot, rel, bindings, exportTable);
    if (specifiers.some((s) => CHILD_PROCESS_SPECIFIER.test(s))) {
      childProcessImportFiles.add(rel);
    }

    const visitLiterals = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (node.text === "git") {
          gitEnvOrLiteralViolations.push(`${rel}:literal("git")`);
        }
      }
      ts.forEachChild(node, visitLiterals);
    };
    visitLiterals(sf);

    spawnCallSites.push(...collectSpawnCallSites(sf, daemonRoot, rel, bindings, exportTable));
  }

  return {
    scannedPopulationCount: allFiles.length,
    codeModePopulation,
    gitReadReferencesAcrossDaemon,
    gitBinaryReferencesAcrossDaemon,
    gitEnvOrLiteralViolations,
    childProcessImportFiles: [...childProcessImportFiles].sort(),
    spawnCallSites: spawnCallSites.sort(),
  };
}

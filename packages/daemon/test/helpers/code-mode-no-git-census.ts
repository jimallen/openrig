// workspaces-q0ygw.5 (verify-sec N3): positional no-git & child_process census across every file under
// packages/daemon/src and packages/daemon/assets. Dynamically discovers the full population (never a hardcoded list)
// and pins that no Phase 1 Code Mode file or transitive local dependency spawns git or invokes child_process outside
// the declared node-worker and read-only `rig` sites in src/adapters/code-mode-executor.ts.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const CODE_FILE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const CODE_MODE_PATH = /code[-_]mode/i;
const CODE_MODE_MODULE_REF = /code-mode-(?:exec|executor|mcp-server|worker|ast-guard|extension)/;
const CHILD_PROCESS_SPECIFIER = /^(?:node:)?child_process$/;
const PROCESS_SPAWN_NAMES: ReadonlySet<string> = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
  "spawnBoundedChild",
]);

export const DECLARED_CODE_MODE_CHILD_PROCESS_FILES: readonly string[] = [
  "src/adapters/code-mode-executor.ts",
];

export const DECLARED_CODE_MODE_SPAWN_SITES: readonly string[] = [
  'src/adapters/code-mode-executor.ts:spawn(binary)',
  'src/adapters/code-mode-executor.ts:spawn(this.nodeBinary)',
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

function walkCodeFiles(dir: string): string[] {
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

function stringLiteralValue(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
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
    candidates.push(`${rawTarget}.ts`, `${rawTarget}.js`, `${rawTarget}.cjs`, `${rawTarget}.mjs`);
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

function collectRuntimeModuleSpecifiers(sf: ts.SourceFile): {
  readonly specifiers: string[];
  readonly importsNodeCodeModeExecutor: boolean;
} {
  const specifiers: string[] = [];
  let importsNodeCodeModeExecutor = false;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
      const spec = stringLiteralValue(node.moduleSpecifier);
      if (spec !== null) {
        // Ignore declarations whose every named specifier is `type`.
        const named = node.importClause?.namedBindings;
        const allTypeOnlyNamed =
          named !== undefined &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((el) => el.isTypeOnly);
        if (!allTypeOnlyNamed) {
          specifiers.push(spec);
          if (named && ts.isNamedImports(named) && named.elements.some((el) => !el.isTypeOnly && el.name.text === "NodeCodeModeExecutor")) {
            importsNodeCodeModeExecutor = true;
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      const spec = stringLiteralValue(node.moduleSpecifier);
      if (spec !== null) specifiers.push(spec);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isRequireOrDynamicImport =
        expr.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(expr) && (expr.text === "require" || expr.text === "requireCjs")) ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === "getBuiltinModule");
      if (isRequireOrDynamicImport) {
        const spec = stringLiteralValue(node.arguments[0]);
        if (spec !== null) specifiers.push(spec);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { specifiers, importsNodeCodeModeExecutor };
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
      const { specifiers, importsNodeCodeModeExecutor } = collectRuntimeModuleSpecifiers(sf);
      // Include any file that imports code-mode-exec/*, code-mode-mcp-server, code-mode-worker, code-mode-extension,
      // or NodeCodeModeExecutor (excluding runtime launchers that only import the path helper resolveCodeModeMcpServerPath).
      if (
        importsNodeCodeModeExecutor ||
        specifiers.some((s) => /code-mode-exec(?:\/|$)|code-mode-(?:mcp-server|worker|extension)/.test(s))
      ) {
        codeModeSet.add(rel);
      }
    }
  }

  // Transitive closure over local runtime imports/requires starting from the code-mode population.
  const queue = [...codeModeSet];
  while (queue.length > 0) {
    const rel = queue.shift()!;
    const text = fileText.get(rel) ?? fs.readFileSync(path.join(daemonRoot, rel), "utf8");
    const sf = fileAst.get(rel) ?? parseFileAst(rel, text);
    fileAst.set(rel, sf);
    const { specifiers } = collectRuntimeModuleSpecifiers(sf);
    for (const spec of specifiers) {
      const resolved = resolveLocalModule(daemonRoot, rel, spec);
      if (resolved && !codeModeSet.has(resolved)) {
        codeModeSet.add(resolved);
        queue.push(resolved);
      }
    }
  }

  const codeModePopulation = [...codeModeSet].sort();
  const gitEnvOrLiteralViolations: string[] = [];
  const childProcessImportFiles: Set<string> = new Set();
  const spawnCallSites: string[] = [];

  for (const rel of codeModePopulation) {
    const text = fileText.get(rel) ?? fs.readFileSync(path.join(daemonRoot, rel), "utf8");
    if (/\bGIT_(?:DIR|WORK_TREE|CONFIG_|CEILING_DIRECTORIES|ALTERNATE_OBJECT_DIRECTORIES)\b/.test(text)) {
      gitEnvOrLiteralViolations.push(`${rel}:GIT_*_env`);
    }
    if (/case\s+["']gitRead["']/.test(text)) {
      gitEnvOrLiteralViolations.push(`${rel}:case_gitRead`);
    }

    const sf = fileAst.get(rel) ?? parseFileAst(rel, text);
    const { specifiers } = collectRuntimeModuleSpecifiers(sf);
    if (specifiers.some((s) => CHILD_PROCESS_SPECIFIER.test(s))) {
      childProcessImportFiles.add(rel);
    }

    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (node.text === "git") {
          gitEnvOrLiteralViolations.push(`${rel}:literal("git")`);
        }
      }
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        let calleeName: string | null = null;
        if (ts.isIdentifier(expr)) {
          calleeName = expr.text;
        } else if (ts.isPropertyAccessExpression(expr)) {
          calleeName = expr.name.text;
        } else if (ts.isElementAccessExpression(expr)) {
          calleeName = stringLiteralValue(expr.argumentExpression);
        }
        if (calleeName !== null && PROCESS_SPAWN_NAMES.has(calleeName)) {
          const arg0 = node.arguments[0] ? node.arguments[0].getText(sf).trim() : "";
          spawnCallSites.push(`${rel}:${calleeName}(${arg0})`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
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

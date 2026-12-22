import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @param {string} importer
 * @param {string} specifier
 * @returns {string}
 */
function assetPath(importer, specifier) {
  const path = specifier.startsWith(".")
    ? resolve(dirname(importer), specifier)
    : createRequire(importer).resolve(specifier);
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`Missing side-effect asset: ${specifier} in ${importer}`);
  return path;
}

test("both import strictness checks are enabled in the shared compiler config", () => {
  const config = ts.readConfigFile(join(root, "tsconfig.base.json"), ts.sys.readFile);
  assert.equal(config.error, undefined);
  assert.equal(config.config.compilerOptions.noUncheckedSideEffectImports, true);
  assert.equal(config.config.compilerOptions.verbatimModuleSyntax, true);
});

test("all UI stylesheet and font side-effect imports resolve to files", () => {
  const tracked = execFileSync("git", ["ls-files", "-z", "packages/ui/src", "packages/ui/test", "packages/ui/twin"], {
    cwd: root, encoding: "utf8",
  }).split("\0").filter((file) => /\.[cm]?tsx?$/.test(file));
  let local = 0;
  let packageImports = 0;
  for (const file of tracked) {
    const path = join(root, file);
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      if (!specifier.endsWith(".css") && !specifier.startsWith("@fontsource")) continue;
      assetPath(path, specifier);
      if (specifier.startsWith(".")) local++; else packageImports++;
    }
  }
  assert.ok(local > 0, "census must see local stylesheet imports");
  assert.ok(packageImports > 0, "census must see package stylesheet or font imports");
});

test("missing CSS is rejected even when arbitrary extensions are supported", () => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-side-effect-assets-"));
  try {
    const importer = join(dir, "probe.ts");
    const css = join(dir, "present.css");
    writeFileSync(importer, 'import "./present.css";\nimport "./missing.css";\n');
    writeFileSync(css, "body {}\n");
    writeFileSync(join(dir, "present.d.css.ts"), "export {};\n");
    assert.equal(assetPath(importer, "./present.css"), css);
    assert.throws(() => assetPath(importer, "./missing.css"), /Missing side-effect asset/);
    const configPath = join(root, "packages/ui/tsconfig.json");
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    assert.equal(config.error, undefined);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
    const declarations = parsed.fileNames.filter((file) => file.endsWith(".d.ts"));
    const options = { ...parsed.options, noEmit: true, types: [] };
    const program = ts.createProgram([importer, ...declarations], options);
    const unresolved = program.getSemanticDiagnostics().filter((diagnostic) => diagnostic.code === 2307);
    assert.equal(unresolved.length, 1);
    const [firstUnresolved] = unresolved;
    assert.ok(firstUnresolved, "the missing stylesheet is reported");
    assert.match(ts.flattenDiagnosticMessageText(firstUnresolved.messageText, "\n"), /missing\.css/);
    const unchecked = ts.createProgram([importer, ...declarations], {
      ...options, noUncheckedSideEffectImports: false,
    });
    assert.equal(unchecked.getSemanticDiagnostics().filter((diagnostic) => diagnostic.code === 2307).length, 0);
    rmSync(css);
    assert.throws(() => assetPath(importer, "./present.css"), /Missing side-effect asset/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verbatim module syntax requires type-only imports", () => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-verbatim-imports-"));
  try {
    const types = join(dir, "types.ts");
    const importer = join(dir, "probe.ts");
    writeFileSync(types, "export interface Shape { size: number }\n");
    writeFileSync(importer, 'import { Shape } from "./types";\nexport type Result = Shape;\n');
    const options = {
      noEmit: true, verbatimModuleSyntax: true,
      module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [],
    };
    /** @param {ts.CompilerOptions} config */
    const codes = (config) => ts.createProgram([importer, types], config).getSemanticDiagnostics().map((d) => d.code);
    assert.ok(codes(options).includes(1484));
    assert.ok(!codes({ ...options, verbatimModuleSyntax: false }).includes(1484));
    writeFileSync(importer, 'import type { Shape } from "./types";\nexport type Result = Shape;\n');
    assert.ok(!codes(options).includes(1484));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

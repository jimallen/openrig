import { build } from "esbuild";
import { Linter } from "eslint";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { withSourceTypes } from "./credential-transport-types.mjs";

const output = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
const entrypoint = "packages/daemon/src/credential-transport-surface.ts";
const declarationOutput = output.replace(/\.mjs$/, ".d.mts");
const declarationImport = relative(dirname(declarationOutput), entrypoint).split(sep).join("/").replace(/\.ts$/, ".js");
const declarationText = `export * from "${declarationImport}";\n`;
const result = await build({
  entryPoints: [entrypoint],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: output,
  sourcemap: "external",
  write: false,
});
const code = result.outputFiles.find((file) => file.path.endsWith(".mjs"))?.text;
const map = result.outputFiles.find((file) => file.path.endsWith(".mjs.map"))?.text;
if (code === undefined || map === undefined) throw new Error("esbuild wrote no bundle or no source map");
const typed = withSourceTypes({ code, map, outputDirectory: resolve(dirname(output)) });
/** @type {Linter.Config[]} */
const config = [{ languageOptions: { ecmaVersion: "latest", sourceType: "module" }, rules: { "no-var": "error", "prefer-const": "error" } }];
const linter = new Linter();
const lexical = linter.verifyAndFix(typed, config).output;
// These bindings are referenced only in deferred functions before their
// declarations. The transport tests exercise the affected error paths.
let generated = lexical;
for (const name of ["InspectionError", "PeerUidUnverifiedError", "TRANSIENT_REASONS", "LISTENER_LOOKUP_TIMEOUT_MS"]) {
  const declaration = `var ${name} = `;
  if (generated.split(declaration).length !== 2) throw new Error(`Unexpected generated binding: ${name}`);
  generated = generated.replace(declaration, `const ${name} = `);
}
const diagnostics = linter.verify(generated, config);
if (diagnostics.length) throw new Error(`Unexpected generated declarations: ${JSON.stringify(diagnostics)}`);
/** @type {Array<[string, string]>} */
const outputs = [[output, generated], [declarationOutput, declarationText]];
for (const [file, contents] of outputs) {
  if (process.argv.includes("--check")) {
    if (await readFile(file, "utf8") !== contents) throw new Error(`Generated file is stale: ${file}`);
  } else {
    await writeFile(file, contents);
  }
}

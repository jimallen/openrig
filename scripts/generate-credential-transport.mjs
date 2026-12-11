import { build } from "esbuild";
import { Linter } from "eslint";
import { readFile, writeFile } from "node:fs/promises";

const output = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
const result = await build({
  entryPoints: ["packages/daemon/src/credential-transport-surface.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: output,
  write: false,
});
const config = [{ languageOptions: { ecmaVersion: "latest", sourceType: "module" }, rules: { "no-var": "error", "prefer-const": "error" } }];
const linter = new Linter();
const lexical = linter.verifyAndFix(result.outputFiles[0].text, config).output;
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
if (process.argv.includes("--check")) {
  if (await readFile(output, "utf8") !== generated) throw new Error(`Generated file is stale: ${output}`);
} else {
  await writeFile(output, generated);
}

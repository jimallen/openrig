import { build } from "esbuild";
import { writeFile } from "node:fs/promises";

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
await writeFile(output, result.outputFiles[0].text);

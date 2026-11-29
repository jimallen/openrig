import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("ships the hook transport generated from the same source as the daemon transport", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const output = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
  const built = await build({
    absWorkingDir: root,
    entryPoints: ["packages/daemon/src/credential-transport-surface.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: output,
    write: false,
  });
  expect(built.outputFiles[0]!.text).toBe(await readFile(resolve(root, output), "utf8"));
});

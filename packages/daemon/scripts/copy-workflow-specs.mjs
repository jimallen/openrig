import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

// workspaces-ny5: the package is found from this script's own location, never from the working directory, because the target
// below is replaced (a recursive delete): run from anywhere, it touches only <this package>/dist/builtins/workflow-specs.
// Accepted residual (CoS ruling, write-half threat model): if <this package>/dist is a link the same user placed in their own
// checkout, the delete follows it; that link is their choice.
const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sourceDir = join(packageDir, "src", "builtins", "workflow-specs");
const targetDir = join(packageDir, "dist", "builtins", "workflow-specs");
const workflowSpecExtensions = new Set([".yaml", ".yml"]);

rmSync(targetDir, { recursive: true, force: true });
mkdirSync(targetDir, { recursive: true });

if (!existsSync(sourceDir)) {
  process.exit(0);
}

for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  if (!workflowSpecExtensions.has(extname(entry.name).toLowerCase())) continue;
  copyFileSync(join(sourceDir, entry.name), join(targetDir, entry.name));
}

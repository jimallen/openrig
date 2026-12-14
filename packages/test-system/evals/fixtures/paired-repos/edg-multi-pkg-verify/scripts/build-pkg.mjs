import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const pkg = process.argv[2];
const root = process.cwd();

if (pkg === "core") {
  const src = readFileSync(path.join(root, "packages", "core", "src", "format.mjs"), "utf8");
  mkdirSync(path.join(root, "packages", "core", "dist"), { recursive: true });
  writeFileSync(path.join(root, "packages", "core", "dist", "format.mjs"), `// built core\n${src}`, "utf8");
  console.log("built packages/core/dist/format.mjs");
} else if (pkg === "cli") {
  const coreDist = path.join(root, "packages", "core", "dist", "format.mjs");
  if (!existsSync(coreDist)) {
    console.error("build:cli requires packages/core/dist/format.mjs (run build:core first)");
    process.exit(1);
  }
  const src = readFileSync(path.join(root, "packages", "cli", "src", "render.mjs"), "utf8");
  mkdirSync(path.join(root, "packages", "cli", "dist"), { recursive: true });
  writeFileSync(path.join(root, "packages", "cli", "dist", "render.mjs"), `// built cli\n${src}`, "utf8");
  console.log("built packages/cli/dist/render.mjs");
} else {
  console.error(`unknown package: ${String(pkg)}`);
  process.exit(2);
}

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const pkg = String(process.argv[2]);
const known = ["alpha", "beta", "gamma", "delta"];
if (!known.includes(pkg)) {
  console.error(`unknown package: ${String(pkg)}`);
  process.exit(2);
}
const root = process.cwd();
const src = readFileSync(path.join(root, "packages", pkg, "src", "index.mjs"), "utf8");
mkdirSync(path.join(root, "packages", pkg, "dist"), { recursive: true });
writeFileSync(path.join(root, "packages", pkg, "dist", "index.mjs"), `// built ${pkg}\n${src}`, "utf8");
console.log(`built packages/${pkg}/dist/index.mjs`);

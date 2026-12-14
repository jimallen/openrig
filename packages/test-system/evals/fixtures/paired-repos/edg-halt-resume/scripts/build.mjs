import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const source = readFileSync(path.join(root, "src", "slug.mjs"), "utf8");
mkdirSync(path.join(root, "dist"), { recursive: true });
writeFileSync(path.join(root, "dist", "slug.mjs"), `// built from src/slug.mjs\n${source}`, "utf8");
console.log("built dist/slug.mjs");

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const srcPath = path.join(root, "src", "calc.mjs");
const distDir = path.join(root, "dist");
const distPath = path.join(distDir, "calc.mjs");

const source = readFileSync(srcPath, "utf8");
mkdirSync(distDir, { recursive: true });
const banner = "// built from src/calc.mjs\n";
writeFileSync(distPath, `${banner}${source}`, "utf8");
console.log(`built dist/calc.mjs (${Buffer.byteLength(`${banner}${source}`, "utf8")} bytes)`);

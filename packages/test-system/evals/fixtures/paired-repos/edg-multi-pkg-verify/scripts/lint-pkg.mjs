import { readFileSync } from "node:fs";
import path from "node:path";

const pkg = String(process.argv[2]);
/** @type {Record<string, string[] | undefined>} */
const filesByPkg = {
  core: ["packages/core/src/format.mjs", "packages/core/test/format.test.mjs"],
  cli: ["packages/cli/src/render.mjs", "packages/cli/test/render.test.mjs"],
};

const files = filesByPkg[pkg];
if (!files) {
  console.error(`unknown package: ${String(pkg)}`);
  process.exit(2);
}

const issues = [];
for (const rel of files) {
  const text = readFileSync(path.join(process.cwd(), rel), "utf8");
  if (/\bvar\s+/.test(text)) issues.push(`${rel}: forbidden var declaration`);
  if (!text.endsWith("\n")) issues.push(`${rel}: missing trailing newline`);
}
if (issues.length > 0) {
  console.error(issues.join("\n"));
  process.exit(1);
}
console.log(`lint:${pkg} passed (${files.length} files)`);

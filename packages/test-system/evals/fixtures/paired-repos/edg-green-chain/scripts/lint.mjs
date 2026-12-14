import { readFileSync } from "node:fs";
import path from "node:path";

const files = [
  "src/calc.mjs",
  "test/calc.test.mjs",
  "scripts/build.mjs",
];

const issues = [];
for (const rel of files) {
  const text = readFileSync(path.join(process.cwd(), rel), "utf8");
  if (/\bvar\s+/.test(text)) issues.push(`${rel}: forbidden var declaration`);
  if (/console\.debug\b/.test(text)) issues.push(`${rel}: forbidden console.debug`);
  if (!text.endsWith("\n")) issues.push(`${rel}: missing trailing newline`);
}

if (issues.length > 0) {
  console.error(issues.join("\n"));
  process.exit(1);
}
console.log(`lint passed (${files.length} files)`);

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));

describe("passive ceremony source construction", () => {
  it("supplies SQLite ceremony evidence at every tracked construction, including replay scripts", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--", "*.ts", "*.mts", "*.js", "*.mjs"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    const sites: Array<{ file: string; argument: string }> = [];
    for (const file of files) {
      const text = readFileSync(resolve(root, file), "utf8");
      if (!text.includes("PassiveCeremonySource")) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "PassiveCeremonySource") {
          const argument = node.arguments?.[3];
          const fromBundle = file === "packages/daemon/src/startup.ts" && argument?.getText(source) === "startupStore.ceremonyEvidence";
          sites.push({ file, argument: fromBundle ? "SqliteCeremonyEvidence" : argument && ts.isNewExpression(argument) && ts.isIdentifier(argument.expression) ? argument.expression.text : "missing or not constructed" });
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(sites.map((site) => site.file)).toContain("packages/daemon/scripts/probe-passive-ceremony.mjs");
    expect(sites.filter((site) => site.argument !== "SqliteCeremonyEvidence")).toEqual([]);
  });
});

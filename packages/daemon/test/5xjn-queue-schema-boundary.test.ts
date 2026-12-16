import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { must } from "./helpers/must.js";

const path = new URL("../src/domain/queue-items.ts", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
function members(name: string): string[] {
  const declaration = source.statements.find((item): item is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(item) && item.name.text === name);
  if (!declaration) throw new Error(`Missing ${name}`);
  console.log(`5xjn port census: ${String(source.getLineAndCharacterOfPosition(source.end).line + 1)} lines, ${name} has ${String(declaration.members.length)} members`);
  return declaration.members.map(member => member.name?.getText(source) ?? "");
}

describe("queue domain ports keep storage schema decisions inside the adapter", () => {
  it("does not ask whether a schema field exists", () => {
    expect(members("QueueItems")).not.toContain("supportsOptionalField");
  });
  it("does not publish the storage field capability vocabulary", () => {
    console.log(`5xjn port type census: ${String(source.getLineAndCharacterOfPosition(source.end).line + 1)} lines, ${String(source.statements.length)} statements`);
    expect(source.statements.some(item => ts.isTypeAliasDeclaration(item) && item.name.text === "QueueOptionalField")).toBe(false);
  });
  it.each(["QueueItemCreation", "HandoffSuccessorWrite"])("does not send schema facts in %s", name => {
    expect(members(name)).not.toContain("hasTargetRepo");
  });
  it("does not pass a generation-schema boolean to claim writers", () => {
    const port = source.statements.find((item): item is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(item) && item.name.text === "QueueItems");
    expect(port).toBeDefined();
    for (const name of ["recordClaim", "recordUnclaim"]) {
      const method = must(port).members.find(member => member.name?.getText(source) === name);
      expect(method).toBeDefined();
      expect(must(method).getText(source)).not.toContain("hasGeneration");
    }
  });
  it("keeps cached schema flags and projection SQL out of the repository", () => {
    const repository = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const file = ts.createSourceFile("queue-repository.ts", repository, ts.ScriptTarget.Latest, true);
    const methods = file.statements.flatMap(node => ts.isClassDeclaration(node) && node.name?.text === "QueueRepository"
      ? node.members.filter(ts.isMethodDeclaration) : []);
    const flags = repository.match(/has(?:TargetRepo|Summary|HumanIntent|ReplyTo|HumanQuestions|EvidenceRef|MintingGen|ClaimedGen)Column/g) ?? [];
    console.log(`5xjn boundary census: ${String(repository.split("\n").length)} lines, ${String(methods.length)} methods, ${String(flags.length)} schema-flag reads, ${String(methods.filter(method => method.name.getText(file) === "compactColumns").length)} compactColumns methods`);
    expect(methods.length).toBeGreaterThan(0);
    expect(flags).toHaveLength(0);
    expect(repository).not.toContain("compactColumns");
  });
});

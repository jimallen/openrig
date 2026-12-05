import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const path = new URL("../src/domain/queue-items.ts", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
function members(name: string): string[] {
  const declaration = source.statements.find((item): item is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(item) && item.name.text === name);
  if (!declaration) throw new Error(`Missing ${name}`);
  return declaration.members.map(member => member.name?.getText(source) ?? "");
}

describe("queue domain ports keep storage schema decisions inside the adapter", () => {
  it("does not ask whether a schema field exists", () => {
    expect(members("QueueItems")).not.toContain("supportsOptionalField");
  });
  it("does not publish the storage field capability vocabulary", () => {
    expect(source.statements.some(item => ts.isTypeAliasDeclaration(item) && item.name.text === "QueueOptionalField")).toBe(false);
  });
  it.each(["QueueItemCreation", "HandoffSuccessorWrite"])("does not send schema facts in %s", name => {
    expect(members(name)).not.toContain("hasTargetRepo");
  });
});

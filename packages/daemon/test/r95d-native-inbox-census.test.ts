import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function inlineNameRead(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
      const a = node.arguments[0];
      if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) && /\bfrom\s+sessions\b/i.test(a.text) && /\b(?:where|and)\s+(?:\w+\.)?session_name\s*=/i.test(a.text)) hits.push("inline session-name read");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

describe("native inbox session-name boundary", () => {
  it("does not select a session by name itself", () => {
    expect(inlineNameRead(readFileSync(fileURLToPath(new URL("../src/domain/claude-native-inbox.ts", import.meta.url)), "utf8"))).toEqual([]);
  });
  it("detects a planted inline read without counting an id read or a comment", () => {
    expect(inlineNameRead('db.prepare("SELECT id FROM sessions WHERE session_name = ?")')).toEqual(["inline session-name read"]);
    expect(inlineNameRead('db.prepare("SELECT id FROM sessions WHERE id = ?")')).toEqual([]);
    expect(inlineNameRead('// db.prepare("SELECT id FROM sessions WHERE session_name = ?")')).toEqual([]);
  });
});

function inboxLookups(text: string): string[] {
  const source = ts.createSourceFile("startup.ts", text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "ClaudeNativeInbox") {
      const a = node.arguments?.[0];
      const property = a && ts.isObjectLiteralExpression(a) ? a.properties.find((item) => ts.isPropertyAssignment(item) && item.name.getText(source) === "sessionNames") : undefined;
      hits.push(property && ts.isPropertyAssignment(property) ? property.initializer.getText(source) : "<missing>");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

describe("native inbox startup lookup wiring", () => {
  it("passes the lookup carried by the instance's session records", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    expect(inboxLookups(source)).toEqual(["sessionRecords.sessionNameLookup"]);
  });
  it("detects a missing or different lookup", () => {
    expect(inboxLookups("new ClaudeNativeInbox({ db });")).toEqual(["<missing>"]);
    expect(inboxLookups("new ClaudeNativeInbox({ sessionNames: other });")).toEqual(["other"]);
    expect(inboxLookups("new ClaudeNativeInbox({ sessionNames: sessionRecords.sessionNameLookup });")).toEqual(["sessionRecords.sessionNameLookup"]);
  });
});

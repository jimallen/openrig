import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("../src/domain/claude-native-inbox.ts", import.meta.url)), "utf8");

describe("native inbox custody persistence boundary", () => {
  it("examines the shipped inbox and its delivery entry point", () => {
    expect(source).toContain("export class ClaudeNativeInbox");
    expect(source).toContain("async deliver(");
  });

  it("keeps database handles and transactions outside the inbox", () => {
    expect(source).not.toMatch(/better-sqlite3|\bdeps\.db\b|\.transaction\s*\(/);
  });
});

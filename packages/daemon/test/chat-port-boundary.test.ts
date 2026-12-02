import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const domainPath = new URL("../src/domain/chat-repository.ts", import.meta.url);
const startupPath = new URL("../src/startup.ts", import.meta.url);

describe("chat persistence boundary", () => {
  it("keeps SQLite and chat table SQL in the adapter", () => {
    const source = readFileSync(domainPath, "utf8");
    expect(source).not.toMatch(/better-sqlite3|\bchat_messages\b/);
    expect(source).toMatch(/export interface ChatMessages\b/);
  });

  it("composes the adapter for both route and history search", () => {
    const source = readFileSync(startupPath, "utf8");
    expect(source.match(/new SqliteChatMessages\(db\)/g)).toHaveLength(2);
    expect(source).toMatch(/chatSearchFn:\s*chatSearch\(chatRepoForAsk\)/);
  });
});

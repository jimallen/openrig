import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("../src/domain/session-transport.ts", import.meta.url)), "utf8");
const baseline = readFileSync(fileURLToPath(new URL("../../../local/architecture/hexagonal-baseline.txt", import.meta.url)), "utf8");

describe("SessionTransport persistence boundary", () => {
  it("holds no SQLite handle, SQL, or direct MessageLedger construction", () => {
    const forbidden = [
      /better-sqlite3/,
      /\b(?:this|deps)\.db\b/,
      /\.prepare\s*\(/,
      /\bregisteredPaneSql\b/,
      /\bnew\s+MessageLedger\s*\(/,
    ];
    const hits = forbidden.filter((pattern) => pattern.test(source)).map(String);
    expect(hits, "SessionTransport must obtain persistence through its ports").toEqual([]);
  });

  it("retires the SessionTransport hexagonal baseline entry", () => {
    expect(baseline.split("\n").filter((line) => line.startsWith("src/domain/session-transport.ts "))).toEqual([]);
  });
});

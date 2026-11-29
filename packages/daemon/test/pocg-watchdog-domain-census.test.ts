import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../src/domain/", import.meta.url));
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}
const namesTable = (text: string): boolean => /\bwatchdog_jobs\b/.test(text);

describe("watchdog persistence boundary census", () => {
  it("finds a raw-table spelling in its positive control", () => {
    expect(namesTable("SELECT * FROM watchdog_jobs")).toBe(true);
    expect(namesTable("watchdog jobs")).toBe(false);
  });

  it("finds no watchdog table names anywhere in daemon domain source", () => {
    const files = sourceFiles(root);
    expect(files.length).toBeGreaterThan(300);
    expect(files.filter((file) => namesTable(readFileSync(file, "utf8")))).toEqual([]);
  });
});

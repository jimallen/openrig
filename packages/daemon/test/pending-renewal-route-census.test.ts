import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}

describe("pending renewal executor boundary", () => {
  it("no public route reaches the runner or supplies its private cutover callback", () => {
    const routes = files(join(import.meta.dirname, "../src/routes"));
    expect(routes.length).toBeGreaterThan(0);
    const hits = routes.filter((file) => /pendingRenewalRunner|beforeCutover|beforeTermination/.test(readFileSync(file, "utf8")));
    expect(hits).toEqual([]);
  });
});

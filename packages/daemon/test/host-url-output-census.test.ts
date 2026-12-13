import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const allowedRawUrlUses = new Map<string, number>([
  ["packages/daemon/src/domain/hosts/host-url-display.ts", 1],
  ["packages/daemon/src/host-url-transport-surface.ts", 1],
  ["packages/daemon/src/domain/hosts/hosts-registry-writer.ts", 3],
  ["packages/daemon/src/adapters/remote-daemon-http.ts", 3],
  ["packages/cli/src/host-registry.ts", 3],
  ["packages/cli/src/host-registry-transport.ts", 3],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("host URL output boundary census", () => {
  it("keeps the raw URL accessor in the registry writer and transport adapters", () => {
    const files = ["packages/daemon/src", "packages/cli/src", "packages/tui/src", "packages/ui/src"]
      .flatMap((dir) => sourceFiles(join(repo, dir)));
    const rawUses = new Map(files.map((file): [string, number] => [
      relative(repo, file).replaceAll("\\", "/"),
      readFileSync(file, "utf8").split(/\r?\n/).filter((line) => /\btransportHostUrl\b|host-url-transport/.test(line)).length,
    ]).filter(([, count]) => count > 0));
    const byPath = (a: [string, number], b: [string, number]) => a[0].localeCompare(b[0]);
    expect([...rawUses].sort(byPath)).toEqual([...allowedRawUrlUses].sort(byPath));
    // A new import or an additional use inside an allowed file fails the census.
    expect(readFileSync(join(repo, "packages/daemon/src/host-url-display-surface.ts"), "utf8"))
      .not.toContain("transportHostUrl");

    // In the HTTP adapter the local raw URL may reach fetch only, never a result, log, or event.
    const adapter = readFileSync(join(repo, "packages/daemon/src/adapters/remote-daemon-http.ts"), "utf8");
    const rawVariableUses = adapter.split(/\r?\n/).map((line) => line.trim())
      .filter((line) => /\burl\b/.test(line) && !line.includes("host.url") && !line.startsWith("import "))
      .map((line) => line.includes("transportHostUrl(host)") ? "request URL construction" : line.includes("fetchImpl(url,") ? "fetch request" : line);
    expect(rawVariableUses).toEqual([
      "request URL construction", "fetch request", "request URL construction", "fetch request",
    ]);
  });
});

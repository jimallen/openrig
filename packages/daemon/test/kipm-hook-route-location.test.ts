import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(name) : entry.isFile() && name.endsWith(".ts") ? [name] : [];
  });
}

it("keeps hook route literals out of the domain and on the HTTP adapter side", () => {
  const domainDir = fileURLToPath(new URL("../src/domain/", import.meta.url));
  const middleware = fileURLToPath(new URL("../src/middleware/auth-bearer-token.ts", import.meta.url));
  const adapter = fileURLToPath(new URL("../src/middleware/hook-checked-post-routes.ts", import.meta.url));
  expect(existsSync(middleware)).toBe(true);
  expect(readFileSync(middleware, "utf8")).toContain("isHookCheckedPostRoute");
  const paths = ["pi-usage", "pi-usage-charges", "native-endpoint", "native-ack", "question-wait", "hooks"]
    .map((name) => `"/api/activity/${name}"`);
  const files = sourceFiles(domainDir);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    for (const route of paths) expect(content, `${file} contains ${route}`).not.toContain(route);
    expect(content, file).not.toContain("HOOK_CHECKED_POST_ROUTES");
  }
  expect(existsSync(adapter)).toBe(true);
  const adapterSource = readFileSync(adapter, "utf8");
  for (const route of paths) expect(adapterSource).toContain(route);
});

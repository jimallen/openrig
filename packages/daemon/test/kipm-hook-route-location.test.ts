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

// workspaces-06u5 (D3): the hook token, its middleware (auth-bearer-token.ts) and its route list (hook-checked-post-routes.ts) are
// deleted; the hook routes are guarded by the peer-trust gate like every /api route. What stays is the kipm rule: the hook route
// literals live on the HTTP adapter side (routes/activity.ts registers them), never in the domain.
it("keeps hook route literals out of the domain and on the HTTP adapter side", () => {
  const domainDir = fileURLToPath(new URL("../src/domain/", import.meta.url));
  const adapter = fileURLToPath(new URL("../src/routes/activity.ts", import.meta.url));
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
  for (const name of ["pi-usage", "pi-usage-charges", "native-endpoint", "native-ack", "question-wait", "hooks"]) {
    expect(adapterSource, `routes/activity.ts registers /${name}`).toContain(`activityRoutes.post("/${name}"`);
  }
});

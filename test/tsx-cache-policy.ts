import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("runs TypeScript children without adding to the shared tsx cache", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "openrig-tsx-cache-test-"));
  try {
    for (const mode of ["control", "inherited"] as const) {
      const dir = path.join(root, mode);
      // Each child gets a distinct temporary cache root, never the host's shared cache.
      mkdirSync(dir);
      const fixture = path.join(dir, "fixture.ts");
      writeFileSync(fixture, "const n: number = 42; console.log(n);\n");
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir };
      if (mode === "control") delete env["TSX_DISABLE_CACHE"];
      const child = spawnSync(process.execPath, ["--import", "tsx", fixture], { env, encoding: "utf8" });
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe("42");
      const cache = readdirSync(dir).filter((entry) => entry.startsWith("tsx-"));
      if (mode === "control") expect(cache).toHaveLength(1);
      else expect(cache).toHaveLength(0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

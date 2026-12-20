// workspaces-bjn57: `@openrig/daemon/shared-codex-home` is how the CLI decides where the shared Codex home is, by the daemon's own rule. It
// must hand over that rule itself, not a copy, and reach nothing but node:path, so the CLI never pulls daemon state in through it.
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as surface from "../src/shared-codex-home-surface.js";
import * as rule from "../src/domain/shared-codex-home.js";
import { must } from "./helpers/must.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src");

describe("the shared-codex-home surface", () => {
  it("exports exactly the rule and its refusal, as the defining module's own values", () => {
    expect(Object.keys(surface).sort()).toEqual(["InvalidSharedCodexHomeError", "resolveSharedCodexHome"]);
    expect(surface.resolveSharedCodexHome).toBe(rule.resolveSharedCodexHome);
    expect(surface.InvalidSharedCodexHomeError).toBe(rule.InvalidSharedCodexHomeError);
  });

  it("reaches two files and only node:path", () => {
    const seen: Set<string> = new Set();
    const external: Set<string> = new Set();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"|(?:^|\n)\s*import\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/g)) {
        const spec = m[1] ?? m[2] ?? must(m[3]);
        if (spec.startsWith(".")) walk(resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
        else external.add(spec);
      }
    };
    walk(join(SRC, "shared-codex-home-surface.ts"));
    expect([...seen].map((f) => relative(SRC, f)).sort()).toEqual(["domain/shared-codex-home.ts", "shared-codex-home-surface.ts"]);
    expect([...external].sort()).toEqual(["node:path"]);
  });
});

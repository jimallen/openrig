// workspaces-pocg.24: the crash-cart domain files live in domain/crash/ and nowhere else. A root file that keeps the prefix
// (or a shim left where a moved file stood) puts the bounded context back across the folder, so this census fails on it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DOMAIN = join(import.meta.dirname, "..", "src", "domain");
const MOVED = ["conductor", "detect", "discovery", "emit", "probes"].map((n) => `crash-cart-${n}.ts`);

/** The crash-cart files directly in `dir`: the positional predicate is the prefix, not a hand list. */
export function crashCartFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.startsWith("crash-cart-")).map((e) => e.name).sort();
}

describe("workspaces-pocg.24: domain/crash/ holds the crash-cart files and the domain root holds none", () => {
  it("the census sees a crash-cart file where there is one (its own control) and none where there is not", () => {
    expect(crashCartFiles(join(DOMAIN, "crash"))).toEqual([...MOVED].sort());
    expect(readdirSync(DOMAIN).length).toBeGreaterThan(100);
    expect(crashCartFiles(join(DOMAIN, "provider"))).toEqual([]);
  });

  it("no domain root file keeps the crash-cart prefix, so no shim stands where a moved file was", () => {
    expect(crashCartFiles(DOMAIN)).toEqual([]);
  });

  it("every moved file is the real module, not a re-export of one elsewhere", () => {
    for (const f of MOVED) {
      const text = readFileSync(join(DOMAIN, "crash", f), "utf8");
      expect(text.split("\n").filter((l) => /^\s*export\s+\*\s+from\b/.test(l))).toEqual([]);
    }
  });
});

// workspaces-c09x: the CLI reads the daemon's host identity only through `@openrig/daemon/self-host-identity` (the daemon adapter's
// SQL), never with SQL of its own; and that export has exactly the importers named here. Censuses over the source trees.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const SQL_ON_TABLE = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\s+self_host_identity\b/i;
const EXPORT_PATH = /["']@openrig\/daemon\/self-host-identity["']/;

function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((rel) => /\.(?:ts|tsx|mts|js|mjs)$/.test(rel) && !rel.split(/[\\/]/).includes("node_modules"))
    .map((rel) => join(dir, rel));
}

const allSrc = ["cli", "daemon", "tui", "ui", "test-system"].flatMap((p) => {
  try { return sources(join(PACKAGES, p, "src")); } catch { return []; }
});
const name = (f: string): string => relative(PACKAGES, f).split("\\").join("/");

describe("the CLI's self-host identity read (workspaces-c09x)", () => {
  it("no CLI source file runs SQL on self_host_identity", () => {
    const cli = sources(join(PACKAGES, "cli", "src"));
    expect(cli.length).toBeGreaterThan(50); // positive control: the census saw the CLI tree
    expect(cli.filter((f) => SQL_ON_TABLE.test(readFileSync(f, "utf8"))).map(name)).toEqual([]);
    // Crash-cart reads the header separately: unlike SelfHostIdentityRecords.current(),
    // a failed read must throw rather than turn into an honest-null header.
    expect(allSrc.filter((f) => SQL_ON_TABLE.test(readFileSync(f, "utf8"))).map(name).filter((f) => f.startsWith("daemon/src/adapters/")))
      .toEqual(["daemon/src/adapters/sqlite-crash-cart-facts.ts", "daemon/src/adapters/sqlite-self-host-identity-records.ts"]);
  });

  it("the export's importers are exactly the CLI's origin read", () => {
    expect(allSrc.length).toBeGreaterThan(500); // positive control: every package's src was walked
    expect(allSrc.filter((f) => EXPORT_PATH.test(readFileSync(f, "utf8"))).map(name)).toEqual(["cli/src/local-origin.ts"]);
  });
});

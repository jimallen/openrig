// workspaces-d0dsu: hc-test-isolation held tree-wide rules (no test reads the account record; no hard-coded scratch root) but
// its name matched none of the census set's patterns, so owners and reviewers who run the census set at hand-back never ran it,
// and gate G130 (2026-12-16) caught four violations only at the merge gate.
//
// Census (instrument: a text scan of every *.test.ts under packages/*/test and test/ for a self-declared census: a describe or
// it title that starts with "census", a "// Census" comment, or an "(instrument:" note). Each such file is in the census set
// (scripts/unit-check.mjs isCensusSetMember, the one definition) or is classified below with its reason. A daemon census that
// scans a tree must be in the set; a new self-declared census outside the set fails here until it is renamed in or classified.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isCensusSetMember } from "../../../scripts/unit-check.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

type CensusClass = "module-local" | "tree-wide-outside-daemon";

/** Every self-declared census outside the daemon census set, by class. `module-local`: it reads named files, a fixture or one
 *  module, so it needs no tree-wide run. `tree-wide-outside-daemon`: it scans a tree but lives in another package's suite. */
const OUTSIDE_THE_SET: Readonly<Record<string, { readonly class: CensusClass; readonly why: string }>> = {
  "packages/cli/test/damaged-columns-conformance.test.ts": { class: "tree-wide-outside-daemon", why: "walks cli, tui and ui src for copies of the unknown-columns fallback; runs in the cli suite" },
  "packages/cli/test/up-request-body.test.ts": { class: "tree-wide-outside-daemon", why: "walks cli src for /api/up posts; runs in the cli suite" },
  "packages/cli/test/runtime-alias-census.test.ts": { class: "tree-wide-outside-daemon", why: "parses every packages/cli/src file (git ls-files) for runtime unions; census-named but in the cli suite" },
  "packages/tui/test/startup-is-not-ready.test.ts": { class: "tree-wide-outside-daemon", why: "reads the tui test folder's real-TUI rows; runs in the tui suite" },
  "packages/tui/test/imsb-workflow-receipt-provenance.test.ts": { class: "module-local", why: "one module's imports (workflow-model.ts)" },
  "packages/daemon/test/a3-createapp-handle-siblings.test.ts": { class: "module-local", why: "one file's throw sites (src/server.ts)" },
  "packages/daemon/test/a3-snapshot-consumers.test.ts": { class: "module-local", why: "the named call sites of one function, pinned by list" },
  "packages/daemon/test/damaged-saved-rows-readers.test.ts": { class: "module-local", why: "the named readers of damaged saved rows, pinned by list" },
  "packages/daemon/test/fresh-seat-advice.test.ts": { class: "module-local", why: "one module's messages (restore-orchestrator)" },
  "packages/daemon/test/queue-ports.test.ts": { class: "module-local", why: "two named reader files and their adapters" },
  "packages/daemon/test/read-only-post-routes.test.ts": { class: "module-local", why: "the route table's own two lists" },
  "packages/daemon/test/rig-expansion-route.test.ts": { class: "module-local", why: "one constant's entries (MEMBER_KEYS)" },
  "packages/daemon/test/runner-pane-guard.test.ts": { class: "module-local", why: "the runners' own table" },
  "packages/daemon/test/runtime-seat-decisions.test.ts": { class: "module-local", why: "one row of a decision table (row 15)" },
  "packages/daemon/test/saved-startup-contexts.test.ts": { class: "module-local", why: "two named ports and the routes that read them" },
  "packages/daemon/test/seat-history-reads.test.ts": { class: "module-local", why: "a fixture's session rows" },
};

// Built from parts so this file's own text does not declare a census it is not.
const DECLARES_CENSUS = new RegExp(
  ["(?:describe|it)\\(\\s*[\"'`]" + "census\\b", "//\\s*" + "Census\\b", "\\(" + "instrument:"].join("|"),
  "i",
);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.name === "node_modules" ? [] : entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith(".test.ts") ? [join(dir, entry.name)] : []);
}

describe("census: every self-declared census is in the census set or classified with its reason (workspaces-d0dsu)", () => {
  const roots = [join(repoRoot, "test"), ...readdirSync(join(repoRoot, "packages")).map((p) => join(repoRoot, "packages", p, "test"))]
    .filter((d) => existsSync(d) && statSync(d).isDirectory());
  const population = roots.flatMap(walk).map((f) => relative(repoRoot, f).split("\\").join("/")).sort();
  const self = relative(repoRoot, fileURLToPath(import.meta.url)).split("\\").join("/");
  const declared = population.filter((f) => f !== self && DECLARES_CENSUS.test(readFileSync(join(repoRoot, f), "utf8")));
  const inTheSet = (f: string): boolean => f.startsWith("packages/daemon/test/") && isCensusSetMember(basename(f));

  it("positive control: the scan saw every test tree and found the censuses the set already holds", () => {
    expect(population.length).toBeGreaterThan(3000);
    expect(declared.length).toBeGreaterThan(30);
    expect(declared).toContain("packages/daemon/test/hc-test-isolation-census.test.ts");
    expect(declared.filter(inTheSet).length).toBeGreaterThan(20);
  });

  it("every self-declared census outside the set is classified, and every classified one still declares a census", () => {
    const outside = declared.filter((f) => !inTheSet(f));
    expect(outside, `self-declared censuses outside the set: ${String(outside.length)} of ${String(declared.length)} (population ${String(population.length)})`)
      .toEqual(Object.keys(OUTSIDE_THE_SET).sort());
  });

  it("no daemon census that scans a tree is left outside the set", () => {
    const daemonTreeWide = Object.entries(OUTSIDE_THE_SET)
      .filter(([file, entry]) => file.startsWith("packages/daemon/") && entry.class !== "module-local")
      .map(([file]) => file);
    expect(daemonTreeWide).toEqual([]);
  });

  it("the three tree-wide daemon censuses that sat outside the set are in it now", () => {
    for (const file of ["hc-test-isolation-census.test.ts", "hc-private-core-start-budget-census.test.ts", "test-port-claims-census.test.ts"]) {
      expect(isCensusSetMember(file), file).toBe(true);
      expect(population).toContain(`packages/daemon/test/${file}`);
    }
  });
});

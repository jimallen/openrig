// workspaces-pocg.16 (verify-sec's U5 nit): src/routes is the driving side (HTTP). Nothing the domain or an adapter is built from may import it: the domain would
// depend on a transport, and a persistence adapter would depend on the request layer. The hexagonal census (fork-hexagonal-boundary) modelled only adapters,
// src/db and infrastructure modules, so domain/project-classifier.ts importing a type from routes/require-sender-identity.ts passed it. The rule is in
// helpers/fork-hexagonal-boundary.ts (classifyEdge for the domain, scanAdapterRouteImports for the adapters); no baseline: there is nothing to record.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IDENTITY_PROVENANCES, isIdentityProvenance } from "../src/domain/identity-provenance.js";
import { classifyEdge, scanAdapterRouteImports, scanDomain, violationKey } from "./helpers/fork-hexagonal-boundary.js";

const probe = (files: Record<string, string>, run: (root: string) => void): void => {
  const root = mkdtempSync(path.join(tmpdir(), "pocg16-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    }
    run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
};

describe("no domain or adapter file imports src/routes (workspaces-pocg.16)", () => {
  it("the domain: the scan saw the whole tree, and none of its violations is a route import", () => {
    const scan = scanDomain();
    expect(scan.files.length).toBeGreaterThan(500);
    expect(scan.files).toContain("src/domain/project-classifier.ts");
    expect(scan.violations.filter((v) => v.rule === "domain-imports-routes").map(violationKey)).toEqual([]);
  });

  it("the adapters: the scan saw the folder, and none of its files imports a route", () => {
    const scan = scanAdapterRouteImports();
    expect(scan.files.length).toBeGreaterThan(10);
    expect(scan.files).toContain("src/adapters/tmux.ts");
    expect(scan.violations.map(violationKey)).toEqual([]);
  });

  it.each([
    ["../routes/require-sender-identity.js"],
    ["../routes/index.js"],
    ["../routes"],
    ["../../src/routes/x.js"],
  ])("a domain import of %s is a domain-imports-routes violation", (specifier) => {
    expect(classifyEdge("src/domain/x.ts", specifier)).toMatchObject({ rule: "domain-imports-routes" });
  });

  it.each([["../routes-shared/x.js"], ["../domain/y.js"], ["./routes.js"], ["hono"]])("a domain import of %s is not one (a prefix is not the folder)", (specifier) => {
    expect(classifyEdge("src/domain/x.ts", specifier)?.rule).not.toBe("domain-imports-routes");
  });

  it("a domain file importing a route, as a type, a value, an export-from and a dynamic import, is found on every form", () => {
    probe({
      "src/domain/probe.ts": [
        'import type { A } from "../routes/a.js";',
        'import { b } from "../routes/b.js";',
        'export { c } from "../routes/c.js";',
        'export const d = () => import("../routes/d.js");',
      ].join("\n"),
    }, (root) => {
      const found = scanDomain(root).violations.filter((v) => v.rule === "domain-imports-routes").map(violationKey).sort();
      expect(found).toEqual([
        "src/domain/probe.ts src/routes/a.js type", "src/domain/probe.ts src/routes/b.js value",
        "src/domain/probe.ts src/routes/c.js value", "src/domain/probe.ts src/routes/d.js value",
      ].sort());
    });
  });

  it("an adapter file importing a route is found, as a type or a value; its other imports are not", () => {
    probe({
      "src/adapters/a.ts": 'import type { X } from "../routes/require-sender-identity.js";\nimport { y } from "../domain/y.js";\nimport z from "better-sqlite3";\n',
      "src/adapters/nested/b.ts": 'import { w } from "../../routes/w.js";\n',
      "src/adapters/c.ts": 'import { v } from "../routes-shared/v.js";\n',
    }, (root) => {
      const scan = scanAdapterRouteImports(root);
      expect(scan.files).toEqual(["src/adapters/a.ts", "src/adapters/c.ts", "src/adapters/nested/b.ts"]);
      expect(scan.violations.map(violationKey)).toEqual(["src/adapters/a.ts src/routes/require-sender-identity.js type", "src/adapters/nested/b.ts src/routes/w.js value"]);
    });
  });

  it("IdentityProvenance is the domain's: exactly the four spellings the queue, the stream and the classifier record, and the guard accepts those and nothing else", () => {
    expect([...IDENTITY_PROVENANCES]).toEqual(["transport:v1", "relay:v1", "claimed:v1", "origin-unknown:v1"]);
    for (const value of IDENTITY_PROVENANCES) expect(isIdentityProvenance(value)).toBe(true);
    for (const value of ["transport", "relay:v2", "", "CLAIMED:V1", null, undefined, 1, {}]) expect(isIdentityProvenance(value)).toBe(false);
  });
});

// workspaces-pocg.16 (verify-sec's U5 nit): src/routes is the driving side (HTTP). Nothing the domain or an adapter is built from may import it: the domain would
// depend on a transport, and a persistence adapter would depend on the request layer. The hexagonal census (fork-hexagonal-boundary) modelled only adapters,
// src/db and infrastructure modules, so domain/project-classifier.ts importing a type from routes/require-sender-identity.ts passed it. The rule is in
// helpers/fork-hexagonal-boundary.ts (classifyEdge for the domain, scanAdapterRouteImports for the adapters); no baseline: there is nothing to record.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IDENTITY_PROVENANCES, isIdentityProvenance } from "../src/domain/identity-provenance.js";
import { ALLOWED_UNRESOLVED_ADAPTER_IMPORTS, classifyEdge, scanAdapterRouteImports, scanDomain, unprovenAdapterImports, violationKey } from "./helpers/fork-hexagonal-boundary.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 6.2 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(6_200) });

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

  // verify-qa F1 (workspaces-pocg.16): a computed import(specifier) or require(specifier) could name a route, and the scan used to drop it. It is a violation now unless proved otherwise.
  it("the adapters: no import is unreadable to the scan (a computed one could name a route), and no case is allowed", () => {
    const scan = scanAdapterRouteImports();
    expect(ALLOWED_UNRESOLVED_ADAPTER_IMPORTS).toEqual([]);
    expect(unprovenAdapterImports(scan).map((u) => `${u.file}:${String(u.line)} ${u.form}`)).toEqual([]);
  });

  it("an adapter's computed import(specifier), require(specifier) and import of a template with a substitution are each refused (the route cannot be ruled out)", () => {
    probe({
      "src/adapters/dyn.ts": 'export const load = (specifier: string) => import(specifier);\n',
      "src/adapters/req.ts": 'declare const require: (id: string) => unknown;\nexport const load = (specifier: string) => require(specifier);\n',
      "src/adapters/tpl.ts": 'export const load = (name: string) => import(`../routes/${name}.js`);\n',
    }, (root) => {
      const scan = scanAdapterRouteImports(root);
      expect(scan.violations).toEqual([]);   // nothing static names a route; the census must still not pass them
      expect(unprovenAdapterImports(scan).map((u) => `${u.file} ${u.form}`)).toEqual([
        "src/adapters/dyn.ts dynamic-import", "src/adapters/req.ts require", "src/adapters/tpl.ts dynamic-import",
      ]);
    });
  });

  it("control: a LITERAL dynamic import or require (a route, or not) is read statically: a route is a violation, anything else is neither unresolved nor a violation", () => {
    probe({
      "src/adapters/lit.ts": 'declare const require: (id: string) => unknown;\nexport const a = () => import("../domain/y.js");\nexport const b = require("node:fs");\nexport const c = () => import("../routes/x.js");\n',
    }, (root) => {
      const scan = scanAdapterRouteImports(root);
      expect(unprovenAdapterImports(scan)).toEqual([]);
      expect(scan.violations.map(violationKey)).toEqual(["src/adapters/lit.ts src/routes/x.js value"]);
    });
  });

  it("the domain already fails closed on a computed import: it shows in the scan's unresolved list, which its census pins exactly", () => {
    probe({ "src/domain/dyn.ts": 'export const load = (specifier: string) => import(specifier);\n' }, (root) => {
      expect(scanDomain(root).unresolved.map((u) => `${u.file} ${u.form}`)).toEqual(["src/domain/dyn.ts dynamic-import"]);
    });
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

  it("IdentityProvenance is the domain's: exactly the five spellings the queue, the stream and the classifier record, and the guard accepts those and nothing else", () => {
    expect([...IDENTITY_PROVENANCES]).toEqual(["transport:v1", "relay:v1", "claimed:v1", "origin-unknown:v1", "seat-credential:v1"]);
    for (const value of IDENTITY_PROVENANCES) expect(isIdentityProvenance(value)).toBe(true);
    for (const value of ["transport", "relay:v2", "", "CLAIMED:V1", null, undefined, 1, {}]) expect(isIdentityProvenance(value)).toBe(false);
  });
});

// workspaces-q0ygw.1.1: `@openrig/daemon/edg` is a narrow *-surface entry. Pins the package export, the names it carries, and what it
// imports (the EDG context's own contract only).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/edg-surface.js";
import * as ports from "../src/domain/edg/ports.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/edg surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./edg"]).toEqual({ types: "./dist/edg-surface.d.ts", import: "./dist/edg-surface.js" });
  });

  it("carries exactly the core's values, the context's own", () => {
    expect(Object.keys(surface).sort()).toEqual([
      "EDG_LIMITS", "EDG_SPEC_VERSION", "GRAPH_ID_PATTERN", "STEP_ID_PATTERN", "canonicalHash", "canonicalJson", "evaluateGuard", "lastBytes", "validateGraph",
    ]);
    expect(surface.validateGraph).toBe(ports.validateGraph);
    expect(surface.evaluateGuard).toBe(ports.evaluateGuard);
  });

  it("imports only the EDG context's contract", () => {
    const imports = [...readFileSync(new URL("../src/edg-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/edg/ports.js"]);
  });

  it("the EDG domain imports no I/O: only its own modules, the domain's time values, and node:crypto", () => {
    for (const file of ["edg-types.ts", "edg-hash.ts", "edg-validator.ts", "edg-guards.ts", "ports.ts"]) {
      const text = readFileSync(new URL(`../src/domain/edg/${file}`, import.meta.url), "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1] ?? "");
      for (const target of imports) expect(["node:crypto", "../time-values.js"].includes(target) || target.startsWith("./edg-"), `${file} imports ${target}`).toBe(true);
    }
  });
});

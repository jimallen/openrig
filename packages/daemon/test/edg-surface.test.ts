// workspaces-q0ygw.1.1: `@openrig/daemon/edg` is a narrow *-surface entry. Pins the package export, the names it carries, and what it
// imports (the EDG context's own contract only).
import { readFileSync, readdirSync } from "node:fs";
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
      "EDG_LIMITS", "EDG_SPEC_VERSION", "EdgRunner", "GRAPH_ID_PATTERN", "STEP_ID_PATTERN", "canonicalHash", "canonicalJson", "certificateFor", "decideNext",
      "evaluateGuard", "lastBytes", "receiptPacket", "resumeStepOf", "runFromDocument", "runToDocument", "validateGraph",
    ]);
    expect(surface.EdgRunner).toBe(ports.EdgRunner);
    expect(surface.validateGraph).toBe(ports.validateGraph);
    expect(surface.evaluateGuard).toBe(ports.evaluateGuard);
  });

  it("imports only the EDG context's contract", () => {
    const imports = [...readFileSync(new URL("../src/edg-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/edg/ports.js"]);
  });

  it("the EDG domain imports no I/O: only its own modules, the domain's time values, and node:crypto (every file in the folder)", () => {
    const files = readdirSync(new URL("../src/domain/edg/", import.meta.url)).filter((f) => f.endsWith(".ts")).sort();
    expect(files).toEqual(["edg-certificate.ts", "edg-guards.ts", "edg-hash.ts", "edg-receipt-cap.ts", "edg-run.ts", "edg-runner.ts", "edg-scheduler.ts",
      "edg-types.ts", "edg-validator.ts", "ports.ts"]);
    for (const file of files) {
      const text = readFileSync(new URL(`../src/domain/edg/${file}`, import.meta.url), "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1] ?? "");
      for (const target of imports) expect(["node:crypto", "../time-values.js", "./ports.js"].includes(target) || target.startsWith("./edg-"), `${file} imports ${target}`).toBe(true);
    }
  });
});

// workspaces-omdx: `@openrig/daemon/healthz-answer` is a narrow pure *-surface entry. Pins the package export,
// exact exported names, no SQLite / better-sqlite3, and identity with the domain rule and body adapter.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/healthz-answer-surface.js";
import { healthzAnswerOf, MAX_HEALTH_BODY_BYTES } from "../src/domain/crash/crash-cart-probes.js";
import { boundedHealthBody } from "../src/adapters/healthz-response-body.js";

const readText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("@openrig/daemon/healthz-answer surface", () => {
  it("points the package export at the narrow surface file", () => {
    const pkg: unknown = JSON.parse(readText("../package.json"));
    expect(pkg).toMatchObject({
      exports: {
        "./healthz-answer": {
          types: "./dist/healthz-answer-surface.d.ts",
          import: "./dist/healthz-answer-surface.js",
        },
      },
    });
  });

  it("exports exactly the pure healthz answer rule and bounded reader", () => {
    expect(Object.keys(surface).sort()).toEqual([
      "MAX_HEALTH_BODY_BYTES",
      "boundedHealthBody",
      "healthzAnswerOf",
    ]);
    expect(surface.healthzAnswerOf).toBe(healthzAnswerOf);
    expect(surface.boundedHealthBody).toBe(boundedHealthBody);
    expect(surface.MAX_HEALTH_BODY_BYTES).toBe(MAX_HEALTH_BODY_BYTES);
  });

  it("imports only the health rule and body reader without reaching SQLite", () => {
    const src = readText("../src/healthz-answer-surface.ts");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual([
      "./domain/crash/crash-cart-probes.js",
      "./adapters/healthz-response-body.js",
      "./domain/crash/crash-cart-detect.js",
    ]);
    expect(src).not.toMatch(/better-sqlite3/);
  });
});

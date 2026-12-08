// workspaces-p4o6: `@openrig/daemon/seat-credential-destination` and `@openrig/daemon/loopback-address` replace the retired
// `@openrig/daemon/terminal-token-destination` surface and `domain/terminal-token-policy.ts`. Pins the package exports,
// the exact re-exported symbols, their pure domain imports, and that no dangling terminal-token surface remains.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isLoopbackAddress } from "../src/domain/network/loopback-address.js";
import { seatCredentialMaySendTo } from "../src/domain/seat-identity/seat-credential-destination.js";
import * as loopbackSurface from "../src/loopback-address-surface.js";
import * as destinationSurface from "../src/seat-credential-destination-surface.js";

function readExports(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("exports" in parsed)) {
    throw new Error("packages/daemon/package.json is missing exports");
  }
  const exportsField = parsed.exports;
  if (typeof exportsField !== "object" || exportsField === null || Array.isArray(exportsField)) {
    throw new Error("packages/daemon/package.json exports is not a record");
  }
  return Object.fromEntries(Object.entries(exportsField));
}

describe("workspaces-p4o6: seat-credential-destination and loopback-address surfaces", () => {
  it("exports ./seat-credential-destination and ./loopback-address and removes ./terminal-token-destination", () => {
    const exportsMap = readExports();
    expect(exportsMap["./seat-credential-destination"]).toEqual({
      types: "./dist/seat-credential-destination-surface.d.ts",
      import: "./dist/seat-credential-destination-surface.js",
    });
    expect(exportsMap["./loopback-address"]).toEqual({
      types: "./dist/loopback-address-surface.d.ts",
      import: "./dist/loopback-address-surface.js",
    });
    expect("./terminal-token-destination" in exportsMap).toBe(false);
    expect(existsSync(new URL("../src/terminal-token-destination-surface.ts", import.meta.url))).toBe(false);
    expect(existsSync(new URL("../src/domain/terminal-token-policy.ts", import.meta.url))).toBe(false);
  });

  it("every declared surface target exists as a TypeScript source file (no dangling export path)", () => {
    const exportsMap = readExports();
    for (const [subpath, target] of Object.entries(exportsMap)) {
      if (typeof target !== "object" || target === null || !("import" in target) || typeof target.import !== "string") continue;
      const srcPath = target.import.replace(/^\.\/dist\//, "../src/").replace(/\.js$/, ".ts");
      expect(existsSync(new URL(srcPath, import.meta.url)), `${subpath} -> ${srcPath}`).toBe(true);
    }
  });

  it("carries the exact domain functions and imports pure domain modules only", () => {
    expect(Object.keys(destinationSurface).sort()).toEqual(["seatCredentialMaySendTo"]);
    expect(destinationSurface.seatCredentialMaySendTo).toBe(seatCredentialMaySendTo);

    expect(Object.keys(loopbackSurface).sort()).toEqual(["isLoopbackAddress"]);
    expect(loopbackSurface.isLoopbackAddress).toBe(isLoopbackAddress);

    const destImports = [
      ...readFileSync(new URL("../src/seat-credential-destination-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g),
    ].map((m) => m[1]);
    expect(destImports).toEqual(["./domain/seat-identity/seat-credential-destination.js"]);

    const loopbackImports = [
      ...readFileSync(new URL("../src/loopback-address-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g),
    ].map((m) => m[1]);
    expect(loopbackImports).toEqual(["./domain/network/loopback-address.js"]);
  });
});

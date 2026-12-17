// workspaces-un1t: `@openrig/daemon/settings-validation` is a narrow *-surface entry. Pins the package export, the names it carries, what it imports, and that each name is
// the settings store's own function (the CLI's `rig config` reads defaults and validation through it).
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as surface from "../src/settings-validation-surface.js";
import { coerceAndValidate, deriveLegacyWorkspaceDefault, getDefaultValue, validateTypedFileValue, SETTINGS_VALID_KEYS } from "../src/domain/user-settings/settings-store.js";
import { must } from "./helpers/must.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/settings-validation surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./settings-validation"]).toEqual({ types: "./dist/settings-validation-surface.d.ts", import: "./dist/settings-validation-surface.js" });
  });

  it("carries exactly the default, the legacy default, the coerce-and-validate and the file-value check, the store's own functions", () => {
    expect(Object.keys(surface).sort()).toEqual(["WORKSPACE_DERIVED_SETTING_KEYS", "coerceAndValidateSetting", "deriveLegacyWorkspaceDefault", "settingsDefaultValue", "validateTypedSettingFileValue"]);
    expect(surface.deriveLegacyWorkspaceDefault).toBe(deriveLegacyWorkspaceDefault);
    expect(surface.settingsDefaultValue).toBe(getDefaultValue);
    expect(surface.coerceAndValidateSetting).toBe(coerceAndValidate);
    expect(surface.validateTypedSettingFileValue).toBe(validateTypedFileValue);
  });

  it("imports only the settings store module", () => {
    const imports = [...readFileSync(new URL("../src/settings-validation-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/user-settings/settings-store.js"]);
  });

  it("the defaults are total over the key list: every key resolves to a string, number or boolean (none undefined)", () => {
    expect(SETTINGS_VALID_KEYS.length).toBeGreaterThan(80);
    for (const key of SETTINGS_VALID_KEYS) expect(["string", "number", "boolean"], key).toContain(typeof surface.settingsDefaultValue(key, "/ws", "/home"));
    expect(surface.settingsDefaultValue("workflow.exception_routing", "/ws", "/home")).toBe("");
    expect(surface.settingsDefaultValue("daemon.port", "/ws", "/home")).toBe(7433);
  });

  it("a key's validation is the daemon's: a bad value is refused with the daemon's message, a good one coerced", () => {
    expect(() => surface.coerceAndValidateSetting("retention.usage_samples_days", "0", "/ws")).toThrow(/usage_samples_days/);
    expect(() => surface.coerceAndValidateSetting("retention.usage_samples_days", "7", "/ws")).toThrow(/usage_samples_days/);
    expect(surface.coerceAndValidateSetting("retention.usage_samples_days", "30", "/ws")).toBe(30);
    expect(() => { surface.validateTypedSettingFileValue("retention.usage_samples_days", 1.5); }).toThrow(/usage_samples_days/);
  });

  it("transitive value-import graph never eagerly loads better-sqlite3 before CLI checkNodeRuntime (workspaces-vxhz)", () => {
    const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    const entry = resolve(srcDir, "settings-validation-surface.ts");
    const visited: Set<string> = new Set();
    const sqliteHits: string[] = [];
    const queue: string[] = [entry];

    while (queue.length > 0) {
      const file = must(queue.pop());
      if (visited.has(file)) continue;
      visited.add(file);
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      for (const stmt of sf.statements) {
        let spec: string | null = null;
        if (ts.isImportDeclaration(stmt) && !(stmt.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword)) {
          const named = stmt.importClause?.namedBindings;
          const allTypesOnly =
            !stmt.importClause?.name &&
            named &&
            ts.isNamedImports(named) &&
            named.elements.length > 0 &&
            named.elements.every((e) => e.isTypeOnly);
          if (!allTypesOnly && ts.isStringLiteral(stmt.moduleSpecifier)) spec = stmt.moduleSpecifier.text;
        } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const named = stmt.exportClause;
          const allTypesOnly =
            named &&
            ts.isNamedExports(named) &&
            named.elements.length > 0 &&
            named.elements.every((e) => e.isTypeOnly);
          if (!allTypesOnly) spec = stmt.moduleSpecifier.text;
        }
        if (!spec) continue;
        if (spec === "better-sqlite3" || spec.startsWith("better-sqlite3/")) {
          sqliteHits.push(`${file} -> ${spec}`);
          continue;
        }
        if (!spec.startsWith(".")) continue;
        const target = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
        if (existsSync(target)) queue.push(target);
      }
    }

    // Positive control: walk actually reached settings-store and retention-constants.
    expect(visited.has(resolve(srcDir, "domain/user-settings/settings-store.ts"))).toBe(true);
    expect(visited.has(resolve(srcDir, "domain/retention/retention-constants.ts"))).toBe(true);
    expect(sqliteHits).toEqual([]);
  });
});

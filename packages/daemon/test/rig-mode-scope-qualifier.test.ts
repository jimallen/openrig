import { describe, expect, it } from "vitest";
import { decideScopeQualifier } from "../src/domain/rig-mode/ports.js";
import { OPERATOR_CONTEXT_SCOPES } from "../src/domain/rig-mode/rig-mode-types.js";

describe("rig-mode scope and qualifier decision", () => {
  it("rejects an invalid scope before considering its qualifier", () => {
    expect(decideScopeQualifier("banana", undefined)).toEqual({ ok: false, code: "scope_invalid" });
    expect(decideScopeQualifier("banana", "value")).toEqual({ ok: false, code: "scope_invalid" });
  });
  it("accepts global host only without a nonempty qualifier", () => {
    expect(decideScopeQualifier("global_host", undefined)).toEqual({ ok: true, scope: "global_host", qualifier: null });
    expect(decideScopeQualifier("global_host", "")).toEqual({ ok: true, scope: "global_host", qualifier: null });
    expect(decideScopeQualifier("global_host", "x")).toEqual({ ok: false, code: "qualifier_forbidden" });
  });
  it("requires a nonempty qualifier for every other scope", () => {
    for (const scope of OPERATOR_CONTEXT_SCOPES.filter((value) => value !== "global_host")) {
      expect(decideScopeQualifier(scope, undefined)).toEqual({ ok: false, code: "qualifier_required", scope });
      expect(decideScopeQualifier(scope, "")).toEqual({ ok: false, code: "qualifier_required", scope });
      expect(decideScopeQualifier(scope, "x")).toEqual({ ok: true, scope, qualifier: "x" });
    }
  });
});

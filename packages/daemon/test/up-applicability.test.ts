import { describe, expect, it } from "vitest";
import { hasDeclaredConfiguration, upApplicability } from "../src/domain/up-applicability.js";
import type { DeclaredConfigurationChoice } from "../src/domain/declared-configuration.js";

const defaults = { hasConfiguration: false, hasStartupFrom: false, hasHost: false, plan: false };

describe("rig up option applicability", () => {
  it.each<[DeclaredConfigurationChoice | undefined, boolean]>([
    [undefined, false], [{}, false], [{ seats: [] }, false],
    [{ preset: "custom" }, true], [{ runtime: "codex" }, true], [{ seats: ["dev.impl=codex"] }, true],
  ])("recognizes effective configuration %j", (choice, expected) => {
    expect(hasDeclaredConfiguration(choice)).toBe(expected);
  });
  it.each([
    ["existing rig configuration", { sourceKind: "rig_name", hasConfiguration: true }, "configuration_existing"],
    ["new rig startup source", { sourceKind: "rig_spec", hasStartupFrom: true }, "startup_from_new"],
    ["topology host", { sourceKind: "topology", hasHost: true }, "host_topology"],
    ["topology plan", { sourceKind: "topology", plan: true }, "plan_topology"],
    ["bundle configuration", { sourceKind: "rig_bundle", hasConfiguration: true }, "configuration_bundle"],
    ["startup source takes precedence over topology host", { sourceKind: "topology", hasStartupFrom: true, hasHost: true }, "startup_from_new"],
    ["host takes precedence over topology plan", { sourceKind: "topology", hasHost: true, plan: true }, "host_topology"],
    ["startup source takes precedence over bundle configuration", { sourceKind: "rig_bundle", hasStartupFrom: true, hasConfiguration: true }, "startup_from_new"],
    ["configuration on spec", { sourceKind: "rig_spec", hasConfiguration: true }, null],
    ["startup source on existing rig", { sourceKind: "rig_name", hasStartupFrom: true }, null],
    ["topology without host or plan", { sourceKind: "topology" }, null],
    ["bundle without configuration", { sourceKind: "rig_bundle" }, null],
  ] as const)("%s", (_label, input, expected) => {
    expect(upApplicability({ ...defaults, ...input })).toBe(expected);
  });
});

// The bundle create decision, in the domain (workspaces-43k2.50.9, F320): which request may become a bundle, which spec format it is
// built as, and every refusal with its precedence. Pure: no file, no DB, no HTTP. The live topology is an in-memory fake of the
// existing LiveRigTopology port. The route's words and statuses are pinned in bundle-create-refusal-parity.test.ts.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import type { LiveRigTopology } from "../src/domain/bundle/bundle-export-conformance.js";
import {
  decideBundleCreateRequest, decideBundleCreateSpec, decideLegacyBundleContents, decidePodBundleConfiguration,
  validateBundleManifestBySchema,
} from "../src/domain/bundle/bundle-create-decision.js";
import type { BundleCreateRefusal, BundleCreateSpecDecision } from "../src/domain/bundle/ports.js";

const GOOD_SOURCE = {
  repository: "https://github.com/acme/rigs", folder: ".", requestedRef: "main", resolvedCommit: "a".repeat(40),
  canonicalUrl: `https://github.com/acme/rigs/tree/${"a".repeat(40)}`,
};
const REQUIRED = { specPath: "/r/rig.yaml", bundleName: "b", bundleVersion: "1", outputPath: "/r/b.rigbundle" };

const podSpec = (name: string, members: string[]) => ({
  version: "0.2", name,
  pods: [{ id: "dev", label: "dev", members: members.map((id) => ({ id, agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." })), edges: [] }],
  edges: [],
});
const legacySpec = (name: string, nodes: { id: string; package_refs?: string[] }[]) => ({
  schema_version: 1, name, version: "1.0", nodes: nodes.map((n) => ({ runtime: "claude-code", ...n })),
});
const live = (ids: string[] | null): LiveRigTopology => ({ liveLogicalIds: () => ids });
const failingLive: LiveRigTopology = { liveLogicalIds: () => { throw new Error("db read failed"); } };

// The bundle context publishes the decision's types on ports.ts; its runtime names stay off it (load-cycle rule in ports.ts).
const refusalKinds: readonly BundleCreateRefusal["kind"][] = ["source-identity-invalid", "required-fields-missing", "spec-invalid",
  "spec-drifts-from-live", "legacy-cannot-carry-context-pack", "legacy-cannot-carry-project", "packages-uncovered", "configuration-mismatch"];
const specDecisionKinds: readonly BundleCreateSpecDecision["kind"][] = ["pod-aware", "legacy", "refuse"];

describe("decideBundleCreateRequest", () => {
  it("names eight refusals and three spec outcomes", () => {
    expect(new Set(refusalKinds).size).toBe(8);
    expect(new Set(specDecisionKinds).size).toBe(3);
  });
  it("admits a request with every required field and no source", () => {
    expect(decideBundleCreateRequest({ ...REQUIRED, rawSource: undefined })).toEqual({ kind: "admit" });
  });
  it("admits a well-formed GitHub source", () => {
    expect(decideBundleCreateRequest({ ...REQUIRED, rawSource: GOOD_SOURCE })).toEqual({ kind: "admit" });
  });
  it("refuses a supplied but malformed source before checking required fields", () => {
    expect(decideBundleCreateRequest({ ...REQUIRED, specPath: "", rawSource: { ...GOOD_SOURCE, canonicalUrl: "x" } }))
      .toEqual({ kind: "refuse", refusal: { kind: "source-identity-invalid" } });
  });
  it("treats an explicit null source as supplied and malformed", () => {
    expect(decideBundleCreateRequest({ ...REQUIRED, rawSource: null })).toEqual({ kind: "refuse", refusal: { kind: "source-identity-invalid" } });
  });
  for (const field of ["specPath", "bundleName", "bundleVersion", "outputPath"] as const) {
    it(`refuses when ${field} is empty`, () => {
      expect(decideBundleCreateRequest({ ...REQUIRED, [field]: "", rawSource: undefined }))
        .toEqual({ kind: "refuse", refusal: { kind: "required-fields-missing" } });
    });
  }
});

describe("decideBundleCreateSpec", () => {
  it("selects pod-aware for a spec with a pods array and proceeds when nothing is on record", () => {
    const d = decideBundleCreateSpec(podSpec("r", ["a"]), live(null), false);
    expect(d).toEqual({ kind: "pod-aware", export: { kind: "proceed" }, drift: null });
  });
  it("selects legacy for a spec without pods and carries the normalized spec", () => {
    const d = decideBundleCreateSpec(legacySpec("r", [{ id: "a" }]), undefined, false);
    expect(d.kind).toBe("legacy");
    if (d.kind !== "legacy") throw new Error("unreachable");
    expect(d.spec.nodes.map((n) => n.id)).toEqual(["a"]);
    expect(d.export).toEqual({ kind: "proceed" });
  });
  it("refuses an invalid pod-aware spec with the schema's errors, without reading the live topology", () => {
    const d = decideBundleCreateSpec({ version: "0.2", name: "r", pods: [{ id: "dev", members: [] }] }, failingLive, false);
    expect(d.kind).toBe("refuse");
    if (d.kind !== "refuse") throw new Error("unreachable");
    expect(d.refusal.kind).toBe("spec-invalid");
    if (d.refusal.kind !== "spec-invalid") throw new Error("unreachable");
    expect(d.refusal.format).toBe("pod-aware");
    expect(d.refusal.errors.length).toBeGreaterThan(0);
  });
  it("refuses an invalid legacy spec with the schema's errors, without reading the live topology", () => {
    const d = decideBundleCreateSpec({ schema_version: 1, name: "r", version: "1.0", nodes: 7 }, failingLive, false);
    expect(d.kind).toBe("refuse");
    if (d.kind !== "refuse" || d.refusal.kind !== "spec-invalid") throw new Error("unreachable");
    expect(d.refusal.format).toBe("legacy");
  });
  it("refuses a pod-aware spec that drifts from the live rig unless drift is allowed", () => {
    const refused = decideBundleCreateSpec(podSpec("r", ["a"]), live(["dev.a", "dev.b"]), false);
    expect(refused.kind).toBe("refuse");
    if (refused.kind !== "refuse" || refused.refusal.kind !== "spec-drifts-from-live") throw new Error("unreachable");
    expect(refused.refusal.drift.conforms).toBe(false);
    const allowed = decideBundleCreateSpec(podSpec("r", ["a"]), live(["dev.a", "dev.b"]), true);
    expect(allowed.kind).toBe("pod-aware");
    if (allowed.kind !== "pod-aware") throw new Error("unreachable");
    expect(allowed.export.kind).toBe("proceed-stamped");
    expect(allowed.drift?.conforms).toBe(false);
  });
  it("refuses a legacy spec that drifts from the live rig", () => {
    const d = decideBundleCreateSpec(legacySpec("r", [{ id: "a" }]), live(["a", "b"]), false);
    expect(d.kind === "refuse" && d.refusal.kind).toBe("spec-drifts-from-live");
  });
  it("reports a conforming comparison as proceed, carrying the comparison", () => {
    const d = decideBundleCreateSpec(podSpec("r", ["a"]), live(["dev.a"]), false);
    expect(d.kind).toBe("pod-aware");
    if (d.kind !== "pod-aware") throw new Error("unreachable");
    expect(d.export).toEqual({ kind: "proceed" });
    expect(d.drift?.conforms).toBe(true);
  });
  it("lets a failed live read propagate: enforcement fails closed", () => {
    expect(() => decideBundleCreateSpec(podSpec("r", ["a"]), failingLive, true)).toThrow("db read failed");
  });
});

describe("decideLegacyBundleContents", () => {
  const legacy = () => {
    const d = decideBundleCreateSpec(legacySpec("r", [{ id: "a", package_refs: ["local:p1"] }, { id: "b", package_refs: ["local:p2", "local:p1"] }]), undefined, false);
    if (d.kind !== "legacy") throw new Error("fixture must be legacy");
    return d.spec;
  };
  it("refuses --context-pack first, then --project-dir, then uncovered package_refs", () => {
    expect(decideLegacyBundleContents(legacy(), { contextPackCount: 1, projectDir: "/p", includePackages: [] }))
      .toEqual({ kind: "refuse", refusal: { kind: "legacy-cannot-carry-context-pack" } });
    expect(decideLegacyBundleContents(legacy(), { contextPackCount: 0, projectDir: "/p", includePackages: [] }))
      .toEqual({ kind: "refuse", refusal: { kind: "legacy-cannot-carry-project" } });
    expect(decideLegacyBundleContents(legacy(), { contextPackCount: 0, projectDir: undefined, includePackages: ["local:p2"] }))
      .toEqual({ kind: "refuse", refusal: { kind: "packages-uncovered", missing: ["local:p1"] } });
  });
  it("bundles every distinct ref in first-seen order when no list is given", () => {
    expect(decideLegacyBundleContents(legacy(), { contextPackCount: 0, projectDir: undefined, includePackages: undefined }))
      .toEqual({ kind: "proceed", refsToBundle: ["local:p1", "local:p2"] });
  });
  it("bundles exactly the given list when it covers every ref, extras included", () => {
    expect(decideLegacyBundleContents(legacy(), { contextPackCount: 0, projectDir: undefined, includePackages: ["local:p2", "local:p1", "local:extra"] }))
      .toEqual({ kind: "proceed", refsToBundle: ["local:p2", "local:p1", "local:extra"] });
  });
});

describe("decidePodBundleConfiguration", () => {
  const spec = podSpec("r", ["a", "b"]);
  it("records the packaged spec's configuration id when none was requested", () => {
    const d = decidePodBundleConfiguration(spec, undefined);
    expect(d.kind).toBe("record");
    if (d.kind !== "record") throw new Error("unreachable");
    expect(d.configuration.id).toMatch(/\S/);
    expect(d.configuration).not.toHaveProperty("preset");
  });
  it("keeps the requested preset when the requested id matches", () => {
    const first = decidePodBundleConfiguration(spec, undefined);
    if (first.kind !== "record") throw new Error("unreachable");
    expect(decidePodBundleConfiguration(spec, { id: first.configuration.id, preset: "p" }))
      .toEqual({ kind: "record", configuration: { id: first.configuration.id, preset: "p" } });
  });
  it("refuses a requested id that is not the packaged spec's", () => {
    expect(decidePodBundleConfiguration(spec, { id: "cfg-other" })).toEqual({ kind: "refuse", refusal: { kind: "configuration-mismatch" } });
  });
});

describe("validateBundleManifestBySchema", () => {
  it("validates schema_version 2 as a pod bundle manifest", () => {
    const r = validateBundleManifestBySchema({ schema_version: 2 });
    expect(r.valid).toBe(false);
    if (r.valid) throw new Error("unreachable");
    expect(r.schema).toBe("pod-aware");
    expect(r.errors.length).toBeGreaterThan(0);
  });
  it("validates every other schema_version as a legacy manifest, integrity not required", () => {
    for (const v of [1, 3, undefined, "2"]) {
      const r = validateBundleManifestBySchema({ schema_version: v });
      expect(r.valid).toBe(false);
      if (r.valid) throw new Error("unreachable");
      expect(r.schema).toBe("legacy");
    }
  });
});

describe("the create route delegates its decisions", () => {
  // workspaces-43k2.98: the install-time manifest check moved with the install into the bundle domain (extractBundleInstallMetadata, which
  // BundleInstallOperation's callers share). The route delegates to it and must not validate the manifest by schema itself.
  it("routes/bundles.ts calls the domain operations and holds no format or refusal rule of its own", () => {
    const route = fs.readFileSync(new URL("../src/routes/bundles.ts", import.meta.url), "utf8");
    for (const op of ["decideBundleCreateRequest", "decideBundleCreateSpec", "decideLegacyBundleContents", "decidePodBundleConfiguration", "extractBundleInstallMetadata", "bundleInstallOperationOf"]) {
      expect(route, op).toContain(`${op}(`);
    }
    expect(route).not.toContain("validateBundleManifestBySchema(");
    const operation = fs.readFileSync(new URL("../src/domain/bundle/bundle-install-operation.ts", import.meta.url), "utf8");
    const extract = operation.slice(operation.indexOf("export async function extractBundleInstallMetadata("));
    expect(extract.slice(0, extract.indexOf("\n}\n")), "the install-time manifest check").toContain("validateBundleManifestBySchema(bundleManifest)");
    expect(route).not.toContain("isPodAware");
    expect(route).not.toContain("decideBundleExport(");
    expect(route).not.toContain("validateLegacyBundleManifest(");
    expect(route).not.toContain("RigSpecSchema.validate(");
    expect(route).not.toContain("new Set(includePackages)");
  });
});

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  BundleInstallOperation,
  extractBundleInstallMetadata,
  readBundleInstallMetadataBestEffort,
  type BundleInstallRequest,
} from "../src/domain/bundle/bundle-install-operation.js";
import { BundleArchive } from "../src/domain/bundle/bundle-archive.js";
import type { BootstrapResult } from "../src/domain/bootstrap-orchestrator.js";
import type { BundleContentRouting } from "../src/domain/bundle/bundle-content-routing.js";
import { rigId } from "../src/domain/rig-id.js";
import { parseInstant } from "../src/domain/time-values.js";
import { FakeBundleFs } from "./helpers/fake-bundle-fs.js";

const request: BundleInstallRequest = {
  policy: "bundle_install",
  bundlePath: "/bundles/team.rigbundle", plan: false, autoApprove: true,
  nonInterruptive: undefined, targetRoot: "/target", cwdOverride: undefined,
  skipVersionCheck: false, cliVersion: "1.2.3", force: false,
};
const metadata = {
  bundleManifest: { name: "bundle", version: "2", provenance: { source_host: "author-host" } },
  rigName: "team",
};

function fixture(result: BootstrapResult, routing: BundleContentRouting = {}) {
  const audit: string[] = [];
  const precheck = vi.fn().mockReturnValue(null);
  const bootstrap = vi.fn().mockResolvedValue(result);
  const routeBundleContents = vi.fn().mockResolvedValue(routing);
  const failRun = vi.fn().mockReturnValue(true);
  const operation = new BundleInstallOperation({
    lifecycle: {
      bundleConflictPrecheck: precheck,
      bootstrap,
      routeBundleContents,
      failRun,
      startRun: () => ({
        id: "run-1", sourceKind: "rig_bundle", sourceRef: request.bundlePath,
        status: "running", rigId: null, createdAt: "2026-01-01T00:00:00Z", appliedAt: null,
      }),
    },
    factsAvailable: true,
    lifecycleHeld: () => undefined,
    audit: { append: (record) => { audit.push(`${JSON.stringify(record)}\n`); } },
    clock: { now: () => parseInstant("2026-01-01T00:00:00.000Z") },
    daemonVersion: () => "4.5.6",
  });
  return { operation, audit, precheck, bootstrap, routeBundleContents, failRun };
}

describe("bundle install operation", () => {
  it("keeps the early bundle-install conflict before bootstrap and before audit", async () => {
    const setup = fixture({ runId: "unused", status: "planned", stages: [], errors: [], warnings: [] });
    const conflict = { error: "Bundle install conflict check failed", status: "not_attempted" as const,
      detail: "running", bundleInstall: { offered: { name: "bundle", version: "2", source: request.bundlePath },
        existing: [], resolutions: [] }, conflicts: [], resolutions: [] };
    setup.precheck.mockReturnValue(conflict);
    const outcome = await setup.operation.execute({ ...request, plan: true }, metadata);
    expect(outcome).toEqual({ kind: "conflict", conflict });
    expect(setup.precheck).toHaveBeenCalledWith(expect.objectContaining({
      policy: "bundle_install", rigName: "team", force: false,
      offered: { name: "bundle", version: "2", source: request.bundlePath },
    }));
    expect(setup.bootstrap).not.toHaveBeenCalled();
    expect(setup.audit).toEqual([]);
  });

  it("routes a completed legacy bundle after bootstrap and writes a success audit", async () => {
    const setup = fixture(
      { runId: "run-1", status: "completed", stages: [], errors: [], warnings: [], rigId: rigId("rig-1") },
      { routingFailures: [{ kind: "skills", error: "unreadable" }] },
    );
    const outcome = await setup.operation.execute(request, metadata);
    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(outcome.response).toMatchObject({
      runId: "run-1", routingFailures: [{ kind: "skills", error: "unreadable" }],
      warnings: ["Bundle skills routing failed: unreadable"],
    });
    expect(setup.routeBundleContents).toHaveBeenCalledExactlyOnceWith(request.bundlePath);
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({
      installedAt: "2026-01-01T00:00:00.000Z", outcome: "success", bundlePath: request.bundlePath,
      targetRigId: "rig-1", targetRigName: "team", sourceHost: "author-host",
      cliVersion: "1.2.3", daemonVersion: "4.5.6",
      routingFailures: [{ kind: "skills", error: "unreadable" }],
    });
  });

  it("uses pre-launch routing on a partial apply without rerouting or repeating warnings", async () => {
    const failure = { kind: "contextPacks" as const, error: "full" };
    const setup = fixture({
      runId: "run-1", status: "partial", stages: [], errors: [],
      warnings: ["Bundle contextPacks routing failed: full"], bundleRouting: { routingFailures: [failure] },
    });
    const outcome = await setup.operation.execute(request, metadata);
    expect(outcome.kind).toBe("partial");
    if (outcome.kind !== "partial") return;
    expect(outcome.response.warnings).toEqual(["Bundle contextPacks routing failed: full"]);
    expect(outcome.response).not.toHaveProperty("bundleRouting");
    expect(setup.routeBundleContents).not.toHaveBeenCalled();
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({ outcome: "partial", routingFailures: [failure] });
  });

  it("does not audit a plan and records an apply failure without a target rig", async () => {
    const setup = fixture({ runId: "run-1", status: "failed", stages: [], errors: ["failed"], warnings: [] });
    expect((await setup.operation.execute({ ...request, plan: true }, metadata)).kind).toBe("plan");
    expect(setup.audit).toEqual([]);
    expect((await setup.operation.execute(request, metadata)).kind).toBe("failed");
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({ outcome: "failed", targetRigName: "team" });
    expect(JSON.parse(setup.audit[0] ?? "{}")).not.toHaveProperty("targetRigId");
  });

  it("settles a thrown apply as failed and writes the failed audit", async () => {
    const setup = fixture({ runId: "unused", status: "failed", stages: [], errors: [], warnings: [] });
    setup.bootstrap.mockRejectedValue(new Error("unsettled boom"));
    const outcome = await setup.operation.execute(request, metadata);
    expect(outcome).toEqual({ kind: "apply_error", runId: "run-1", error: "unsettled boom" });
    expect(setup.failRun).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), "unsettled boom");
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({ outcome: "failed", bundlePath: request.bundlePath });
  });

  it("applies local_bootstrap policy through the same operation: delegates policy, routes legacy v1, forwards local options, and writes audit", async () => {
    const setup = fixture(
      { runId: "run-1", status: "completed", stages: [], errors: [], warnings: [], rigId: rigId("rig-local") },
      { skillsRouting: { records: [], routedCount: 1, rejectedCount: 0 } },
    );
    const localRequest: BundleInstallRequest = {
      ...request,
      policy: "local_bootstrap",
      onExisting: "fresh",
      approvedActionKeys: ["external_install:cli_tool:rg"],
    };
    const outcome = await setup.operation.execute(localRequest, metadata);
    expect(outcome.kind).toBe("completed");
    expect(setup.precheck).toHaveBeenCalledWith(expect.objectContaining({ policy: "local_bootstrap", rigName: "team" }));
    expect(setup.bootstrap).toHaveBeenCalledWith(expect.objectContaining({
      mode: "apply",
      sourceKind: "rig_bundle",
      bundleInstallPolicy: "local_bootstrap",
      onExisting: "fresh",
      approvedActionKeys: ["external_install:cli_tool:rg"],
    }));
    expect(setup.routeBundleContents).toHaveBeenCalledExactlyOnceWith(request.bundlePath);
    expect(JSON.parse(setup.audit[0] ?? "{}")).toMatchObject({
      outcome: "success",
      bundlePath: request.bundlePath,
      targetRigId: "rig-local",
      targetRigName: "team",
      sourceHost: "author-host",
      cliVersion: "1.2.3",
      daemonVersion: "4.5.6",
    });
  });

  it("forwards targetRoot on local_bootstrap plan and omits it on bundle_install plan without writing audit", async () => {
    const localSetup = fixture({ runId: "run-plan", status: "planned", stages: [], errors: [], warnings: [] });
    const localOutcome = await localSetup.operation.execute({ ...request, policy: "local_bootstrap", plan: true }, metadata);
    expect(localOutcome.kind).toBe("plan");
    expect(localSetup.precheck).toHaveBeenCalledWith(expect.objectContaining({ policy: "local_bootstrap" }));
    expect(localSetup.bootstrap).toHaveBeenCalledWith(expect.objectContaining({
      mode: "plan",
      sourceKind: "rig_bundle",
      bundleInstallPolicy: "local_bootstrap",
      targetRoot: "/target",
    }));
    expect(localSetup.audit).toEqual([]);

    const installSetup = fixture({ runId: "run-plan-2", status: "planned", stages: [], errors: [], warnings: [] });
    const installOutcome = await installSetup.operation.execute({ ...request, policy: "bundle_install", plan: true }, metadata);
    expect(installOutcome.kind).toBe("plan");
    expect(installSetup.bootstrap).toHaveBeenCalledWith(expect.not.objectContaining({ targetRoot: "/target" }));
    expect(installSetup.audit).toEqual([]);
  });
});

describe("extractBundleInstallMetadata & readBundleInstallMetadataBestEffort (domain ports, FakeBundleFs)", () => {
  function fakeIo() {
    const fake = new FakeBundleFs();
    fake.ensureDirectory("/tmp");
    const archive = new BundleArchive({
      archive: fake,
      reader: fake,
      writer: fake,
      clock: { now: () => parseInstant("2026-01-01T00:00:00.000Z") },
    });
    return { fake, io: { archive, reader: fake, writer: fake, tempDir: () => "/tmp" } };
  }

  it("extracts bundleManifest provenance and rigName from rig.yaml through BundleIo", async () => {
    const { fake, io } = fakeIo();
    const rigYaml = "name: domain-team\nversion: '0.2'\n";
    fake.seed("/stage/rig.yaml", rigYaml);
    fake.seed("/stage/bundle.yaml", [
      "schema_version: 2",
      "name: domain-bundle",
      "version: '1.0.0'",
      "created_at: '2026-01-01T00:00:00Z'",
      "rig_spec: rig.yaml",
      "agents: []",
      "provenance:",
      "  source_host: fake-author",
      "integrity:",
      "  algorithm: sha256",
      "  files:",
      `    rig.yaml: ${createHash("sha256").update(rigYaml).digest("hex")}`,
      "",
    ].join("\n"));
    await io.archive.pack("/stage", "/out/team.rigbundle");

    const meta = await extractBundleInstallMetadata(io, "/out/team.rigbundle");
    expect(meta.rigName).toBe("domain-team");
    expect(meta.bundleManifest["name"]).toBe("domain-bundle");
    expect(meta.bundleManifest["provenance"]).toEqual({ source_host: "fake-author" });
  });

  it("rejects invalid/unsafe manifests strictly and returns empty metadata best-effort", async () => {
    const { fake, io } = fakeIo();
    fake.seed("/bad/bundle.yaml", [
      "schema_version: 2",
      "name: bad",
      "version: '1.0.0'",
      "created_at: '2026-01-01T00:00:00Z'",
      "rig_spec: ../escape.yaml",
      "agents: []",
      "integrity:",
      "  algorithm: sha256",
      "  files: {}",
      "",
    ].join("\n"));
    await io.archive.pack("/bad", "/out/bad.rigbundle");

    await expect(extractBundleInstallMetadata(io, "/out/bad.rigbundle")).rejects.toThrow(/Invalid v2 bundle manifest/);
    expect(await readBundleInstallMetadataBestEffort(io, "/out/bad.rigbundle")).toEqual({
      bundleManifest: {},
      rigName: undefined,
    });
    expect(await readBundleInstallMetadataBestEffort(io, "/out/missing.rigbundle")).toEqual({
      bundleManifest: {},
      rigName: undefined,
    });
  });
});
